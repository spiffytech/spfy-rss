/**
 * The RPC surface (`src/server/actions.ts`) called the way the transport calls
 * it: inside a request event, with arguments as they arrive from the wire —
 * `unknown`, unvalidated, and anything but trusted.
 *
 * The real server installs the ambient request store; a test installs its own
 * and runs each call inside it, so `requestEvent()`/`currentUser()` resolve the
 * same way they do in production. The DB is in-memory: this never touches
 * `data/reader.sqlite`.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import type { RequestEvent } from '@solidjs/web'
import { createRequestEvent } from '@solidjs/web'

import { collectingCookieJar, type CookieJar } from '../src/server/cookies'
import type { SessionUser } from '../src/server/auth'
import { setAllowedOrigins } from './allow-origin'
import {
  epochMs,
  newCategoryId,
  newEntryId,
  newFeedId,
  newUserId,
  type CategoryId,
  type EntryId,
  type FeedId,
} from '../src/shared/ids'

process.env.READER_DB_PATH = ':memory:'
const {
  login,
  register,
  signupConfig,
  markRead,
  markUnread,
  setStar,
  setPrefs,
  addFeed,
  editFeed,
  renameCategory,
  viewEntries,
  viewRecentReads,
  importOpml,
  unsubscribe,
} = await import('../src/server/actions')
const { appDb, resetAppDb } = await import('../src/server/db-app')
const { getAllFeedPrefs, getUserPrefs } = await import('../src/server/query/mutations')
const { categories, entries, feeds, users } = await import('../src/server/db/schema')

const requestScope = new AsyncLocalStorage<RequestEvent>()
;(globalThis as Record<PropertyKey, unknown>)[Symbol.for('solid.RequestContext')] = requestScope

// ---- harness ---------------------------------------------------------------

type Call<T> = { value: T; setCookies: string[]; locals: RequestEvent['locals'] }

/** Run one action inside a request event. Rejects with the Response `guarded`
 *  throws for an HttpError; anything else is a real bug and surfaces as-is. */
async function rpc<T>(
  init: { user?: SessionUser | null; cookie?: string },
  fn: () => Promise<T>,
): Promise<Call<T>> {
  const { jar, setCookies } = collectingCookieJar(init.cookie ?? null)
  const event = createRequestEvent(new Request('http://localhost/_server'))
  event.locals.cookies = jar
  event.locals.user = init.user ?? null
  const value = await requestScope.run(event, fn)
  return { value, setCookies, locals: event.locals }
}

/** The status a call answers with: 200 for a normal return, the Response's
 *  status for a rejected one, 0 for a thrown non-Response (a bug). */
async function status(p: Promise<unknown>): Promise<number> {
  try {
    await p
    return 200
  } catch (error) {
    return error instanceof Response ? error.status : 0
  }
}

function seedUser(username: string, password: string): SessionUser {
  const app = appDb()
  const id = newUserId(epochMs(Date.now()))
  app.db
    .insert(users)
    .values({
      id,
      username,
      passwordHash: Bun.password.hashSync(password),
      createdAt: epochMs(Date.now()),
    })
    .run()
  return { id, username }
}

function seedFeed(user: SessionUser, feedUrl: string): FeedId {
  const app = appDb()
  const id = newFeedId(epochMs(Date.now()))
  app.db
    .insert(feeds)
    .values({
      id,
      userId: user.id,
      categoryId: null,
      title: 'Blog',
      feedUrl,
      createdAt: epochMs(Date.now()),
    })
    .run()
  return id
}

function seedEntry(
  user: SessionUser,
  feedId: FeedId,
  hash: string,
  publishedAt = Date.now(),
): EntryId {
  const app = appDb()
  const id = newEntryId(epochMs(publishedAt))
  app.db
    .insert(entries)
    .values({
      id,
      userId: user.id,
      feedId,
      hash,
      title: 'One',
      content: '',
      publishedAt: epochMs(publishedAt),
      createdAt: epochMs(publishedAt),
      changedAt: epochMs(publishedAt),
      starred: false,
      readingTime: 0,
      tags: [],
    })
    .run()
  return id
}

