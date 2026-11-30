import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openDatabase } from '../src/server/db'
import { loadFromDump } from '../src/server/import/load'
import { verifyImport } from '../src/server/import/verify'
import { categories, entries, feedIcons, feeds, userPrefs, users } from '../src/server/db/schema'
import { epochMs, idTimestamp } from '../src/shared/ids'

const b64 = (bytes: number[]) => ({
  $bytes: Buffer.from(Uint8Array.from(bytes)).toString('base64'),
})

function writeDump(dir: string, tables: Record<string, unknown[]>): void {
  for (const [table, rows] of Object.entries(tables)) {
    writeFileSync(
      join(dir, `${table}.jsonl`),
      rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''),
    )
  }
}

/** Rows shaped exactly like dump.ts serializes Postgres output. */
function fixtureDump(): Record<string, unknown[]> {
  return {
    users: [
      { id: 1, username: 'spiffy', created_at: 1000 },
      { id: 2, username: 'test', created_at: 1001 },
    ],
    categories: [{ id: 10, user_id: 1, title: 'Tech', created_at: 2000 }],
    feeds: [
      {
        id: 100,
        user_id: 1,
        category_id: 10,
        title: 'Blog',
        feed_url: 'https://a.example/feed',
        site_url: 'https://a.example',
        etag_header: 'W/"x"',
        last_modified_header: 'Thu, 01 Jan 2026 00:00:00 GMT',
        checked_at: 5000,
        parsing_error_count: 2,
        created_at: 3000,
      },
    ],
    entries: [
      {
        id: 1000,
        user_id: 1,
        feed_id: 100,
        hash: 'h1',
        title: 'One',
        url: 'https://a.example/1',
        author: 'au',
        content: '<p>one</p>',
        published_at: 4000,
        created_at: 4001,
        changed_at: 4002,
        status: 'unread',
        starred: true,
        reading_time: 3,
        tags: ['x'],
      },
      {
        id: 1001,
        user_id: 1,
        feed_id: 100,
        hash: 'h2',
        title: 'Two',
        content: '<p>two</p>',
        published_at: 4100,
        created_at: 4101,
        changed_at: 4101,
        status: 'read',
        starred: false,
        reading_time: 0,
        tags: [],
      },
      // orphan: feed 999 has no feeds row (MF keeps these; import skips them)
      {
        id: 1002,
        user_id: 1,
        feed_id: 999,
        hash: 'h-orphan',
        title: 'Orphan',
        content: 'x',
        published_at: 4200,
        status: 'unread',
      },
    ],
    icons: [{ id: 7, mime_type: 'image/png', content: b64([1, 2, 3]) }],
    feed_icons: [{ feed_id: 100, icon_id: 7 }],
    entry_tombstones: [
      { feed_id: 100, hash: 'h-deleted', deleted_at: 6000 },
      { feed_id: 999, hash: 'h-orphan-deleted', deleted_at: 6001 },
    ],
  }
}

function makePrefsDb(path: string): void {
  // The OLD app's shape verbatim (src/server/lib/prefs.ts there).
  const db = new Database(path, { create: true })
  db.run(`
    CREATE TABLE IF NOT EXISTS user_prefs (
      user_id INTEGER NOT NULL,
      scope   TEXT    NOT NULL,
      prefs   TEXT    NOT NULL DEFAULT '{}',
      PRIMARY KEY (user_id, scope)
    );
  `)
  db.run(
    "INSERT INTO user_prefs (user_id, scope, prefs) VALUES (1, 'user', '{\"hideEmptyFeeds\":true}')",
  )
  db.run(
    'INSERT INTO user_prefs (user_id, scope, prefs) VALUES (1, \'feed:100\', \'{"viewMode":"list"}\')',
  )
  db.run("INSERT INTO user_prefs (user_id, scope, prefs) VALUES (2, 'feed:999', '{}')") // orphan feed
  db.close()
}

function setup() {
  const dumpDir = mkdtempSync(join(tmpdir(), 'import-dump-'))
  writeDump(dumpDir, fixtureDump())
  const prefsDbPath = join(mkdtempSync(join(tmpdir(), 'import-prefs-')), 'prefs.sqlite')
  makePrefsDb(prefsDbPath)
  return { handle: openDatabase(':memory:'), dumpDir, prefsDbPath }
}

