/**
 * Server-side error reporting. Every call goes through this wrapper so the
 * Honeybadger configuration lives in one place and missing reporting is loud
 * instead of a silent no-op.
 */
import { configureServerErrors, type ServerErrorContext } from '@solidjs/web'
import Honeybadger from '@honeybadger-io/js'

import { BUILD_ID } from '../shared/build'

type ErrorContext = Record<string, unknown>

interface ReportingState {
  configured: boolean
  warned: boolean
  serverErrorsInstalled: boolean
}

const STATE_KEY = Symbol.for('spfy-rss.error-reporting')

// On globalThis so the dev server, a bundled server build and the compiled
// binary share "configured once per process" even when the module appears in
// more than one chunk.
const state = (): ReportingState => {
  const g = globalThis as Record<symbol, ReportingState | undefined>
  g[STATE_KEY] ??= { configured: false, warned: false, serverErrorsInstalled: false }
  return g[STATE_KEY]
}

export function configureErrorReporting(apiKey = process.env.HONEYBADGER_API_KEY): boolean {
  const s = state()
  if (s.configured) return true
  if (!apiKey) {
    if (!s.warned) {
      s.warned = true
      console.warn('Error reporting: not configured (HONEYBADGER_API_KEY is unset)')
    }
    return false
  }
  Honeybadger.configure({
    apiKey,
    environment: process.env.NODE_ENV === 'production' ? 'production' : 'development',
    revision: BUILD_ID,
    // A key is opt-in: tests and local checkouts leave it unset, while any
    // configured process should not lose errors just because NODE_ENV is
    // development.
    developmentEnvironments: [],
  })
  s.configured = true
  console.log('Error reporting: configured')
  return true
}

export function reportError(error: unknown, context: ErrorContext = {}): void {
  if (!state().configured) {
    const { task, ...rest } = context
    console.error(task ?? 'Unreported error', error, rest)
    return
  }
  const err = error instanceof Error ? error : new Error(String(error))
  const task = typeof context.task === 'string' ? context.task : undefined
  const message = err.message || err.name
  Honeybadger.notify(err, {
    name: task ? `${task}: ${message}` : message,
    context,
  })
}

const errorContext = (context: ServerErrorContext): ErrorContext => ({
  task: `http ${context.kind}`,
  kind: context.kind,
  handling: context.handling,
  ...(context.boundary ? { boundary: context.boundary } : {}),
  ...(context.boundaryPath ? { boundaryPath: context.boundaryPath } : {}),
  ...(context.ownerPath ? { ownerPath: context.ownerPath } : {}),
  ...(context.functionId ? { functionId: context.functionId } : {}),
  ...(context.event
    ? {
        method: context.event.request.method,
        path: new URL(context.event.request.url).pathname,
      }
    : {}),
})

/** Hook Solid's handled production failures (renders, RPC, middleware). */
export function installServerErrorReporting(): void {
  const s = state()
  if (s.serverErrorsInstalled) return
  s.serverErrorsInstalled = true
  configureServerErrors({
    onError(error, context) {
      if (error instanceof Response) return
      reportError(error, errorContext(context))
    },
  })
}

/** Test seam: reset module state without touching the real Honeybadger client. */
export function resetErrorReportingForTests(): void {
  const g = globalThis as Record<symbol, ReportingState | undefined>
  delete g[STATE_KEY]
}