beforeAll(() => {
  // Own in-memory DB regardless of which test file loaded first.
  resetAppDb()
  process.env.SIGNUP_FIRST_ONLY = '0'
})
afterAll(() => {
  delete process.env.SIGNUP_FIRST_ONLY
})

// ---- session ----

describe('session actions', () => {
  test('login signs the account in and sets the session cookie', async () => {
    const user = seedUser('signin', 'hunter2')
    const out = await rpc({}, () => login('signin', 'hunter2'))
    expect(out.value).toEqual({ authenticated: true, username: 'signin' })
    expect(out.locals.user).toEqual(user)
    expect(out.setCookies.some((c) => c.startsWith('reader_session='))).toBe(true)
  })

  test('a wrong password is a 401, and it costs the limiter an attempt', async () => {
    seedUser('victim', 'hunter2')
    expect(await status(rpc({}, () => login('victim', 'wrong')))).toBe(401)
  })

  test('empty credentials are invalid input, not a lookup', async () => {
    expect(await status(rpc({}, () => login('', 'x')))).toBe(400)
    expect(await status(rpc({}, () => login('nobody', '')))).toBe(400)
  })

  test('repeated failures lock the account pair out with a 429', async () => {
    const app = appDb()
    const id = newUserId(epochMs(Date.now()))
    app.db
      .insert(users)
      .values({
        id,
        username: 'locked',
        passwordHash: Bun.password.hashSync('hunter2'),
        createdAt: epochMs(Date.now()),
      })
      .run()
    // The limiter's tightest key is (username, ip) at 10 failures per window.
    for (let i = 0; i < 10; i++)
      expect(await status(rpc({}, () => login('locked', 'wrong')))).toBe(401)
    expect(await status(rpc({}, () => login('locked', 'wrong')))).toBe(429)
    // The real password is refused too while the lock holds: guessing stopped.
    expect(await status(rpc({}, () => login('locked', 'hunter2')))).toBe(429)
  })

  test('a successful login clears the failed-attempt count', async () => {
    const user = seedUser('resets', 'hunter2')
    for (let i = 0; i < 9; i++)
      expect(await status(rpc({}, () => login('resets', 'wrong')))).toBe(401)
    expect(await status(rpc({}, () => login('resets', 'hunter2')))).toBe(200)
    // The count is gone with it: the same guessing rate starts over.
    for (let i = 0; i < 10; i++)
      expect(await status(rpc({}, () => login('resets', 'wrong')))).toBe(401)
    expect(await status(rpc({}, () => login('resets', 'wrong')))).toBe(429)
  })

  test('register creates the account lowercase and signs it in', async () => {
    const out = await rpc({}, () => register('FreshName', 'password1'))
    expect(out.value).toEqual({ authenticated: true, username: 'freshname' })
    expect(out.locals.user?.username).toBe('freshname')
    expect(out.setCookies.some((c) => c.startsWith('reader_session='))).toBe(true)
  })

  test('a taken name is a 409, and so is its case variant', async () => {
    seedUser('taken', 'password1')
    expect(await status(rpc({}, () => register('taken', 'password1')))).toBe(409)
    expect(await status(rpc({}, () => register('TAKEN', 'password1')))).toBe(409)
  })

  test('signupConfig reports whether the door is open', async () => {
    const out = await rpc({}, () => signupConfig())
    expect(out.value).toEqual({ enabled: true })
  })

  test('two signups racing on one name cannot both land', async () => {
    // Both pass the name check before either has hashed: only the unique index
    // can catch the loser, and it must answer 409, not a 500.
    const first = rpc({}, () => register('racer', 'password1'))
    const second = rpc({}, () => register('racer', 'password1'))
    expect([await status(first), await status(second)].sort()).toEqual([200, 409])
    expect(
      appDb()
        .db.select()
        .from(users)
        .all()
        .filter((u) => u.username === 'racer'),
    ).toHaveLength(1)
  })

  test('closed signups answer 403 before anything is validated', async () => {
    process.env.SIGNUP_FIRST_ONLY = '1'
    try {
      // Invalid input all the same: the door is checked before the arguments.
      expect(await status(rpc({}, () => register('!', 'x')))).toBe(403)
    } finally {
      process.env.SIGNUP_FIRST_ONLY = '0'
    }
  })

  test('signups that close mid-hash are refused in the write transaction', async () => {
    process.env.SIGNUP_FIRST_ONLY = '0'
    const pending = rpc({}, () => register('inflight', 'password1'))
    // The outer check passed and the password is hashing; the door closes
    // before the insert, so the re-check inside the transaction is what stops it.
    process.env.SIGNUP_FIRST_ONLY = '1'
    try {
      expect(await status(pending)).toBe(403)
    } finally {
      process.env.SIGNUP_FIRST_ONLY = '0'
    }
  })

  test('register validates its inputs like the wire contract says', async () => {
    // username: non-empty, ≤ 64, starts alphanumeric, then letters/digits/._-
    expect(await status(rpc({}, () => register('', 'password1')))).toBe(400)
    expect(await status(rpc({}, () => register('a'.repeat(65), 'password1')))).toBe(400)
    expect(await status(rpc({}, () => register('.leading', 'password1')))).toBe(400)
    expect(await status(rpc({}, () => register('-leading', 'password1')))).toBe(400)
    expect(await status(rpc({}, () => register('has space', 'password1')))).toBe(400)
    expect(await status(rpc({}, () => register('a'.repeat(64), 'password1')))).toBe(200)
    // A name is trimmed before the rules see it: the padding is not part of it.
    expect(await status(rpc({}, () => register('  lead  ', 'password1')))).toBe(200)
    expect(
      appDb()
        .db.select()
        .from(users)
        .all()
        .some((u) => u.username === 'lead'),
    ).toBe(true)
    // password: ≥ 8, ≤ 256
    expect(await status(rpc({}, () => register('shortpw', '1234567')))).toBe(400)
    expect(await status(rpc({}, () => register('longpw', 'x'.repeat(257))))).toBe(400)
    expect(await status(rpc({}, () => register('okpw', 'x'.repeat(256))))).toBe(200)
  })
})

