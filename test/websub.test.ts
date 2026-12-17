import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createHmac } from 'node:crypto'

import { openDatabase, type ReaderHandle } from '../src/server/db'
import { feeds } from '../src/server/db/schema'
import {
  acceptDelivery,
  answerVerification,
  callbackUrl,
  cancelSubscription,
  discoverHub,
  ensureSubscribed,
  LEASE_SECONDS,
  newCallbackToken,
  renewDue,
  verifySignature,
} from '../src/server/websub'
import { epochMs, newCategoryId, newFeedId, newUserId, type FeedId } from '../src/shared/ids'
import { setAllowedOrigins } from './allow-origin'

const NOW = 1_750_000_000_000
const DAY = 86_400_000

const atomWithHub = (hub = 'https://localhost:1/', self = 'https://a.example/feed') =>
  `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Blog</title>
  <link rel="self" href="${self}"/>
  <link rel="hub" href="${hub}"/>
</feed>`

function setup(): { handle: ReaderHandle; feedId: FeedId } {
  const handle = openDatabase(':memory:')
  const userId = newUserId(epochMs(NOW))
  handle.sqlite.run(
    'INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)',
    [userId, 'spiffy', 'argon2id$fake', NOW],
  )
  handle.sqlite.run('INSERT INTO categories (id, user_id, title, created_at) VALUES (?, ?, ?, ?)', [
    newCategoryId(epochMs(NOW)),
    userId,
    'Tech',
    NOW,
  ])
  const feedId = newFeedId(epochMs(NOW))
  handle.sqlite.run(
    'INSERT INTO feeds (id, user_id, category_id, title, feed_url, created_at) VALUES (?, ?, (SELECT id FROM categories), ?, ?, ?)',
    [feedId, userId, 'Blog', 'https://a.example/feed', NOW],
  )
  return { handle, feedId }
}

const row = (handle: ReaderHandle) => handle.db.select().from(feeds).get()!
const bytes = (text: string) => new TextEncoder().encode(text)

const realFetch = globalThis.fetch
let fetchCalls: { url: string; body: string }[] = []
let hubAnswers = true
let restoreOrigins: () => void = () => {}

beforeEach(() => {
  fetchCalls = []
  hubAnswers = true
  process.env.READER_PUBLIC_URL = 'https://reader.example'
  restoreOrigins = setAllowedOrigins('https://localhost:1, http://localhost:1')
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const body = init?.body ? String(init.body) : ''
    fetchCalls.push({ url, body })
    return new Response(null, { status: hubAnswers ? 202 : 500 })
  }) as typeof fetch
})

afterEach(() => {
  restoreOrigins()
  globalThis.fetch = realFetch
  delete process.env.READER_PUBLIC_URL
})

