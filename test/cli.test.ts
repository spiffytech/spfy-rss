import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { runCli } from '../src/server/cli'
import { openDatabase } from '../src/server/db'
import { runSetPassword } from '../src/server/ops/set-password'

const saved = new Map<string, string | undefined>()
const setEnv = (key: string, value: string) => {
  if (!saved.has(key)) saved.set(key, process.env[key])
  process.env[key] = value
}

afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  saved.clear()
})

test('no arguments means serve, and an unknown command fails with usage', async () => {
  expect(await runCli([])).toBeNull()
  expect(await runCli(['not-a-command'])).toBe(2)
})

test('healthcheck exits 0 only when /health answers 2xx', async () => {
  let status = 200
  const server = Bun.serve({ port: 0, fetch: () => new Response(null, { status }) })
  setEnv('PORT', String(server.port))

  expect(await runCli(['healthcheck'])).toBe(0)
  status = 503
  expect(await runCli(['healthcheck'])).toBe(1)

  server.stop(true)
  expect(await runCli(['healthcheck'])).toBe(1)
})

test('set-password updates the user hash and rejects bad input', async () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'cli-password-')), 'reader.sqlite')
  setEnv('READER_DB_PATH', dbPath)
  const handle = openDatabase(dbPath)
  handle.sqlite.run(
    'INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)',
    ['user-1', 'alice', '', 1],
  )
  handle.sqlite.close()

  expect(await runSetPassword([], () => 'correct horse')).toBe(2)
  expect(await runSetPassword(['alice'], () => 'short')).toBe(1)
  expect(await runSetPassword(['nobody'], () => 'correct horse')).toBe(1)
  expect(await runSetPassword(['alice'], () => 'correct horse\n')).toBe(0)

  const read = openDatabase(dbPath)
  try {
    const row = read.sqlite
      .query<{ password_hash: string }, []>(
        "SELECT password_hash FROM users WHERE username = 'alice'",
      )
      .get()!
    expect(Bun.password.verifySync('correct horse', row.password_hash)).toBe(true)
  } finally {
    read.sqlite.close()
  }
})

test('backfill-youtube-duration runs through the CLI dispatcher', async () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'cli-backfill-')), 'reader.sqlite')
  setEnv('READER_DB_PATH', dbPath)
  expect(await runCli(['backfill-youtube-duration'])).toBe(0)
})
