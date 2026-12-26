/**
 * Reading-pane observers: the scroll pass (mark what you scrolled past as read)
 * and the end-of-list sentinel.
 *
 * Browser-only, and per page: they read and write the page's reader, which is
 * passed in rather than imported, so nothing here depends on ambient state.
 *
 * There is deliberately **no** IntersectionObserver tracking "the card at the
 * top": that question is answered from geometry when it is asked (see
 * `anchorIndex` in the reader), because an observer's report lags a fast or
 * programmatic scroll, and a stale answer made Prev/Next move relative to a card
 * that had already left the screen.
 */
import { READ_LINE_FRACTION, isPastReadLine } from '../shared/reading'
import type { EntryId } from '../shared/ids'
import {
  noteReaderScrollEvent,
  noteReaderScrollPass,
  noteWatchdogFired,
  reportDiagnosticAnomaly,
  reportEventOnce,
} from './diagnostics'
import { isProgrammaticScroll, noteUserScrollInput, scrollRoot } from './nav'
import type { Reader } from './reader'

let frame: number | null = null
let activeReader: Reader | null = null
let blockedPassStreak = 0

type Watchdog = {
  armedAt: number
  startedAt: number | null
  startTop: number
  scrollEvents: number
  passes: number
  inputs: string[]
  timer: ReturnType<typeof setTimeout> | undefined
}
let watchdog: Watchdog | null = null

/** The reading pane's scroll container, from the one definition in ./nav. */
const scrollContainer = (): HTMLElement | null => scrollRoot()

const clearWatchdog = (): void => {
  if (watchdog?.timer !== undefined) clearTimeout(watchdog.timer)
  watchdog = null
}

/**
 * Arm a short post-menu watchdog: if the user moves the pane after dismissing
 * a menu and no scroll pass frame runs, report the frozen path once. Catches
 * browser/dialog quirks that produce neither an exception nor normal polling.
 */
export const armAutoReadWatchdog = (): void => {
  if (typeof performance === 'undefined') return
  clearWatchdog()
  watchdog = {
    armedAt: performance.now(),
    startedAt: null,
    startTop: 0,
    scrollEvents: 0,
    passes: 0,
    inputs: [],
    timer: undefined,
  }
}

const noteWatchInput = (kind: string): void => {
  if (!watchdog || watchdog.inputs.length >= 20) return
  if (watchdog.inputs[watchdog.inputs.length - 1] !== kind) watchdog.inputs.push(kind)
}

const noteWatchdogPass = (): void => {
  if (!watchdog || watchdog.startedAt === null) return
  watchdog.passes++
  clearWatchdog()
}

const activeElementSummary = (): Record<string, unknown> | null => {
  const el = document.activeElement
  if (!(el instanceof HTMLElement)) return null
  return {
    tag: el.tagName.toLowerCase(),
    testid: el.getAttribute('data-testid') ?? undefined,
    id: el.id || undefined,
  }
}

const scheduleWatchdogCheck = (): void => {
  if (!watchdog) return
  watchdog.timer = setTimeout(() => {
    if (!watchdog) return
    watchdog.timer = undefined
    const r = activeReader
    const container = scrollContainer()
    if (!r || !container) {
      clearWatchdog()
      return
    }
    if (document.visibilityState !== 'visible') {
      clearWatchdog()
      return
    }
    const moved = Math.abs(container.scrollTop - watchdog.startTop)
    const elapsed = performance.now() - watchdog.armedAt
    if (moved >= 200) {
      const data = {
        moved_px: Math.round(moved),
        elapsed_ms: Math.round(elapsed),
        scroll_events: watchdog.scrollEvents,
        passes: watchdog.passes,
        inputs: [...watchdog.inputs],
        scroll_top: Math.round(container.scrollTop),
        scroll_height: container.scrollHeight,
        client_height: container.clientHeight,
        dialog_open: Boolean(document.querySelector('dialog[open]')),
        active_element: activeElementSummary(),
        visibility: document.visibilityState,
        ...r.diagnosticSnapshot(),
      }
      noteWatchdogFired()
      reportDiagnosticAnomaly('scroll-watchdog', 'scroll_watchdog', data)
      clearWatchdog()
      return
    }
    if (elapsed > 10_000) {
      clearWatchdog()
      return
    }
    scheduleWatchdogCheck()
  }, 1_000)
}

/** Counts unread cards in `ids` already past the read line (explicit-mark recovery). */
export const countUnreadPastReadLine = (ids: readonly EntryId[]): number => {
  const container = scrollContainer()
  if (!container) return 0
  const rect = container.getBoundingClientRect()
  const readLineY = rect.top + rect.height * READ_LINE_FRACTION
  let count = 0
  for (const id of ids) {
    const el = document.getElementById(`entry-${id}`)
    if (!el || el.classList.contains('bg-gray-100')) continue
    if (isPastReadLine(el.getBoundingClientRect(), readLineY)) count++
  }
  return count
}

/**
 * One pass over the cards currently in the reading pane: every card whose top
 * edge is above the read line was scrolled past, so it is marked read.
 *
 * The pass is one animation frame, and one call: the cards it finds travel
 * together as a single mark-read. Coalescing to the frame is what keeps a fast
 * scroll from sending a request per card.
 *
 * Reads live DOM instead of keeping a set of mounted cards: a card blocked by
 * a transient guard (or whose mark-read fails and reverts) must stay eligible
 * for the next pass. Deleting it from a tracker would forget it for the rest
 * of the session.
 */
