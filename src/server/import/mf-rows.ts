/**
 * Shape of the Miniflux rows as they land in the JSONL dump.
 *
 * `dump.ts` serializes Postgres rows with `SELECT *`, so rows carry more
 * columns than these — the schemas name exactly the fields the import
 * consumes and ignore the rest. Timestamps are epoch-ms numbers (dump
 * converts Date → number), bytea is `{"$bytes": "<base64>"}`, text[] is a
 * plain JSON array.
 */
import * as v from 'valibot'

import type { EntryStatus } from '../../shared/ids'

/**
 * Miniflux's status vocabulary, in one place. `load` writes through it and
 * `verify` reads back through it; two copies could validate the wrong mapping.
 * An unknown status is treated as unread — visible, not silently dropped.
 */
export function normalizeStatus(status: string | null | undefined): EntryStatus {
  return status === 'read' ? 'read' : status === 'removed' ? 'removed' : 'unread'
}

const ts = v.optional(v.nullable(v.number()))
const int = v.optional(v.nullable(v.number()))

export const mfUser = v.looseObject({
  id: v.number(),
  username: v.string(),
  created_at: ts,
})

export const mfCategory = v.looseObject({
  id: v.number(),
  user_id: v.number(),
  title: v.string(),
  created_at: ts,
})

export const mfFeed = v.looseObject({
  id: v.number(),
  user_id: v.number(),
  category_id: v.number(),
  title: v.string(),
  feed_url: v.string(),
  site_url: v.optional(v.nullable(v.string())),
  etag_header: v.optional(v.nullable(v.string())),
  last_modified_header: v.optional(v.nullable(v.string())),
  checked_at: ts,
  parsing_error_count: int,
  created_at: ts,
})

export const mfEntry = v.looseObject({
  id: v.number(),
  user_id: v.number(),
  feed_id: v.number(),
  hash: v.string(),
  title: v.optional(v.nullable(v.string())),
  url: v.optional(v.nullable(v.string())),
  author: v.optional(v.nullable(v.string())),
  content: v.optional(v.nullable(v.string())),
  published_at: v.number(),
  created_at: ts,
  changed_at: ts,
  status: v.optional(v.nullable(v.string())),
  starred: v.optional(v.nullable(v.boolean())),
  reading_time: int,
  tags: v.optional(v.nullable(v.array(v.string()))),
})

export const mfIcon = v.looseObject({
  id: v.number(),
  mime_type: v.string(),
  content: v.object({ $bytes: v.string() }),
})

export const mfFeedIcon = v.looseObject({ feed_id: v.number(), icon_id: v.number() })

export const mfTombstone = v.looseObject({
  feed_id: v.number(),
  hash: v.string(),
  deleted_at: ts,
})

export type MfUser = v.InferOutput<typeof mfUser>
export type MfCategory = v.InferOutput<typeof mfCategory>
export type MfFeed = v.InferOutput<typeof mfFeed>
export type MfEntry = v.InferOutput<typeof mfEntry>
export type MfIcon = v.InferOutput<typeof mfIcon>
export type MfFeedIcon = v.InferOutput<typeof mfFeedIcon>
export type MfTombstone = v.InferOutput<typeof mfTombstone>
