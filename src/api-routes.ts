import { eq } from 'drizzle-orm'

import type { SessionUser } from './server/auth'
import { BUILD_ID } from './shared/build'
import type { FeedId } from './shared/ids'
import { appDb } from './server/db-app'
import { feedIcons, feeds, icons } from './server/db/schema'
import { fetchAndIngest } from './server/fetch/fetch-feed'
import { MAX_FEED_BYTES } from './server/fetch/transport'
import { livenessReport, schedulerReport, type HealthReport } from './server/health'
import { reportError } from './server/observability'
import { readCappedBytes } from './server/http-body'
import { loadSchedulerConfig } from './server/scheduler/config'
import { readHeartbeat } from './server/scheduler/heartbeat'
import { exportOpml } from './server/opml'
import { acceptDelivery, answerVerification } from './server/websub'

export interface ApiContext {
  user: SessionUser | null
}

/** Operational and handshake responses: never worth replaying. */
const NO_STORE = { 'cache-control': 'no-store' } as const

const json = (data: unknown, init?: ResponseInit) =>
  new Response(JSON.stringify(data), {
    ...init,
    headers: { 'content-type': 'application/json', ...NO_STORE, ...(init?.headers ?? {}) },
  })

/**
 * Public URL endpoints: things an outside caller hits with a URL rather than a
 * typed function call. They are not server functions — a hub signs its own
 * POST, monitoring has no session, and an <img src> cannot speak the RPC
 * protocol.
 *
 * Mounted from middleware so `vite dev` and the production server behave
 * identically.
 */
export const handleApiRoute = async (
  request: Request,
  context: ApiContext,
): Promise<Response | null> => {
  const url = new URL(request.url)
  const path = url.pathname
  // Probers often use HEAD to avoid a body. Treat it as GET for the two health
  // endpoints; a body is harmless there and Bun drops it from the response.
  const probe = request.method === 'GET' || request.method === 'HEAD'

  if (path === '/health' && probe) return healthResponse()
  if (path === '/health/scheduler' && probe) return schedulerHealthResponse()
  // Which build this server is. Unauthenticated on purpose: it is a nonce with
  // no information in it beyond "same as yours or not", and an open client has
  // to be able to ask before it can tell you it is stale.
  if (path === '/api/version' && request.method === 'GET') return json({ buildId: BUILD_ID })
  if (path === '/opml' && request.method === 'GET') return opmlResponse(context.user)

  if (path.startsWith('/api/websub/')) return webSubResponse(request, url)

  const icon = path.match(/^\/api\/icons\/([^/]+)$/)
  if (icon && request.method === 'GET') return iconResponse(icon[1]!, context.user)

  // An unmatched machine-facing path is a 404, never a page. Falling through
  // sent `HEAD /health` (or a typo'd probe URL) to the auth gate, which answered
  // 302 /login — and a prober that follows redirects read 200 text/html.
  if (path === '/health' || path.startsWith('/health/') || path.startsWith('/api/')) {
    return new Response('not found', { status: 404, headers: NO_STORE })
  }

  return null
}

/** SCHEDULER_MAX_TICK_AGE_MINUTES, or the same 5-minute default when the
 *  config is unreadable (the scheduler then never started at all). */
const staleAfterMinutes = (): number => {
  try {
    return loadSchedulerConfig().maxTickAgeMinutes
  } catch {
    return 5
  }
}

const toResponse = (report: HealthReport): Response => json(report.body, { status: report.status })

/** The build this process is serving, so "what is deployed?" is answerable from
 *  outside the box instead of inferred from an image tag. */
const withBuildId = (report: HealthReport): HealthReport => ({
  ...report,
  body: { ...report.body, buildId: BUILD_ID },
})

/**
 * Liveness: can this process serve, and does its database answer? That is what a
 * container healthcheck is allowed to act on — restarting does not fix a lagging
 * poller, and the first tick after a cold start can legitimately take minutes.
 * The scheduler rides along in the body (and as `degraded`) without moving the
 * status.
 */
const healthResponse = (): Response => {
  const probe = () => {
    appDb().sqlite.query('select 1').get()
  }
  const report = livenessReport(probe, readHeartbeat(), staleAfterMinutes())
  if (report.status !== 200) console.error('health: database probe failed')
  return toResponse(withBuildId(report))
}

/**
 * Poller liveness on its own URL (see docs/feed-scheduler.md): 503 once the last
 * completed tick ages past SCHEDULER_MAX_TICK_AGE_MINUTES, or when it has never
 * completed one. A disabled scheduler answers 200 — a stopped poller is a
 * choice, not a fault.
 */
const schedulerHealthResponse = (): Response =>
  toResponse(withBuildId(schedulerReport(readHeartbeat(), staleAfterMinutes())))

/**
 * OPML export. Authenticated like the reader itself: it is a complete map of
 * one account's subscriptions. The old app's Miniflux import/export namespace
 * is not emitted — this is plain OPML 2.0.
 */
const opmlResponse = (user: SessionUser | null): Response => {
  if (!user) return new Response('not authenticated', { status: 401, headers: NO_STORE })
  return new Response(exportOpml(appDb(), user.id), {
    headers: {
      'content-type': 'text/x-opml; charset=utf-8',
      'content-disposition': 'attachment; filename="subscriptions.opml"',
      // A complete subscription map, generated per request. Never store it.
      'cache-control': 'private, no-store',
    },
  })
}

