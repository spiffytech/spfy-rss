import { appDb, resetAppDb } from './server/db-app'
import { configureErrorReporting, reportError } from './server/observability'
import { startScheduler as launchScheduler } from './server/scheduler'

/**
 * Long-lived background work: the feed scheduler.
 *
 * Called from `server.ts` before serving (one process owns the SQLite file in
 * prod), and from `src/startup-cli.ts` in dev, where Vite owns the web server
 * and this runs as its own watched process — HMR must never reload the
 * scheduler into a second concurrent loop.
 */
const g = globalThis as typeof globalThis & {
  __readerSchedulerStop?: (() => Promise<void>) | null
}

const shutdownHooks: Array<() => void | Promise<void>> = []

/** Register work that must finish before the process exits (for example draining HTTP). */
export const registerShutdownHook = (hook: () => void | Promise<void>): void => {
  shutdownHooks.push(hook)
}

export const startScheduler = (): void => {
  configureErrorReporting()

  // Guarded so an accidental double call (a reload, a second entry) cannot
  // stack loops; the second caller is a no-op rather than an error.
  if (g.__readerSchedulerStop !== undefined) return

  try {
    g.__readerSchedulerStop = launchScheduler({ handle: appDb() })
    // null means the scheduler declined to run (disabled by config) and has
    // already said why — do not announce it as running.
    if (g.__readerSchedulerStop) console.log('Feed scheduler running')
  } catch (error) {
    reportError(error, { task: 'scheduler start' })
    g.__readerSchedulerStop = null
  }

  // Registering a signal handler replaces the default "die on SIGTERM", so the
  // handler has to drain and exit itself: `docker stop` (and a test harness)
  // would otherwise wait out the kill timeout on a process that only paused
  // its loop.
  let shuttingDown = false
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    // Do not let a stuck request outlive the container's stop grace period.
    const force = setTimeout(() => process.exit(0), 8_000)
    force.unref?.()

    const stop = g.__readerSchedulerStop
    g.__readerSchedulerStop = null
    try {
      await stop?.()
    } catch (error) {
      reportError(error, { task: 'shutdown scheduler' })
    }
    for (const hook of shutdownHooks.splice(0)) {
      try {
        await hook()
      } catch (error) {
        reportError(error, { task: 'shutdown hook' })
      }
    }
    try {
      resetAppDb()
    } catch (error) {
      reportError(error, { task: 'shutdown database' })
    }
    clearTimeout(force)
    process.exit(0)
  }

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      void shutdown()
    })
  }
}