// ---- authed gate ----

describe('the authed gate', () => {
  test('an anonymous call is a 401 before any argument is looked at', async () => {
    expect(await status(rpc({}, () => markRead(['x'])))).toBe(401)
    expect(await status(rpc({}, () => viewEntries({}, null)))).toBe(401)
    expect(await status(rpc({}, () => viewRecentReads({})))).toBe(401)
    expect(await status(rpc({}, () => setStar('', true)))).toBe(401)
  })
})

// ---- mutations ----

describe('entry mutations', () => {
  test('markRead writes exactly the ids it was given', async () => {
    const user = seedUser('marker', 'password1')
    const feedId = seedFeed(user, 'https://a.example/feed')
    const first = seedEntry(user, feedId, 'h1')
    const second = seedEntry(user, feedId, 'h2')

    const out = await rpc({ user }, () => markRead([first, second]))
    expect(out.value.map((row) => row.id).sort()).toEqual([first, second].sort())
    expect(out.value.map((row) => row.status)).toEqual(['read', 'read'])
    const state = () =>
      appDb()
        .db.select()
        .from(entries)
        .all()
        .map((e) => [e.hash, e.readAt === null ? 'unread' : 'read'])
        .sort()
    expect(state()).toEqual([
      ['h1', 'read'],
      ['h2', 'read'],
    ])

    const undone = await rpc({ user }, () => markUnread([first]))
    expect(undone.value.map((row) => row.id)).toEqual([first])
    expect(undone.value.map((row) => row.status)).toEqual(['unread'])
    expect(state()).toEqual([
      ['h1', 'unread'],
      ['h2', 'read'],
    ])
  })

  test('markRead takes 1 to 500 ids and nothing else', async () => {
    const user = seedUser('boundaries', 'password1')
    expect(await status(rpc({ user }, () => markRead([])))).toBe(400)
    expect(await status(rpc({ user }, () => markRead(['x'.repeat(300)])))).toBe(200)
    expect(
      await status(rpc({ user }, () => markRead(Array.from({ length: 501 }, (_, i) => `e${i}`)))),
    ).toBe(400)
    expect(
      await status(rpc({ user }, () => markRead(Array.from({ length: 500 }, (_, i) => `e${i}`)))),
    ).toBe(200)
  })

  test('setStar reports the row it changed', async () => {
    const user = seedUser('starrer', 'password1')
    const feedId = seedFeed(user, 'https://b.example/feed')
    const id = seedEntry(user, feedId, 'h1')

    const out = await rpc({ user }, () => setStar(id, true))
    expect(out.value.map((row) => row.id)).toEqual([id])
    expect(
      appDb()
        .db.select()
        .from(entries)
        .all()
        .find((e) => e.id === id)!.starred,
    ).toBe(true)
    expect(await status(rpc({ user }, () => setStar('', true)))).toBe(400)
    expect(await status(rpc({ user }, () => setStar(id, 'yes')))).toBe(400)
  })

  test('setPrefs accepts only known keys', async () => {
    const user = seedUser('prefser', 'password1')
    const feedId = seedFeed(user, 'https://c.example/feed')

    expect(await status(rpc({ user }, () => setPrefs(null, { hideEmptyFeeds: true })))).toBe(200)
    expect((await rpc({ user }, () => setPrefs(feedId, { viewMode: 'list' }))).value).toEqual({
      ok: true,
    })
    expect(getUserPrefs(appDb().db, user.id).hideEmptyFeeds).toBe(true)
    expect(getAllFeedPrefs(appDb().db, user.id)[feedId]!.viewMode).toBe('list')
    // The wire sends anything; the schema is the contract, not the type here.
    expect(await status(rpc({ user }, () => setPrefs(null, { nope: 1 } as never)))).toBe(400)
    expect(await status(rpc({ user }, () => setPrefs(feedId, { viewMode: 'grid' } as never)))).toBe(
      400,
    )
    expect(await status(rpc({ user }, () => setPrefs(feedId, { sort: 'sideways' } as never)))).toBe(
      400,
    )
    // …and the two names each enum really has are both accepted.
    expect(await status(rpc({ user }, () => setPrefs(feedId, { viewMode: 'expanded' })))).toBe(200)
    expect(await status(rpc({ user }, () => setPrefs(feedId, { sort: 'oldest' })))).toBe(200)
    expect(await status(rpc({ user }, () => setPrefs(feedId, { sort: 'newest' })))).toBe(200)
    // A foreign feed is a 404, not a write.
    const stranger = seedUser('stranger', 'password1')
    expect(await status(rpc({ user }, () => setPrefs(feedId, { favorite: true })))).toBe(200)
    expect(await status(rpc({ user: stranger }, () => setPrefs(feedId, { favorite: true })))).toBe(
      404,
    )
  })
})