export const markScrolledPastRead = (r: Reader): void => {
  if (frame != null) return
  frame = requestAnimationFrame(() => {
    frame = null
    noteWatchdogPass()
    // canAutoRead owns the full guard; this is just the cheapest pre-check.
    if (!r.hasUserScrolled()) return
    const container = scrollContainer()
    if (!container) return
    const rect = container.getBoundingClientRect()
    const readLineY = rect.top + rect.height * READ_LINE_FRACTION
    const scrolledPast: EntryId[] = []
    const blocked: Record<string, number> = {}
    let domCards = 0
    for (const card of container.querySelectorAll<HTMLElement>('[data-entry-id]')) {
      domCards++
      if (!isPastReadLine(card.getBoundingClientRect(), readLineY)) continue
      const entryId = card.dataset['entryId'] as EntryId | undefined
      if (!entryId) {
        blocked['missing-id'] = (blocked['missing-id'] ?? 0) + 1
        continue
      }
      const reason = r.autoReadBlockReason(entryId, true)
      if (reason === null) scrolledPast.push(entryId)
      else if (reason !== 'already-read') blocked[reason] = (blocked[reason] ?? 0) + 1
    }
    const blockedCount = Object.values(blocked).reduce((sum, count) => sum + count, 0)
    if (blockedCount > 0) {
      blockedPassStreak++
      if (blockedPassStreak >= 2) {
        const reasonsKey = Object.keys(blocked).sort().join(',')
        reportEventOnce(`auto-read-blocked:${reasonsKey}`, 'reader.auto_read_blocked', {
          reasons: blocked,
          streak: blockedPassStreak,
          dom_cards: domCards,
          scroll_top: Math.round(container.scrollTop),
          ...r.diagnosticSnapshot(),
        })
      }
    } else if (scrolledPast.length > 0) {
      blockedPassStreak = 0
    }
    noteReaderScrollPass(scrolledPast.length, blocked)
    if (scrolledPast.length > 0) r.markRead(scrolledPast)
  })
}

/**
 * The one scroll listener for the reading pane: it records that the reader has
 * scrolled, asks for a pass, and reports when the list's end has been reached.
 * Capture on the document, because a scroll event does not bubble.
 *
 * Returns the cleanup.
 */
export const watchScroll = (r: Reader): (() => void) => {
  activeReader = r
  const onUserInput = (event: Event): void => {
    const container = scrollContainer()
    if (!container) return
    const target = event.target
    if (event.type === 'pointerdown') {
      if (target !== container) return
    } else if (!(target instanceof Node) || !container.contains(target)) {
      return
    }
    noteWatchInput(event.type)
    noteUserScrollInput()
  }

  const onScroll = (event: Event): void => {
    const container = scrollContainer()
    if (!container || event.target !== container) return
    // The other end-of-list sensor, and the one that survives a jump: an
    // IntersectionObserver only reports a *change*, so a programmatic or very
    // fast scroll can skip the sentinel's band entirely and never be seen. This
    // only ever sets the demand — the observer is the one that clears it, since
    // it can tell "not reached yet" from "scrolled past". Checked before the
    // programmatic guard so `j` near the bottom still triggers paging.
    if (container.scrollTop + container.clientHeight >= container.scrollHeight - 200) {
      r.wantNextPage(true)
    }
    if (isProgrammaticScroll(container)) return
    // A scroll landing at scrollTop 0 is our own programmatic reset — or a
    // manual scroll back to the very top / browser shrink clamp — never arm
    // auto-read from it, though still drop any stale cursor.
    if (container.scrollTop === 0) {
      r.onManualJump()
      return
    }
    noteReaderScrollEvent()
    if (watchdog) {
      watchdog.scrollEvents++
      if (watchdog.startedAt === null) {
        watchdog.startedAt = performance.now()
        watchdog.startTop = container.scrollTop
        scheduleWatchdogCheck()
      }
    }
    noteUserScrollInput()
    r.onUserScroll()
    markScrolledPastRead(r)
  }

  document.addEventListener('scroll', onScroll, { capture: true, passive: true })
  document.addEventListener('wheel', onUserInput, { capture: true, passive: true })
  document.addEventListener('touchmove', onUserInput, { capture: true, passive: true })
  document.addEventListener('pointerdown', onUserInput, { capture: true, passive: true })
  return () => {
    if (activeReader === r) activeReader = null
    clearWatchdog()
    document.removeEventListener('scroll', onScroll, { capture: true })
    document.removeEventListener('wheel', onUserInput, { capture: true })
    document.removeEventListener('touchmove', onUserInput, { capture: true })
    document.removeEventListener('pointerdown', onUserInput, { capture: true })
  }
}

/**
 * Scroll sentinel for windowed views: reports whether the end of the list is in
 * view, including on mount, so an under-filled viewport is noticed at once.
 *
 * A level, not an edge. The caller keeps the last report and asks for a page
 * whenever one is possible, so a report that lands while a fetch is in flight —
 * or before the first page has a cursor — is retried instead of lost.
 */
export const observeSentinel = (
  node: HTMLElement,
  onChange: (nearEnd: boolean) => void,
): (() => void) => {
  const sentinel = new IntersectionObserver(
    (batch) => {
      for (const item of batch) {
        // Scrolled past counts as "here". The list pads its bottom by a viewport
        // so the last card can reach the top, which leaves the sentinel above
        // the root at the very bottom — out of view, still at the end.
        const passed = item.rootBounds !== null && item.boundingClientRect.top < item.rootBounds.top
        onChange(item.isIntersecting || passed)
      }
    },
    { root: scrollContainer(), rootMargin: '0px 0px 2000px 0px', threshold: 0 },
  )
  sentinel.observe(node)
  return () => sentinel.disconnect()
}

/**
 * Focus an element the moment it mounts (rename editors).
 *
 * Deferred by a microtask: a ref callback runs while the element is still being
 * inserted, and an element that is not yet in the document cannot take focus.
 */
export const autofocus = (node: HTMLElement): void => {
  queueMicrotask(() => node.focus())
}