describe('discoverHub', () => {
  test('Link headers are consulted first and win over the document', () => {
    const found = discoverHub(
      '<https://hub.example/from-header>; rel="hub", <https://a.example/self>; rel="self"',
      atomWithHub(),
      'https://a.example/feed',
    )
    expect(found.hub).toBe('https://hub.example/from-header')
    expect(found.self).toBe('https://a.example/self')
  })

  test('falls back to the document, where rel may carry several tokens', () => {
    const body = `<feed><link rel="self hub" href="https://hub.example/"/></feed>`
    expect(discoverHub(null, body, 'https://a.example/feed')).toEqual({
      hub: 'https://hub.example/',
      self: 'https://hub.example/',
    })
  })

  test('reads the prefixed <atom:link> that RSS 2.0 publishers emit', () => {
    const body = `<?xml version="1.0"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel>
  <title>Blog</title>
  <atom:link href="https://a.example/feed" rel="self" type="application/rss+xml"/>
  <atom:link href="https://hub.example/" rel="hub"/>
  <item><title>post</title></item>
</channel></rss>`
    expect(discoverHub(null, body, 'https://a.example/feed')).toEqual({
      hub: 'https://hub.example/',
      self: 'https://a.example/feed',
    })
  })

  test('the head counts and an item body does not', () => {
    const body = `<feed><title>t</title><entry><title>post</title>
      <link rel="hub" href="https://evil.example/"/></entry></feed>`
    expect(discoverHub(null, body, 'https://a.example/feed').hub).toBeNull()
  })

  test('relative hrefs resolve against the feed URL', () => {
    const body = `<feed><link rel="hub" href="/hub"/><link rel="self" href="/feed"/></feed>`
    expect(discoverHub(null, body, 'https://a.example/feed')).toEqual({
      hub: 'https://a.example/hub',
      self: 'https://a.example/feed',
    })
  })

  test('an https hub is preferred over an http one', () => {
    const body = `<feed>
      <link rel="hub" href="http://hub.example/insecure"/>
      <link rel="hub" href="https://hub.example/secure"/>
    </feed>`
    expect(discoverHub(null, body, 'https://a.example/feed').hub).toBe('https://hub.example/secure')
  })

  test('a feed with no hub reports null and does not invent one', () => {
    const body = `<feed><link rel="self" href="https://a.example/feed"/></feed>`
    expect(discoverHub(null, body, 'https://a.example/feed').hub).toBeNull()
  })

  test('ignores a link with no href and survives malformed markup', () => {
    expect(
      discoverHub(null, `<feed><link rel="hub"/></feed>`, 'https://a.example/feed').hub,
    ).toBeNull()
    expect(
      discoverHub(
        null,
        `not xml at all <link rel="hub" href="https://h/"> trailing`,
        'https://x/feed',
      ).hub,
    ).toBe('https://h/')
  })
})

describe('verifySignature', () => {
  test('accepts a correct HMAC over the raw bytes', () => {
    const body = bytes('payload')
    const sig = `sha1=${createHmac('sha1', 'secret').update(body).digest('hex')}`
    expect(verifySignature('secret', body, sig)).toBe(true)
  })

  test('the other registered algorithms work too', () => {
    const body = bytes('payload')
    for (const algorithm of ['sha256', 'sha384', 'sha512'] as const) {
      const sig = `${algorithm}=${createHmac(algorithm, 'secret').update(body).digest('hex')}`
      expect(verifySignature('secret', body, sig)).toBe(true)
    }
  })

  test('a body that is not valid UTF-8 still verifies: it is hashed as it arrived', () => {
    const body = new Uint8Array([0xff, 0xfe, 0x00, 0x41])
    const sig = `sha1=${createHmac('sha1', 'secret').update(body).digest('hex')}`
    expect(verifySignature('secret', body, sig)).toBe(true)
  })

  test('rejects another secret, a missing header and a malformed one', () => {
    const body = bytes('payload')
    const sig = `sha1=${createHmac('sha1', 'other').update(body).digest('hex')}`
    expect(verifySignature('secret', body, sig)).toBe(false)
    // Absent is a failed verification; whether that is fatal is the caller's
    // decision (see acceptDelivery).
    expect(verifySignature('secret', body, null)).toBe(false)
    expect(verifySignature('secret', body, 'garbage')).toBe(false)
    expect(verifySignature('secret', body, 'sha256=abc')).toBe(false)
    expect(verifySignature('secret', body, 'sha1=zz')).toBe(false)
    expect(verifySignature('', body, 'sha1=00')).toBe(false)
  })
})