describe('feed mutations', () => {
  test('editFeed applies the patch it validated', async () => {
    const user = seedUser('editor', 'password1')
    const feedId = seedFeed(user, 'https://d.example/feed')

    // The URL is the one it already has, so this is a rename, not a resubscribe
    // (a changed URL must fetch and parse before anything is written).
    const out = await rpc({ user }, () =>
      editFeed({ feedId, title: 'Renamed', feedUrl: 'https://d.example/feed' }),
    )
    expect(out.value).toMatchObject({ ok: true })
    const row = appDb()
      .db.select()
      .from(feeds)
      .all()
      .find((f) => f.id === feedId)!
    expect(row.title).toBe('Renamed')
  })

  test('editFeed puts a feed in a new folder on request', async () => {
    const user = seedUser('folderer', 'password1')
    const feedId = seedFeed(user, 'https://e.example/feed')
    expect(await status(rpc({ user }, () => editFeed({ feedId, newCategoryTitle: 'Tech' })))).toBe(
      200,
    )
    const row = appDb()
      .db.select()
      .from(categories)
      .all()
      .find((c) => c.title === 'Tech' && c.userId === user.id)!
    expect(row.userId).toBe(user.id)
  })

  test('editFeed validates ids, titles and urls at the wire contract', async () => {
    const user = seedUser('validated', 'password1')
    const feedId = seedFeed(user, 'https://f.example/feed')

    // feedId: 1..64 — an unknown one passes the wire and fails as a result
    expect(await status(rpc({ user }, () => editFeed({ feedId: '', title: 'x' })))).toBe(400)
    expect(
      await status(rpc({ user }, () => editFeed({ feedId: 'a'.repeat(65), title: 'x' }))),
    ).toBe(400)
    const unknown = await rpc({ user }, () => editFeed({ feedId: 'a'.repeat(64), title: 'x' }))
    expect(unknown.value).toMatchObject({ ok: false })
    // title: 1..500 after trim
    expect(await status(rpc({ user }, () => editFeed({ feedId, title: '' })))).toBe(400)
    expect(await status(rpc({ user }, () => editFeed({ feedId, title: '   ' })))).toBe(400)
    expect(await status(rpc({ user }, () => editFeed({ feedId, title: 'a'.repeat(501) })))).toBe(
      400,
    )
    expect(await status(rpc({ user }, () => editFeed({ feedId, title: 'a'.repeat(500) })))).toBe(
      200,
    )
    // feedUrl: 1..2048
    expect(await status(rpc({ user }, () => editFeed({ feedId, feedUrl: '' })))).toBe(400)
    expect(await status(rpc({ user }, () => editFeed({ feedId, feedUrl: '   ' })))).toBe(400)
    expect(
      await status(
        rpc({ user }, () => editFeed({ feedId, feedUrl: `https://x/${'a'.repeat(2049)}` })),
      ),
    ).toBe(400)
    // newCategoryTitle: 1..500 after trim
    expect(await status(rpc({ user }, () => editFeed({ feedId, newCategoryTitle: '  ' })))).toBe(
      400,
    )
    expect(
      await status(rpc({ user }, () => editFeed({ feedId, newCategoryTitle: 'a'.repeat(501) }))),
    ).toBe(400)
    // categoryId: at most 64 — 64 gets past the wire and fails as a lookup
    expect(
      await status(rpc({ user }, () => editFeed({ feedId, categoryId: 'a'.repeat(65) }))),
    ).toBe(400)
    const far = await rpc({ user }, () => editFeed({ feedId, categoryId: 'a'.repeat(64) }))
    expect(far.value).toMatchObject({ ok: false })
  })

  test('addFeed subscribes a feed the transport can reach', async () => {
    const user = seedUser('subscriber', 'password1')
    const rss = `<?xml version="1.0" encoding="utf-8"?>
      <rss version="2.0"><channel><title>Blog</title><link>https://l.example/</link>
        <item><title>One</title><link>https://l.example/1</link><guid>g1</guid></item>
      </channel></rss>`
    const server = Bun.serve({
      port: 0,
      fetch: () => new Response(rss, { headers: { 'content-type': 'application/rss+xml' } }),
    })
    const restoreOrigins = setAllowedOrigins(`http://127.0.0.1:${server.port}`)
    try {
      const url = `http://127.0.0.1:${server.port}/feed`
      const out = await rpc({ user }, () => addFeed({ url, title: 'Comic' }))
      expect(out.value).toMatchObject({ ok: true })
      // The 400s are the wire contract, decided before any fetch happens.
      expect(await status(rpc({ user }, () => addFeed({})))).toBe(400)
      expect(await status(rpc({ user }, () => addFeed({ url: '   ' })))).toBe(400)
      expect(await status(rpc({ user }, () => addFeed({ url, title: 'x'.repeat(501) })))).toBe(400)
      // …but 500 characters after trimming is a valid title.
      expect(
        await status(rpc({ user }, () => addFeed({ url, title: `  ${'x'.repeat(500)}` }))),
      ).toBe(200)
    } finally {
      restoreOrigins()
      server.stop(true)
    }
  })

  test("renameCategory changes only this user's folder", async () => {
    const user = seedUser('renamer', 'password1')
    const app = appDb()
    const categoryId = newCategoryId(epochMs(Date.now()))
    app.db
      .insert(categories)
      .values({ id: categoryId, userId: user.id, title: 'Old', createdAt: epochMs(Date.now()) })
      .run()

    expect(await status(rpc({ user }, () => renameCategory(categoryId, 'a'.repeat(501))))).toBe(400)
    expect(await status(rpc({ user }, () => renameCategory(categoryId, '  ')))).toBe(400)
    const out = await rpc({ user }, () => renameCategory(categoryId, 'New'))
    expect(out.value).toEqual({ ok: true })
    expect(
      appDb()
        .db.select()
        .from(categories)
        .all()
        .find((c) => c.id === categoryId)!.title,
    ).toBe('New')
    // A folder this user does not own is a 404.
    const stranger = seedUser('stranger2', 'password1')
    expect(await status(rpc({ user: stranger }, () => renameCategory(categoryId, 'Mine')))).toBe(
      404,
    )
  })

  test('unsubscribe removes a feed this user owns', async () => {
    const user = seedUser('leaver', 'password1')
    const feedId = seedFeed(user, 'https://g.example/feed')
    const out = await rpc({ user }, () => unsubscribe(feedId))
    expect(out.value).toEqual({ ok: true })
    expect(
      appDb()
        .db.select()
        .from(feeds)
        .all()
        .find((f) => f.id === feedId),
    ).toBeUndefined()
  })

  test('importOpml takes OPML text and nothing else', async () => {
    const user = seedUser('importer', 'password1')
    const opml = `<?xml version="1.0"?>
      <opml version="2.0"><body>
        <outline text="One" xmlUrl="https://h.example/feed" />
        <outline text="Folder"><outline text="Two" xmlUrl="https://i.example/feed" /></outline>
      </body></opml>`
    const out = await rpc({ user }, () => importOpml(opml))
    expect(out.value).toMatchObject({ ok: true, imported: 2 })

    expect(await status(rpc({ user }, () => importOpml('')))).toBe(400)
    expect(await status(rpc({ user }, () => importOpml('x'.repeat(5_000_001))))).toBe(400)
    // A malformed document is a result, not a crash.
    const bad = await rpc({ user }, () => importOpml('<not-opml'))
    expect(bad.value).toMatchObject({ ok: false })
  })
})

