/**
 * One-off (re-runnable) backfill of `entries.duration_seconds` for YouTube
 * feeds. Lengths already present in BazQux's `<figcaption>Time: …</figcaption>`
 * are read from the stored body; the rest are fetched from YouTube.
 *
 *   bun run scripts/backfill-youtube-duration.ts [--limit N] [--delay ms]
 *
 * `--limit` caps network fetches per feed (caption parses are free). Re-run
 * after a failure: rows that failed stay null and are picked up again.
 */
import { join } from 'node:path'

import { isYouTubeFeedUrl } from '../src/lib/display/youtube'
import { openDatabase } from '../src/server/db'
import { feeds } from '../src/server/db/schema'
import { enrichYouTubeDurations } from '../src/server/fetch/youtube-duration'
import { repoRoot } from '../src/server/repo-root'

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}

const limit = arg('limit') === undefined ? undefined : Number(arg('limit'))
const delayMs = arg('delay') === undefined ? 250 : Number(arg('delay'))

const handle = openDatabase(process.env.READER_DB_PATH ?? join(repoRoot, 'data', 'reader.sqlite'))
const youTubeFeeds = handle.db
  .select({ id: feeds.id, title: feeds.title, feedUrl: feeds.feedUrl })
  .from(feeds)
  .all()
  .filter((feed) => isYouTubeFeedUrl(feed.feedUrl))

const total = { fromCaption: 0, fetched: 0, unknown: 0, pending: 0, failed: 0 }
for (const feed of youTubeFeeds) {
  const result = await enrichYouTubeDurations({
    handle,
    feedId: feed.id,
    publishedSince: null,
    limit,
    delayMs,
  })
  total.fromCaption += result.fromCaption
  total.fetched += result.fetched
  total.unknown += result.unknown
  total.pending += result.pending
  total.failed += result.failed
  if (result.fromCaption + result.fetched + result.unknown + result.pending + result.failed > 0) {
    console.log(
      `${feed.title}: captions ${result.fromCaption}, fetched ${result.fetched}, ` +
        `no length ${result.unknown}, pending ${result.pending}, failed ${result.failed}`,
    )
  }
}
console.log(
  `done: ${youTubeFeeds.length} YouTube feeds; captions ${total.fromCaption}, ` +
    `fetched ${total.fetched}, no length ${total.unknown}, pending ${total.pending}, ` +
    `failed ${total.failed}`,
)
handle.sqlite.close()
