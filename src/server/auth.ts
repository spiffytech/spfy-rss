/**
 * Session auth: one HMAC-signed cookie, no sessions table (two accounts don't
 * pay for mid-TTL revocation). Passwords verify with argon2id (set via
 * scripts/set-password.ts).
 *
 * The second half of this module is the server-function gate. Server functions
 * are reachable directly at `/_server`, so middleware's redirect is not enough:
 * every export authorizes itself through `authed()`.
 */
import { timingSafeEqual } from 'node:crypto'

import { getRequestEvent } from '@solidjs/web'
import { eq } from 'drizzle-orm'
import * as v from 'valibot'

import type { UserId } from '../shared/ids'
import type { CookieJar } from './cookies'
import type { ReaderHandle } from './db'
import { users } from './db/schema'

export type SessionUser = { id: UserId; username: string }

export const SESSION_COOKIE = 'reader_session'
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000

/**
 * How stale a visit must be before the sliding expiry is refreshed.
 *
 * Derived from the cookie's own expiry (issued at `exp - SESSION_TTL_MS`), so
 * an active request inside the window writes no cookie at all.
 */
export const SESSION_TOUCH_MS = 5 * 60 * 1000

export function sessionSecret(): string {
  const fromEnv = process.env.SESSION_SECRET
  // Required in every run, not just production: the old dev fallback was a
  // literal in the repository, which made every cookie on a misconfigured
  // deploy forgeable. server.ts reads it at boot so a misconfigured deploy
  // fails to start instead of failing on the first request.
  if (!fromEnv) throw new Error('SESSION_SECRET is required (set it in the environment or .env)')
  return fromEnv
}

function hmac(payload: string): string {
  // Bun's HMAC entry point: CryptoHasher with a secret key.
  return new Bun.CryptoHasher('sha256', sessionSecret()).update(payload).digest('base64url')
}

export function signSession(user: SessionUser, now = Date.now()): string {
  const payload = Buffer.from(
    JSON.stringify({ id: user.id, username: user.username, exp: now + SESSION_TTL_MS }),
  ).toString('base64url')
  return `${payload}.${hmac(payload)}`
}

export type SessionRecord = { user: SessionUser; expiresAt: number }

export function readSession(cookie: string | undefined): SessionRecord | null {
  if (!cookie) return null
  const dot = cookie.lastIndexOf('.')
  if (dot < 0) return null
  const payload = cookie.slice(0, dot)
  const signature = cookie.slice(dot + 1)
  const expected = hmac(payload)
  const a = Buffer.from(signature)
  const b = Buffer.from(expected)
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      id: string
      username: string
      exp: number
    }
    if (typeof data.exp !== 'number' || data.exp < Date.now()) return null
    return {
      user: { id: data.id as UserId, username: data.username },
      expiresAt: data.exp,
    }
  } catch {
    return null
  }
}

/** True once the cookie is older than the touch interval and should slide. */
export function sessionNeedsRefresh(session: SessionRecord, now = Date.now()): boolean {
  const issuedAt = session.expiresAt - SESSION_TTL_MS
  return now - issuedAt >= SESSION_TOUCH_MS
}

export function sessionCookieOptions(): {
  httpOnly: true
  sameSite: 'lax'
  path: '/'
  maxAge: number
  secure: boolean
} {
  return {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: SESSION_TTL_MS / 1000,
    secure: process.env.NODE_ENV === 'production',
  }
}

/**
 * A real argon2id hash of a throwaway string, verified against when the account
 * does not exist. Without it, a guess for a missing name returns in
 * microseconds while a guess for a real one costs an argon2 run — which reads
 * as a list of the usernames that exist.
 */
let timingDecoy: string | null = null
const spendVerifyTime = (): void => {
  timingDecoy ??= Bun.password.hashSync('timing decoy', { algorithm: 'argon2id' })
  try {
    Bun.password.verifySync('timing decoy', timingDecoy)
  } catch {
    // a decoy that cannot be verified is still a failed attempt
  }
}

