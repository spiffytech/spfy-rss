/**
 * The app's one DB handle: where it opens from, and what `resetAppDb` does to
 * it. Both matter to the test suite, which runs several files against one
 * process and must not share a database by accident.
 */
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { appDb, appDbPath, resetAppDb } from '../src/server/db-app'
import { users } from '../src/server/db/schema'
import { epochMs, newUserId } from '../src/shared/ids'

test('appDbPath follows READER_DB_PATH and falls back beside package.json', () => {
  const saved = process.env.READER_DB_PATH
  try {
    process.env.READER_DB_PATH = '/tmp/wherever.sqlite'
    expect(appDbPath()).toBe('/tmp/wherever.sqlite')
    delete process.env.READER_DB_PATH
    expect(appDbPath().endsWith(join('data', 'reader.sqlite'))).toBe(true)
  } finally {
    if (saved === undefined) delete process.env.READER_DB_PATH
    else process.env.READER_DB_PATH = saved
  }
})

test('resetAppDb closes the handle and forgets it', () => {
  const saved = process.env.READER_DB_PATH
  process.env.READER_DB_PATH = ':memory:'
  try {
    resetAppDb()
    const first = appDb()
    first.db
      .insert(users)
      .values({
        id: newUserId(epochMs(Date.now())),
        username: 'lonely',
        passwordHash: '',
        createdAt: epochMs(Date.now()),
      })
      .run()
    expect(first.db.select().from(users).all()).toHaveLength(1)

    resetAppDb()
    const second = appDb()
    expect(second).not.toBe(first)
    expect(second.db.select().from(users).all()).toHaveLength(0)
    // The old handle is closed, not left open behind us.
    expect(() => first.db.select().from(users).all()).toThrow()
  } finally {
    resetAppDb()
    if (saved === undefined) delete process.env.READER_DB_PATH
    else process.env.READER_DB_PATH = saved
  }
})
