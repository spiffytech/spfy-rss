import { Errored, Loading, Show, createEffect, createMemo, createSignal, onSettled } from 'solid-js'
import { useLocation } from '@solidjs/router'

import { filterIdentity, hasView as sharedHasView, parseFilterFromUrl } from '../shared/filter'
import type { EntriesFilter } from '../shared/filter'
import { startClock } from '../lib/clock'
import { setDiagnosticSnapshotProvider } from '../lib/diagnostics'
import { attachPressHaptics, hapticOff, hapticOn } from '../lib/haptics'
import { attachKeyboard } from '../lib/keyboard'
import { watchNavIntent } from '../lib/nav-intent'
import { createReader } from '../lib/reader'
import { ReaderContext } from '../lib/reader-context'
import { Delayed } from '../components/Delayed'
import { FeedPanel } from '../components/FeedPanel'
import { FeedFormDialog } from '../components/FeedFormDialog'
import { Home } from '../components/Home'
import { EntryList } from '../components/EntryList'
import { watchScroll } from '../lib/observers'
import { installScrollMemory } from '../lib/scroll-memory'
import { attachSwipe } from '../lib/swipe'
import { TopToolbar } from '../components/TopToolbar'

/**
 * The reading surface: toolbar, sidebar (a static column on md+, an off-canvas
 * drawer on mobile), drag-to-resize handle, scroll container.
 *
 * The URL is the view state — which feed, category, section or search — so a
 * reload or the back button lands where the user left it. Everything else
 * (sorting, expansion, read-marking) is session state and never leaves the tab.
 */