describe('acceptDelivery', () => {
  const feed = (secret: string | null) => ({ websubSecret: secret }) as typeof feeds.$inferSelect

  test('a subscription with a secret only accepts signed deliveries', () => {
    const body = bytes('payload')
    const sig = `sha1=${createHmac('sha1', 'secret').update(body).digest('hex')}`
    expect(acceptDelivery({ feed: feed('secret'), signature: sig, body })).toEqual({
      status: 202,
      fetchNow: true,
    })
    // Ignored locally, but still acknowledged: an error code tells a forger how
    // close they are.
    expect(acceptDelivery({ feed: feed('secret'), signature: null, body })).toEqual({
      status: 202,
      fetchNow: false,
    })
    expect(acceptDelivery({ feed: feed('secret'), signature: 'sha1=00', body })).toEqual({
      status: 202,
      fetchNow: false,
    })
  })

  test('a plain-http hub has no secret, so its deliveries are unsigned', () => {
    expect(acceptDelivery({ feed: feed(null), signature: null, body: bytes('payload') })).toEqual({
      status: 202,
      fetchNow: true,
    })
  })
})

describe('answerVerification', () => {
  const params = (values: Record<string, string>) => new URLSearchParams(values)

  test('a granted lease is recorded as the hub granted it, not as we asked', () => {
    const { handle, feedId } = setup()
    handle.db.update(feeds).set({ websubTopic: 'https://a.example/feed' }).run()
    const answer = answerVerification({
      handle,
      feed: row(handle),
      params: params({
        'hub.mode': 'subscribe',
        'hub.topic': 'https://a.example/feed',
        'hub.challenge': 'abc',
        'hub.lease_seconds': '3600',
      }),
      now: NOW,
    })
    expect(answer).toEqual({ status: 200, body: 'abc' })
    const after = row(handle)
    expect(after.id).toBe(feedId)
    expect(after.websubLeaseUntil).toBe(epochMs(NOW + 3600 * 1000))
    expect(after.websubRetryAt).toBeNull()
  })

  test('a topic we did not subscribe to is refused and the lease is dropped', () => {
    const { handle } = setup()
    handle.db
      .update(feeds)
      .set({ websubTopic: 'https://a.example/feed', websubHub: 'https://hub.example/' })
      .run()
    const answer = answerVerification({
      handle,
      feed: row(handle),
      params: params({
        'hub.mode': 'subscribe',
        'hub.topic': 'https://evil.example/feed',
        'hub.challenge': 'abc',
      }),
      now: NOW,
    })
    expect(answer.status).toBe(404)
    expect(row(handle).websubHub).toBeNull()
  })

  test('a denial or a confirmed teardown leaves nothing claimed', () => {
    for (const mode of ['denied', 'unsubscribe']) {
      const { handle } = setup()
      handle.db
        .update(feeds)
        .set({
          websubTopic: 'https://a.example/feed',
          websubHub: 'https://hub.example/',
          websubLeaseUntil: epochMs(NOW + DAY),
        })
        .run()
      const answer = answerVerification({
        handle,
        feed: row(handle),
        params: params({
          'hub.mode': mode,
          'hub.topic': 'https://a.example/feed',
          'hub.challenge': 'abc',
        }),
        now: NOW,
      })
      expect(answer.status).toBe(200)
      const after = row(handle)
      expect(after.websubHub).toBeNull()
      expect(after.websubLeaseUntil).toBeNull()
    }
  })

  test('a challenge is echoed only within reason', () => {
    const { handle } = setup()
    handle.db.update(feeds).set({ websubTopic: 'https://a.example/feed' }).run()
    const ask = (challenge: string | null, mode = 'subscribe') =>
      answerVerification({
        handle,
        feed: row(handle),
        params: params({
          'hub.mode': mode,
          'hub.topic': 'https://a.example/feed',
          ...(challenge === null ? {} : { 'hub.challenge': challenge }),
        }),
        now: NOW,
      })
    expect(ask(null).status).toBe(400)
    expect(ask('x'.repeat(201)).status).toBe(400)
    expect(ask('bad\u0000challenge').status).toBe(400)
    expect(ask('fine').status).toBe(200)
    expect(ask('fine', 'nonsense').status).toBe(400)
  })
})

