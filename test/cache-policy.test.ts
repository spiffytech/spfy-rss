import { beforeAll, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { SessionUser } from '../src/server/auth'
import {
  epochMs,
  newCategoryId,
  newFeedId,
  newIconId,
  newUserId,
  type UserId,
} from '../src/shared/ids'

const dbPath = join(mkdtempSync(join(tmpdir(), 'cache-policy-')), 'reader.sqlite')
process.env.READER_DB_PATH = dbPath
process.env.SESSION_SECRET = 'cache-policy'

const { default: middleware } = await import('../src/middleware')
const { handleApiRoute } = await import('../src/api-routes')
const { MAX_FEED_BYTES } = await import('../src/server/fetch/transport')
const { BUILD_ID } = await import('../src/shared/build')
const { signSession, SESSION_TOUCH_MS } = await import('../src/server/auth')
const { openDatabase } = await import('../src/server/db')
const { resetAppDb } = await import('../src/server/db-app')

const NOW = 1_760_000_000_000
let user: SessionUser
let cookie = ''

beforeAll(() => {
  // Own database regardless of which test file loaded first.
  resetAppDb()
  const handle = openDatabase(dbPath)
  const userId = newUserId(epochMs(NOW))
  user = { id: userId, username: 'spiffy' }
  cookie = `reader_session=${signSession(user)}`

  handle.sqlite.run(
    'INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)',
    [userId, 'spiffy', 'h', NOW],
  )
  const categoryId = newCategoryId(epochMs(NOW))
  handle.sqlite.run('INSERT INTO categories (id, user_id, title, created_at) VALUES (?, ?, ?, ?)', [
    categoryId,
    userId,
    'Tech',
    NOW,
  ])
  const feedId = newFeedId(epochMs(NOW))
  handle.sqlite.run(
    `INSERT INTO feeds (id, user_id, category_id, title, feed_url, websub_token, websub_secret, websub_hub, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      feedId,
      userId,
      categoryId,
      'Blog',
      'https://example.com/feed',
      'websub-token',
      'websub-secret',
      'https://hub.example/',
      NOW,
    ],
  )
  const iconId = newIconId(epochMs(NOW))
  handle.sqlite.run('INSERT INTO icons (id, mime_type, data) VALUES (?, ?, ?)', [
    iconId,
    'image/png',
    new Uint8Array([1, 2, 3]),
  ])
  handle.sqlite.run('INSERT INTO feed_icons (feed_id, icon_id) VALUES (?, ?)', [feedId, iconId])
  handle.sqlite.close()
})

/** Run the real middleware with a fake handler body. */
const runMiddleware = async (path: string, opts: { cookie?: string; accept?: string } = {}) => {
  const headers: Record<string, string> = {}
  if (opts.cookie) headers['cookie'] = opts.cookie
  if (opts.accept) headers['accept'] = opts.accept
  const event = {
    request: new Request(`http://reader.test${path}`, { headers }),
    locals: {},
  } as unknown as Parameters<typeof middleware>[0]
  return (await middleware(
    event,
    async () =>
      new Response('<!doctype html><html><body>page</body></html>', {
        headers: { 'content-type': 'text/html' },
      }),
  )) as Response
}

const api = (path: string, signedIn = true) =>
  handleApiRoute(new Request(`http://reader.test${path}`), { user: signedIn ? user : null })

test('documents are private and always revalidated', async () => {
  const login = await runMiddleware('/login')
  expect(login.status).toBe(200)
  expect(login.headers.get('cache-control')).toBe('private, no-cache')

  const reader = await runMiddleware('/', { cookie })
  expect(reader.status).toBe(200)
  expect(reader.headers.get('cache-control')).toBe('private, no-cache')

  const signup = await runMiddleware('/signup')
  expect(signup.headers.get('cache-control')).toBe('private, no-cache')
})

test('every response carries the headers that make it safe to be a page', async () => {
  // Through the middleware, which is where they are applied: both a document
  // and a machine-facing response come out of it.
  for (const path of ['/', '/health']) {
    const response = await runMiddleware(path, { cookie })
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('content-security-policy')).toBe("frame-ancestors 'self'")
    expect(response.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin')
  }
})

test('server functions are never stored', async () => {
  const rpc = await runMiddleware('/_server/data/viewPanel-abc', { cookie })
  expect(rpc.status).toBe(200)
  expect(rpc.headers.get('cache-control')).toBe('private, no-store')
})

test('a visit inside the touch window sends no session cookie', async () => {
  const reader = await runMiddleware('/', { cookie })
  expect(reader.headers.getSetCookie().filter((c) => c.startsWith('reader_session='))).toHaveLength(
    0,
  )
})

test('a returning visit past the touch window slides the session cookie', async () => {
  const stale = `reader_session=${signSession(user, Date.now() - SESSION_TOUCH_MS)}`
  const reader = await runMiddleware('/', { cookie: stale })
  expect(reader.status).toBe(200)
  const refreshed = reader.headers
    .getSetCookie()
    .filter((c) => c.startsWith('reader_session='))
  expect(refreshed).toHaveLength(1)
  expect(refreshed[0]).toContain('Max-Age=2592000')
})

test('auth redirects and legacy redirects are never stored', async () => {
  const gate = await runMiddleware('/')
  expect(gate.status).toBe(302)
  expect(gate.headers.get('location')).toBe('/login')
  expect(gate.headers.get('cache-control')).toBe('no-store')

  const away = await runMiddleware('/login', { cookie })
  expect(away.status).toBe(302)
  expect(away.headers.get('location')).toBe('/')
  expect(away.headers.get('cache-control')).toBe('no-store')

  const legacy = await runMiddleware('/feed/abc', { accept: 'text/html' })
  expect(legacy.status).toBe(302)
  expect(legacy.headers.get('location')).toBe('/?feed=abc')
  expect(legacy.headers.get('cache-control')).toBe('no-store')
})

test('health is never cached: a stale 200 would mask an outage', async () => {
  const health = await api('/health', false)
  expect(health?.status).toBe(200)
  expect(health?.headers.get('cache-control')).toBe('no-store')

  const scheduler = await api('/health/scheduler', false)
  expect(scheduler?.headers.get('cache-control')).toBe('no-store')
})

test('the build id is public and uncached, and health reports it', async () => {
  const version = await api('/api/version', false)
  expect(version?.status).toBe(200)
  expect(version?.headers.get('cache-control')).toBe('no-store')
  const body = (await version?.json()) as { buildId: string }
  expect(body.buildId).toBe(BUILD_ID)

  // Health carries the same id, so "is the deploy live?" is answerable from
  // outside the box rather than inferred from an image tag.
  const health = await api('/health', false)
  expect(((await health?.json()) as { buildId: string }).buildId).toBe(BUILD_ID)
})

test('OPML is private and never stored', async () => {
  const exported = await api('/opml')
  expect(exported?.status).toBe(200)
  expect(exported?.headers.get('cache-control')).toBe('private, no-store')

  const anonymous = await api('/opml', false)
  expect(anonymous?.status).toBe(401)
  expect(anonymous?.headers.get('cache-control')).toBe('no-store')
})

test('feed icons opt into a day of private caching', async () => {
  const feedId = (await import('../src/server/db-app'))
    .appDb()
    .sqlite.query('SELECT id FROM feeds LIMIT 1')
    .get() as {
    id: string
  }
  const icon = await api(`/api/icons/${feedId.id}`)
  expect(icon?.status).toBe(200)
  expect(icon?.headers.get('cache-control')).toBe('private, max-age=86400')
  expect(icon?.headers.get('content-type')).toBe('image/png')
})

test('an SVG icon is served as SVG, under a policy that neuters it as a document', async () => {
  // A feed-declared icon is untrusted bytes with an untrusted type label. It is
  // safe in <img> (an isolated rendering context) but not when navigated to,
  // where it would be a document in this origin. The response header is what
  // makes both paths safe, so the icon can keep its real type and render.
  const handle = openDatabase(dbPath)
  const owner = handle.sqlite.query('SELECT id FROM users LIMIT 1').get() as { id: string }
  const feedId = newFeedId(epochMs(NOW))
  handle.sqlite.run(
    'INSERT INTO feeds (id, user_id, title, feed_url, created_at) VALUES (?, ?, ?, ?, ?)',
    [feedId, owner.id, 'SVG feed', 'https://example.com/svg-feed', NOW],
  )
  const iconId = newIconId(epochMs(NOW))
  handle.sqlite.run('INSERT INTO icons (id, mime_type, data) VALUES (?, ?, ?)', [
    iconId,
    'image/svg+xml',
    new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>'),
  ])
  handle.sqlite.run('INSERT INTO feed_icons (feed_id, icon_id) VALUES (?, ?)', [feedId, iconId])
  handle.sqlite.close()

  const icon = await api(`/api/icons/${feedId}`)
  expect(icon?.status).toBe(200)
  expect(icon?.headers.get('content-type')).toBe('image/svg+xml')
  expect(icon?.headers.get('content-disposition')).toBeNull()
  const policy = icon?.headers.get('content-security-policy') ?? ''
  expect(policy).toContain("default-src 'none'")
  expect(policy).toContain('sandbox')
  // The app's own policy is a default, not an override: a handler's stricter one survives.
  expect(policy).toContain("frame-ancestors 'self'")

  // And it survives the middleware, which is where the app-wide headers land.
  const throughMiddleware = await runMiddleware(`/api/icons/${feedId}`, { cookie })
  expect(throughMiddleware.headers.get('content-type')).toBe('image/svg+xml')
  expect(throughMiddleware.headers.get('content-security-policy')).toBe(policy)
  expect(throughMiddleware.headers.get('x-content-type-options')).toBe('nosniff')
})

test('an icon of a non-image type is served as a download, not as itself', async () => {
  const handle = openDatabase(dbPath)
  const owner = handle.sqlite.query('SELECT id FROM users LIMIT 1').get() as { id: string }
  const feedId = newFeedId(epochMs(NOW))
  handle.sqlite.run(
    'INSERT INTO feeds (id, user_id, title, feed_url, created_at) VALUES (?, ?, ?, ?, ?)',
    [feedId, owner.id, 'HTML feed', 'https://example.com/html-feed', NOW],
  )
  const iconId = newIconId(epochMs(NOW))
  handle.sqlite.run('INSERT INTO icons (id, mime_type, data) VALUES (?, ?, ?)', [
    iconId,
    'text/html',
    new TextEncoder().encode('<script>alert(1)</script>'),
  ])
  handle.sqlite.run('INSERT INTO feed_icons (feed_id, icon_id) VALUES (?, ?)', [feedId, iconId])
  handle.sqlite.close()

  const icon = await api(`/api/icons/${feedId}`)
  expect(icon?.status).toBe(200)
  expect(icon?.headers.get('content-type')).toBe('application/octet-stream')
  expect(icon?.headers.get('content-disposition')).toBe('attachment')
})

test('WebSub handshakes are never stored', async () => {
  const verify = await api(
    '/api/websub/websub-token?hub.mode=subscribe&hub.challenge=abc&hub.topic=https%3A%2F%2Fexample.com%2Ffeed',
    false,
  )
  expect(verify?.status).toBe(200)
  expect(await verify?.text()).toBe('abc')
  expect(verify?.headers.get('cache-control')).toBe('no-store')
})

test('a WebSub notification is read against a cap, and only for a known token', async () => {
  const post = (path: string, body: string, signature?: string) =>
    handleApiRoute(
      new Request(`http://reader.test${path}`, {
        method: 'POST',
        body,
        headers: signature ? { 'x-hub-signature': signature } : undefined,
      }),
      { user: null },
    )

  // A token that matches no feed is a subscription that is gone: a hub is told
  // 410 so it stops delivering, where a verification gets 404.
  const unknown = await post('/api/websub/no-such-token', 'x'.repeat(1024))
  expect(unknown?.status).toBe(410)

  // The payload is ignored but the signature covers it, so it is read — never
  // past what we would fetch from the feed ourselves.
  const huge = await post('/api/websub/websub-token', 'x'.repeat(MAX_FEED_BYTES + 1))
  expect(huge?.status).toBe(413)

  // A subscription made with a secret ignores anything it cannot verify — and
  // still answers 2xx, which tells a forger nothing (W3C §7.1.2).
  const forged = await post('/api/websub/websub-token', 'payload', 'sha1=00')
  expect(forged?.status).toBe(202)
})

test('machine-facing paths never become a page', async () => {
  // Falling through to the auth gate answered `HEAD /health` (and any typo'd
  // probe) with 302 /login; a prober that follows redirects read 200 text/html.
  const unknown = await api('/api/nope')
  expect(unknown?.status).toBe(404)
  expect(unknown?.headers.get('cache-control')).toBe('no-store')

  const typo = await api('/health/schedulr', false)
  expect(typo?.status).toBe(404)

  const head = await handleApiRoute(new Request('http://reader.test/health', { method: 'HEAD' }), {
    user: null,
  })
  expect(head?.status).toBe(200)
})
