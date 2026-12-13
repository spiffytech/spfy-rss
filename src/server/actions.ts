'use server'

/**
 * Every read and every mutation the reader performs, as typed RPC.
 *
 * Two rules hold for this file:
 *  - nothing is exported without `authed()` except the session functions
 *    (login, logout, register) and the signup-config probe, because `/_server`
 *    is a public endpoint;
 *  - arguments are validated with zod, because a typed signature says nothing
 *    about what the wire actually carried.
 */
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'

import {
  authed,
  cookieJar,
  guarded,
  HttpError,
  parse,
  requestEvent,
  SESSION_COOKIE,
  sessionCookieOptions,
  signSession,
  signupOpen,
  verifyLogin,
} from '../server/auth'
import { appDb } from '../server/db-app'
import { categories, users } from '../server/db/schema'
import { clientIp } from '../server/client-ip'
import { loginLimiter } from '../server/login-limiter'
import {
  getAllFeedPrefs,
  getUserPrefs,
  markEntries,
  setFeedPrefs,
  setStarred as setStarredInDb,
  setUserPrefs,
  unsubscribeFeed,
} from '../server/query/mutations'
import { ownedFeed } from '../server/query/feed-admin'
import {
  writtenRows as writtenRowsFromDb,
  panel as panelFromDb,
  queryRecentReads,
  queryView,
  VIEW_PAGE_SIZE,
} from '../server/query/views'
import { epochMs, newUserId, type CategoryId, type EntryId, type FeedId } from '../shared/ids'
import { zodEntriesFilter, type EntriesFilter } from '../shared/filter'
import {
  DEFAULT_HIDE_EMPTY_FEEDS,
  resolveViewFilter,
  type FeedPrefs,
  type UserPrefs,
} from '../shared/prefs'
import { editFeed as editFeedInDb, subscribe as subscribeFeed } from '../server/fetch/subscribe'
import { importOpml as importOpmlFile } from '../server/opml'
import { cancelSubscription } from '../server/websub'

const db = () => appDb().db

// ---- Session (the only unauthenticated exports) ----

export const login = guarded(async (username: string, password: string) => {
  const parsed = parse(z.object({ username: z.string().min(1), password: z.string().min(1) }), {
    username,
    password,
  })
  const ip = clientIp(requestEvent().request)
  const retryAfterMs = loginLimiter.retryAfterMs(parsed.username, ip)
  if (retryAfterMs > 0) throw new HttpError(429, 'too many sign-in attempts')
  const user = verifyLogin(appDb(), parsed.username, parsed.password)
  if (!user) {
    loginLimiter.failed(parsed.username, ip)
    throw new HttpError(401, 'invalid credentials')
  }
  loginLimiter.passed(parsed.username, ip)
  const event = requestEvent()
  cookieJar().set(SESSION_COOKIE, signSession(user), sessionCookieOptions())
  event.locals.user = user
  return { authenticated: true as const, username: user.username }
})

export const logout = guarded(async () => {
  cookieJar().delete(SESSION_COOKIE)
  requestEvent().locals.user = null
  return { authenticated: false as const }
})

/** What the login page needs to decide whether to show the signup link. */
export const signupConfig = guarded(async () => ({ enabled: signupOpen(appDb()) }))

const signupSchema = z.object({
  username: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/, 'letters, digits, dot, dash and underscore only'),
  password: z.string().min(8).max(256),
})

/**
 * Create an account and sign it in.
 *
 * Usernames are stored lowercase, matching `verifyLogin`'s lookup; a taken name
 * is a 409 rather than a silent login. Imported Miniflux users carry an empty
 * password hash, so they cannot be logged into (or duplicated into) this way
 * until `set-password` gives them one — the unique constraint still reserves
 * the name.
 */
export const register = guarded(async (username: unknown, password: unknown) => {
  const app = appDb()
  if (!signupOpen(app)) throw new HttpError(403, 'signups are closed')
  const parsed = parse(signupSchema, { username, password })
  const name = parsed.username.toLowerCase()
  const handle = app.db
  if (handle.select({ id: users.id }).from(users).where(eq(users.username, name)).get()) {
    throw new HttpError(409, 'username taken')
  }
  const id = newUserId(epochMs(Date.now()))
  const passwordHash = await Bun.password.hash(parsed.password, { algorithm: 'argon2id' })
  try {
    app.sqlite.transaction(() => {
      // Re-checked inside the write transaction: two signups racing on an empty
      // instance must not both land, and SQLite serializes the write.
      if (!signupOpen(app)) throw new HttpError(403, 'signups are closed')
      handle
        .insert(users)
        .values({ id, username: name, passwordHash, createdAt: epochMs(Date.now()) })
        .run()
    })()
  } catch (error) {
    if (error instanceof HttpError) throw error
    // Two signups racing on one name: the unique index is the authority.
    if (String(error).includes('UNIQUE')) throw new HttpError(409, 'username taken')
    throw error
  }
  const user = { id, username: name }
  const event = requestEvent()
  cookieJar().set(SESSION_COOKIE, signSession(user), sessionCookieOptions())
  event.locals.user = user
  return { authenticated: true as const, username: name }
})

