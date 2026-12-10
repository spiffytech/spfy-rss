/**
 * WebSub (formerly PubSubHubbub) — push delivery where a feed offers it.
 *
 * A feed that advertises `rel="hub"` gets subscribed; the hub then POSTs to our
 * callback when the feed changes, and we run the ordinary `fetchAndIngest`. The
 * poller is untouched and remains the contract: a lapsed lease degrades to
 * polling rather than to silence, so the failure mode of this whole feature is
 * "we lose the upgrade", never "we stop fetching".
 *
 * The subscription is three things that must not be confused with each other
 * (W3C WebSub, 02 June 2026):
 *
 *  - the **topic**, the feed's own `rel=self` URL — what we subscribe with and
 *    what the hub's verification must echo back;
 *  - the **callback token**, an unguessable capability URL that addresses this
 *    subscription (`/api/websub/<token>`) and nothing else;
 *  - the **secret**, an HMAC key handed to the hub as `hub.secret` and never
 *    present in a URL. A hub that receives it MUST sign its deliveries, and we
 *    MUST check that signature — so a leaked callback URL is an address, not a
 *    credential.
 *
 * Hubs vary — some push the full document, some just ping. We ignore the
 * payload entirely and refetch, which makes every hub behave identically and
 * keeps a hub that lies from feeding us content.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { and, eq, isNotNull, isNull, lt, or } from 'drizzle-orm'

import { epochMs, type FeedId } from '../../shared/ids'
import type { ReaderHandle } from '../db'
import { feeds } from '../db/schema'
import { outboundFetch } from '../fetch/outbound'

/** Lease we ask for. Hubs cap at ~10 days; asking for 8 leaves renewal comfortable. */
export const LEASE_SECONDS = 8 * 86400
/** Renew once the lease is inside this window. */
const RENEW_BELOW_SECONDS = 2 * 86400
/** A subscribe the hub accepted is pending until it verifies: do not ask again
 *  while it is looking. */
const PENDING_RETRY_MS = 10 * 60_000
/** A subscribe the hub refused is not worth repeating on every poll: a feed can
 *  point `rel="hub"` at anybody, and "every ingest" turned that into a slow
 *  flood of POSTs at a third party. */
const REFUSED_RETRY_MS = 6 * 60 * 60_000

/** Public origin of THIS app — hubs must be able to reach it. Empty: WebSub off. */
export function publicBaseUrl(): string {
  return (process.env.READER_PUBLIC_URL ?? '').replace(/\/+$/, '')
}

export function newCallbackToken(): string {
  return randomBytes(24).toString('base64url')
}

export function callbackUrl(token: string): string {
  return `${publicBaseUrl()}/api/websub/${token}`
}

const absolute = (href: string, base: string): string | null => {
  try {
    return new URL(href, base).toString()
  } catch {
    return null
  }
}

// --- discovery -------------------------------------------------------------

/** `<https://hub.example/>; rel="hub"` — the header the spec asks for first. */
function fromLinkHeader(header: string): { hubs: string[]; self: string | null } {
  const hubs: string[] = []
  let self: string | null = null
  for (const match of header.matchAll(/<([^>]+)>\s*;([^,]*)/g)) {
    const href = match[1]!.trim()
    const rel = /\brel\s*=\s*"?([^";]+)"?/i.exec(match[2]!)?.[1]?.toLowerCase() ?? ''
    const tokens = rel.split(/\s+/)
    if (tokens.includes('hub') && !hubs.includes(href)) hubs.push(href)
    if (tokens.includes('self') && !self) self = href
  }
  return { hubs, self }
}

const ITEM_START = /<(item|entry)[\s>]/i

function fromDocument(xml: string): { hubs: string[]; self: string | null } {
  // Only the document head counts. A `<link>` inside an item body is content
  // somebody other than the publisher may have written (W3C §8.1): taking a hub
  // from there hands the choice of hub to a commenter.
  const itemAt = xml.search(ITEM_START)
  const head = (itemAt < 0 ? xml : xml.slice(0, itemAt)).slice(0, 20_000)
  const hubs: string[] = []
  let self: string | null = null
  for (const match of head.matchAll(/<(?:atom:)?link\b[^>]*>/gi)) {
    const tag = match[0]
    const rel = /\brel\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1]?.toLowerCase() ?? ''
    const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1] ?? ''
    if (!href) continue
    const tokens = rel.split(/\s+/)
    if (tokens.includes('hub') && !hubs.includes(href)) hubs.push(href)
    if (tokens.includes('self') && !self) self = href
  }
  return { hubs, self }
}

/**
 * The hub and the canonical topic URL for a feed document. HTTP Link headers
 * are consulted first and decide ties (W3C §4); the hub we take is the first
 * https one, because that is the only kind we hand a secret to.
 */
