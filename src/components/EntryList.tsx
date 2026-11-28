import { For, Show, createEffect } from 'solid-js'
import { useSearchParams } from '@solidjs/router'

import { EntryItem } from './EntryItem'
import { observeSentinel } from '../lib/observers'
import { useReader } from '../lib/reader-context'

/**
 * The display window + end sentinel. The sentinel pages the keyset window; once
 * the window is exhausted it rechecks the tail for arrivals. The generous bottom
 * padding lets the last item scroll all the way to the top of the scroll
 * container (as the old EntryList did).
 */
export const EntryList = () => {
  const r = useReader()
  const { loadMore, wantNextPage } = r
  const pageHasMore = () => r.page.nextCursor !== null
  const [, setSearchParams] = useSearchParams()
  /** A search with no matches inside a feed/folder/section. */
  const scopedSearch = () => Boolean(r.filter().search) && r.searchScope() !== null
  const onSearchAll = () =>
    setSearchParams({ feed: undefined, category: undefined, starred: undefined }, { replace: true })
  // The end of the list is a level, not an event: the sentinel says whether it
  // is in view, and this asks for the next page whenever that holds and a page
  // can actually be fetched. A report that lands mid-fetch is retried, not lost.
  createEffect(
    () => r.session.nextPageWanted && pageHasMore() && !r.nextPageLoading(),
    (go) => {
      if (go) loadMore()
    },
  )

  return (
    <div data-testid="entry-list" class="flex flex-col gap-y-1 px-2 md:px-0 pb-[100dvh]">
      <Show when={r.entries().length === 0}>
        <div class="text-gray-500 text-sm px-2 py-4">
          <Show
            when={r.searching()}
            fallback={<p>{scopedSearch() ? `No matches in ${r.searchScope()}.` : 'No entries.'}</p>}
          >
            {/* An empty list while the query is still on the wire is not "no
                matches" — say which one it is. */}
            <p data-testid="search-pending-empty" role="status">
              Searching…
            </p>
          </Show>
          {/* The dead end is where the scope becomes visible; offer the way out. */}
          <Show when={scopedSearch() && !r.searching()}>
            <button
              type="button"
              data-testid="search-all-feeds-empty"
              class="mt-2 min-h-11 px-3 rounded-lg bg-gray-50 text-ink hover:bg-gray-100 active:bg-gray-200 cursor-pointer"
              onClick={onSearchAll}
            >
              Search all feeds
            </button>
          </Show>
        </div>
      </Show>
      <For each={r.entries()}>{(entry) => <EntryItem entry={entry} />}</For>
      <div
        id="entry-sentinel"
        class="h-1 w-full"
        ref={(element) => {
          // Observe after the element is in the document: a ref runs before it
          // is attached, so looking up the scroll root here finds nothing and
          // the sentinel never intersects. A microtask is the smallest way to
          // get past the attach; a ref owns nothing, so Solid forbids creating
          // an effect (`onSettled`) inside one. The returned cleanup tears the
          // observer down with the element.
          let stop: (() => void) | undefined
          let cancelled = false
          queueMicrotask(() => {
            if (!cancelled) stop = observeSentinel(element, wantNextPage)
          })
          return () => {
            cancelled = true
            stop?.()
          }
        }}
      />
    </div>
  )
}

export default EntryList