// ---- Reads ----

const cursorSchema = z
  .object({
    publishedAt: z.number(),
    id: z.string(),
    // The term count of a relaxed search's last row: present only on cursors
    // that continue one. A number, so a counted ordering cannot be forged by
    // a fractional value.
    matched: z.number().int().positive().optional(),
  })
  .nullish()
  .transform((cursor) =>
    cursor
      ? {
          publishedAt: epochMs(cursor.publishedAt),
          id: cursor.id as EntryId,
          ...(cursor.matched === undefined ? {} : { matched: cursor.matched }),
        }
      : null,
  )

/**
 * One round trip for the reading view's first paint: entries, sidebar, and the
 * per-feed prefs the controls need. The filter comes back resolved (this feed's
 * saved sort/read-items folded in), so the rows on screen and the controls that
 * claim to have produced them agree.
 */
/**
 * The three reads the reader makes. Separate on purpose: each has its own
 * lifecycle in the page (entries append, the panel is refreshed after writes,
 * prefs change on toggle), so none of them can invalidate another.
 */
export const viewEntries = authed(
  async ({ user }, filter: EntriesFilter, cursor: unknown, limit?: number) => {
    const handle = db()
    const feedPrefs = getAllFeedPrefs(handle, user.id)
    const resolved = resolveViewFilter(parse(zodEntriesFilter, filter ?? {}), feedPrefs)
    const at = parse(cursorSchema, cursor ?? null)
    return {
      ...queryView(handle, {
        userId: user.id,
        filter: resolved,
        cursor: at,
        limit: limit ?? undefined,
      }),
      filter: resolved,
    }
  },
)

/**
 * The "Recently read" mode's fixed window: the most recently read entries for
 * the view, newest read first. No cursor on purpose — this is a recent
 * snapshot, not a read archive.
 */
export const viewRecentReads = authed(async ({ user }, filter: EntriesFilter) => {
  const parsed = parse(zodEntriesFilter, filter ?? {})
  return {
    entries: queryRecentReads(db(), {
      userId: user.id,
      filter: parsed,
      limit: VIEW_PAGE_SIZE,
    }),
  }
})

export const viewPanel = authed(async ({ user }, currentFeed: FeedId | null) => {
  const handle = db()
  // One read of each prefs table, carrying what the sidebar and the reading
  // controls need. This used to be a second call (`viewPrefs`) that re-read both
  // tables the entries read and this one had already loaded.
  const userPrefs = getUserPrefs(handle, user.id)
  return {
    ...panelFromDb(handle, {
      userId: user.id,
      hideEmptyFeeds: userPrefs.hideEmptyFeeds ?? DEFAULT_HIDE_EMPTY_FEEDS,
      currentFeed: currentFeed ?? null,
    }),
    userPrefs,
    feedPrefs: getAllFeedPrefs(handle, user.id),
  }
})

// ---- Mutations ----

const entryIds = z.array(z.string()).min(1).max(500)

/** Mark exactly these rows read. Answers with what it wrote, for the client to
 *  apply in place — a mark-read must not re-read the window it is showing. */
export const markRead = authed(async ({ user }, ids: unknown) => {
  const parsed = parse(z.object({ ids: entryIds }), { ids })
  const handle = db()
  markEntries(handle, {
    userId: user.id,
    entryIds: parsed.ids as EntryId[],
    status: 'read',
    at: epochMs(Date.now()),
  })
  return writtenRowsFromDb(handle, { userId: user.id, ids: parsed.ids as EntryId[] })
})

/** The other direction, as its own intent: the wire carries no status flag. */
export const markUnread = authed(async ({ user }, ids: unknown) => {
  const parsed = parse(z.object({ ids: entryIds }), { ids })
  const handle = db()
  markEntries(handle, {
    userId: user.id,
    entryIds: parsed.ids as EntryId[],
    status: 'unread',
    at: epochMs(Date.now()),
  })
  return writtenRowsFromDb(handle, { userId: user.id, ids: parsed.ids as EntryId[] })
})