describe('Miniflux import', () => {
  test('load maps every table, remaps ids, and skips orphans', () => {
    const { handle, dumpDir, prefsDbPath } = setup()
    const report = loadFromDump({ handle, dumpDir, prefsDbPath, now: 9999 })
    expect(report.users).toBe(2)
    expect(report.categories).toBe(1)
    expect(report.feeds).toBe(1)
    expect(report.entries).toBe(2) // orphan entry skipped
    expect(report.stubs).toBe(1) // orphan tombstone skipped
    expect(report.icons).toBe(1)
    expect(report.feedIcons).toBe(1)
    expect(report.prefs).toBe(2) // orphan feed-scope pref skipped
    expect(report.skipped).toEqual({ orphanEntries: 1, orphanTombstones: 1, orphanPrefs: 1 })

    // times arrive as plain epoch-ms integers
    const feed = handle.db.select().from(feeds).all()[0]!
    expect(feed.createdAt).toBe(epochMs(3000))
    expect(feed.checkedAt).toBe(epochMs(5000))
    expect(feed.etagHeader).toBe('W/"x"')
  })

  test('tombstones become removed_at stubs — the resurrection guard', () => {
    const { handle, dumpDir, prefsDbPath } = setup()
    loadFromDump({ handle, dumpDir, prefsDbPath, now: 9999 })
    const stub = handle.db
      .select()
      .from(entries)
      .all()
      .find((e) => e.hash === 'h-deleted')!
    expect(stub.removedAt).not.toBeNull()
    expect(stub.content).toBe('')
    expect(stub.title).toBe('')
    expect(stub.publishedAt).toBe(epochMs(6000)) // deleted_at seeds the stub's times
  })

  test('a re-run is idempotent: same ids, no duplicates', () => {
    const { handle, dumpDir, prefsDbPath } = setup()
    loadFromDump({ handle, dumpDir, prefsDbPath, now: 9999 })
    const feedIdBefore = handle.db.select().from(feeds).all()[0]!.id
    const countBefore = handle.db.select().from(entries).all().length
    loadFromDump({ handle, dumpDir, prefsDbPath, now: 12345 })
    const feedAfter = handle.db.select().from(feeds).all()[0]!
    expect(feedAfter.id).toBe(feedIdBefore)
    expect(handle.db.select().from(entries).all().length).toBe(countBefore)
  })

  test('prefs carry over with remapped ids and rewritten scopes', () => {
    const { handle, dumpDir, prefsDbPath } = setup()
    loadFromDump({ handle, dumpDir, prefsDbPath, now: 9999 })
    const rows = handle.db.select().from(userPrefs).all()
    const user = handle.db
      .select()
      .from(users)
      .all()
      .find((u) => u.username === 'spiffy')!
    const feed = handle.db.select().from(feeds).all()[0]!
    const scopes = rows.map((r) => [r.userId, r.scope, r.prefs])
    expect(scopes).toContainEqual([user.id, 'user', '{"hideEmptyFeeds":true}'])
    expect(scopes).toContainEqual([user.id, `feed:${feed.id}`, '{"viewMode":"list"}'])
    expect(rows).toHaveLength(2)
  })

  test('the verification gate passes on a clean load and fails on drift', () => {
    const { handle, dumpDir, prefsDbPath } = setup()
    loadFromDump({ handle, dumpDir, prefsDbPath, now: 9999 })
    const good = verifyImport({ handle, dumpDir })
    expect(good.pass).toBe(true)
    expect(good.problems).toEqual([])
    expect(good.hashDiff).toEqual({ missingInDb: 0, extraInDb: 0 })
    expect(good.statusTotals.db).toEqual({ unread: 1, read: 1, removed: 1 })
    expect(good.starred).toEqual({ source: 1, db: 1 })
    expect(good.publishedRangeNonRemoved.source).toEqual([4000, 4100])

    // drift is caught: a vanished entry shows up in the hash diff
    handle.sqlite.run("DELETE FROM entries WHERE hash = 'h2'")
    const bad = verifyImport({ handle, dumpDir })
    expect(bad.pass).toBe(false)
    expect(bad.hashDiff.missingInDb).toBe(1)
  })
})

