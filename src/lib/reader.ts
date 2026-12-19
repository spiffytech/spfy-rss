/**
 * Reader state, per page render.
 *
 * Three mechanisms, and nothing else:
 *
 *  - **The list is a projection**, so the first document arrives with rows (the
 *    server awaits the read). Paging only appends: the derive receives the rows
 *    already on screen and asks for the missing page, so a row you have read
 *    cannot vanish from under you.
 *  - **Every mutation is an action with an optimistic guess.** The card and the
 *    sidebar show the expected value at once; the framework reverts the guess if
 *    the write is rejected and confirms it when the server's answer lands.
 *  - **The server's answer feeds the derive.** `markRead`, `markUnread` and
 *    `setStar` answer with the rows they wrote. The list's derive never re-reads
 *    them, so it re-produces from those answers and the winning guess is
 *    confirmed rather than discarded.
 */
import { isServer } from '@solidjs/web'
import {
  action,
  createEffect,
  createMemo,
  createOptimisticStore,
  createSignal,
  createStore,
  refresh,
  snapshot,
  untrack,
} from 'solid-js'

import * as api from '../server/actions'

import { shouldAutoRead } from '../shared/reading'
import { filterIdentity, hasView, searchScopeLabel, type EntriesFilter } from '../shared/filter'
import type { CategoryId, EntryId, FeedId } from '../shared/ids'
import {
  DEFAULT_HIDE_EMPTY_FEEDS,
  DEFAULT_HIDE_READ_ITEMS,
  DEFAULT_SORT,
  DEFAULT_VIEW_MODE,
  type FeedPrefs,
  type UserPrefs,
} from '../shared/prefs'
import type { EntrySummary, FeedPanelResult, ViewCursor } from '../shared/types'
import { compareTitlesCI, computeUnreadCount } from '../shared/util'
import { cancelScroll, noteUserScrollInput, scrollRoot, scrollToEntry, setScrollTop } from './nav'
import { consumeBackForward, navigationWasBackForward } from './nav-intent'
import { cancelScrollRestore, clearScrollMemory } from './scroll-memory'
import { checkVersion, updateAvailable } from './version'

/** One screenful; scrolling asks for another. */
const PAGE_SIZE = 100
const POLL_MS = 60_000
/** Must match the server's `entryIds` cap in `markRead` / `markUnread`. */
const WRITE_BATCH_MAX = 500

