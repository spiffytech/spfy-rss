/**
 * How a client-side read failed and whether a failure deserves reporting.
 *
 * Kept separate from the reader so the browser error hook can classify
 * failures without loading the reader's module graph on every page.
 */

export type ReadFailureKind = 'offline' | 'stale' | 'unauthenticated' | 'forbidden' | 'fault'

export type ReadOutcome<T> =
  { ok: true; value: T } | { ok: false; kind: ReadFailureKind; error: unknown }

/** A rejection's status, whether it arrives as a Response or a wrapped error. */
export const statusOf = (error: unknown): number | null => {
  if (error instanceof Response) return error.status
  const status = (error as { status?: unknown } | null)?.status
  return typeof status === 'number' ? status : null
}

export const classifyReadFailure = (
  error: unknown,
  options: { staleClient?: boolean } = {},
): ReadFailureKind => {
  const status = statusOf(error)
  const unknownFn = (error as { unknownFunction?: unknown } | null)?.unknownFunction === true
  if (status === 401) return 'unauthenticated'
  if (status === 403) return 'forbidden'
  if (options.staleClient || unknownFn) return 'stale'
  if (status === 502 || status === 503 || status === 504) return 'offline'
  if (status === null && error instanceof TypeError) return 'offline'
  return 'fault'
}

/**
 * Whether the browser error hook should report this failure to Honeybadger.
 *
 * Connectivity, skew, auth and server failures are already visible to the
 * reader or reported by the server; only genuine client-side faults need a
 * new report.
 */
export const shouldReportClientError = (error: unknown): boolean => {
  const kind = classifyReadFailure(error)
  if (
    kind === 'offline' ||
    kind === 'stale' ||
    kind === 'unauthenticated' ||
    kind === 'forbidden'
  ) {
    return false
  }
  const status = statusOf(error)
  if (status !== null && status >= 500 && status <= 599) return false
  return true
}