// ---- reads ----

describe('reads', () => {
  test('viewEntries takes a cursor or none at all', async () => {
    const user = seedUser('reader', 'password1')
    const feedId = seedFeed(user, 'https://j.example/feed')
    seedEntry(user, feedId, 'h1')

    const first = await rpc({ user }, () => viewEntries({}, null, 10))
    expect(Array.isArray(first.value.entries)).toBe(true)
    expect(first.value.filter).toBeTruthy()

    const page = await rpc({ user }, () =>
      viewEntries({}, { publishedAt: Date.now(), id: 'x' }, 10),
    )
    expect(Array.isArray(page.value.entries)).toBe(true)
    // A cursor from before the read/unread bucket was dropped still parses; the
    // field is ignored, so it cannot move the page.
    const legacyCursor = { publishedAt: Date.now(), id: 'x', bucket: 1 } as unknown as Parameters<
      typeof viewEntries
    >[1]
    const legacy = await rpc({ user }, () => viewEntries({}, legacyCursor, 10))
    expect(Array.isArray(legacy.value.entries)).toBe(true)

    expect(await status(rpc({ user }, () => viewEntries({}, { publishedAt: 1 }, 10)))).toBe(400)
  })

  test('viewEntries honours the filter and the limit', async () => {
    const user = seedUser('window', 'password1')
    const feedA = seedFeed(user, 'https://k.example/a')
    const feedB = seedFeed(user, 'https://k.example/b')
    const base = Date.now()
    for (let i = 0; i < 3; i++) seedEntry(user, feedA, `a${i}`, base + i)
    for (let i = 0; i < 3; i++) seedEntry(user, feedB, `b${i}`, base + 10 + i)

    const all = await rpc({ user }, () => viewEntries({}, null, 50))
    expect(all.value.entries).toHaveLength(6)
    const scoped = await rpc({ user }, () => viewEntries({ feedId: feedA }, null, 50))
    expect(scoped.value.entries).toHaveLength(3)

    const window = await rpc({ user }, () => viewEntries({}, null, 2))
    expect(window.value.entries).toHaveLength(2)
    const rest = await rpc({ user }, () => viewEntries({}, window.value.nextCursor, 50))
    expect(rest.value.entries).toHaveLength(4)

    // The cursor is a keyset continuation: nothing sits after the last row.
    const tail = all.value.entries.at(-1)!
    const afterTail = await rpc({ user }, () =>
      viewEntries({}, { publishedAt: tail.publishedAt, id: tail.id }, 50),
    )
    expect(afterTail.value.entries).toHaveLength(0)
  })
})
