/**
 * Failed-login limiter. Brute force is the only attack on this app's auth: one
 * password per account, no reset flow, no third-party sign-in. The limiter
 * refuses to run a login whose keys are over their allowance, so guessing costs
 * the attacker time instead of costing us argon2 work on every attempt.
 *
 * Three keys, because each protects a different thing:
 *  - per (username, ip): one source guessing one account;
 *  - per ip: one source trying many accounts;
 *  - per username: many sources against one account.
 *
 * The username key is the loosest, since it is also the one an attacker trips on
 * purpose to lock a legitimate user out. It only closes after real distributed
 * effort, and a successful login clears all three.
 */
export type LoginLimiter = {
  /** 0 when the attempt may run, otherwise how long to wait before it may. */
  retryAfterMs(username: string, ip: string, now?: number): number
  /** Record a failed attempt. */
  failed(username: string, ip: string, now?: number): void
  /** Record a successful login: this attempt's keys start over. */
  passed(username: string, ip: string): void
}

const WINDOW_MS = 15 * 60_000
/** Above this many tracked keys, the ones whose window has expired are dropped:
 *  a caller who rotates names or addresses must not be able to grow the map
 *  without end. */
const PRUNE_AT = 10_000

const LIMITS: Array<{ key: (username: string, ip: string) => string; max: number }> = [
  { key: (username) => `u:${username}`, max: 25 },
  { key: (_username, ip) => `i:${ip}`, max: 60 },
  { key: (username, ip) => `ui:${username}\u0000${ip}`, max: 10 },
]

type Window = { start: number; count: number }

export const createLoginLimiter = (): LoginLimiter => {
  const windows = new Map<string, Window>()

  // The window counts from the first failure in it, so an attacker cannot reset
  // their own clock by waiting a beat between guesses.
  const slot = (key: string, now: number): Window => {
    const found = windows.get(key)
    if (found && now - found.start < WINDOW_MS) return found
    if (windows.size >= PRUNE_AT) {
      for (const [stale, window] of windows)
        if (now - window.start >= WINDOW_MS) windows.delete(stale)
      // Still full of live windows: drop the oldest rather than grow past the
      // ceiling. Eviction costs those keys their count, which is the right
      // trade — no caller gets to size our memory.
      while (windows.size >= PRUNE_AT) windows.delete(windows.keys().next().value!)
    }
    const fresh = { start: now, count: 0 }
    windows.set(key, fresh)
    return fresh
  }

  return {
    retryAfterMs(username, ip, now = Date.now()) {
      const name = username.toLowerCase()
      let wait = 0
      for (const limit of LIMITS) {
        // A lookup only: asking whether an attempt may run must not track it.
        const window = windows.get(limit.key(name, ip))
        if (window && now - window.start < WINDOW_MS && window.count >= limit.max) {
          wait = Math.max(wait, window.start + WINDOW_MS - now)
        }
      }
      return wait
    },
    failed(username, ip, now = Date.now()) {
      const name = username.toLowerCase()
      for (const limit of LIMITS) slot(limit.key(name, ip), now).count += 1
    },
    passed(username, ip) {
      const name = username.toLowerCase()
      for (const limit of LIMITS) windows.delete(limit.key(name, ip))
    },
  }
}

/** The process-wide limiter the login action consults. */
export const loginLimiter = createLoginLimiter()