/** Split a write into calls the server accepts (its valibot cap). */
const chunks = <T>(items: T[], size: number): T[][] => {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

/** Append fetched rows without introducing duplicate entry IDs. */
const appendUnique = (rows: EntrySummary[], incoming: EntrySummary[]): void => {
  const seen = new Set(rows.map((row) => row.id))
  for (const row of incoming) {
    if (seen.has(row.id)) continue
    seen.add(row.id)
    rows.push(row)
  }
}

type ReadMode = 'unread' | 'recent'

type ListState = {
  entries: EntrySummary[]
  nextCursor: ViewCursor | null
  /** Which view these rows belong to; a different one starts over. */
  viewKey: string
  /** Which generation of that view; a bump means re-read from the top. */
  gen: number
  /** The mode this window was requested in; drives the reset, not `mode`. */
  requestedMode: ReadMode
  /** The mode the rows actually came from. "recent" can fall back to unread
   *  when nothing has been read, without looping the derive. */
  mode: ReadMode
  /** The search matched nothing on all its words and fell back to any-word
   *  ranking: the rows on screen are near matches, and the list says so. */
  loose: boolean
}

export type ReaderSession = {
  /** The requested list mode. The page projection may resolve it differently
   *  (recent with no read rows falls back to unread). */
  mode: ReadMode
  /**
   * The end of the list is in view and the page that would continue it has not
   * been asked for yet.
   *
   * A demand, not an observation: the sentinel sets it whenever the end comes
   * into view, and it survives an attempt that could not start (no cursor yet, a
   * fetch already in flight). Without that, one report landing at the wrong
   * moment left the list at its first page until the reader scrolled.
   */
  nextPageWanted: boolean
  expandedIds: EntryId[]
  viewModeOverride: 'expanded' | 'list' | null
  renameId: string | null
  renameKind: 'category' | null
  renameTitle: string
  /** Add or edit feed dialog; null = closed. One form for both operations. */
  feedForm: { mode: 'add' | 'edit'; feedId: FeedId | null } | null
  /**
   * Read state the server answered with, keyed by id, for the list's derive.
   *
   * The list's derive never re-reads a row, so a mutation's answer has to be an
   * input it can reproduce; otherwise the winning guess would be discarded at
   * commit and the row would flip back. Written only by mark-read / mark-unread.
   */
  serverReadStatus: Record<EntryId, 'read' | 'unread'>
  /** The same, for the star: written only by `setStar`. */
  serverStarred: Record<EntryId, boolean>
  /** Rows to hold; grows as you scroll. */
  wanted: number
  /** Bumped to ask the list to start over from the newest row. */
  listGen: number
}

/** A rejection's status, whether it arrives as a Response or a wrapped error. */
const statusOf = (error: unknown): number | null => {
  if (error instanceof Response) return error.status
  const status = (error as { status?: unknown } | null)?.status
  return typeof status === 'number' ? status : null
}

/** What to tell the reader when a write is rejected. */
export const describeWriteFailure = (
  error: unknown,
  what: string,
  options: { staleClient?: boolean } = {},
): string => {
  if (statusOf(error) === 401) return 'Your session expired. Sign in again to keep saving.'
  if (statusOf(error) === 403) return `You cannot ${what}.`
  // The server answered, so this is not a fault to diagnose: this document is
  // from an older build than the server and no longer speaks its protocol.
  // (Checked before the generic text because that text would blame the write.)
  if (options.staleClient) return `Could not ${what}. The reader was updated — reload to continue.`
  return `Could not ${what}. Nothing was saved.`
}

/** The RPC boundary takes JSON: hand it plain data, never a store proxy. */
const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

/**
 * Feed prefs that change which rows a window contains.
 *
 * A window is a projection over the filter the server resolved (this feed's
 * saved sort and read-items prefs). The derive only starts over for a new view,
 * generation or mode, so a pref that reshapes the rows has to make one of those
 * change — otherwise the control's label and the list disagree, with no request
 * made and nothing to notice.
 *
 * This list is the stand-in for keying a window on the resolved view itself. Do
 * that instead when one of these becomes true:
 *
 *  - a third pref changes which rows a window holds;
 *  - a sort or read-items default moves to the account, because it reshapes
 *    every feed at once from somewhere that is not `savePrefs`;
 *  - a pref changed in another tab starts to matter: a poll refreshes the panel,
 *    the control's label moves, and the list stays in the old order.
 *
 * The rekey is one comparison — the intent from `resolveViewFilter(filter(),
 * panel.feedPrefs)` against what the server answered (it already answers with
 * `filter: resolved`) — but it needs a write barrier: without one the optimistic
 * panel write resets the window before the pref is persisted, and the window
 * settles on the old order for good.
 */
const WINDOW_FEED_PREFS: ReadonlySet<keyof FeedPrefs> = new Set(['sort', 'hideReadItems'])

export const createReader = (filter: () => EntriesFilter) => {
  // A fresh document reached by back/forward starts in the read mode; an
  // ordinary load, reload, or sidebar click never does. Server renders take
  // the unread branch (no window/performance there).
  const initialMode: ReadMode =
    navigationWasBackForward() && hasView(filter()) && !filter().search ? 'recent' : 'unread'

  const [session, setSession] = createStore<ReaderSession>({
    mode: initialMode,
    nextPageWanted: false,
    expandedIds: [],
    viewModeOverride: null,
    serverReadStatus: {},
    serverStarred: {},
    renameId: null,
    renameKind: null,
    renameTitle: '',
    feedForm: null,
    wanted: PAGE_SIZE,
    listGen: 0,
  })

  /**
   * Imperative gesture state: read synchronously by keyboard/scroll handlers,
   * never read by JSX. Keeping it out of `session` guarantees Solid 2 store
   * transactions can never park `userHasScrolled` or the cursor across writes.
   */
  let userHasScrolled = false
  let cursorId: EntryId | null = null

  const hasUserScrolled = (): boolean => userHasScrolled

  const onUserScroll = (): void => {
    userHasScrolled = true
    cursorId = null
    cancelScrollRestore()
  }

  const onManualJump = (): void => {
    noteUserScrollInput()
    cursorId = null
    cancelScrollRestore()
  }

  const activeCursorAnchor = (): { anchor: EntryId; offset: number } | null =>
    cursorId !== null && entries().some((entry) => entry.id === cursorId)
      ? { anchor: cursorId, offset: 0 }
      : null

  /**
   * Rows the reader explicitly un-read this session: the scroll pass and `j`
   * must not re-read them until the view is opened again.
   *
   * A plain Set, not `session` state, because the guard is read imperatively
   * from keyboard and scroll handlers. Solid 2 queues store writes, so a `j`
   * pressed right after `toggleRead` saw the old, empty list and marked the row
   * read again — the regression this replaces.
   */
  const keepUnreadIds = new Set<EntryId>()

  /**
   * A reactive mirror of `keepUnreadIds`, for rendering only.
   *
   * The guard above has to stay a plain Set (see its note). But the kept marker
   * on a card must paint the moment the set changes, and a Set is invisible to
   * Solid. A counter is the smallest bridge: `isKept` subscribes to it, and
   * every mutation bumps it.
   */
  const [keepTick, setKeepTick] = createSignal(0)
  const noteKeepChange = (): void => {
    setKeepTick((tick) => tick + 1)
  }
  const isKept = (entryId: EntryId): boolean => {
    keepTick()
    return keepUnreadIds.has(entryId)
  }

  const currentFeedId = (): FeedId | null => (filter().feedId as FeedId | undefined) ?? null

  /** The URL's view: the key the list's derive resets on. Declared before the
   *  projections, because hydration can run a derive while this body is still
   *  executing (a `const` below would be in its temporal dead zone). */
  const viewKey = createMemo(() => filterIdentity(filter()))

  // ---- server data ----
  /**
   * A page fetched ahead of the list.
   *
   * The derive must not be the one waiting on the network: an async derive holds
   * the frame it runs in until it lands, so a mark-read made while the next page
   * was in flight stayed un-grey for the whole round trip. `loadMore` fetches
   * outside the derive; the derive only consumes what is already here and so
   * stays synchronous after the first page.
   */
  let prefetched: {
    entries: EntrySummary[]
    nextCursor: ViewCursor | null
    from: string
  } | null = null
  /**
   * A page staged for a window the server says has ended (`nextCursor` null).
   *
   * New entries in an oldest-first view land after the last row, so they can be
   * fetched from the keyset cursor that row carries. Staged here, consumed by
   * the derive, cleared with the prefetch it belongs to.
   */
  let tailAppend: ViewCursor | null = null
  /**
   * A page fetch is on the wire.
   *
   * Reactive on purpose: the end-of-list demand waits on it, so an attempt made
   * while a fetch was in flight is retried when the fetch settles. An effect
   * cannot depend on a plain variable.
   */
  const [prefetching, setPrefetching] = createSignal(false, { ownedWrite: true })
  /**
   * A tail fetch is on the wire.
   *
   * The idle poll is not the only caller — a timer tick, a return-to-tab
   * trigger and a write-settling deferred poll can each arrive while another
   * poll is still fetching. Without this, two polls ask the same tail question
   * and both answers get appended.
   */
  let tailFetching = false
  let prefetchToken = 0
  const cursorKey = (cursor: ViewCursor | null): string => (cursor ? JSON.stringify(cursor) : '')
  /** A reset (new view, re-read from the top) must not consume or block on an old page. */
  const resetPrefetch = (): void => {
    prefetchToken++
    setPrefetching(false)
    tailFetching = false
    prefetched = null
    tailAppend = null
  }

  /**
   * A view read still on the wire, for the UI.
   *
   * Search is what needs it: a broad FTS match over a large feed takes seconds,
   * and an empty list in that time reads as "no matches". Keyed by view, not one
   * global counter: a read for the view you just left must not hold the spinner
   * of the view you are on, and a promise that never settles — a read issued
   * before the app was interactive leaves exactly that — would otherwise pin
   * the search spinner on forever.
   */
  const [inFlight, setInFlight] = createSignal<readonly string[]>([], { ownedWrite: true })
  const fetching = (): boolean => inFlight().includes(viewKey())
  const trackFetch = async <T>(work: () => Promise<T>): Promise<T> => {
    // Server render awaits the read directly; its spinner state is client-only.
    if (isServer) return work()
    const key = untrack(() => viewKey())
    setInFlight((keys) => [...keys, key])
    try {
      return await work()
    } finally {
      setInFlight((keys) => {
        const at = keys.indexOf(key)
        return at < 0 ? keys : [...keys.slice(0, at), ...keys.slice(at + 1)]
      })
    }
  }

  /**
   * The list, as a projection in its *draft* form: the derive receives what is
   * already on screen and appends only the page it does not have.
   */
  const [page, setPage] = createOptimisticStore<ListState>(
    async (draft) => {
      try {
        // Read tracked state BEFORE the first await: reads after one see the
        // snapshot taken when the compute started.
        const key = viewKey()
        const wanted = session.wanted
        const gen = session.listGen
        const mode = session.mode
        // Plain copies, taken before the first await: a store read after one sees
        // the snapshot from when the compute started.
        const serverReadStatus = { ...session.serverReadStatus }
        const serverStarred = { ...session.serverStarred }
        // No view (the home page) means no window to read: asking would be a
        // request for entries with no filter, which the server refuses.
        if (!hasView(filter())) {
          draft.viewKey = key
          draft.gen = gen
          draft.requestedMode = mode
          draft.mode = 'unread'
          draft.entries = []
          draft.nextCursor = null
          draft.loose = false
          return
        }
        // A different view, a re-read from the top, or a mode switch starts over.
        if (draft.viewKey !== key || draft.gen !== gen || draft.requestedMode !== mode) {
          draft.viewKey = key
          draft.gen = gen
          draft.requestedMode = mode
          draft.mode = mode
          draft.entries = []
          draft.nextCursor = null
          draft.loose = false
        }
        // What the server answered for rows this session wrote. The derive never
        // re-reads them, so this is how it re-produces the write. Applied before
        // the first await: from there on the derive must not read the draft.
        for (const row of draft.entries) {
          const status = serverReadStatus[row.id]
          if (status) row.status = status
          if (row.id in serverStarred) row.starred = serverStarred[row.id]!
        }
        // The read mode is one fixed window, newest read first. It is not the
        // feed's publish order and has no cursor. Once fetched it is just rows:
        // a write re-applies above and never re-reads the window (so a card you
        // un-read stays where it is, exactly as in the unread window). If
        // nothing has been read, fall back to the normal unread window instead
        // of showing an empty mode.
        if (mode === 'recent') {
          if (draft.mode === 'recent' && draft.entries.length > 0) return
          // A previous pass fell back to unread: it is an ordinary unread
          // window now, so let the paging code below continue it.
          const fallback = draft.mode === 'unread' && draft.entries.length > 0
          if (!fallback) {
            const recent = await trackFetch(() => api.viewRecentReads(wire(filter())))
            if (recent.entries.length > 0) {
              draft.entries = snapshot(recent.entries)
              draft.nextCursor = null
              draft.loose = false
              draft.mode = 'recent'
              return
            }
            const first = await trackFetch(() => api.viewEntries(wire(filter()), null))
            draft.entries = snapshot(first.entries)
            draft.nextCursor = first.nextCursor
            draft.loose = first.loose
            draft.mode = 'unread'
            return
          }
        }

        // The window's rows, and how many: read once, before the first await. The
        // draft's own keys are this derive's output, not dependencies, and a read
        // of them after an await is untracked state (UNTRACKED_READ_AFTER_AWAIT).
        const rows = draft.entries
        let count = rows.length
        let cursor = wire(draft.nextCursor)
        // A page staged for a window the server reported as ended. Readings of
        // the plain variables above are untracked, so take the snapshot here.
        let tail = tailAppend === null ? null : wire(tailAppend)
        if (count === 0) {
          const first = await trackFetch(() => api.viewEntries(wire(filter()), null))
          draft.entries = snapshot(first.entries)
          draft.nextCursor = first.nextCursor
          draft.loose = first.loose
        } else {
          while (count < wanted) {
            // Continue from the server's cursor, or — once it has run out — from
            // the staged tail page an idle poll fetched for precisely that spot.
            const at = cursor ?? tail
            const staged = prefetched
            const ahead = staged && staged.from === cursorKey(at) ? staged : null
            if (!ahead && staged) {
              // Fetched for a window this one is no longer: the page is already
              // on screen (another poll's append landed first) or no longer
              // continues from here. Drop it — left staged, it would both be
              // applied again and block every later poll behind `prefetched`.
              prefetched = null
              tailAppend = null
              tail = null
            }
            if (ahead) {
              prefetched = null
              tail = null
              tailAppend = null
              appendUnique(rows, snapshot(ahead.entries))
              count += ahead.entries.length
              draft.nextCursor = ahead.nextCursor
              cursor = wire(ahead.nextCursor)
              if (ahead.entries.length === 0) break
              continue
            }
            if (!cursor) break
            const next = await trackFetch(() => api.viewEntries(wire(filter()), wire(cursor)))
            appendUnique(rows, snapshot(next.entries))
            count += next.entries.length
            draft.nextCursor = next.nextCursor
            cursor = wire(next.nextCursor)
            if (next.entries.length === 0) break
          }
        }
      } catch (error) {
        // The list's half of the stale-client case: keep the rows on screen.
        if (await checkVersion()) return
        throw error
      }
    },
    {
      entries: [],
      nextCursor: null,
      viewKey: '',
      gen: 0,
      requestedMode: 'unread',
      mode: 'unread',
      loose: false,
    },
  )
  /**
   * The sidebar snapshot.
   *
   * A server function that no longer exists (a deploy under an open tab) answers
   * 409, which the RPC client throws as "not part of the deployment". Unhandled,
   * that escaped as an uncaught exception on every idle poll. Ask the version
   * endpoint instead: keep the snapshot already on screen and let the shell show
   * its reload notice.
   *
   * Any other failed read is a connectivity problem, not news: keep the last
   * snapshot and say we are offline until the next good read. Without that, a
   * blip made every poll reject into nothing.
   */
  const [offline, setOffline] = createSignal(false)
  let lastPanel: FeedPanelResult | null = null
  const [panel, setPanel] = createOptimisticStore<FeedPanelResult>(async () => {
    try {
      const next = await api.viewPanel(currentFeedId())
      lastPanel = next
      // Connectivity UI is client-only; server render has no prior panel to
      // keep offline, and a write here is inert (and warns in dev).
      if (!isServer) setOffline(false)
      return next
    } catch (error) {
      if (lastPanel !== null && (await checkVersion())) return lastPanel
      if (lastPanel !== null) {
        if (!isServer) setOffline(true)
        return lastPanel
      }
      throw error
    }
  }, null)

  const entries = (): EntrySummary[] => page.entries

  /** A read for the current search is on the wire. */
  const searching = (): boolean => Boolean(filter().search) && fetching()

  // ---- derived ----

  /**
   * This feed's saved preferences, resolved against the defaults.
   *
   * The controls read these, not `filter()`: the filter is the URL, and the URL
   * only names the view (`?feed=`), never the sort or hide-read prefs. Reading
   * `filter().sort` made the sort button compute from "oldest" forever and the
   * read-items button compute from "hidden" forever — one-way toggles whose label
   * disagreed with the window they had produced.
   */
  const feedPrefs = (): FeedPrefs | undefined => {
    const id = currentFeedId()
    return id ? panel.feedPrefs[id] : undefined
  }

  /** The resolved sort order this view is using. */
  const sortOrder = (): 'oldest' | 'newest' => feedPrefs()?.sort ?? DEFAULT_SORT

  /** Whether read entries are hidden in this view. */
  const hidesReadItems = (): boolean => feedPrefs()?.hideReadItems ?? DEFAULT_HIDE_READ_ITEMS

  const effectiveViewMode = (): 'expanded' | 'list' =>
    (currentFeedId() ? panel.feedPrefs[currentFeedId()!]?.viewMode : session.viewModeOverride) ??
    DEFAULT_VIEW_MODE

  /** What a search is confined to, or null when it spans everything. */
  const searchScope = (): string | null =>
    searchScopeLabel(filter(), panel.allFeeds, panel.categories)

  const currentTitle = (): string => {
    const active = filter()
    let base: string
    if (active.search) {
      const scope = searchScope()
      base = scope ? `Search in ${scope}: ${active.search}` : `Search: ${active.search}`
    } else if (active.feedId) {
      const feed = panel.allFeeds.find((candidate) => candidate.id === active.feedId)
      base = feed?.title ?? 'Feed'
    } else if (active.categoryId) {
      const category = panel.categories.find((candidate) => candidate.id === active.categoryId)
      base = category?.title ?? 'Folder'
    } else if (active.starred) {
      base = 'Starred'
    } else {
      base = 'Home'
    }
    return page.mode === 'recent' ? `${base} — Recently read` : base
  }

  /** This feed's unread count, as the sidebar shows it. */
  const counterFor = (feedId: FeedId): number => panel.counters[feedId] ?? 0

  const unreadCount = (): number | null => {
    const active = filter()
    if (!active.feedId && !active.categoryId && !active.starred && !active.search) return null
    return computeUnreadCount(active, panel.feeds, panel.counters)
  }

  const favoriteFeeds = () =>
    panel.allFeeds
      .filter((feed) => panel.feedPrefs[feed.id]?.favorite === true)
      .sort((a, b) => compareTitlesCI(a.title, b.title))

  const favoriteFeedsWithUnread = () => favoriteFeeds().filter((feed) => counterFor(feed.id) > 0)

  const isFavorite = (feedId: FeedId): boolean => panel.feedPrefs[feedId]?.favorite === true

  /** Where this feed's icon can be fetched, or `null` for "show the letter". */
  const iconUrl = (feedId: FeedId): string | null => {
    const feed = panel.allFeeds.find((candidate) => candidate.id === feedId)
    return feed?.hasIcon ? `/api/icons/${feedId}` : null
  }

  // ---- writes ----

  const [writeError, setWriteError] = createSignal<string | null>(null)

  /** Writes in flight, and a poll that came due while one was running. */
  let writesInFlight = 0
  let pollDeferred = false
  /** Set by `startIdleRefresh`; lets a settling write re-arm a deferred poll. */
  let runDeferredPoll: (() => void) | null = null

  /**
   * Run a write. A rejection is reported; the optimistic guesses are already
   * back where they were, because those belong to the framework.
   *
   * A rejection that coincides with a different server build is a stale client,
   * not a failed write: say so, and let the shell offer the reload. Asking the
   * version endpoint costs one small request, and only on failure.
   *
   * The in-flight count is what keeps the idle poll from racing a write: a poll
   * that lands after the write's own `refresh(panel)` could commit pre-write
   * counters over it (the optimistic guess only covers the transition, it does
   * not order two reads). The poll defers instead, and the last write re-arms it.
   */
  const runWrite = async (what: string, work: () => Promise<unknown>): Promise<boolean> => {
    writesInFlight++
    try {
      await work()
      setWriteError(null)
      return true
    } catch (error) {
      const staleClient = await checkVersion()
      setWriteError(describeWriteFailure(error, what, { staleClient }))
      return false
    } finally {
      writesInFlight--
      if (writesInFlight === 0 && pollDeferred) {
        pollDeferred = false
        runDeferredPoll?.()
      }
    }
  }

  const dismissWriteError = (): void => {
    setWriteError(null)
  }

  /** The rows a mark would actually change: present, deduped, not already there. */
  const writable = (entryIds: EntryId[], status: 'read' | 'unread'): EntrySummary[] => {
    const seen = new Set<EntryId>()
    const rows: EntrySummary[] = []
    for (const id of entryIds) {
      if (seen.has(id)) continue
      seen.add(id)
      const entry = entries().find((candidate) => candidate.id === id)
      if (entry && entry.status !== status) rows.push(entry)
    }
    return rows
  }

  /** How a mark moves each affected feed's unread count. */
  const counterDeltas = (rows: EntrySummary[], delta: 1 | -1): Map<FeedId, number> => {
    const deltas = new Map<FeedId, number>()
    for (const row of rows) deltas.set(row.feedId, (deltas.get(row.feedId) ?? 0) + delta)
    return deltas
  }

  const guessReadStatus = (ids: Set<EntryId>, status: 'read' | 'unread'): void => {
    setPage((draft) => {
      for (const row of draft.entries) if (ids.has(row.id)) row.status = status
    })
  }

  const guessCounters = (deltas: Map<FeedId, number>): void => {
    setPanel((draft) => {
      for (const [feedId, delta] of deltas) {
        const next = (draft.counters[feedId] ?? 0) + delta
        draft.counters[feedId] = Math.max(0, next)
      }
    })
  }

  /**
   * Mark these read.
   *
   * The card and the sidebar move now. The server's answer lands inside the same
   * transaction, which is what makes the guesses confirmed rather than reverted:
   * the list's derive never re-reads a row, so the answer is how it reproduces
   * the write.
   */
  const markRead = (entryIds: EntryId[]): void => {
    const rows = writable(entryIds, 'read')
    if (rows.length === 0) return
    const ids = new Set(rows.map((row) => row.id))
    const deltas = counterDeltas(rows, -1)

    void runWrite('mark that read', () =>
      action(async function* () {
        guessReadStatus(ids, 'read')
        guessCounters(deltas)

        const written: Awaited<ReturnType<typeof api.markRead>> = []
        for (const chunk of chunks([...ids], WRITE_BATCH_MAX)) {
          written.push(...snapshot(yield api.markRead(chunk)))
        }
        setSession((draft) => {
          for (const row of written) draft.serverReadStatus[row.id] = row.status
        })
        yield Promise.all([refresh(page), refresh(panel)])
      })(),
    )
  }

  /** Mark these unread: the same shape, in the other direction. */
  const markUnread = (entryIds: EntryId[]): void => {
    const rows = writable(entryIds, 'unread')
    if (rows.length === 0) return
    const ids = new Set(rows.map((row) => row.id))
    const deltas = counterDeltas(rows, 1)

    void runWrite('mark that unread', () =>
      action(async function* () {
        guessReadStatus(ids, 'unread')
        guessCounters(deltas)

        const written: Awaited<ReturnType<typeof api.markUnread>> = []
        for (const chunk of chunks([...ids], WRITE_BATCH_MAX)) {
          written.push(...snapshot(yield api.markUnread(chunk)))
        }
        setSession((draft) => {
          for (const row of written) draft.serverReadStatus[row.id] = row.status
        })
        yield Promise.all([refresh(page), refresh(panel)])
      })(),
    )
  }

  const toggleRead = (entryId: EntryId): void => {
    const entry = entries().find((candidate) => candidate.id === entryId)
    if (!entry) return
    const next = entry.status === 'read' ? 'unread' : 'read'
    // Synchronous on purpose: a `j` pressed right after this must already see
    // the guard. A store write would still be queued (see `keepUnreadIds`).
    if (next === 'unread') keepUnreadIds.add(entryId)
    else keepUnreadIds.delete(entryId)
    noteKeepChange()
    if (next === 'read') markRead([entryId])
    else markUnread([entryId])
  }

  /**
   * May this entry be marked read automatically?
   *
   * The policy only; the caller decides what to do with the answer. The scroll
   * pass collects the ids that pass it into one call.
   */
  const canAutoRead = (
    entryId: EntryId,
    viaScroll = false,
    opts: { ignoreFeedSetting?: boolean; explicit?: boolean } = {},
  ): boolean => {
    // Never auto-read during a search — scrolling results shouldn't mark matches.
    if (filter().search) return false
    const entry = entries().find((candidate) => candidate.id === entryId)
    if (!entry || entry.status === 'read') return false
    return shouldAutoRead({
      viewMode: effectiveViewMode(),
      userHasScrolled: viaScroll ? userHasScrolled : true,
      disabledAutoReadFeeds: (panel.userPrefs.disabledAutoReadFeeds ?? []) as FeedId[],
      keepUnreadIds: [...keepUnreadIds],
      feedId: entry.feedId,
      entryId,
      status: 'unread',
      ignoreFeedSetting: opts.ignoreFeedSetting,
      explicit: opts.explicit,
    })
  }

  const toggleExpanded = (entryId: EntryId): void => {
    if (session.expandedIds.includes(entryId)) {
      setSession((draft) => {
        draft.expandedIds = draft.expandedIds.filter((id) => id !== entryId)
      })
      return
    }
    setSession((draft) => {
      draft.expandedIds.push(entryId)
    })
    if (canAutoRead(entryId, false, { ignoreFeedSetting: true, explicit: true }))
      markRead([entryId])
  }

  /**
   * Index of the card at the top of the reading pane, read from the DOM.
   *
   * Geometry, not an observer: this is where `scrollToEntry` puts the card a
   * jump aligns, so "next" and "previous" always count from what is on screen.
   * The 15% read line answers a different question — what the scroll pass has
   * scrolled past — and is deliberately not used here: in list view a row is
   * shorter than that line, so the line-based anchor pointed one row *below*
   * the row at the top (j skipped rows; k re-targeted the row already there).
   */
  const anchorIndex = (): number => {
    const container = scrollRoot()
    const list = entries()
    if (!container || list.length === 0) return 0
    const paneTop = container.getBoundingClientRect().top
    for (let index = 0; index < list.length; index++) {
      const element = document.getElementById(`entry-${list[index]!.id}`)
      if (!element) continue
      if (element.getBoundingClientRect().bottom > paneTop) return index
    }
    // Past the last card (in the bottom padding): return list.length so `k`
    // steps onto the last card (`list.length - 1`) instead of skipping it.
    return list.length
  }

  /** The entry the keyboard acts on: the active cursor if present, else the card at the top band. */
  const currentEntryId = (): EntryId | null => {
    const list = entries()
    if (list.length === 0) return null
    if (cursorId !== null && list.some((entry) => entry.id === cursorId)) return cursorId
    const index = Math.min(anchorIndex(), list.length - 1)
    return list[index]?.id ?? null
  }

  /**
   * Move the reading anchor (j/k and the prev/next buttons).
   *
   * The first forward press in a list *takes* the card you are looking at rather
   * than skipping past it — but only when taking it would actually mark it read.
   * A card that is already read (or that policy will not auto-read, e.g. in list
   * view) has nothing to take, so the press advances instead of appearing dead.
   */
  const moveAndRead = (delta: 1 | -1): void => {
    const list = entries()
    if (list.length === 0) return
    cancelScrollRestore()
    const ids = list.map((entry) => entry.id)

    const cursorIndex = cursorId !== null ? ids.indexOf(cursorId) : -1
    const hasCursor = cursorIndex >= 0
    const anchor = hasCursor ? cursorIndex : anchorIndex()

    if (anchor >= ids.length) {
      if (delta === 1) {
        if (page.nextCursor) loadMore()
        return
      }
      const lastId = ids[ids.length - 1]!
      cursorId = lastId
      scrollToEntry(lastId)
      if (canAutoRead(lastId)) markRead([lastId])
      return
    }

    const current = list[anchor]
    const taking =
      delta === 1 &&
      !userHasScrolled &&
      !hasCursor &&
      current !== undefined &&
      canAutoRead(current.id)
    if (!taking) {
      const raw = anchor + delta
      if (raw < 0) return
      if (raw >= ids.length) {
        if (page.nextCursor) loadMore()
        return
      }
    }
    const index = taking ? anchor : anchor + delta
    const nextId = ids[index]!

    cursorId = nextId
    scrollToEntry(nextId)
    if (canAutoRead(nextId)) markRead([nextId])
    if (delta === 1 && index >= ids.length - 5 && page.nextCursor) loadMore()
  }

  /**
   * Rows a "mark read" would actually change: unread, present in the window,
   * and not kept by hand.
   *
   * The kept exclusion is the whole point of the guard: a row you un-read on
   * purpose is a keep, and a bulk mark that swept it would silently undo a
   * deliberate act. Every bulk path goes through here so none of them can
   * disagree about that.
   */
  const markableIds = (): EntryId[] =>
    entries()
      .filter((entry) => entry.status !== 'read' && !isKept(entry.id))
      .map((entry) => entry.id)

  /** How many unread rows this view is holding back. Reads `keepTick`, so a
   *  toggle repaints the label. */
  const keptUnreadCount = (): number =>
    entries().filter((entry) => entry.status !== 'read' && isKept(entry.id)).length

  const markDisplayed = (): void => {
    markRead(markableIds())
  }

  /**
   * Ids a range mark would change, strictly above or strictly below `entryId`.
   *
   * The card is the boundary and stays untouched: "above" is what you have
   * already passed, "below" is what you are leaving. Both ends exclude it, so
   * the card whose menu you opened can never be swallowed by its own command.
   */
  const rangeIds = (entryId: EntryId, direction: 'above' | 'below'): EntryId[] => {
    const list = entries()
    const at = list.findIndex((entry) => entry.id === entryId)
    if (at < 0) return []
    const range = direction === 'above' ? list.slice(0, at) : list.slice(at + 1)
    return range.filter((entry) => entry.status !== 'read' && !isKept(entry.id)).map((e) => e.id)
  }

  const markRange = (entryId: EntryId, direction: 'above' | 'below'): void => {
    markRead(rangeIds(entryId, direction))
  }

  const toggleStar = (entryId: EntryId): void => {
    const entry = entries().find((candidate) => candidate.id === entryId)
    if (!entry) return
    const next = !entry.starred
    const what = next ? 'star that' : 'unstar that'
    void runWrite(what, () =>
      action(async function* () {
        setPage((draft) => {
          const target = draft.entries.find((candidate) => candidate.id === entryId)
          if (target) target.starred = next
        })
        const written = snapshot(yield api.setStar(entryId, next))
        setSession((draft) => {
          for (const row of written) draft.serverStarred[row.id] = row.starred
        })
        yield refresh(page)
      })(),
    )
  }

  // ---- paging ----

  /**
   * Scroll further: fetch the next page now, and grow the window only once it is
   * here. Fetching inside the derive instead held the frame — and every mark-read
   * in it — until the page landed.
   */
  const loadMore = (): void => {
    if (page.mode !== 'unread') return
    const cursor = page.nextCursor
    if (!cursor) return
    // A page fetched for a tail that has since changed is useless.
    if (prefetched && prefetched.from !== cursorKey(cursor)) prefetched = null
    // Already fetched or fetching: nothing to ask for. The demand survives, so
    // this page is retried when the fetch settles.
    if (prefetching() || prefetched) return
    const token = prefetchToken
    setPrefetching(true)
    // This attempt owns the demand. Cleared only past the guards above, so an
    // attempt that could not start leaves it for the next state change.
    setSession((draft) => {
      draft.nextPageWanted = false
    })
    void trackFetch(() => api.viewEntries(wire(filter()), wire(cursor))).then(
      (next) => {
        if (token !== prefetchToken) return
        setPrefetching(false)
        prefetched = {
          entries: next.entries,
          nextCursor: next.nextCursor,
          from: cursorKey(cursor),
        }
        // Only now does the window grow, and the derive appends without waiting.
        setSession((draft) => {
          draft.wanted += PAGE_SIZE
        })
        refresh(page)
      },
      () => {
        if (token === prefetchToken) setPrefetching(false)
      },
    )
  }

  /**
   * The list's end came into view (true) or left it (false).
   *
   * The demand is consumed by the attempt that starts a fetch and left in place
   * by one that cannot, so the list's effect retries it the moment a page is
   * possible instead of waiting for another scroll.
   */
  const wantNextPage = (want: boolean): void => {
    if (session.nextPageWanted === want) return
    setSession((draft) => {
      draft.nextPageWanted = want
    })
  }

  /** A page for the end of the list is on the wire. */
  const nextPageLoading = (): boolean => prefetching()

  /**
   * Is this entry in the window? If not, ask for the next page.
   *
   * Used by scroll restoration: the saved anchor can sit past the first page,
   * or new entries can arrive above it while the tab is away. A row count is
   * not enough — the anchor is the target, so keep paging until it appears or
   * `nextCursor` runs out. `loadMore` is idempotent while a fetch is in flight,
   * so the restore loop can call this on every frame.
   */
  const ensureEntry = (entryId: EntryId): boolean =>
    // A one-shot query from the scroll-restore loop, not a dependency of the
    // page derive. It can run while that derive is mid-await on the first page.
    untrack(() => {
      if (entries().some((entry) => entry.id === entryId)) return true
      if (page.nextCursor) loadMore()
      return false
    })

  /**
   * Start this view over, exactly as opening it fresh from the sidebar would.
   *
   * Everything the tab held for the view goes: the window and its read guesses,
   * the rows un-read by hand, the expansion, the session's view-mode override.
   * A `listGen` change is also what the page watches to scroll back to the top.
   *
   * `bumpGen` is false for the view-change effect below, which also runs once at
   * creation: bumping there would invalidate the document the server rendered.
   */
  let knownView: string | null = null

  const startFreshView = (
    bumpGen: boolean,
    forceUnread = false,
    key = viewKey(),
    allowRecent = hasView(filter()) && !filter().search,
  ): void => {
    const first = knownView === null
    knownView = key
    // Only an actual back/forward opens the read mode. Everything else —
    // sidebar click, active-feed reset, reload, search — is unread.
    const fromHistory =
      !forceUnread && (first ? navigationWasBackForward() : consumeBackForward(key))
    const mode: ReadMode = fromHistory && allowRecent ? 'recent' : 'unread'

    resetPrefetch()
    // The reader owns this page, and this page is gone. An error banner about a
    // write in the previous view is not news on a new one.
    setWriteError(null)
    // Synchronous, like the guard it clears: the next `j` must not inherit it.
    keepUnreadIds.clear()
    noteKeepChange()
    userHasScrolled = false
    cursorId = null
    if (!first) {
      cancelScroll()
      cancelScrollRestore()
    }
    setSession((draft) => {
      draft.mode = mode
      // Write only what changes: a fresh `[]` invalidates the list's derive,
      // which then reads a window for a view the reader has not opened.
      if (draft.expandedIds.length > 0) draft.expandedIds = []
      draft.viewModeOverride = null
      draft.wanted = PAGE_SIZE
      draft.nextPageWanted = false
      draft.serverReadStatus = {}
      draft.serverStarred = {}
      if (bumpGen) draft.listGen = draft.listGen + 1
    })
  }

  // A new view means a new list. Keyed on the URL filter (a string), not on the
  // projection's value: that would re-fire on every read and loop, because the
  // reset writes the projection's own inputs.
  const viewIdentity = createMemo(
    () => ({ key: viewKey(), allowRecent: hasView(filter()) && !filter().search }),
    { equals: (a, b) => a.key === b.key },
  )
  createEffect(viewIdentity, ({ key, allowRecent }) =>
    startFreshView(false, false, key, allowRecent),
  )

  /**
   * Put the pane back on the first row without pretending the reader scrolled.
   *
   * Every list reset ends here. The scroll pass only runs for a reader who has
   * scrolled (`userHasScrolled`), so clearing that *before* the pane moves and
   * recording the programmatic write keeps a jump from marking rows read.
   */
  const scrollListToTop = (): void => {
    cancelScroll()
    cancelScrollRestore()
    clearScrollMemory()
    userHasScrolled = false
    cursorId = null
    const container = scrollRoot()
    if (container) setScrollTop(container, 0)
  }

  /**
   * Re-open the current view in place: a tap on the sidebar entry you are
   * already on, a feed whose URL just changed, or a pref that reshaped the rows
   * (see `savePrefs`).
   *
   * This is the same reset a fresh navigation does (read rows leave the screen,
   * arrivals show up), not merely a re-read: the generation bump is what makes
   * the derive fetch again, and what the page watches to land at the top.
   */
  const reloadList = (): void => {
    startFreshView(true, true)
    refresh(page)
  }

  // ---- writes that change the view ----

  /**
   * Persist one preference change and keep the panel in step.
   *
   * The optimistic write goes first so the control answers at once. The window
   * reset goes *after* the write, never before: the re-read resolves the pref on
   * the server and would otherwise fetch the old order under the new label.
   */
  const savePrefs = (
    feedId: FeedId | null,
    patch: Partial<FeedPrefs> | Partial<UserPrefs>,
    what: string,
  ): void => {
    void runWrite(what, () =>
      action(function* () {
        setPanel((draft) => {
          if (feedId === null) draft.userPrefs = { ...draft.userPrefs, ...patch }
          else draft.feedPrefs[feedId] = { ...draft.feedPrefs[feedId], ...patch }
        })
        yield api.setPrefs(feedId, patch)
        // Re-produce the prefs, or the optimistic write above is discarded at
        // commit and the control snaps back.
        refresh(panel)
        if (
          feedId !== null &&
          Object.keys(patch).some((key) => WINDOW_FEED_PREFS.has(key as keyof FeedPrefs))
        )
          reloadList()
      })(),
    )
  }

  const setViewMode = (viewMode: 'expanded' | 'list'): void => {
    const feedId = currentFeedId()
    if (!feedId) {
      setSession((draft) => {
        draft.viewModeOverride = viewMode
      })
      return
    }
    // Presentation only: the rows are the same ones, so the window stands.
    savePrefs(feedId, { viewMode }, 'save that preference')
  }

  const setSort = (sort: 'oldest' | 'newest'): void => {
    const feedId = currentFeedId()
    if (!feedId) return
    savePrefs(feedId, { sort }, 'save that sort order')
  }

  const setHideReadItems = (hideReadItems: boolean): void => {
    const feedId = currentFeedId()
    if (!feedId) return
    savePrefs(feedId, { hideReadItems }, 'save that preference')
  }

  const toggleHideEmptyFeeds = (): void => {
    const next = !(panel.userPrefs.hideEmptyFeeds ?? DEFAULT_HIDE_EMPTY_FEEDS)
    savePrefs(null, { hideEmptyFeeds: next }, 'save that preference')
  }

  const toggleAutoRead = (feedId: FeedId): void => {
    const list = panel.userPrefs.disabledAutoReadFeeds ?? []
    const next = list.includes(feedId) ? list.filter((id) => id !== feedId) : [...list, feedId]
    savePrefs(null, { disabledAutoReadFeeds: next }, 'save that preference')
  }

  const toggleFavorite = (feedId: FeedId): void => {
    savePrefs(feedId, { favorite: !isFavorite(feedId) }, 'save that preference')
  }

  const openAddFeed = (): void => {
    setSession((draft) => {
      draft.feedForm = { mode: 'add', feedId: null }
    })
  }

  const openEditFeed = (feedId: FeedId): void => {
    setSession((draft) => {
      draft.feedForm = { mode: 'edit', feedId }
    })
  }

  const closeFeedForm = (): void => {
    setSession((draft) => {
      draft.feedForm = null
    })
  }

  const startRename = (id: string, title: string): void => {
    setSession((draft) => {
      draft.renameId = id
      draft.renameKind = 'category'
      draft.renameTitle = title
    })
  }

  const cancelRename = (): void => {
    setSession((draft) => {
      draft.renameId = null
      draft.renameKind = null
      draft.renameTitle = ''
    })
  }

  /** Edit the rename field; the draft lives in the session so both editors share it. */
  const setRenameTitle = (value: string): void => {
    setSession((draft) => {
      draft.renameTitle = value
    })
  }

  /**
   * Rename a folder: optimistic in the sidebar, then the server's copy. Feed
   * titles are edited in the feed form, not here.
   */
  const saveRename = async (): Promise<void> => {
    const id = session.renameId
    const title = session.renameTitle.trim()
    if (id == null || !title) return

    const saved = await runWrite('rename that folder', () =>
      action(function* () {
        // Applied inside the transition and re-produced by `refresh(panel)`.
        setPanel((draft) => {
          for (const category of draft.categories) if (category.id === id) category.title = title
        })
        yield api.renameCategory(id as CategoryId, title)
        refresh(panel)
      })(),
    )

    // The editor is session state, not a projection: close it only once the write
    // committed.
    if (saved) cancelRename()
  }

  const unsubscribe = async (feedId: FeedId): Promise<void> => {
    await runWrite('unsubscribe from that feed', async () => {
      await api.unsubscribe(feedId)
      refresh(panel)
      refresh(page)
    })
  }

  const refreshPanel = (): void => {
    refresh(panel)
  }

  /**
   * Switch the list between the unread window and the fixed recent-read
   * window. This is a view action, not a preference: it does not flip
   * `hideReadItems`, and a mode switch starts the new window at the top.
   */
  const setReadMode = (mode: ReadMode): void => {
    if (filter().search) return
    if (mode === 'recent' && !hasView(filter())) return
    if (session.mode === mode) {
      // The previous recent read found nothing and fell back to unread; allow
      // an explicit retry after rows have been read. A generation bump is what
      // makes the window fetch again instead of keeping the fallback rows.
      if (mode === 'recent' && page.mode === 'unread') {
        setSession((draft) => {
          draft.listGen = draft.listGen + 1
        })
        resetPrefetch()
        refresh(page)
      }
      return
    }
    resetPrefetch()
    setSession((draft) => {
      draft.mode = mode
      draft.wanted = PAGE_SIZE
      draft.nextPageWanted = false
    })
  }

  // ---- idle refresh ----

  let pollTimer: ReturnType<typeof setInterval> | undefined
  let pollTriggerCleanup: (() => void) | undefined

  const stopIdleRefresh = (): void => {
    if (pollTimer) clearInterval(pollTimer)
    pollTimer = undefined
    pollTriggerCleanup?.()
    pollTriggerCleanup = undefined
    runDeferredPoll = null
  }

  /**
   * Take the entries an oldest-first window is missing from its tail.
   *
   * Arrivals in an oldest-first view land after the last row, so they append:
   * nothing already on screen moves. A newest-first view is left alone on
   * purpose — its arrivals land above the reading position, and that list only
   * re-reads when you ask (tap the active feed in the sidebar).
   *
   * Only a window that has reached its end is considered: while `nextCursor` is
   * non-null there are pages already queued, and scrolling is the way to them.
   */
  const appendArrivals = async (): Promise<void> => {
    if (page.mode !== 'unread') return
    if (filter().search || sortOrder() !== 'oldest') return
    if (!hasView(filter()) || page.viewKey !== viewKey()) return
    // A fetch already owns the window; the next poll can advise.
    if (prefetching() || prefetched || tailFetching) return
    if (page.nextCursor) return
    const rows = page.entries
    if (rows.length === 0) {
      // An empty view has no tail to continue from: ask for page 1 again.
      refresh(page)
      return
    }
    const last = rows[rows.length - 1]!
    const from: ViewCursor = { publishedAt: last.publishedAt, id: last.id }
    const token = prefetchToken
    tailFetching = true
    let next
    try {
      next = await api.viewEntries(wire(filter()), wire(from))
    } catch {
      // A poll that cannot read is not the reader's news; the next one retries.
      return
    } finally {
      // A reset already cleared it; only this fetch's own end may re-open the
      // tail, or a reset's successor would find it held shut by a dead poll.
      if (token === prefetchToken) tailFetching = false
    }
    if (token !== prefetchToken || next.entries.length === 0) return
    prefetched = {
      entries: next.entries,
      nextCursor: next.nextCursor,
      from: cursorKey(from),
    }
    tailAppend = from
    setSession((draft) => {
      draft.wanted = Math.max(draft.wanted, rows.length + next.entries.length)
    })
    refresh(page)
  }

  /**
   * Keep a long-lived tab honest.
   *
   * A visible tab re-reads the panel on a timer, so the sidebar counts track the
   * server; a fully-loaded oldest-first window also takes the arrivals stored
   * since its last poll. A newest-first window is not touched: its arrivals land
   * at the top, where replacing rows would move the reader; re-open that view
   * from the sidebar to pick them up.
   *
   * A hidden tab does not poll at all — nobody can see the counts, and a phone
   * left in a pocket should not keep the radio awake. Coming back runs the same
   * poll at once, so the tab is never stale on return. `pageshow` and `resume`
   * are the browser's other "we are back" signals (bfcache restore, Android
   * freeze); one resume can fire several, hence the debounce.
   */
  const startIdleRefresh = (): (() => void) => {
    if (pollTimer) return stopIdleRefresh

    const poll = (): void => {
      // A stale tab cannot read: every poll would 409 again. The reload notice is
      // already on screen, so stop asking until it is acted on.
      if (updateAvailable()) return
      // A hidden tab catches up through the trigger below, not on the timer.
      if (document.visibilityState !== 'visible') return
      // A poll landing during a write could commit counters from before it.
      // Defer; the last write to settle re-runs this.
      if (writesInFlight > 0) {
        pollDeferred = true
        return
      }
      void refresh(panel).then(appendArrivals)
    }

    runDeferredPoll = () => {
      if (pollTimer) poll()
    }

    let lastTrigger = 0
    const onBack = (): void => {
      if (document.visibilityState !== 'visible') return
      const now = Date.now()
      if (now - lastTrigger < 1_000) return
      lastTrigger = now
      poll()
    }

    pollTimer = setInterval(poll, POLL_MS)
    document.addEventListener('visibilitychange', onBack)
    addEventListener('pageshow', onBack)
    document.addEventListener('resume', onBack)
    pollTriggerCleanup = () => {
      document.removeEventListener('visibilitychange', onBack)
      removeEventListener('pageshow', onBack)
      document.removeEventListener('resume', onBack)
    }
    return stopIdleRefresh
  }

  return {
    /** Identity of the current view. */
    viewKey,
    entries,
    searching,
    counterFor,
    filter,
    page,
    setPage,
    panel,
    setPanel,
    session,
    setSession,
    currentTitle,
    searchScope,
    unreadCount,
    effectiveViewMode,
    sortOrder,
    hidesReadItems,
    favoriteFeeds,
    favoriteFeedsWithUnread,
    isFavorite,
    iconUrl,
    toggleFavorite,
    toggleRead,
    toggleExpanded,
    canAutoRead,
    moveAndRead,
    currentEntryId,
    hasUserScrolled,
    onUserScroll,
    onManualJump,
    activeCursorAnchor,
    markDisplayed,
    markableIds,
    keptUnreadCount,
    rangeIds,
    markRange,
    isKept,
    markRead,
    markUnread,
    toggleStar,
    loadMore,
    wantNextPage,
    nextPageLoading,
    ensureEntry,
    refreshPanel,
    reloadList,
    scrollListToTop,
    setReadMode,
    setViewMode,
    setSort,
    setHideReadItems,
    toggleHideEmptyFeeds,
    toggleAutoRead,
    openAddFeed,
    openEditFeed,
    closeFeedForm,
    startRename,
    cancelRename,
    setRenameTitle,
    saveRename,
    writeError,
    dismissWriteError,
    offline,
    unsubscribe,
    startIdleRefresh,
  }
}

export type Reader = ReturnType<typeof createReader>
