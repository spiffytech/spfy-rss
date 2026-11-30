/**
 * Back/forward intent, the only authentication for the "Recently read" mode.
 *
 * An ordinary open, reload, or sidebar click must not show old reads. The
 * browser says which of those happened: `popstate` for an in-app history move,
 * and the Navigation Timing entry for a fresh document. Both are read once at
 * the moment of navigation and never persisted.
 */
import { filterIdentity, parseFilterFromUrl } from '../shared/filter'

/** A popstate target that no view change consumes this soon is stale. */
const INTENT_TTL_MS = 1_500

let pending: { view: string; at: number } | null = null

const viewOf = (): string => {
  const raw: Record<string, string> = {}
  new URLSearchParams(location.search).forEach((value, key) => {
    raw[key] = value
  })
  return filterIdentity(parseFilterFromUrl(raw))
}

/** Register the in-app listener. Returns the cleanup. */
export const watchNavIntent = (): (() => void) => {
  if (typeof window === 'undefined') return () => {}
  const onPopState = (): void => {
    pending = { view: viewOf(), at: Date.now() }
  }
  addEventListener('popstate', onPopState)
  return () => removeEventListener('popstate', onPopState)
}

/**
 * Did the next view change arrive from back/forward? Consumes the pending
 * intent, and only when it names this view — a popstate that lands on the same
 * view identity must not leak into a later ordinary navigation.
 */
export const consumeBackForward = (view: string): boolean => {
  if (pending === null) return false
  const { view: target, at } = pending
  pending = null
  return Date.now() - at <= INTENT_TTL_MS && target === view
}

/** A fresh document reached by back/forward rather than a load or reload. */
export const navigationWasBackForward = (): boolean => {
  if (typeof window === 'undefined' || typeof performance === 'undefined') return false
  const entries = performance.getEntriesByType?.('navigation') as
    PerformanceNavigationTiming[] | undefined
  const type = entries?.[0]?.type
  if (type !== undefined) return isBackForwardType(type)
  // Deprecated fallback for browsers without the Navigation Timing entry:
  // 2 is TYPE_BACK_FORWARD.
  const legacy = performance as Performance & { navigation?: { type?: number } }
  return legacy.navigation?.type === 2
}

/** The Navigation Timing type that means a history move, not a load/reload. */
export const isBackForwardType = (type: string | undefined): boolean => type === 'back_forward'