export const ReaderPage = () => {
  const location = useLocation()
  const query = createMemo(() => location.query)

  /**
   * The filter is derived from the URL, so it exists on the server as well as in
   * the browser: there is no "set the filter after mount" step, and nothing to
   * get out of step with the address bar.
   */
  const filter = createMemo<EntriesFilter>(() => {
    const single: Record<string, string | undefined> = {}
    for (const [key, value] of Object.entries(query())) {
      single[key] = Array.isArray(value) ? value[0] : value
    }
    return parseFilterFromUrl(single)
  })

  /** One reader per render: its projection is the request's data. */
  const r = createReader(filter)
  const { setViewMode } = r

  const [isDesktop, setIsDesktop] = createSignal(false)
  const [sidebarOpen, setSidebarOpen] = createSignal(false)
  let stopSidebarResize: (() => void) | undefined

  /** A URL with no identity filter is the home page. */
  const hasView = (): boolean => sharedHasView(filter())

  // First paint and teardown. `onSettled` is Solid 2's onMount: it runs after
  // the initial reactive settle, and the function it returns is the cleanup.
  onSettled(() => {
    const mql = matchMedia('(min-width: 48rem)')
    const onChange = () => setIsDesktop(mql.matches)
    onChange()
    mql.addEventListener('change', onChange)
    setDiagnosticSnapshotProvider(() => r.diagnosticSnapshot())

    const stopKeys = attachKeyboard(r, () => {
      setViewMode(r.effectiveViewMode() === 'expanded' ? 'list' : 'expanded')
    })
    const stopIntent = watchNavIntent()
    const stopClock = startClock()
    const stopIdle = r.startIdleRefresh()
    const stopScroll = watchScroll(r)
    // A back/forward full load cannot be seen by the server: the document
    // arrives unread-only, and the client asks for the mode the navigation
    // intent selected.
    r.syncHydratedMode()
    const stopMemory = installScrollMemory({
      viewKey: r.viewKey,
      ensureEntry: r.ensureEntry,
      shouldRestore: () => r.session.mode !== 'recent',
      currentAnchor: r.activeCursorAnchor,
    })
    // The drawer only exists on mobile; on desktop the sidebar is a column
    // that is always there, so the same gesture must not write the signal.
    const stopSwipe = attachSwipe({
      onSwipeRight: () => {
        if (isDesktop() || sidebarOpen()) return
        setSidebarOpen(true)
        hapticOn()
      },
      onSwipeLeft: () => {
        if (isDesktop() || !sidebarOpen()) return
        setSidebarOpen(false)
        hapticOff()
      },
    })
    const stopHaptics = attachPressHaptics()

    return () => {
      stopKeys()
      stopIntent()
      stopClock()
      stopIdle()
      stopScroll()
      stopMemory()
      stopSwipe()
      stopHaptics()
      stopSidebarResize?.()
      setDiagnosticSnapshotProvider(null)
      mql.removeEventListener('change', onChange)
    }
  })

  // The title names the view, so a row of tabs — or the installed app — can be
  // told apart. Effects do not run during SSR, so the static document title
  // stays for the first paint.
  createEffect(
    () => (hasView() ? `${r.currentTitle()} — spfy rss` : 'spfy rss'),
    (title) => {
      document.title = title
    },
  )

  // Picking any sidebar entry closes the drawer. The data follows the URL on its
  // own — the projection is keyed on the filter — so this listener only closes
  // the drawer and needs no refetch of its own.
  createEffect(
    () => filterIdentity(filter()),
    () => {
      setSidebarOpen(false)
    },
  )

  // The list is replaced in exactly three cases, and all three mean "start at
  // the top": you opened a different view, the view was re-read (`listGen`,
  // which includes a pref that reshaped the rows), or the mode changed. Keyed on
  // those, not on a separate counter — the events are the state.
  //
  // The reset is `scrollListToTop`, not a bare `scrollTop = 0`: a programmatic
  // move must not arm the scroll pass, or landing at the top would mark rows
  // read on the way.
  //
  // The first apply only seeds the baseline: Solid runs it once on creation, and
  // a mount must not reset, or it overwrites the position the browser (or
  // ./scroll-memory) just restored. Reading the values in the component body to
  // seed them would be an untracked read, so the seed happens in the effect.
  let lastViewKey: string | undefined
  let lastGen: number | undefined
  let lastRequestedMode: string | undefined
  let lastMode: string | undefined
  createEffect(
    () => [r.viewKey(), r.session.listGen, r.page.requestedMode, r.page.mode] as const,
    ([key, gen, requestedMode, mode]) => {
      if (lastViewKey === undefined) {
        lastViewKey = key
        lastGen = gen
        lastRequestedMode = requestedMode
        lastMode = mode
        return
      }
      if (
        key === lastViewKey &&
        gen === lastGen &&
        requestedMode === lastRequestedMode &&
        mode === lastMode
      )
        return
      lastViewKey = key
      lastGen = gen
      lastRequestedMode = requestedMode
      lastMode = mode
      r.scrollListToTop()
    },
  )

  // Desktop drag-to-resize of the sidebar: pure pointer events + a CSS var the
  // grid column reads.
  const MIN_W = 200
  const MAX_W = 480
  const STORAGE_KEY = 'mf-sidebar-w'

  const sidebarResize = (node: HTMLElement): void => {
    stopSidebarResize?.()
    let startX = 0
    let startW = 280
    const setWidth = (width: number) =>
      document.documentElement.style.setProperty(
        '--sidebar-w',
        `${Math.min(MAX_W, Math.max(MIN_W, width))}px`,
      )
    const onPointerDown = (event: PointerEvent) => {
      event.preventDefault()
      startX = event.clientX
      startW =
        Number.parseFloat(
          getComputedStyle(document.documentElement).getPropertyValue('--sidebar-w'),
        ) || 280
      document.body.style.cursor = 'col-resize'
      document.body.style.userSelect = 'none'
      const move = (moveEvent: PointerEvent) => setWidth(startW + (moveEvent.clientX - startX))
      const up = () => {
        document.removeEventListener('pointermove', move)
        document.removeEventListener('pointerup', up)
        document.removeEventListener('pointercancel', up)
        document.body.style.cursor = ''
        document.body.style.userSelect = ''
        try {
          localStorage.setItem(
            STORAGE_KEY,
            getComputedStyle(document.documentElement).getPropertyValue('--sidebar-w'),
          )
        } catch {
          // ignore: a full quota or a private window just means no remembered width
        }
      }
      document.addEventListener('pointermove', move)
      document.addEventListener('pointerup', up)
      document.addEventListener('pointercancel', up)
    }
    try {
      const saved = localStorage.getItem(STORAGE_KEY)
      if (saved) {
        const width = Number.parseInt(saved, 10)
        if (width > 0) setWidth(width)
      }
    } catch {
      // ignore
    }
    node.addEventListener('pointerdown', onPointerDown)
    stopSidebarResize = () => node.removeEventListener('pointerdown', onPointerDown)
  }

  return (
    <ReaderContext value={r}>
      <Loading
        fallback={
          <Delayed>
            <p class="p-6 text-sm text-gray-500" data-testid="reader-loading">
              Loading…
            </p>
          </Delayed>
        }
      >
        {/* Reading the projection is what suspends; with renderMode 'async' the
            server awaits it, so the document arrives with rows and the title. */}
        {/* The components below read the three projections; their first read is
            what the boundary awaits (and what 'async' makes the server wait for).
            No wrapper `Show`: re-reading a projection must not re-suspend. */}
        <div class="grid grid-rows-[auto_auto_1fr] app-container flex-1 min-h-0">
          <TopToolbar
            onToggleSidebar={() => {
              const next = !sidebarOpen()
              setSidebarOpen(next)
              if (next) hapticOn()
              else hapticOff()
            }}
            reading={hasView()}
          />

          {/* A rejected write is already rolled back by the framework; this says
                so instead of letting a row quietly flip back. */}
          <Show when={r.writeError()}>
            {(message) => (
              <div
                role="alert"
                data-testid="write-error"
                class="mx-3 mb-2 flex items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900"
              >
                <span class="flex-1">{message()}</span>
                <button
                  type="button"
                  class="px-2 cursor-pointer"
                  aria-label="Dismiss"
                  onClick={() => r.dismissWriteError()}
                >
                  ✕
                </button>
              </div>
            )}
          </Show>

          <Show when={r.offline()}>
            <div
              role="status"
              data-testid="offline"
              class="fixed inset-x-0 bottom-16 z-50 flex justify-center px-3 pointer-events-none"
            >
              <span class="pointer-events-auto rounded-full border border-line bg-white/95 px-3 py-1.5 text-xs text-muted shadow-lg">
                Can’t reach the server — retrying
              </span>
            </div>
          </Show>

          <Show when={r.sessionExpired() && r.page.error !== 'unauthenticated'}>
            <div
              role="status"
              data-testid="session-expired"
              class="fixed inset-x-0 bottom-16 z-50 flex justify-center px-3 pointer-events-none"
            >
              <span class="pointer-events-auto rounded-full border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs text-amber-900 shadow-lg">
                Your session expired —{' '}
                <a href="/login" class="underline underline-offset-2">
                  Sign in
                </a>
              </span>
            </div>
          </Show>

          <div class="relative grid grid-cols-1 md:grid-cols-[var(--sidebar-w)_1fr] gap-x-3 min-h-0 overflow-hidden">
            {/* Sidebar: static column on md+, off-canvas drawer on mobile toggled by
            display. The drawer is hidden until opened. */}
            <div
              class={[
                'app-sidebar fixed inset-y-0 left-0 z-30 w-[var(--sidebar-w)] bg-white shadow-xl md:shadow-none md:static md:bg-transparent md:block md:m-0 overflow-y-auto',
                { hidden: !sidebarOpen() && !isDesktop() },
              ]}
            >
              <div class="flex justify-end md:hidden p-2">
                <button
                  type="button"
                  data-haptic-skip
                  class="px-2 py-2 border border-gray-300 rounded-md"
                  onClick={() => {
                    setSidebarOpen(false)
                    hapticOff()
                  }}
                >
                  ✕
                </button>
              </div>
              <FeedPanel />
            </div>

            {/* Scrim on mobile while the drawer is open. */}
            {sidebarOpen() && !isDesktop() && (
              <div
                class="fixed inset-0 z-20 bg-black/30 md:hidden"
                onClick={() => {
                  setSidebarOpen(false)
                  hapticOff()
                }}
                role="presentation"
              />
            )}

            {/* Drag-to-resize handle (desktop only): sits in the grid gap. */}
            <div
              id="sidebar-resize"
              ref={sidebarResize}
              class="absolute top-0 bottom-0 z-40 hidden md:block cursor-col-resize touch-none hover:bg-cyan-700/20"
              style="left: calc(var(--sidebar-w) + 3px); width: 6px;"
              aria-hidden="true"
            />

            <div class="flex flex-col min-h-0 min-w-0">
              {/* The mode bar is chrome, not list content: it sits above the
                  scroll pane in normal flow. A sticky overlay inside the pane
                  would cover the top of every article, and the first `j` would
                  scroll by its height. */}
              <Show when={hasView() && r.page.mode === 'recent'}>
                <div class="flex items-center justify-between gap-2 px-2 py-2 border-b border-gray-200">
                  <button
                    type="button"
                    data-testid="read-mode-back"
                    class="min-h-11 px-2 text-sm text-cyan-700 hover:text-cyan-900 cursor-pointer"
                    onClick={() => r.setReadMode('unread')}
                  >
                    ← Back to unread
                  </button>
                  <span class="text-xs text-gray-500">Recently read</span>
                </div>
              </Show>
              <div class="overflow-y-auto min-h-0 flex-1" data-testid="entry-scroll">
                {/* No identity filter means no view: the home page is a set of links,
                not a list of entries. Everything below it in this component only
                makes sense once a feed, category, section or search is chosen. */}
                <Errored
                  fallback={(_err, reset) => (
                    <div
                      role="alert"
                      data-testid="pane-errored"
                      class="px-4 py-6 text-sm text-gray-600"
                    >
                      <p>Something went wrong displaying this view.</p>
                      <button
                        type="button"
                        class="mt-2 min-h-11 px-3 rounded-lg bg-gray-100 text-ink hover:bg-gray-200 cursor-pointer"
                        onClick={reset}
                      >
                        Retry
                      </button>
                    </div>
                  )}
                >
                  <Show when={hasView()} fallback={<Home />}>
                    <EntryList />
                  </Show>
                </Errored>
              </div>
            </div>
          </div>
        </div>
        <FeedFormDialog />
      </Loading>
    </ReaderContext>
  )
}

export default ReaderPage
