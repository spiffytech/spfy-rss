import { expect, test } from 'bun:test'

import {
  readSession,
  SESSION_TOUCH_MS,
  sessionNeedsRefresh,
  signSession,
  signupOpen,
  verifyLogin,
} from '../src/server/auth'
import { openDatabase } from '../src/server/db'
import { epochMs, newUserId } from '../src/shared/ids'

const NOW = 1_760_000_000_000

function seed(passwordHash: string) {
  const handle = openDatabase(':memory:')
  handle.sqlite.run(
    'INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)',
    [newUserId(epochMs(NOW)), 'spiffy', passwordHash, NOW],
  )
  return handle
}

test('a reserved account with no password cannot log in', () => {
  // `''` is the sentinel the import and the test seeder write. It used to reach
  // verifySync, which throws — a 500 on the login path that confirms the name.
  const handle = seed('')
  expect(verifyLogin(handle, 'spiffy', 'anything')).toBeNull()
  handle.sqlite.close()
})

test('a corrupt hash is a failed login, not an exception', () => {
  const handle = seed('$argon2id$not-a-real-hash')
  expect(() => verifyLogin(handle, 'spiffy', 'anything')).not.toThrow()
  expect(verifyLogin(handle, 'spiffy', 'anything')).toBeNull()
  handle.sqlite.close()
})

test('a real credential verifies in both directions', () => {
  const handle = seed(Bun.password.hashSync('hunter2'))
  expect(verifyLogin(handle, 'spiffy', 'hunter2')?.username).toBe('spiffy')
  expect(verifyLogin(handle, 'spiffy', 'wrong')).toBeNull()
  handle.sqlite.close()
})

test('a missing account costs the same work as a wrong password', () => {
  const handle = seed(Bun.password.hashSync('hunter2'))
  const started = performance.now()
  expect(verifyLogin(handle, 'nobody', 'x')).toBeNull()
  // The decoy argon2 verify is what makes this take time; a bare "no such user"
  // return would come back in microseconds and read as a list of real names.
  expect(performance.now() - started).toBeGreaterThan(1)
  handle.sqlite.close()
})

test('a session cannot be signed without SESSION_SECRET', () => {
  const saved = process.env.SESSION_SECRET
  delete process.env.SESSION_SECRET
  try {
    expect(() => signSession({ id: newUserId(epochMs(NOW)), username: 'spiffy' })).toThrow(
      'SESSION_SECRET',
    )
  } finally {
    process.env.SESSION_SECRET = saved
  }
})

test('a session cookie slides only once past the touch window', () => {
  const now = Date.now()
  const user = { id: newUserId(epochMs(now)), username: 'spiffy' }
  const session = readSession(signSession(user, now))
  expect(session?.user).toEqual(user)
  expect(sessionNeedsRefresh(session!, now + SESSION_TOUCH_MS - 1)).toBe(false)
  expect(sessionNeedsRefresh(session!, now + SESSION_TOUCH_MS)).toBe(true)
})

test('the first signup bootstraps the instance; after that it is closed', () => {
  const saved = process.env.SIGNUP_FIRST_ONLY
  delete process.env.SIGNUP_FIRST_ONLY
  try {
    const empty = openDatabase(':memory:')
    expect(signupOpen(empty)).toBe(true)
    empty.sqlite.close()

    const claimed = seed('')
    expect(signupOpen(claimed)).toBe(false)

    process.env.SIGNUP_FIRST_ONLY = '0'
    expect(signupOpen(claimed)).toBe(true)
    claimed.sqlite.close()
  } finally {
    if (saved === undefined) delete process.env.SIGNUP_FIRST_ONLY
    else process.env.SIGNUP_FIRST_ONLY = saved
  }
})
