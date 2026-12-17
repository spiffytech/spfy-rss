/**
 * View queries: one full display set per view, bodies included (one request and
 * one query per page), newest- or oldest-first per the resolved prefs. The hidden
 * filter predicate and the counters share one definition of "visible", and
 * soft-deleted rows never appear anywhere.
 */
import { and, asc, desc, eq, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm'

import type { EntriesFilter } from '../../shared/filter'
import type { CategoryCount, EntrySummary, FeedInfo, FeedPanelResult } from '../../shared/types'
import { DEFAULT_HIDE_READ_ITEMS } from '../../shared/prefs'
import type { CategoryId, EntryId, EpochMs, FeedId, UserId } from '../../shared/ids'
import type { ReaderHandle } from '../db'
import { categories, entries, feedIcons, feeds } from '../db/schema'
import { translateSearch } from './search'

type Db = ReaderHandle['db']

/** First window of a view; scrolling to the end fetches the next. */
export const VIEW_PAGE_SIZE = 100

/**
 * The columns of an entry row, in one place: every read of an entry (a page of
 * the view, the rows a write touched) answers with exactly this shape. The body
 * is part of the row, so a page costs one request and one query.
 */
const entryColumns = {
  id: entries.id,
  feedId: entries.feedId,
  feedTitle: feeds.title,
  title: entries.title,
  url: entries.url,
  author: entries.author,
  tags: entries.tags,
  publishedAt: entries.publishedAt,
  // The wire shape keeps `status`; the DB stores one nullable read timestamp.
  status: sql<
    'read' | 'unread'
  >`CASE WHEN ${entries.readAt} IS NOT NULL THEN 'read' ELSE 'unread' END`,
  starred: entries.starred,
  content: sql<string>`COALESCE(${entries.content}, '')`,
  readingTime: entries.readingTime,
  durationSeconds: entries.durationSeconds,
  feedBaseUrl: sql<string | null>`COALESCE(${feeds.siteUrl}, ${feeds.feedUrl})` as SQL<
    string | null
  >,
} as const

import type { ViewCursor } from '../../shared/types'
export type { ViewCursor }

/**
 * The search half of a view's predicate, kept apart from the rest so the
 * relaxation rung can replace it without rebuilding the filters around it.
 */
type SearchPlan =
  | { kind: 'none' }
  | { kind: 'terms'; clause: SQL; fallback: string[] }
  | { kind: 'exclusions'; clause: SQL }

function searchPlan(filter: EntriesFilter): SearchPlan {
  if ((filter.search ?? '') === '') return { kind: 'none' }
  const q = translateSearch(filter.search!, { typeAhead: true })
  // Set membership, not a correlated probe: `rowid IN (subquery)` makes SQLite
  // evaluate the MATCH once and test each row against that set. The correlated
  // `EXISTS (... rowid = entries.rowid AND MATCH ...)` form ran the FTS query
  // once per entry row — hundreds of ms per search on a large library.
  //
  // MATCH's left operand must be the FTS5 table's name (its hidden column) —
  // an alias like `f MATCH` parses as a plain column reference and fails.
  if (q.kind === 'terms') {
    return {
      kind: 'terms',
      clause: sql`entries.rowid IN (SELECT entries_fts.rowid FROM entries_fts WHERE entries_fts MATCH ${q.match})`,
      fallback: q.fallback,
    }
  }
  if (q.kind === 'exclusions') {
    // FTS rowids are never null, so NOT IN and NOT EXISTS agree here.
    return {
      kind: 'exclusions',
      clause: sql`entries.rowid NOT IN (SELECT entries_fts.rowid FROM entries_fts WHERE entries_fts MATCH ${q.match})`,
    }
  }
  return { kind: 'none' }
}

function visibilityConditions(
  userId: UserId,
  filter: EntriesFilter,
): { where: SQL[]; order: SQL; newestFirst: boolean; search: SearchPlan } {
  const isSearch = (filter.search ?? '') !== ''
  // Everything except the search clause: the strict page and the relaxed page
  // share these filters, and only the search clause differs between them.
  const where: SQL[] = [eq(entries.userId, userId), isNull(entries.removedAt)]

  // Search spans read and unread by default (the old app's search did); plain
  // views follow hideReadItems (default: unread only).
  const hideRead = isSearch
    ? filter.searchStatus === 'unread'
    : (filter.hideReadItems ?? DEFAULT_HIDE_READ_ITEMS)
  if (hideRead) where.push(isNull(entries.readAt))
  if (filter.starred === true) where.push(eq(entries.starred, true))
  if (filter.feedId) where.push(eq(entries.feedId, filter.feedId as FeedId))
  if (filter.categoryId) {
    where.push(
      sql`${entries.feedId} IN (SELECT id FROM feeds WHERE category_id = ${filter.categoryId})`,
    )
  }

  // Search is always newest-first (plan); other views honor the sort pref.
  //
  // Search deliberately has no read/unread bucket. The old app's buckets came
  // from Miniflux paginating each bucket separately, and here they sort every
  // unread match above every read one, however old: a match you have already
  // read — the usual reason to search — sank below unread rows from years ago.
  // Searching for text from yesterday's tweet returned 2022 articles first.
  const newestFirst = isSearch || filter.sort === 'newest'
  const time = newestFirst ? desc(entries.publishedAt) : asc(entries.publishedAt)
  const tie = newestFirst ? desc(entries.id) : asc(entries.id)
  // `newestFirst` comes back with the order so the cursor test cannot disagree
  // with the ORDER BY it continues.
  return { where, order: sql`${time}, ${tie}`, newestFirst, search: searchPlan(filter) }
}

/** The keyset test for one ordering: the pair (time, id), compared the way the
 *  ORDER BY sorts it. */
function cursorTest(cursor: ViewCursor, newestFirst: boolean): SQL {
  return newestFirst
    ? sql`(${entries.publishedAt} < ${cursor.publishedAt} OR (${entries.publishedAt} = ${cursor.publishedAt} AND ${entries.id} < ${cursor.id}))`
    : sql`(${entries.publishedAt} > ${cursor.publishedAt} OR (${entries.publishedAt} = ${cursor.publishedAt} AND ${entries.id} > ${cursor.id}))`
}

/** A page of any view. `loose` says the search had to relax to "any term". */
export type ViewPage = { entries: EntrySummary[]; nextCursor: ViewCursor | null; loose: boolean }

export function queryView(
  db: Db,
  opts: { userId: UserId; filter: EntriesFilter; cursor?: ViewCursor | null; limit?: number },
): ViewPage {
  const { where, order, newestFirst, search } = visibilityConditions(opts.userId, opts.filter)
  const cursor = opts.cursor
  const limit = opts.limit ?? VIEW_PAGE_SIZE

  // A loose page in progress: the strict clause is not what produced this
  // window, so continuing it means running the relaxed query again.
  if (cursor?.matched !== undefined) {
    return loosePage(db, { ...opts, where, limit, cursor })
  }

  const strictWhere = search.kind === 'none' ? where : [...where, search.clause]
  if (cursor) strictWhere.push(cursorTest(cursor, newestFirst))
  const rows = db
    .select(entryColumns)
    .from(entries)
    .innerJoin(feeds, eq(entries.feedId, feeds.id))
    .where(and(...strictWhere))
    .orderBy(order)
    .limit(limit + 1)
    .all()

  // Nothing matched all the words. If the user typed several, assume one of
  // them was wrong rather than that the entry is absent: Elasticsearch's
  // minimum_should_match, in one step.
  if (rows.length === 0 && search.kind === 'terms' && search.fallback.length > 1) {
    return loosePage(db, { ...opts, where, limit, cursor: cursor ?? null })
  }

  const page = rows.slice(0, limit)
  const last = page[page.length - 1]
  const nextCursor: ViewCursor | null =
    rows.length > limit && last ? { publishedAt: last.publishedAt, id: last.id } : null
  return { entries: page, nextCursor, loose: false }
}

/**
 * The relaxation rung: OR the search's terms, rank by how many of them a row
 * matches, then newest. A wrong keyword costs one term's worth of rank instead
 * of the whole result set.
 *
 * Ordering is the integer match count, not bm25, so that paging works: bm25
 * shifts as entries arrive (it reads collection statistics), and a cursor
 * carrying a score would then skip or repeat rows mid-scroll. A count of
 * matched terms is fixed for a fixed query.
 */
function loosePage(
  db: Db,
  opts: {
    userId: UserId
    filter: EntriesFilter
    where: SQL[]
    limit: number
    cursor?: ViewCursor | null
  },
): ViewPage {
  const q = translateSearch(opts.filter.search ?? '', { typeAhead: true })
  const empty: ViewPage = { entries: [], nextCursor: null, loose: q.kind !== 'terms' }
  if (q.kind !== 'terms' || q.fallback.length < 2) return empty

  const termSets = q.fallback.map(
    (term) => sql`SELECT rowid FROM entries_fts WHERE entries_fts MATCH ${term}`,
  )
  // One definition of an entry row, aliased for a hand-written SELECT: the
  // drizzle builder would key the columns itself, raw SQL would not.
  const columns = sql.join(
    Object.entries(entryColumns).map(([name, expr]) => sql`${expr} AS ${sql.identifier(name)}`),
    sql`, `,
  )
  const cursor = opts.cursor
  const after =
    cursor?.matched === undefined
      ? sql``
      : sql`AND (scored.matched < ${cursor.matched} OR (scored.matched = ${cursor.matched} AND (${entries.publishedAt} < ${cursor.publishedAt} OR (${entries.publishedAt} = ${cursor.publishedAt} AND ${entries.id} < ${cursor.id}))))`

  const rows = db.all<EntrySummary & { matched: number }>(sql`
    WITH hits(rowid) AS (${sql.join(termSets, sql` UNION ALL `)}),
         scored AS (SELECT rowid, count(*) AS matched FROM hits GROUP BY rowid)
    SELECT ${columns}, scored.matched AS matched
    FROM scored
    JOIN ${entries} ON entries.rowid = scored.rowid
    JOIN ${feeds} ON ${feeds.id} = ${entries.feedId}
    WHERE ${sql.join(opts.where, sql` AND `)} ${after}
    ORDER BY scored.matched DESC, ${entries.publishedAt} DESC, ${entries.id} DESC
    LIMIT ${opts.limit + 1}
  `)

  const page = rows.slice(0, opts.limit)
  const last = page[page.length - 1]
  const nextCursor: ViewCursor | null =
    rows.length > opts.limit && last
      ? { publishedAt: last.publishedAt, id: last.id, matched: last.matched }
      : null
  return {
    // Raw SQL hands back the driver's value, not the column's: `starred` is an
    // integer here, and a json-mode column arrives as the text it was stored
    // as, so both are put back into the shape the rest of the app expects.
    entries: page.map(({ matched: _matched, ...row }) => ({
      ...row,
      starred: Boolean(row.starred),
      tags: Array.isArray(row.tags) ? row.tags : JSON.parse(String(row.tags ?? '[]')),
    })),
    nextCursor,
    loose: true,
  }
}

/**
 * The "Recently read" mode: the most recently read entries for one view,
 * newest read first. Deliberately independent of the feed's publish sort and
 * fixed at one window — it is a recent snapshot, not a read archive.
 */
export function queryRecentReads(
  db: Db,
  opts: { userId: UserId; filter: EntriesFilter; limit?: number },
): EntrySummary[] {
  const where: SQL[] = [
    eq(entries.userId, opts.userId),
    isNotNull(entries.readAt),
    isNull(entries.removedAt),
  ]
  if (opts.filter.starred === true) where.push(eq(entries.starred, true))
  if (opts.filter.feedId) where.push(eq(entries.feedId, opts.filter.feedId as FeedId))
  if (opts.filter.categoryId) {
    where.push(
      sql`${entries.feedId} IN (SELECT id FROM feeds WHERE category_id = ${opts.filter.categoryId})`,
    )
  }
  return db
    .select(entryColumns)
    .from(entries)
    .innerJoin(feeds, eq(entries.feedId, feeds.id))
    .where(and(...where))
    .orderBy(desc(entries.readAt), desc(entries.id))
    .limit(opts.limit ?? VIEW_PAGE_SIZE)
    .all()
}

/** The only fields a mutation changes: what the client applies in place of
 *  re-reading the window it is showing. */
export type WrittenRow = { id: EntryId; status: 'read' | 'unread'; starred: boolean }

/**
 * The mutation's answer: the rows it just wrote, without the body or the feed
 * fields. Read state is the client's to apply; it never re-reads the window.
 */
export function writtenRows(db: Db, opts: { userId: UserId; ids: EntryId[] }): WrittenRow[] {
  if (opts.ids.length === 0) return []
  return db
    .select({ id: entries.id, readAt: entries.readAt, starred: entries.starred })
    .from(entries)
    .where(
      and(
        eq(entries.userId, opts.userId),
        inArray(entries.id, opts.ids),
        isNull(entries.removedAt),
      ),
    )
    .all()
    .map((row) => ({
      id: row.id,
      status: row.readAt === null ? 'unread' : 'read',
      starred: row.starred,
    }))
}

/** Sidebar snapshot: feeds, categories, per-feed unread counts and newest unread times. */
export function panel(
  db: Db,
  opts: { userId: UserId; hideEmptyFeeds: boolean; currentFeed?: FeedId | null },
): Omit<FeedPanelResult, 'userPrefs' | 'feedPrefs'> {
  const feedRows = db
    .select({
      id: feeds.id,
      categoryId: feeds.categoryId,
      title: feeds.title,
      siteUrl: feeds.siteUrl,
      feedUrl: feeds.feedUrl,
      checkedAt: feeds.checkedAt,
      parsingErrorCount: feeds.parsingErrorCount,
      lastError: feeds.lastError,
      lastErrorAt: feeds.lastErrorAt,
      iconId: feedIcons.iconId,
    })
    .from(feeds)
    .leftJoin(feedIcons, eq(feedIcons.feedId, feeds.id))
    .where(eq(feeds.userId, opts.userId))
    .orderBy(asc(feeds.title))
    .all()

  const counterRows = db
    .select({
      feedId: entries.feedId,
      count: sql<number>`count(*)`,
      latestUnreadAt: sql<number | null>`max(${entries.publishedAt})`,
    })
    .from(entries)
    .innerJoin(feeds, eq(entries.feedId, feeds.id))
    .where(and(eq(entries.userId, opts.userId), isNull(entries.readAt), isNull(entries.removedAt)))
    .groupBy(entries.feedId)
    .all()

  const counters: Record<string, number> = {}
  const latestByFeed: Record<string, number> = {}
  for (const row of counterRows) {
    counters[row.feedId] = row.count
    if (row.latestUnreadAt !== null) latestByFeed[row.feedId] = row.latestUnreadAt
  }

  const categoryRows = db
    .select()
    .from(categories)
    .where(eq(categories.userId, opts.userId))
    .orderBy(asc(categories.title))
    .all()
  const categoryCounts: CategoryCount[] = categoryRows.map((c) => ({
    id: c.id as CategoryId,
    title: c.title,
  }))

  const toFeedInfo = (f: (typeof feedRows)[number]): FeedInfo => ({
    id: f.id,
    categoryId: f.categoryId,
    title: f.title,
    siteUrl: f.siteUrl,
    feedUrl: f.feedUrl,
    checkedAt: f.checkedAt,
    parsingErrorCount: f.parsingErrorCount,
    lastError: f.lastError,
    lastErrorAt: f.lastErrorAt,
    latestUnreadAt: (latestByFeed[f.id] ?? null) as EpochMs | null,
    hasIcon: f.iconId !== null,
  })

  // The view's own feed stays in the list even with nothing unread: the sidebar
  // keeps the feed you are reading selected, and the header names it. The client
  // mirrors this with `!isActiveFeed(feed.id)` in its hiding rules. Fetch-error
  // state deliberately plays no part in visibility either way.
  const visibleFeeds: FeedInfo[] = feedRows
    .filter((f) => !opts.hideEmptyFeeds || (counters[f.id] ?? 0) > 0 || f.id === opts.currentFeed)
    .map(toFeedInfo)

  return {
    feeds: visibleFeeds,
    // Every feed, unfiltered. The sidebar uses `feeds` (empty ones hidden); the
    // home page needs to resolve favorites by id even when they have nothing
    // unread — a favorite is a bookmarked feed, not a queue.
    allFeeds: feedRows.map(toFeedInfo),
    categories: categoryCounts,
    counters: counters as Record<FeedId, number>,
  }
}