/**
 * One feed's icon. Authenticated, but deliberately not owner-scoped: what it
 * returns is a favicon, a public web asset the feed's own site serves, and feed
 * ids are UUIDv7s (74 random bits), so there is nothing here to enumerate. This
 * matched the pre-port behaviour and stays that way until user scoping is a
 * deliberate, tested decision.
 */
const feedIcon = (feedId: string) =>
  appDb()
    .db.select({ mimeType: icons.mimeType, data: icons.data })
    .from(feedIcons)
    .innerJoin(icons, eq(feedIcons.iconId, icons.id))
    .where(eq(feedIcons.feedId, feedId as FeedId))
    .get()

/**
 * A feed-declared icon is untrusted bytes with an untrusted type label, and the
 * URL reaches the browser two ways: as an `<img src>`, where the bytes are
 * dropped into an isolated rendering context that runs nothing and fetches
 * nothing, and as a direct navigation, where they become a same-origin
 * *document*. Only the second way is dangerous, and only for SVG, which can
 * carry script. Denying SVG helps neither: it broke HN's icon while leaving the
 * document risk to be handled some other way.
 *
 * So the image types ship as themselves, and SVG ships with a policy that holds
 * even in the document case: no script, no fetch, no origin (`sandbox`). A type
 * that is not an image at all leaves as a download; nothing in the app wants
 * those bytes as a resource.
 */
const ICON_SVG_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'self'"

/** How one stored icon leaves: as itself, as a sandboxed SVG, or as a file. */
const iconServing = (
  mimeType: string,
): { contentType: string; headers: Record<string, string> } => {
  const declared = mimeType.toLowerCase().trim()
  const type = declared.split(';')[0]!.trim()
  if (type === 'image/svg+xml') {
    return { contentType: declared, headers: { 'content-security-policy': ICON_SVG_CSP } }
  }
  if (type.startsWith('image/')) return { contentType: declared, headers: {} }
  return {
    contentType: 'application/octet-stream',
    headers: { 'content-disposition': 'attachment' },
  }
}

const iconResponse = (feedId: string, user: SessionUser | null): Response => {
  if (!user) return new Response('not authenticated', { status: 401, headers: NO_STORE })
  const row = feedIcon(feedId)
  if (!row) return new Response('no icon', { status: 404, headers: NO_STORE })
  const serving = iconServing(row.mimeType)
  return new Response(new Uint8Array(row.data), {
    headers: {
      'content-type': serving.contentType,
      ...serving.headers,
      // Deliberately cacheable: a favicon is a stable public asset, and the feed
      // id is unguessable. The URL does not change when the bytes do, so no
      // `immutable` — the day is the freshness bound, not a promise forever.
      'cache-control': 'private, max-age=86400',
    },
  })
}

/**
 * WebSub callback. Deliberately UNAUTHENTICATED — hubs POST here as themselves.
 * The per-feed token in the URL is what addresses a subscription: 24 bytes of
 * randomness, so a stranger cannot aim a delivery at one. The HMAC secret is
 * separate from it and never appears in a URL (see server/websub/index.ts).
 *
 * GET  — hub verification: echo hub.challenge, grant the lease it names
 * POST — a delivery arrived: acknowledge, then refetch that feed
 */
const webSubResponse = async (request: Request, url: URL): Promise<Response> => {
  const token = url.pathname.slice('/api/websub/'.length)
  const db = appDb()
  const feed = db.db.select().from(feeds).where(eq(feeds.websubToken, token)).get()

  if (!feed) {
    // An unknown token is a subscription that is gone: to a hub delivering
    // content, 410 means exactly that (W3C §7) and it stops. A verification we
    // cannot match is a 404 (§5.3).
    return new Response('unknown subscription', {
      status: request.method === 'POST' ? 410 : 404,
      headers: NO_STORE,
    })
  }

  if (request.method === 'GET') {
    const answer = answerVerification({ handle: db, feed, params: url.searchParams })
    // The challenge is echoed back verbatim, so this is served as a download
    // and never as a document in this origin (W3C §8.2).
    return new Response(answer.body, {
      status: answer.status,
      headers: { 'content-type': 'application/octet-stream', ...NO_STORE },
    })
  }

  if (request.method === 'POST') {
    // The payload is ignored (see the module doc) but the signature covers it,
    // so it is read — capped at what we would fetch from the feed ourselves.
    const bytes = await readCappedBytes(request.body, MAX_FEED_BYTES)
    if (bytes === null) return new Response('too large', { status: 413, headers: NO_STORE })
    const delivery = acceptDelivery({
      feed,
      signature: request.headers.get('x-hub-signature'),
      body: bytes,
    })
    if (delivery.fetchNow) {
      // Acknowledge first and ingest after: the 2xx means "received", not
      // "processed" (W3C §7), and a hub that waits on our fetch retries it on
      // every timeout. A failed fetch is not the hub's problem either — the
      // poller catches whatever we missed.
      void fetchAndIngest({ handle: db, feedId: feed.id }).catch((error) =>
        reportError(error, { task: 'websub notification fetch', feedId: feed.id }),
      )
      console.log('websub: notification', JSON.stringify(feed.title), `${bytes.byteLength}B`)
    } else {
      console.warn('websub: notification ignored, bad signature', JSON.stringify(feed.title))
    }
    return new Response(null, { status: delivery.status, headers: NO_STORE })
  }

  return new Response('method not allowed', { status: 405, headers: NO_STORE })
}
