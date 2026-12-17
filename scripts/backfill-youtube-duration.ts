/**
 * Source-script form of `spfy-rss backfill-youtube-duration [--limit N] [--delay ms]`.
 */
import { runBackfillYouTubeDuration } from '../src/server/ops/backfill-youtube-duration'

process.exit(await runBackfillYouTubeDuration(process.argv.slice(2)))