export const setStar = authed(async ({ user }, id: unknown, starred: unknown) => {
  const parsed = parse(z.object({ id: z.string().min(1), starred: z.boolean() }), { id, starred })
  const handle = db()
  setStarredInDb(handle, {
    userId: user.id,
    entryIds: [parsed.id as EntryId],
    starred: parsed.starred,
  })
  return writtenRowsFromDb(handle, { userId: user.id, ids: [parsed.id as EntryId] })
})
const feedPatchSchema = z
  .object({
    viewMode: z.enum(['expanded', 'list']).optional(),
    sort: z.enum(['oldest', 'newest']).optional(),
    hideReadItems: z.boolean().optional(),
    favorite: z.boolean().optional(),
  })
  .strict()

const userPatchSchema = z
  .object({
    hideEmptyFeeds: z.boolean().optional(),
    disabledAutoReadFeeds: z.array(z.string()).optional(),
  })
  .strict()

/** Per-feed view prefs (feedId given) or per-account prefs (omitted). */
export const setPrefs = authed(
  async ({ user }, feedId: FeedId | null, patch: Partial<FeedPrefs> | Partial<UserPrefs>) => {
    const handle = db()
    if (feedId) {
      // "Which feeds may this account act on" is one rule everywhere, so a
      // foreign feed id is a 404 here just as it is in editFeed.
      if (!ownedFeed(appDb(), user.id, feedId)) throw new HttpError(404, 'feed not found')
      setFeedPrefs(handle, user.id, feedId, parse(feedPatchSchema, patch))
    } else {
      const prefs = parse(userPatchSchema, patch)
      setUserPrefs(handle, user.id, {
        hideEmptyFeeds: prefs.hideEmptyFeeds,
        disabledAutoReadFeeds: prefs.disabledAutoReadFeeds?.map((id) => id as FeedId),
      })
    }
    return { ok: true as const }
  },
)

const titleSchema = z.string().trim().min(1).max(500)

const folderFields = {
  categoryId: z.string().max(64).nullable().optional(),
  newCategoryTitle: z.string().trim().min(1).max(500).optional(),
}

const addFeedSchema = z
  .object({
    url: z.string().trim().min(1).max(2048),
    title: z.string().trim().max(500).optional(),
    ...folderFields,
  })
  .strict()

export const addFeed = authed(async ({ user }, input: unknown) => {
  const parsed = parse(addFeedSchema, input)
  return subscribeFeed(appDb(), {
    userId: user.id,
    url: parsed.url,
    title: parsed.title,
    categoryId: parsed.categoryId,
    newCategoryTitle: parsed.newCategoryTitle,
  })
})

const editFeedSchema = z
  .object({
    feedId: z.string().min(1).max(64),
    title: z.string().trim().min(1).max(500).optional(),
    feedUrl: z.string().trim().min(1).max(2048).optional(),
    ...folderFields,
  })
  .strict()

export const editFeed = authed(async ({ user }, input: unknown) => {
  const parsed = parse(editFeedSchema, input)
  return editFeedInDb(appDb(), {
    userId: user.id,
    feedId: parsed.feedId as FeedId,
    title: parsed.title,
    feedUrl: parsed.feedUrl,
    categoryId: parsed.categoryId,
    newCategoryTitle: parsed.newCategoryTitle,
  })
})

export const renameCategory = authed(async ({ user }, categoryId: CategoryId, title: string) => {
  const changed = db()
    .update(categories)
    .set({ title: parse(titleSchema, title) })
    .where(and(eq(categories.id, categoryId), eq(categories.userId, user.id)))
    .returning({ id: categories.id })
    .all()
  if (changed.length === 0) throw new HttpError(404, 'category not found')
  return { ok: true as const }
})

export const importOpml = authed(async ({ user }, text: unknown) => {
  const body = parse(z.string().min(1).max(5_000_000), text)
  return importOpmlFile(appDb(), { userId: user.id, text: body })
})

export const unsubscribe = authed(async ({ user }, feedId: FeedId) => {
  const app = appDb()
  // Read the row before it goes: the hub is told, and its confirmation is what
  // stops the pings (a lapsed lease does the same job if it never answers).
  const feed = ownedFeed(app, user.id, feedId)
  if (!feed || !unsubscribeFeed(app, { userId: user.id, feedId })) {
    throw new HttpError(404, 'feed not found')
  }
  void cancelSubscription(feed)
  return { ok: true as const }
})