describe('verification gate boundaries', () => {
  test('a source feed the DB does not have is named', () => {
    const { handle, dumpDir, prefsDbPath } = setup()
    const dump = fixtureDump()
    dump.feeds = [
      ...(dump.feeds ?? []),
      {
        id: 101,
        user_id: 1,
        category_id: 10,
        title: 'Other',
        feed_url: 'https://b.example/feed',
        site_url: 'https://b.example',
        created_at: 3001,
      },
    ]
    loadFromDump({ handle, dumpDir, prefsDbPath, now: 9999 })
    writeDump(dumpDir, dump)
    const report = verifyImport({ handle, dumpDir })
    expect(report.pass).toBe(false)
    expect(
      report.problems.some((p) => p.includes("feed 'https://b.example/feed' missing in db")),
    ).toBe(true)
  })

  test('status and published ranges are compared against the source', () => {
    const { handle, dumpDir, prefsDbPath } = setup()
    loadFromDump({ handle, dumpDir, prefsDbPath, now: 9999 })
    handle.sqlite.run("UPDATE entries SET removed_at = changed_at WHERE hash = 'h1'")
    const report = verifyImport({ handle, dumpDir })
    expect(report.pass).toBe(false)
    expect(report.problems.some((p) => p.startsWith("status 'unread'"))).toBe(true)
    expect(report.problems.some((p) => p.startsWith('published_at range'))).toBe(true)
  })

  test('per-feed entry counts are checked, and identical icons dedupe', () => {
    const { handle, dumpDir, prefsDbPath } = setup()
    const dump = fixtureDump()
    dump.icons = [...(dump.icons ?? []), { id: 8, mime_type: 'image/png', content: b64([1, 2, 3]) }]
    writeDump(dumpDir, dump)
    loadFromDump({ handle, dumpDir, prefsDbPath, now: 9999 })
    const clean = verifyImport({ handle, dumpDir })
    expect(clean.pass).toBe(true)
    expect(clean.counts.source.icons).toBe(1)

    handle.sqlite.run("DELETE FROM entries WHERE hash = 'h2'")
    const drifted = verifyImport({ handle, dumpDir })
    expect(drifted.perFeedMismatches).toHaveLength(1)
    expect(drifted.perFeedMismatches[0]!.source).toBe(3)
    expect(drifted.perFeedMismatches[0]!.db).toBe(2)
  })
})

/** Open-descriptor count, for leak checks. null where /proc is unavailable. */
function openFdCount(): number | null {
  try {
    return readdirSync('/proc/self/fd').length
  } catch {
    return null
  }
}

