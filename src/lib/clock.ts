import { createSignal } from 'solid-js'

import { friendlyDate, timeAgo } from '../shared/util'

/**
 * Shared wall clock for relative-time labels.
 *
 * Relative labels are computed from `Date.now()`, so a label only changes when
 * its input changes. A feed's newest-unread timestamp stays fixed between polls,
 * which left "2m" on screen while the item had aged to 19m. Reading this signal
 * makes every label recompute as the minute turns.
 *
 * Server renders read `Date.now()` directly: a module-level timestamp would be
 * frozen at first import and drift for the life of the process.
 */
const [now, setNow] = createSignal(Date.now())
let timer: ReturnType<typeof setInterval> | undefined

/** Start the shared clock (one timer per page); returns cleanup. */
export const startClock = (): (() => void) => {
  const tick = (): void => {
    setNow(Date.now())
  }
  tick()
  if (timer === undefined) {
    timer = setInterval(tick, 30_000)
  }
  // A hidden tab may throttle or freeze timers; returning must refresh labels
  // immediately rather than waiting for the next interval tick.
  document.addEventListener('visibilitychange', tick)
  addEventListener('pageshow', tick)
  document.addEventListener('resume', tick)
  return () => {
    document.removeEventListener('visibilitychange', tick)
    removeEventListener('pageshow', tick)
    document.removeEventListener('resume', tick)
    if (timer !== undefined) clearInterval(timer)
    timer = undefined
  }
}

/** Current time, reactive on the client and fresh per call during SSR. */
export const currentTime = (): number => (typeof window === 'undefined' ? Date.now() : now())

/** Relative-time label that ticks as the wall clock advances. */
export const timeAgoNow = (ms: number): string => timeAgo(ms, currentTime())

/**
 * Ref callback for a relative-time label's tooltip: a friendly absolute date.
 * Solid adopts server-rendered attributes during hydration without re-running
 * their expressions, so the SSR title would keep the server's locale and time
 * zone; writing it from the ref restores the browser's.
 */
export const friendlyDateRef =
  (ms: number | null) =>
  (element: HTMLElement): void => {
    const title = ms === null ? '' : friendlyDate(ms)
    if (title) element.title = title
    else element.removeAttribute('title')
  }