export function discoverHub(
  linkHeader: string | null,
  xml: string,
  feedUrl: string,
): { hub: string | null; self: string | null } {
  const headers = linkHeader ? fromLinkHeader(linkHeader) : { hubs: [], self: null }
  const embedded = fromDocument(xml)
  const hubs = [...headers.hubs, ...embedded.hubs]
    .map((href) => absolute(href, feedUrl))
    .filter((href): href is string => href !== null)
  const https = hubs.find((href) => href.startsWith('https://'))
  const self = absolute(headers.self ?? embedded.self ?? '', feedUrl)
  return { hub: https ?? hubs[0] ?? null, self }
}

// --- deliveries ------------------------------------------------------------

/**
 * `X-Hub-Signature: sha1=<hex>` (or sha256/384/512) over the raw request body
 * with our per-subscription secret. The bytes are hashed as they arrived: a
 * delivery that is not valid UTF-8 is still a delivery, and re-encoding it
 * before hashing would reject a correctly signed one.
 */
export function verifySignature(secret: string, body: Uint8Array, header: string | null): boolean {
  if (!secret || !header) return false
  const match = /^(sha1|sha256|sha384|sha512)=([0-9a-f]+)$/i.exec(header)
  if (!match) return false
  const expected = createHmac(match[1]!.toLowerCase(), secret).update(body).digest('hex')
  const a = Buffer.from(expected, 'hex')
  const b = Buffer.from(match[2]!, 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}

/**
 * What to do with a content distribution request. A subscription made with a
 * secret is only as good as its signature, so one that fails (or is missing) is
 * ignored locally — and still acknowledged, because an error code tells a
 * forger how close they are (W3C §7.1.2).
 */
export function acceptDelivery(opts: {
  feed: typeof feeds.$inferSelect
  signature: string | null
  body: Uint8Array
}): { status: number; fetchNow: boolean } {
  const secret = opts.feed.websubSecret
  if (secret && !verifySignature(secret, opts.body, opts.signature)) {
    return { status: 202, fetchNow: false }
  }
  return { status: 202, fetchNow: true }
}

// --- intent verification ---------------------------------------------------

const MAX_CHALLENGE = 200

/**
 * The answer to a hub's intent verification, and what it does to the row
 * (W3C §5.2, §5.3). The lease is only ever claimed here, from the number of
 * seconds the hub says it granted — a subscribe we sent is not a subscription.
 */
export function answerVerification(opts: {
  handle: ReaderHandle
  feed: typeof feeds.$inferSelect
  params: URLSearchParams
  now?: number
}): { status: number; body: string } {
  const { db } = opts.handle
  const now = opts.now ?? Date.now()
  const mode = opts.params.get('hub.mode')
  const challenge = opts.params.get('hub.challenge')
  const topic = opts.params.get('hub.topic')
  const leaseSeconds = Number(opts.params.get('hub.lease_seconds'))
  if (mode !== 'subscribe' && mode !== 'unsubscribe' && mode !== 'denied')
    return { status: 400, body: 'bad mode' }
  if (mode !== 'denied' && !challenge) return { status: 400, body: 'no challenge' }
  if (challenge && (challenge.length > MAX_CHALLENGE || /[^ -~]/.test(challenge)))
    return { status: 400, body: 'bad challenge' }

  const clear = () =>
    db
      .update(feeds)
      .set({ websubHub: null, websubTopic: null, websubLeaseUntil: null, websubRetryAt: null })
      .where(eq(feeds.id, opts.feed.id))
      .run()

  // The hub names the topic it is verifying. Anything else is a subscription we
  // did not ask for, and any lease we thought we had is now a lie.
  const expected = opts.feed.websubTopic ?? opts.feed.feedUrl
  if (topic !== null && topic !== expected) {
    clear()
    console.warn('websub: verification refused, topic mismatch', expected, 'vs', topic)
    return { status: 404, body: 'topic mismatch' }
  }

  if (mode === 'denied') {
    clear()
    console.warn('websub: subscription denied', JSON.stringify(opts.feed.title))
    return { status: 200, body: '' }
  }

  if (mode === 'unsubscribe') {
    clear()
    return { status: 200, body: challenge ?? '' }
  }

  const granted = Number.isFinite(leaseSeconds) && leaseSeconds > 0 ? leaseSeconds : LEASE_SECONDS
  db.update(feeds)
    .set({
      websubLeaseUntil: epochMs(now + granted * 1000),
      websubRetryAt: null,
    })
    .where(eq(feeds.id, opts.feed.id))
    .run()
  console.log('websub: verified', JSON.stringify(opts.feed.title), opts.feed.feedUrl, granted)
  return { status: 200, body: challenge ?? '' }
}

// --- subscription lifecycle ------------------------------------------------

async function requestSubscription(opts: {
  handle: ReaderHandle
  feedId: FeedId
  hub: string
  topic: string
  token: string
  secret: string | null
  now: number
}): Promise<boolean> {
  // `hub.secret` only travels to an https hub (W3C §5.1): a plain-http hop
  // would hand the key to anyone on the path.
  const body = new URLSearchParams({
    'hub.mode': 'subscribe',
    'hub.topic': opts.topic,
    'hub.callback': callbackUrl(opts.token),
    'hub.lease_seconds': String(LEASE_SECONDS),
    ...(opts.secret ? { 'hub.secret': opts.secret } : {}),
  })
  let ok = false
  try {
    const { response } = await outboundFetch(opts.hub, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(15_000),
    })
    ok = response.ok
  } catch (error) {
    console.warn('websub: hub unreachable', opts.hub, opts.topic, error)
  }
  if (!ok) console.warn('websub: hub refused subscribe', opts.hub, opts.topic)
  opts.handle.db
    .update(feeds)
    .set({
      websubHub: opts.hub,
      websubTopic: opts.topic,
      websubToken: opts.token,
      websubSecret: opts.secret,
      // No lease until the hub verifies (see answerVerification). Until then
      // this is a pending request that must not be repeated on every poll.
      websubLeaseUntil: null,
      websubRetryAt: epochMs(opts.now + (ok ? PENDING_RETRY_MS : REFUSED_RETRY_MS)),
    })
    .where(eq(feeds.id, opts.feedId))
    .run()
  return ok
}