describe('ensureSubscribed', () => {
  test('does nothing at all when the feed advertises no hub', async () => {
    const { handle, feedId } = setup()
    await ensureSubscribed({
      handle,
      feedId,
      feedUrl: 'https://a.example/feed',
      linkHeader: null,
      xml: `<feed><link rel="self" href="https://a.example/feed"/></feed>`,
      now: NOW,
    })
    expect(fetchCalls).toHaveLength(0)
    expect(row(handle).websubHub).toBeNull()
  })

  test('subscribes with the discovered self URL as the topic', async () => {
    const { handle, feedId } = setup()
    await ensureSubscribed({
      handle,
      feedId,
      feedUrl: 'https://a.example/feed',
      linkHeader: null,
      xml: atomWithHub('https://localhost:1/', 'https://a.example/feed.xml'),
      now: NOW,
    })
    expect(fetchCalls).toHaveLength(1)
    const sent = new URLSearchParams(fetchCalls[0]!.body)
    expect(sent.get('hub.topic')).toBe('https://a.example/feed.xml')
    expect(sent.get('hub.callback')).toMatch(/^https:\/\/reader\.example\/api\/websub\/[^/]+$/)
    expect(Number(sent.get('hub.lease_seconds'))).toBe(LEASE_SECONDS)

    const after = row(handle)
    expect(after.websubHub).toBe('https://localhost:1/')
    expect(after.websubTopic).toBe('https://a.example/feed.xml')
    expect(after.websubToken).not.toBeNull()
    // No lease yet: the hub has not verified anything.
    expect(after.websubLeaseUntil).toBeNull()
    expect(after.websubRetryAt).toBe(epochMs(NOW + 10 * 60_000))
  })

  test('the secret travels to an https hub and never to a plain-http one', async () => {
    const { handle, feedId } = setup()
    await ensureSubscribed({
      handle,
      feedId,
      feedUrl: 'https://a.example/feed',
      linkHeader: null,
      xml: atomWithHub('https://localhost:1/'),
      now: NOW,
    })
    expect(new URLSearchParams(fetchCalls[0]!.body).get('hub.secret')).not.toBeNull()
    expect(row(handle).websubSecret).not.toBeNull()

    const insecure = setup()
    await ensureSubscribed({
      handle: insecure.handle,
      feedId: insecure.feedId,
      feedUrl: 'https://a.example/feed',
      linkHeader: null,
      xml: atomWithHub('http://localhost:1/'),
      now: NOW,
    })
    expect(new URLSearchParams(fetchCalls[1]!.body).get('hub.secret')).toBeNull()
    expect(row(insecure.handle).websubSecret).toBeNull()
  })

  test('a pending or live subscription is not asked for again', async () => {
    const { handle, feedId } = setup()
    await ensureSubscribed({
      handle,
      feedId,
      feedUrl: 'https://a.example/feed',
      linkHeader: null,
      xml: atomWithHub(),
      now: NOW,
    })
    fetchCalls = []
    // Pending: the hub is still verifying.
    await ensureSubscribed({
      handle,
      feedId,
      feedUrl: 'https://a.example/feed',
      linkHeader: null,
      xml: atomWithHub(),
      now: NOW + 5 * 60_000,
    })
    expect(fetchCalls).toHaveLength(0)
    // Leased.
    handle.db
      .update(feeds)
      .set({ websubLeaseUntil: epochMs(NOW + 8 * DAY) })
      .run()
    await ensureSubscribed({
      handle,
      feedId,
      feedUrl: 'https://a.example/feed',
      linkHeader: null,
      xml: atomWithHub(),
      now: NOW + DAY,
    })
    expect(fetchCalls).toHaveLength(0)
  })

  test('a refused subscribe waits hours before asking again', async () => {
    const { handle, feedId } = setup()
    hubAnswers = false
    await ensureSubscribed({
      handle,
      feedId,
      feedUrl: 'https://a.example/feed',
      linkHeader: null,
      xml: atomWithHub(),
      now: NOW,
    })
    expect(row(handle).websubRetryAt).toBe(epochMs(NOW + 6 * 60 * 60_000))
    fetchCalls = []
    await ensureSubscribed({
      handle,
      feedId,
      feedUrl: 'https://a.example/feed',
      linkHeader: null,
      xml: atomWithHub(),
      now: NOW + 5 * 60 * 60_000,
    })
    expect(fetchCalls).toHaveLength(0)
  })

  test('WebSub is off without a callback origin to hand the hub', async () => {
    delete process.env.READER_PUBLIC_URL
    const { handle, feedId } = setup()
    await ensureSubscribed({
      handle,
      feedId,
      feedUrl: 'https://a.example/feed',
      linkHeader: null,
      xml: atomWithHub(),
      now: NOW,
    })
    expect(fetchCalls).toHaveLength(0)
    expect(row(handle).websubHub).toBeNull()
  })
})

