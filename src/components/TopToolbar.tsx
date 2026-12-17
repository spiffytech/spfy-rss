import { Show } from 'solid-js'
import { useSearchParams } from '@solidjs/router'

import { createSearch } from '../lib/search'
import { useReader } from '../lib/reader-context'
import { FeedMenu } from './FeedMenu'

/**
 * The reading view's header: sidebar toggle (mobile), brand (desktop), the feed
 * menu, prev/next, and — on desktop only, where there is room — mark-all-read
 * and the search box.
 *
 * Mobile deliberately has no search or ⋯ button: both actions live in the feed
 * menu popover, which leaves the header three touch targets wide instead of six.
 */
export const TopToolbar = (props: { onToggleSidebar: () => void; reading: boolean }) => {
  const r = useReader()
  const { markDisplayed, moveAndRead } = r
  const [, setSearchParams] = useSearchParams()
  // Debounced typing writes the URL; the URL is the search state.
  const search = createSearch(r, (term) =>
    setSearchParams({ search: term, cursor: undefined }, { replace: true }),
  )
  // Search is scoped to the view you are already in; say so in the box.
  const scope = () => r.searchScope()

  const onMarkAllRead = (): void => {
    // Explicit-ID semantics: marks exactly the IDs this view fetched (the loaded
    // windows) — never hidden rows, never late arrivals.
    markDisplayed()
  }

  /**
   * What the button will actually do.
   *
   * Kept rows are excluded from a bulk mark, so the label has to admit it:
   * "all" over a row you un-read on purpose is the lie that made the button
   * feel unsafe. With nothing kept it stays the plain label.
   */
  const markLabel = (): string => {
    const kept = r.keptUnreadCount()
    if (kept === 0) return 'Mark all read (Shift+A)'
    return `Mark ${r.markableIds().length} read, keep ${kept} unread (Shift+A)`
  }

  return (
    <header class="flex flex-nowrap items-center gap-x-2 min-w-0 px-2 py-2 border-b-2 border-line mb-2">
      {/* Mobile hamburger: toggles the sidebar drawer */}
      <button
        type="button"
        data-haptic-skip
        class="toolbar-btn md:hidden"
        title="Toggle feed list"
        aria-label="Toggle feed list"
        onClick={props.onToggleSidebar}
      >
        &#9776;
      </button>

      <a href="/" class="hidden md:inline shrink-0 font-semibold text-lg mr-auto">
        spfy rss
      </a>

      <FeedMenu />

      {/* Prev/next and mark-all-read act on an entry list. On the home page
          there is none, so they are not rendered at all rather than sitting
          there doing nothing. */}
      <Show when={props.reading}>
        <button
          type="button"
          class="toolbar-btn"
          title="Previous (k)"
          aria-label="Previous entry (k)"
          onClick={() => moveAndRead(-1)}
        >
          <span aria-hidden="true">▲</span>
          <span class="hidden md:inline">&nbsp;Prev</span>
        </button>
        <button
          type="button"
          class="toolbar-btn"
          title="Next (j)"
          aria-label="Next entry (j)"
          onClick={() => moveAndRead(1)}
        >
          <span aria-hidden="true">▼</span>
          <span class="hidden md:inline">&nbsp;Next</span>
        </button>

        <button
          type="button"
          class="toolbar-btn hidden md:inline-flex"
          data-testid="mark-all-read"
          title={markLabel()}
          aria-label={markLabel()}
          onClick={onMarkAllRead}
        >
          ✓
        </button>
      </Show>

      <div class="hidden md:block relative flex-1 max-w-sm min-w-[100px]">
        <input
          id="reader-search"
          type="search"
          placeholder={scope() ? `Search in ${scope()}…` : 'Search all feeds…'}
          class="w-full min-h-11 px-3 py-2 pr-9 border border-line rounded-lg"
          value={search.text()}
          onInput={(event) => search.onSearchInput(event.currentTarget.value)}
        />
        {/* A broad FTS match can take seconds. Without this the list sits empty
            and the query looks like it found nothing. */}
        <Show when={r.searching()}>
          <span
            data-testid="search-pending"
            role="status"
            aria-label="Searching"
            class="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 h-4 w-4 animate-spin rounded-full border-2 border-line border-t-accent"
          />
        </Show>
      </div>
    </header>
  )
}

export default TopToolbar