/**
 * Record a discovered hub and subscribe if we are not already covered.
 * Called opportunistically after a normal fetch, so discovery costs nothing.
 */
export async function ensureSubscribed(opts: {
  handle: ReaderHandle
  feedId: FeedId
  feedUrl: string
  linkHeader: string | null
  xml: string
  now?: number
}): Promise<void> {
  const { db } = opts.handle
  const now = opts.now ?? Date.now()
  if (publicBaseUrl() === '') return // no callback origin, no WebSub
  const row = db.select().from(feeds).where(eq(feeds.id, opts.feedId)).get()
  if (!row) return

  const { hub, self } = discoverHub(opts.linkHeader, opts.xml, opts.feedUrl)
  if (!hub) return // no hub advertised: polling is the mechanism, nothing to do
  const topic = self ?? opts.feedUrl

  const covered =
    row.websubHub === hub &&
    row.websubTopic === topic &&
    (row.websubLeaseUntil != null
      ? row.websubLeaseUntil > now + 60_000
      : row.websubRetryAt != null && row.websubRetryAt > now)
  if (covered) return

  await requestSubscription({
    handle: opts.handle,
    feedId: opts.feedId,
    hub,
    topic,
    token: row.websubToken ?? newCallbackToken(),
    secret: hub.startsWith('https://') ? (row.websubSecret ?? newCallbackToken()) : null,
    now,
  })
}

/**
 * Renew leases close to expiry. Safe to run often: a subscription that never
 * renews simply lapses back to polling.
 */
export async function renewDue(
  handle: ReaderHandle,
  now = Date.now(),
): Promise<{ renewed: number; failed: number }> {
  const { db } = handle
  const due = db
    .select()
    .from(feeds)
    .where(
      and(
        isNotNull(feeds.websubHub),
        isNotNull(feeds.websubTopic),
        isNotNull(feeds.websubLeaseUntil),
        lt(feeds.websubLeaseUntil, epochMs(now + RENEW_BELOW_SECONDS * 1000)),
        or(
          // A renewal is its own request: respect the same floor as a fresh one.
          isNull(feeds.websubRetryAt),
          lt(feeds.websubRetryAt, epochMs(now)),
        ),
      ),
    )
    .all()

  let renewed = 0
  let failed = 0
  for (const feed of due) {
    const ok = await requestSubscription({
      handle,
      feedId: feed.id,
      hub: feed.websubHub as string,
      topic: feed.websubTopic as string,
      token: feed.websubToken ?? newCallbackToken(),
      secret: feed.websubSecret,
      now,
    })
    if (ok) renewed++
    else failed++
  }
  return { renewed, failed }
}

/**
 * Tell a hub a subscription is over. Called fire-and-forget: a hub that is down
 * is not a reason for the delete to fail, and the lease lapsing does the same
 * job.
 */
export async function cancelSubscription(feed: {
  id: FeedId
  websubHub: string | null
  websubTopic: string | null
  websubToken: string | null
  websubSecret: string | null
}): Promise<void> {
  if (!feed.websubHub || !feed.websubToken) return
  const body = new URLSearchParams({
    'hub.mode': 'unsubscribe',
    'hub.topic': feed.websubTopic ?? '',
    'hub.callback': callbackUrl(feed.websubToken),
    ...(feed.websubSecret ? { 'hub.secret': feed.websubSecret } : {}),
  })
  try {
    await outboundFetch(feed.websubHub, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(10_000),
    })
  } catch {
    // nothing to do: the lease lapsing stops the deliveries anyway
  }
}
