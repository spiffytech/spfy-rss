import { createSignal } from 'solid-js'

import { timeAgo } from '../shared/util'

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
  setNow(Date.now())
  if (timer === undefined) {
    timer = setInterval(() => setNow(Date.now()), 30_000)
  }
  return () => {
    if (timer !== undefined) clearInterval(timer)
    timer = undefined
  }
}

/** Current time, reactive on the client and fresh per call during SSR. */
export const currentTime = (): number => (typeof window === 'undefined' ? Date.now() : now())

/** Relative-time label that ticks as the wall clock advances. */
export const timeAgoNow = (ms: number): string => timeAgo(ms, currentTime())
