import { For, Match, Show, Switch, createEffect, createSignal, onSettled } from 'solid-js'
import { useSearchParams } from '@solidjs/router'

import { EntryItem } from './EntryItem'
import { EntryMenu } from './EntryMenu'
import type { EntryId } from '../shared/ids'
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
  const [mounted, setMounted] = createSignal(false)
  onSettled(() => {
    setMounted(true)
  })
  /**
   * The card whose actions menu is open. One at a time, and it owns the anchor
   * element so the menu can place itself beside the button that opened it.
   */
  const [actions, setActions] = createSignal<{ id: EntryId; element: HTMLElement } | null>(null)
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
      <Show when={r.page.error}>
        {(error) => (
          <div
            role="alert"
            data-testid="read-error"
            class="mx-2 my-2 flex flex-col items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-3 text-sm text-amber-900"
          >
            <Switch>
              <Match when={error() === 'offline'}>
                <p>Can’t reach the server.</p>
                <button
                  type="button"
                  data-testid="read-error-retry"
                  class="min-h-11 px-3 rounded-lg bg-white text-ink border border-amber-300 hover:bg-amber-100 cursor-pointer"
                  onClick={() => r.reloadList()}
                >
                  Retry
                </button>
              </Match>
              <Match when={error() === 'unauthenticated'}>
                <p>Your session expired.</p>
                <a
                  href="/login"
                  data-testid="read-error-signin"
                  class="inline-flex items-center min-h-11 px-3 rounded-lg bg-white text-ink border border-amber-300 hover:bg-amber-100"
                >
                  Sign in
                </a>
              </Match>
              <Match when={error() === 'stale'}>
                <p>The reader was updated — reload to continue.</p>
                <button
                  type="button"
                  data-testid="read-error-reload"
                  class="min-h-11 px-3 rounded-lg bg-white text-ink border border-amber-300 hover:bg-amber-100 cursor-pointer"
                  onClick={() => location.reload()}
                >
                  Reload
                </button>
              </Match>
              <Match when={error() === 'forbidden' || error() === 'fault'}>
                <p>Couldn’t load entries.</p>
                <button
                  type="button"
                  data-testid="read-error-retry"
                  class="min-h-11 px-3 rounded-lg bg-white text-ink border border-amber-300 hover:bg-amber-100 cursor-pointer"
                  onClick={() => r.reloadList()}
                >
                  Retry
                </button>
              </Match>
            </Switch>
          </div>
        )}
      </Show>
      {/* A relaxed search makes a different promise about the rows below: say
          so, instead of letting near matches read as matches. */}
      <Show when={r.page.loose && r.entries().length > 0}>
        <p class="text-gray-500 text-sm px-2 py-2" data-testid="search-loose" role="status">
          No entry had all of those words. Showing the best matches for any of them.
        </p>
      </Show>
      <Show
        when={
          mounted() &&
          r.page.error === null &&
          r.entries().length === 0 &&
          r.page.requestedMode === r.session.mode &&
          r.page.mode !== 'recent'
        }
      >
        <div class="text-gray-500 text-sm px-2 py-4">
          <Show
            when={r.searching()}
            fallback={
              <p>
                {r.page.loose
                  ? 'No entries matched any of those words.'
                  : scopedSearch()
                    ? `No matches in ${r.searchScope()}.`
                    : 'No entries.'}
              </p>
            }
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
      <For each={r.entries()}>
        {(entry) => (
          <EntryItem entry={entry} onActions={(element) => setActions({ id: entry.id, element })} />
        )}
      </For>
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
      {/* Only when the unread window is actually exhausted. With more pages
          queued the menu command is the way in, so the button does not move. */}
      <Show
        when={
          r.page.error === null &&
          r.page.mode === 'unread' &&
          r.page.nextCursor === null &&
          r.page.requestedMode === r.session.mode &&
          !r.filter().search
        }
      >
        <button
          type="button"
          data-testid="read-mode-open"
          class="mx-2 mt-1 mb-2 min-h-11 self-start px-2 text-sm text-gray-500 underline underline-offset-2 hover:text-gray-900 cursor-pointer"
          onClick={() => r.setReadMode('recent')}
        >
          Recently read
        </button>
      </Show>
      <Show when={actions()}>
        {(menu) => <EntryMenu anchor={menu()} onClose={() => setActions(null)} />}
      </Show>
    </div>
  )
}

export default EntryList
