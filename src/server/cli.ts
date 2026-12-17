/**
 * CLI subcommands carried by both the source entry and the compiled binary.
 * No arguments means "serve"; anything else is a one-shot maintenance command
 * that exits with a status code.
 */
import { runBackfillYouTubeDuration } from './ops/backfill-youtube-duration'
import { runSetPassword } from './ops/set-password'
import { serverPort } from './server-app'

const USAGE = `usage: spfy-rss [healthcheck | set-password <username> | backfill-youtube-duration [--limit N] [--delay ms]]`

const healthcheck = async (): Promise<number> => {
  try {
    const response = await fetch(`http://127.0.0.1:${serverPort()}/health`, {
      signal: AbortSignal.timeout(5_000),
    })
    return response.ok ? 0 : 1
  } catch {
    return 1
  }
}

export const runCli = async (argv: string[]): Promise<number | null> => {
  if (argv.length === 0) return null
  const [command, ...args] = argv
  switch (command) {
    case 'healthcheck':
      return healthcheck()
    case 'set-password':
      return runSetPassword(args)
    case 'backfill-youtube-duration':
      return runBackfillYouTubeDuration(args)
    default:
      console.error(USAGE)
      return 2
  }
}
