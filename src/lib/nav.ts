/**
 * Visual scroll-into-view for keyboard and button navigation.
 *
 * Pure presentation: the reading cursor lives in the reader, so this module
 * never feeds back into navigation targets. Re-measuring the element each frame
 * keeps concurrent collapses or image loads from overshooting, and recording
 * the last programmatic `scrollTop` lets the scroll observer tell keyboard
 * jumps apart from manual scrolling.
 */
import type { EntryId } from '../shared/ids'

/** Short enough that a press lands before the eye gives up; long enough to read as motion. */
const DURATION_MS = 120

let rafId: number | null = null
let expectedTop: number | null = null

/**
 * The reading pane's scroll container.
 *
 * Resolved at use time, never in a ref: a ref callback runs before the element is
 * in the document, so ancestry is not available there. One definition, because
 * three (a query, a `closest()` climb and an `offsetParent` fallback) can each go
 * stale alone.
 */
export const scrollRoot = (): HTMLElement | null => {
  const el = document.querySelector<HTMLElement>('[data-testid="entry-scroll"]')
  return el ?? null
}

const scrollerFor = (el: HTMLElement): HTMLElement | null => scrollRoot() ?? el.parentElement

const targetScrollTop = (el: HTMLElement, scroller: HTMLElement): number =>
  scroller.scrollTop + (el.getBoundingClientRect().top - scroller.getBoundingClientRect().top)

/** Write `scrollTop` programmatically and remember the clamped value so the
 *  scroll listener does not treat it as user scrolling. */
export const setScrollTop = (scroller: HTMLElement, top: number): void => {
  scroller.scrollTop = top
  expectedTop = scroller.scrollTop
}

/** Stop any in-flight `j`/`k` scroll glide. */
export const cancelScroll = (): void => {
  if (rafId != null) {
    cancelAnimationFrame(rafId)
    rafId = null
  }
}

/** Stop any in-flight glide and drop programmatic scroll ownership after manual input. */
export const noteUserScrollInput = (): void => {
  cancelScroll()
  expectedTop = null
}

/** Whether `scroller`'s current position still matches our own last programmatic write. */
export const isProgrammaticScroll = (scroller: HTMLElement): boolean =>
  expectedTop !== null && Math.abs(scroller.scrollTop - expectedTop) <= 1

export const scrollToEntry = (entryId: EntryId): void => {
  const el = document.getElementById(`entry-${entryId}`)
  if (!el) return
  const scroller = scrollerFor(el)
  if (!scroller) return

  cancelScroll()
  const from = scroller.scrollTop
  const initialTarget = targetScrollTop(el, scroller)

  const settle = (): void => {
    rafId = null
    if (!el.isConnected) return
    setScrollTop(scroller, targetScrollTop(el, scroller))
  }

  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches
  if (reduceMotion || Math.abs(initialTarget - from) < 1) {
    settle()
    return
  }

  const started = performance.now()
  const step = (now: number): void => {
    if (!el.isConnected) {
      rafId = null
      return
    }
    const progress = Math.min(1, (now - started) / DURATION_MS)
    // easeInOutQuad: no jerk at either end.
    const eased = progress < 0.5 ? 2 * progress * progress : 1 - (-2 * progress + 2) ** 2 / 2
    const target = targetScrollTop(el, scroller)
    setScrollTop(scroller, from + (target - from) * eased)
    if (progress < 1) {
      rafId = requestAnimationFrame(step)
    } else {
      settle()
    }
  }
  rafId = requestAnimationFrame(step)
}