describe('renewDue', () => {
  async function leased(handle: ReaderHandle, leaseUntil: number | null) {
    await ensureSubscribed({
      handle,
      feedId: handle.db.select().from(feeds).get()!.id,
      feedUrl: 'https://a.example/feed',
      linkHeader: null,
      xml: atomWithHub(),
      now: NOW,
    })
    handle.db
      .update(feeds)
      .set({
        websubLeaseUntil: leaseUntil === null ? null : epochMs(leaseUntil),
        websubRetryAt: null,
      })
      .run()
    fetchCalls = []
  }

  test('renews a lease inside the 2-day window and waits for verification', async () => {
    const { handle } = setup()
    await leased(handle, NOW + DAY) // expires in 1 day
    const res = await renewDue(handle, NOW)
    expect(res.renewed).toBe(1)
    expect(fetchCalls).toHaveLength(1)
    // Renewal is another subscribe, so the hub verifies again: no lease is
    // claimed until it does.
    expect(row(handle).websubLeaseUntil).toBeNull()
    expect(row(handle).websubRetryAt).toBe(epochMs(NOW + 10 * 60_000))
  })

  test('leaves a comfortable lease alone', async () => {
    const { handle } = setup()
    await leased(handle, NOW + 6 * DAY)
    expect(await renewDue(handle, NOW)).toEqual({ renewed: 0, failed: 0 })
    expect(fetchCalls).toHaveLength(0)
  })

  test('a refused renewal is counted as such', async () => {
    const { handle } = setup()
    await leased(handle, NOW + DAY)
    hubAnswers = false
    expect(await renewDue(handle, NOW)).toEqual({ renewed: 0, failed: 1 })
  })
})

describe('cancelSubscription', () => {
  test('tells the hub the subscription is over', async () => {
    const feed = {
      id: newFeedId(epochMs(NOW)),
      websubHub: 'https://localhost:1/',
      websubTopic: 'https://a.example/feed',
      websubToken: 'token',
      websubSecret: 'secret',
    }
    await cancelSubscription(feed)
    expect(fetchCalls).toHaveLength(1)
    const sent = new URLSearchParams(fetchCalls[0]!.body)
    expect(sent.get('hub.mode')).toBe('unsubscribe')
    expect(sent.get('hub.topic')).toBe('https://a.example/feed')
    expect(sent.get('hub.callback')).toBe('https://reader.example/api/websub/token')
  })

  test('says nothing when there is nothing to cancel', async () => {
    await cancelSubscription({
      id: newFeedId(epochMs(NOW)),
      websubHub: null,
      websubTopic: null,
      websubToken: null,
      websubSecret: null,
    })
    expect(fetchCalls).toHaveLength(0)
  })
})

describe('callback token', () => {
  test('is unguessable and addresses exactly one feed', () => {
    const a = newCallbackToken()
    const b = newCallbackToken()
    expect(a).not.toBe(b)
    expect(a.length).toBeGreaterThanOrEqual(32)
    expect(callbackUrl(a)).toBe(`https://reader.example/api/websub/${a}`)
  })
})
