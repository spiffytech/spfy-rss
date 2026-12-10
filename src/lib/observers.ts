/**
 * Reading-pane observers: the scroll pass (mark what you scrolled past as read)
 * and the end-of-list sentinel.
 *
 * Browser-only, and per page: they read and write the page's reader, which is
 * passed in rather than imported, so nothing here depends on ambient state.
 *
 * There is deliberately **no** IntersectionObserver tracking "the card at the
 * top": that question is answered from geometry when it is asked (see
 * `anchorIndex` in the reader), because an observer's report lags a fast or
 * programmatic scroll, and a stale answer made Prev/Next move relative to a card
 * that had already left the screen.
 */
import { READ_LINE_FRACTION, isPastReadLine } from '../shared/reading'
import type { EntryId } from '../shared/ids'
import { isProgrammaticScroll, noteUserScrollInput, scrollRoot } from './nav'
import type { Reader } from './reader'

type TrackedCard = { el: HTMLElement; entryId: EntryId }

const cards = new Set<TrackedCard>()
let frame: number | null = null

/** The reading pane's scroll container, from the one definition in ./nav. */
const scrollContainer = (): HTMLElement | null => scrollRoot()

/**
 * One pass over the tracked cards: every card whose top edge is above the read
 * line was scrolled past, so it is marked read.
 *
 * The pass is one animation frame, and one call: the cards it finds travel
 * together as a single mark-read. Coalescing to the frame is what keeps a fast
 * scroll from sending a request per card.
 */
export const markScrolledPastRead = (r: Reader): void => {
  if (frame != null) return
  frame = requestAnimationFrame(() => {
    frame = null
    // canAutoRead owns the full guard; this is just the cheapest pre-check.
    if (!r.hasUserScrolled()) return
    const container = scrollContainer()
    if (!container) return
    const rect = container.getBoundingClientRect()
    const readLineY = rect.top + rect.height * READ_LINE_FRACTION
    const scrolledPast: EntryId[] = []
    for (const card of [...cards]) {
      if (!card.el.isConnected) {
        cards.delete(card)
      } else if (isPastReadLine(card.el.getBoundingClientRect(), readLineY)) {
        cards.delete(card)
        if (r.canAutoRead(card.entryId, true)) scrolledPast.push(card.entryId)
      }
    }
    if (scrolledPast.length > 0) r.markRead(scrolledPast)
  })
}

/**
 * The one scroll listener for the reading pane: it records that the reader has
 * scrolled, asks for a pass, and reports when the list's end has been reached.
 * Capture on the document, because a scroll event does not bubble.
 *
 * Returns the cleanup.
 */
export const watchScroll = (r: Reader): (() => void) => {
  const onUserInput = (event: Event): void => {
    const container = scrollContainer()
    if (!container) return
    const target = event.target
    if (event.type === 'pointerdown') {
      if (target !== container) return
    } else if (!(target instanceof Node) || !container.contains(target)) {
      return
    }
    noteUserScrollInput()
  }

  const onScroll = (event: Event): void => {
    const container = scrollContainer()
    if (!container || event.target !== container) return
    // The other end-of-list sensor, and the one that survives a jump: an
    // IntersectionObserver only reports a *change*, so a programmatic or very
    // fast scroll can skip the sentinel's band entirely and never be seen. This
    // only ever sets the demand — the observer is the one that clears it, since
    // it can tell "not reached yet" from "scrolled past". Checked before the
    // programmatic guard so `j` near the bottom still triggers paging.
    if (container.scrollTop + container.clientHeight >= container.scrollHeight - 200) {
      r.wantNextPage(true)
    }
    if (isProgrammaticScroll(container)) return
    // A scroll landing at scrollTop 0 is our own programmatic reset — or a
    // manual scroll back to the very top / browser shrink clamp — never arm
    // auto-read from it, though still drop any stale cursor.
    if (container.scrollTop === 0) {
      r.onManualJump()
      return
    }
    noteUserScrollInput()
    r.onUserScroll()
    markScrolledPastRead(r)
  }

  document.addEventListener('scroll', onScroll, { capture: true, passive: true })
  document.addEventListener('wheel', onUserInput, { capture: true, passive: true })
  document.addEventListener('touchmove', onUserInput, { capture: true, passive: true })
  document.addEventListener('pointerdown', onUserInput, { capture: true, passive: true })
  return () => {
    document.removeEventListener('scroll', onScroll, { capture: true })
    document.removeEventListener('wheel', onUserInput, { capture: true })
    document.removeEventListener('touchmove', onUserInput, { capture: true })
    document.removeEventListener('pointerdown', onUserInput, { capture: true })
  }
}

/**
 * Track one entry card for the scroll pass. Call from a `ref` callback; the
 * returned function is the cleanup.
 */
export const trackCard = (node: HTMLElement, entryId: EntryId): (() => void) => {
  const card: TrackedCard = { el: node, entryId }
  cards.add(card)
  return () => {
    cards.delete(card)
  }
}

/**
 * Scroll sentinel for windowed views: reports whether the end of the list is in
 * view, including on mount, so an under-filled viewport is noticed at once.
 *
 * A level, not an edge. The caller keeps the last report and asks for a page
 * whenever one is possible, so a report that lands while a fetch is in flight —
 * or before the first page has a cursor — is retried instead of lost.
 */
export const observeSentinel = (
  node: HTMLElement,
  onChange: (nearEnd: boolean) => void,
): (() => void) => {
  const sentinel = new IntersectionObserver(
    (batch) => {
      for (const item of batch) {
        // Scrolled past counts as "here". The list pads its bottom by a viewport
        // so the last card can reach the top, which leaves the sentinel above
        // the root at the very bottom — out of view, still at the end.
        const passed = item.rootBounds !== null && item.boundingClientRect.top < item.rootBounds.top
        onChange(item.isIntersecting || passed)
      }
    },
    { root: scrollContainer(), rootMargin: '0px 0px 2000px 0px', threshold: 0 },
  )
  sentinel.observe(node)
  return () => sentinel.disconnect()
}

/**
 * Focus an element the moment it mounts (rename editors).
 *
 * Deferred by a microtask: a ref callback runs while the element is still being
 * inserted, and an element that is not yet in the document cannot take focus.
 */
export const autofocus = (node: HTMLElement): void => {
  queueMicrotask(() => node.focus())
}
