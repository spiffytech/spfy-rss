/**
 * YouTube video lengths for entries from YouTube feeds.
 *
 * YouTube's Atom feed carries no duration, so the length comes from the same
 * Innertube `player` endpoint the mobile site uses (no API key, ~6 KB of JSON).
 * One request per video, only for entries that do not already carry BazQux's
 * `<figcaption>Time: …</figcaption>` — the imported corpus is parsed, not
 * re-fetched.
 *
 * `duration_seconds` is null until checked, -1 when there is no duration to
 * show (unavailable, a live counter, not a video), and the length otherwise.
 * Upcoming/currently-live streams stay null until they have a length. Network
 * failures leave it null so a later poll retries.
 */
import { and, eq, gt, isNull } from 'drizzle-orm'

import { parseYouTubeUrl, youTubeTimeFromContent } from '../../lib/display/youtube'
import type { EpochMs, FeedId } from '../../shared/ids'
import type { ReaderHandle } from '../db'
import { entries } from '../db/schema'
import { readCappedBytes } from '../http-body'
import { outboundFetch } from './outbound'

const PLAYER_URL = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false'
const CLIENT = { clientName: 'MWEB', clientVersion: '2.20261202.10.00', hl: 'en' }
const MAX_PLAYER_BYTES = 1024 * 1024
const TIMEOUT_MS = 10_000
const USER_AGENT = 'reader/0.1 (+self-hosted; one process, polite intervals)'

export type DurationEnrichment = {
  /** Lengths read out of an existing BazQux caption — no request. */
  fromCaption: number
  /** Lengths fetched from YouTube. */
  fetched: number
  /** Checked, but the video has no usable length (unavailable, live counter). */
  unknown: number
  /** Not measurable yet (upcoming or currently-live stream); retried later. */
  pending: number
  /** Request failed; the row stays null and a later poll retries. */
  failed: number
}

export type DurationResult =
  { kind: 'length'; seconds: number } | { kind: 'none' } | { kind: 'pending' }

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' ? (v as Record<string, unknown>) : {}

/**
 * The player response's `videoDetails.lengthSeconds`.
 *
 * A stream that is live *now* has no length yet (its counter is elapsed time),
 * and an upcoming one has none at all: both are `pending`, so a later poll
 * measures them. A running total past 24 hours is a 24/7 stream's counter, not
 * a length, and is permanently `none`. An ended live stream does have a real
 * length, and is worth showing.
 */
export function parsePlayerDuration(payload: unknown): DurationResult {
  const root = rec(payload)
  const details = rec(root.videoDetails)
  const status = String(rec(root.playabilityStatus).status ?? '')
  const microformat = rec(rec(root.microformat).playerMicroformatRenderer)
  const liveNow =
    details.isLive === true || rec(microformat.liveBroadcastDetails).isLiveNow === true

  const seconds = Number(details.lengthSeconds)
  if (Number.isFinite(seconds) && seconds > 24 * 60 * 60) return { kind: 'none' }
  if (liveNow || status === 'LIVE_STREAM_OFFLINE') return { kind: 'pending' }
  if (!Number.isFinite(seconds) || seconds <= 0) return { kind: 'none' }
  return { kind: 'length', seconds: Math.floor(seconds) }
}

/** One video's length. Throws on transport failure. */
export async function fetchYouTubeDuration(videoId: string): Promise<DurationResult> {
  const { response } = await outboundFetch(PLAYER_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': USER_AGENT },
    body: JSON.stringify({ context: { client: CLIENT }, videoId }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`youtube player HTTP ${response.status}`)
  const bytes = await readCappedBytes(response.body, MAX_PLAYER_BYTES)
  if (bytes === null) throw new Error('youtube player response too large')
  let payload: unknown
  try {
    payload = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    throw new Error('youtube player returned invalid JSON')
  }
  return parsePlayerDuration(payload)
}

/**
 * Fill `duration_seconds` for one feed's unchecked entries. Caption parsing is
 * free and runs first; only entries without a BazQux caption cost a request.
 * Sequential and delayed on purpose: this runs beside feed polling, and a
 * burst of requests to YouTube is how a self-hosted reader gets rate-limited.
 */
export async function enrichYouTubeDurations(opts: {
  handle: ReaderHandle
  feedId: FeedId
  /** Only entries published at/after this instant; null = the whole feed. */
  publishedSince?: EpochMs | null
  /** Cap network fetches (caption parses do not count). */
  limit?: number
  delayMs?: number
}): Promise<DurationEnrichment> {
  const { db } = opts.handle
  const conditions = [eq(entries.feedId, opts.feedId), isNull(entries.durationSeconds)]
  if (opts.publishedSince != null) {
    conditions.push(gt(entries.publishedAt, opts.publishedSince))
  }
  const rows = db
    .select({ id: entries.id, url: entries.url, content: entries.content })
    .from(entries)
    .where(and(...conditions))
    .all()

  const result: DurationEnrichment = {
    fromCaption: 0,
    fetched: 0,
    unknown: 0,
    pending: 0,
    failed: 0,
  }
  let network = 0
  for (const row of rows) {
    const caption = youTubeTimeFromContent(row.content)
    if (caption !== null) {
      db.update(entries).set({ durationSeconds: caption }).where(eq(entries.id, row.id)).run()
      result.fromCaption++
      continue
    }
    if (opts.limit !== undefined && network >= opts.limit) break

    const videoId = row.url ? parseYouTubeUrl(row.url)?.videoId : null
    if (!videoId) {
      db.update(entries).set({ durationSeconds: -1 }).where(eq(entries.id, row.id)).run()
      result.unknown++
      continue
    }

    network++
    try {
      const duration = await fetchYouTubeDuration(videoId)
      if (duration.kind === 'length') {
        db.update(entries)
          .set({ durationSeconds: duration.seconds })
          .where(eq(entries.id, row.id))
          .run()
        result.fetched++
      } else if (duration.kind === 'none') {
        db.update(entries).set({ durationSeconds: -1 }).where(eq(entries.id, row.id)).run()
        result.unknown++
      }
      // `pending` (upcoming/live) stays null and is retried on a later poll.
      else result.pending++
    } catch {
      // Leave it null: the next poll retries while the entry is in the window.
      result.failed++
    }
    if (opts.delayMs) await Bun.sleep(opts.delayMs)
  }
  return result
}
