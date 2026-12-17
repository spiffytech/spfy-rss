/**
 * Database opener: bun:sqlite + Drizzle (query builder only, sync throughout).
 *
 * Pragmas are ported from the old prefs side-DB (our own code). Migrations are
 * generated from ./drizzle into ./migrations.generated.ts (drizzle-kit generate
 * + scripts/generate-migrations.ts), so both source and compiled builds apply
 * the same embedded SQL without reading a folder at runtime.
 *
 * `bun:sqlite` is externalized in vite.config.ts (ssr.external + the build's
 * rolldownOptions), so Vite leaves the import alone and Bun resolves it at
 * runtime.
 */
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { Database } from 'bun:sqlite'

import { drizzle } from 'drizzle-orm/bun-sqlite'
import { MIGRATIONS } from './migrations.generated'

function openBunDatabase(path: string): Database {
  // `create: true` makes the FILE, not its parent directory (the old prefs
  // side-DB mkdir'd first for exactly this reason).
  mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path, { create: true })
  // The file holds password hashes and the whole reading history: the owner
  // only. SQLite creates its journal and WAL beside it with the same mode.
  try {
    chmodSync(path, 0o600)
  } catch {
    // an in-memory database has nothing to chmod
  }
  return db
}

export function openDatabase(path: string): {
  sqlite: Database
  db: ReturnType<typeof drizzle>
} {
  const sqlite = openBunDatabase(path)
  applyPragmas(sqlite)
  const db = drizzle(sqlite)
  // SQLite cannot drop/rebuild a table that children reference while foreign
  // keys are ON, and the PRAGMA is a no-op inside the migrator's transaction.
  // Toggle it around the migration run (trusted, app-owned SQL), then restore.
  sqlite.run('PRAGMA foreign_keys = OFF')
  try {
    applyMigrations(sqlite)
  } finally {
    sqlite.run('PRAGMA foreign_keys = ON')
  }
  return { sqlite, db }
}

export type ReaderHandle = ReturnType<typeof openDatabase>

/**
 * Drizzle-compatible migrator over the embedded migration list. Keeps the same
 * `__drizzle_migrations` table, SHA-256 hashes and `when` ordering as
 * drizzle-orm/bun-sqlite/migrator, so databases created by the old folder-based
 * migrator continue seamlessly.
 */
function applyMigrations(sqlite: Database): void {
  sqlite.run(`CREATE TABLE IF NOT EXISTS "__drizzle_migrations" (
		id SERIAL PRIMARY KEY,
		hash text NOT NULL,
		created_at numeric
	)`)
  const last = sqlite
    .query<{ created_at: number }, []>(
      'SELECT id, hash, created_at FROM "__drizzle_migrations" ORDER BY created_at DESC LIMIT 1',
    )
    .get()
  const lastCreatedAt = last ? Number(last.created_at) : null
  const pending = MIGRATIONS.filter(
    (migration) => lastCreatedAt === null || lastCreatedAt < migration.when,
  )
  if (pending.length === 0) return

  sqlite.transaction(() => {
    for (const migration of pending) {
      for (const statement of migration.sql.split('--> statement-breakpoint')) {
        if (statement.trim() === '') continue
        sqlite.run(statement)
      }
      sqlite.run('INSERT INTO "__drizzle_migrations" ("hash", "created_at") VALUES (?, ?)', [
        migration.hash,
        migration.when,
      ])
    }
  })()
}

function applyPragmas(db: Database): void {
  for (const [pragma, value] of [
    ['journal_mode', 'WAL'],
    ['synchronous', 'NORMAL'],
    ['foreign_keys', 'ON'],
    ['temp_store', 'MEMORY'],
    ['cache_size', '-64000'],
    ['mmap_size', '536870912'],
    ['page_size', '32768'],
    ['busy_timeout', '5000'],
    ['wal_autocheckpoint', '10000'],
  ] as const) {
    db.run(`PRAGMA ${pragma} = ${value}`)
  }
}
