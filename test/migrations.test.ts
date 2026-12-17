import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import { migrate } from 'drizzle-orm/bun-sqlite/migrator'

import { openDatabase } from '../src/server/db'
import { MIGRATIONS } from '../src/server/db/migrations.generated'
import { repoRoot } from '../src/server/repo-root'

describe('embedded migrations', () => {
  test('generated module matches the drizzle folder', () => {
    const drizzleDir = join(repoRoot, 'drizzle')
    const journal = JSON.parse(readFileSync(join(drizzleDir, 'meta', '_journal.json'), 'utf8')) as {
      entries: Array<{ tag: string; when: number }>
    }
    const fromFolder = journal.entries.map((entry) => {
      const sql = readFileSync(join(drizzleDir, `${entry.tag}.sql`), 'utf8')
      return {
        tag: entry.tag,
        when: entry.when,
        hash: createHash('sha256').update(sql).digest('hex'),
        sql,
      }
    })
    expect(MIGRATIONS).toEqual(fromFolder)
  })

  test('applying migrations twice is a no-op', () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), 'migrations-')), 'reader.sqlite')
    const first = openDatabase(dbPath)
    const count = first.sqlite
      .query<{ n: number }, []>('SELECT count(*) AS n FROM "__drizzle_migrations"')
      .get()!.n
    expect(count).toBe(MIGRATIONS.length)
    first.sqlite.close()

    const second = openDatabase(dbPath)
    const again = second.sqlite
      .query<{ n: number }, []>('SELECT count(*) AS n FROM "__drizzle_migrations"')
      .get()!.n
    expect(again).toBe(MIGRATIONS.length)
    expect(
      second.sqlite
        .query<{ n: number }, []>(
          "SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='users'",
        )
        .get()!.n,
    ).toBe(1)
    second.sqlite.close()
  })

  test('continues a database created by the old folder-based migrator', () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), 'migrations-old-')), 'reader.sqlite')
    const old = new Database(dbPath, { create: true })
    migrate(drizzle(old), { migrationsFolder: join(repoRoot, 'drizzle') })
    old.close()

    const handle = openDatabase(dbPath)
    expect(
      handle.sqlite
        .query<{ n: number }, []>('SELECT count(*) AS n FROM "__drizzle_migrations"')
        .get()!.n,
    ).toBe(MIGRATIONS.length)
    expect(
      handle.sqlite
        .query<{ n: number }, []>(
          "SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='users'",
        )
        .get()!.n,
    ).toBe(1)
    handle.sqlite.close()
  })
})