describe('import load boundaries', () => {
  test('a dump with missing table files loads what it has', () => {
    const handle = openDatabase(':memory:')
    const dumpDir = mkdtempSync(join(tmpdir(), 'import-sparse-'))
    writeDump(dumpDir, { users: [{ id: 1, username: 'solo', created_at: 1000 }] })
    const report = loadFromDump({ handle, dumpDir, now: 9999 })
    expect(report.users).toBe(1)
    expect(report.entries).toBe(0)
    expect(report.skipped).toEqual({ orphanEntries: 0, orphanTombstones: 0, orphanPrefs: 0 })
  })

  test('rows without optional columns land with defaults and clock-seeded ids', () => {
    const handle = openDatabase(':memory:')
    const dumpDir = mkdtempSync(join(tmpdir(), 'import-bare-'))
    writeDump(dumpDir, {
      users: [
        { id: 1, username: 'bare' }, // no created_at: the run clock seeds its times
        { id: 2, username: 'stamped', created_at: 1000 },
      ],
      categories: [{ id: 10, user_id: 1, title: 'C' }],
      feeds: [{ id: 100, user_id: 1, category_id: 10, title: 'F', feed_url: 'u' }],
      entries: [{ id: 1000, user_id: 1, feed_id: 100, hash: 'h', published_at: 500 }],
      entry_tombstones: [{ feed_id: 100, hash: 'ht' }],
    })
    loadFromDump({ handle, dumpDir, now: 9999 })

    const allUsers = handle.db.select().from(users).all()
    const bare = allUsers.find((u) => u.username === 'bare')!
    expect(bare.createdAt).toBe(epochMs(9999))
    expect(idTimestamp(bare.id)).toBe(epochMs(9999))
    expect(bare.passwordHash).toBe('')
    const stamped = allUsers.find((u) => u.username === 'stamped')!
    expect(stamped.createdAt).toBe(epochMs(1000))
    expect(idTimestamp(stamped.id)).toBe(epochMs(1000))

    const category = handle.db.select().from(categories).all()[0]!
    expect(category.createdAt).toBe(epochMs(9999))
    expect(idTimestamp(category.id)).toBe(epochMs(9999))

    const feed = handle.db.select().from(feeds).all()[0]!
    expect(feed.createdAt).toBe(epochMs(9999))
    expect(idTimestamp(feed.id)).toBe(epochMs(9999))
    expect(feed.siteUrl).toBeNull()
    expect(feed.etagHeader).toBeNull()
    expect(feed.lastModifiedHeader).toBeNull()
    expect(feed.checkedAt).toBeNull()
    expect(feed.parsingErrorCount).toBe(0)

    const allEntries = handle.db.select().from(entries).all()
    const entry = allEntries.find((e) => e.hash === 'h')!
    expect(entry.title).toBe('')
    expect(entry.url).toBeNull()
    expect(entry.author).toBeNull()
    expect(entry.content).toBe('')
    expect(entry.createdAt).toBe(epochMs(500))
    expect(entry.changedAt).toBe(epochMs(500))
    expect(entry.readAt).toBeNull()
    expect(entry.starred).toBe(false)
    expect(entry.readingTime).toBe(0)
    expect(entry.tags).toEqual([])
    expect(idTimestamp(entry.id)).toBe(epochMs(500))

    const stub = allEntries.find((e) => e.hash === 'ht')!
    expect(stub.removedAt).not.toBeNull()
    expect(stub.tags).toEqual([])
    expect(stub.publishedAt).toBe(epochMs(9999)) // no deleted_at: the run clock seeds it
  })

  test('explicit values are kept verbatim', () => {
    const { handle, dumpDir, prefsDbPath } = setup()
    loadFromDump({ handle, dumpDir, prefsDbPath, now: 9999 })

    const feed = handle.db.select().from(feeds).all()[0]!
    expect(feed.siteUrl).toBe('https://a.example')
    expect(feed.lastModifiedHeader).toBe('Thu, 01 Jan 2026 00:00:00 GMT')
    expect(feed.parsingErrorCount).toBe(2)
    expect(idTimestamp(feed.id)).toBe(epochMs(3000))

    const allEntries = handle.db.select().from(entries).all()
    const one = allEntries.find((e) => e.hash === 'h1')!
    expect(one.title).toBe('One')
    expect(one.url).toBe('https://a.example/1')
    expect(one.author).toBe('au')
    expect(one.content).toBe('<p>one</p>')
    expect(one.createdAt).toBe(epochMs(4001))
    expect(one.changedAt).toBe(epochMs(4002))
    expect(one.starred).toBe(true)
    expect(one.readingTime).toBe(3)
    expect(one.tags).toEqual(['x'])
    expect(allEntries.find((e) => e.hash === 'h2')!.starred).toBe(false)
  })

  test('rows pointing at nothing are skipped, not inserted broken', () => {
    const handle = openDatabase(':memory:')
    const dumpDir = mkdtempSync(join(tmpdir(), 'import-orphans-'))
    writeDump(dumpDir, {
      users: [{ id: 1, username: 'u', created_at: 1000 }],
      categories: [
        { id: 10, user_id: 1, title: 'ok', created_at: 1 },
        { id: 11, user_id: 999, title: 'ghost', created_at: 2 },
      ],
      feeds: [
        { id: 100, user_id: 1, category_id: 10, title: 'f', feed_url: 'x', created_at: 3 },
        { id: 101, user_id: 1, category_id: 999, title: 'badcat', feed_url: 'y', created_at: 4 },
      ],
      feed_icons: [{ feed_id: 100, icon_id: 999 }],
    })
    const report = loadFromDump({ handle, dumpDir, now: 9999 })
    expect(report.categories).toBe(1)
    expect(report.feeds).toBe(1)
    expect(report.feedIcons).toBe(0)
    expect(
      handle.db
        .select()
        .from(categories)
        .all()
        .map((c) => c.title),
    ).toEqual(['ok'])
    expect(
      handle.db
        .select()
        .from(feeds)
        .all()
        .map((f) => f.title),
    ).toEqual(['f'])
  })

  test('a second run attaches new rows to the ids of matched rows', () => {
    const handle = openDatabase(':memory:')
    const dumpDir = mkdtempSync(join(tmpdir(), 'import-attach-'))
    const base = {
      users: [{ id: 1, username: 'u', created_at: 1000 }],
      categories: [{ id: 10, user_id: 1, title: 'c1', created_at: 1 }],
      feeds: [{ id: 100, user_id: 1, category_id: 10, title: 'f1', feed_url: 'x', created_at: 2 }],
      icons: [{ id: 7, mime_type: 'image/png', content: b64([1, 2, 3]) }],
    }
    writeDump(dumpDir, base)
    loadFromDump({ handle, dumpDir, now: 9999 })

    // The same rows again, plus new ones that hang off them.
    writeDump(dumpDir, {
      ...base,
      categories: [...base.categories, { id: 11, user_id: 1, title: 'c2', created_at: 3 }],
      feeds: [
        ...base.feeds,
        { id: 101, user_id: 1, category_id: 10, title: 'f2', feed_url: 'y', created_at: 4 },
      ],
      entries: [{ id: 1000, user_id: 555, feed_id: 100, hash: 'h-new', published_at: 7000 }],
      feed_icons: [{ feed_id: 100, icon_id: 7 }],
    })
    const report = loadFromDump({ handle, dumpDir, now: 12345 })

    expect(report.users).toBe(0)
    expect(report.categories).toBe(1) // new, under the matched user
    expect(report.feeds).toBe(1) // new, in the matched category
    expect(report.entries).toBe(1) // new, in the matched feed
    expect(report.icons).toBe(0)
    expect(report.feedIcons).toBe(1) // new link, on the matched icon

    const user = handle.db.select().from(users).all()[0]!
    const cats = handle.db.select().from(categories).all()
    const feedsAll = handle.db.select().from(feeds).all()
    expect(cats.find((c) => c.title === 'c2')!.userId).toBe(user.id)
    expect(feedsAll.find((f) => f.title === 'f2')!.categoryId).toBe(
      cats.find((c) => c.title === 'c1')!.id,
    )
    // An entry whose MF user is unknown still belongs to the feed's owner.
    const entry = handle.db.select().from(entries).all()[0]!
    expect(entry.userId).toBe(user.id)
    expect(entry.feedId).toBe(feedsAll.find((f) => f.title === 'f1')!.id)
    expect(handle.db.select().from(feedIcons).all()).toHaveLength(1)
  })

  test('a no-op re-run reports zeroes, not the dump size', () => {
    const { handle, dumpDir, prefsDbPath } = setup()
    loadFromDump({ handle, dumpDir, prefsDbPath, now: 9999 })
    const report = loadFromDump({ handle, dumpDir, prefsDbPath, now: 12345 })
    expect(report).toEqual({
      users: 0,
      categories: 0,
      feeds: 0,
      entries: 0,
      stubs: 0,
      icons: 0,
      feedIcons: 0,
      prefs: 0,
      skipped: { orphanEntries: 1, orphanTombstones: 1, orphanPrefs: 1 },
    })
  })

  test('prefs from an unknown user are counted as skipped', () => {
    const handle = openDatabase(':memory:')
    const dumpDir = mkdtempSync(join(tmpdir(), 'import-prefuser-'))
    writeDump(dumpDir, { users: [{ id: 1, username: 'u', created_at: 1000 }] })
    const prefsDbPath = join(mkdtempSync(join(tmpdir(), 'import-prefs-')), 'prefs.sqlite')
    const prefsDb = new Database(prefsDbPath, { create: true })
    prefsDb.run(
      'CREATE TABLE user_prefs (user_id INTEGER NOT NULL, scope TEXT NOT NULL, prefs TEXT NOT NULL)',
    )
    prefsDb.run("INSERT INTO user_prefs VALUES (999, 'user', '{}')")
    prefsDb.close()

    const report = loadFromDump({ handle, dumpDir, prefsDbPath, now: 9999 })
    expect(report.prefs).toBe(0)
    expect(report.skipped.orphanPrefs).toBe(1)
  })

  test('a missing prefs side-DB is not an error', () => {
    const { handle, dumpDir } = setup()
    expect(() => loadFromDump({ handle, dumpDir, now: 9999 })).not.toThrow()
    expect(() =>
      loadFromDump({ handle, dumpDir, prefsDbPath: join(dumpDir, 'nope.sqlite'), now: 9999 }),
    ).not.toThrow()
  })

  test('a failed prefs read leaves no handle open', () => {
    const handle = openDatabase(':memory:')
    const dumpDir = mkdtempSync(join(tmpdir(), 'import-prefsfail-'))
    writeDump(dumpDir, { users: [{ id: 1, username: 'u', created_at: 1000 }] })
    const prefsDbPath = join(mkdtempSync(join(tmpdir(), 'import-prefs-')), 'prefs.sqlite')
    const prefsDb = new Database(prefsDbPath, { create: true })
    prefsDb.run('CREATE TABLE unrelated (x)') // no user_prefs: the read must fail
    prefsDb.close()

    const before = openFdCount()
    expect(() => loadFromDump({ handle, dumpDir, prefsDbPath, now: 9999 })).toThrow()
    // The leak is only observable through /proc; there is no portable fd count.
    if (before !== null) expect(openFdCount()).toBe(before)
  })
})
