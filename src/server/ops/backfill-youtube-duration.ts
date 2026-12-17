/**
 * One-off (re-runnable) backfill of `entries.duration_seconds` for YouTube
 * feeds. Lengths already present in BazQux's `<figcaption>Time: …</figcaption>`
 * are read from the stored body; the rest are fetched from YouTube.
 *
 * Shared by `scripts/backfill-youtube-duration.ts` and the compiled binary's
 * `backfill-youtube-duration` subcommand. `--limit` caps network fetches per
 * feed (caption parses are free). Re-run after a failure: rows that failed stay
 * null and are picked up again.
 */
import { isYouTubeFeedUrl } from '../../lib/display/youtube'
import { openDatabase } from '../db'
import { appDbPath } from '../db-app'
import { feeds } from '../db/schema'
import { enrichYouTubeDurations } from '../fetch/youtube-duration'

const arg = (args: string[], name: string): string | undefined => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : undefined
}

export const runBackfillYouTubeDuration = async (args: string[]): Promise<number> => {
  const limitArg = arg(args, 'limit')
  const delayArg = arg(args, 'delay')
  const limit = limitArg === undefined ? undefined : Number(limitArg)
  const delayMs = delayArg === undefined ? 250 : Number(delayArg)

  const handle = openDatabase(appDbPath())
  try {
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
      if (
        result.fromCaption + result.fetched + result.unknown + result.pending + result.failed >
        0
      ) {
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
    return 0
  } finally {
    handle.sqlite.close()
  }
}