/** Verify a login attempt. Returns the user or null (never reveals which). */
export function verifyLogin(
  handle: ReaderHandle,
  username: string,
  password: string,
): SessionUser | null {
  const row = handle.db
    .select({ id: users.id, username: users.username, passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.username, username.toLowerCase()))
    .get()
  if (!row) {
    spendVerifyTime()
    return null
  }
  // `''` is the reserved-name sentinel (a username claimed by the import or the
  // test seeder, with no password yet). Anything that is not an argon2 hash is
  // "no credential": `verifySync` throws on it, and an uncaught throw here is a
  // 500 that confirms the username exists.
  if (!row.passwordHash.startsWith('$argon2')) return null
  let ok: boolean
  try {
    ok = Bun.password.verifySync(password, row.passwordHash)
  } catch {
    // A truncated or otherwise corrupt hash is a failed login, not a 500.
    ok = false
  }
  return ok ? { id: row.id, username: row.username } : null
}

/**
 * May a visitor create an account right now? `SIGNUP_FIRST_ONLY=1` (the
 * default) allows exactly the signup that bootstraps an instance with no
 * accounts and is closed afterwards; `0` opens registration to anyone.
 */
/** Values of `SIGNUP_FIRST_ONLY` that mean "anyone may register". */
const OPEN_SIGNUP_VALUES = ['0', 'false', 'no', 'off']

export const signupOpen = (handle: ReaderHandle): boolean =>
  OPEN_SIGNUP_VALUES.includes((process.env.SIGNUP_FIRST_ONLY ?? '').toLowerCase()) ||
  handle.db.select({ id: users.id }).from(users).limit(1).get() === undefined

// ---- The server-function gate ----

/** A failure the caller sees as an HTTP status rather than a 500. */
export class HttpError extends Error {
  status: number

  constructor(status: number, message?: string) {
    super(message ?? `HTTP ${status}`)
    this.name = 'HttpError'
    this.status = status
  }
}

/** The request event, or a loud failure if called outside a request scope. */
export const requestEvent = () => {
  const event = getRequestEvent()
  if (!event) throw new Error('Not in a request scope')
  return event
}

/** The cookie jar middleware attached to this request. */
export const cookieJar = (): CookieJar => requestEvent().locals.cookies

export const currentUser = (): SessionUser | null => getRequestEvent()?.locals.user ?? null

export const requireUser = (): SessionUser => {
  const user = currentUser()
  if (!user) throw new HttpError(401, 'Not authenticated')
  return user
}

/**
 * Wraps a server function so a failure reaches the client as an HTTP status
 * rather than a 500: the RPC transport turns a thrown `Response` into its
 * status, and an `HttpError` into that same Response. Everything else is a real
 * bug and stays a 500.
 */
export const guarded =
  <A extends unknown[], R>(fn: (...args: A) => R) =>
  async (...args: A): Promise<Awaited<R>> => {
    try {
      return await fn(...args)
    } catch (error) {
      if (error instanceof HttpError) throw new Response(null, { status: error.status })
      throw error
    }
  }

/**
 * Wraps a server function so it receives the authenticated user in place of a
 * "current user" lookup, and rejects anonymous calls.
 *
 *   export const setStarred = authed(async ({ user }, ids, starred) => …)
 */
export const authed = <A extends unknown[], R>(
  fn: (context: { user: SessionUser }, ...args: A) => R,
) =>
  guarded(async (...args: A): Promise<Awaited<R>> => {
    const user = requireUser()
    return await fn({ user }, ...args)
  })

/**
 * Runtime validation for anything crossing the RPC boundary. Arguments arrive
 * from the wire, so a typed signature proves nothing about what was sent.
 */
export const parse = <T>(
  schema: v.BaseSchema<unknown, T, v.BaseIssue<unknown>>,
  value: unknown,
): T => {
  const result = v.safeParse(schema, value)
  if (!result.success) {
    const message = result.issues.map((issue) => issue.message).join('; ')
    throw new HttpError(400, `Invalid input: ${message}`)
  }
  return result.output
}
