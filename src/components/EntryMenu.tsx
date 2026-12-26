import { onSettled } from 'solid-js'

import type { EntryId } from '../shared/ids'
import { POPOVER_GAP, POPOVER_MARGIN, computePopoverPlacement } from '../shared/popover'
import { noteDiagnosticMenu, reportEventOnce } from '../lib/diagnostics'
import { hapticSelect } from '../lib/haptics'
import { armAutoReadWatchdog, countUnreadPastReadLine } from '../lib/observers'
import { useReader } from '../lib/reader-context'

/** Room two menu rows need; below that the menu is worth flipping above. */
const MENU_HEIGHT = 132

/**
 * The per-card actions menu, opened from a card's `⋯` button.
 *
 * The anchor is the card that owns the button — never the viewport or the
 * reading position. That is what makes "above" and "below" answerable: the
 * boundary is the card the menu opens from, and it is on screen by definition.
 *
 * A modal <dialog>, for the same reasons the feed menu is one: backdrop
 * dismissal, Escape, focus restoration, and immunity to the scroll container's
 * clipping. Position is applied before showModal() so it never paints a frame in
 * the UA's default centred spot.
 */
export const EntryMenu = (props: {
  anchor: { id: EntryId; element: HTMLElement }
  onClose: () => void
}) => {
  const r = useReader()
  let panelEl: HTMLDialogElement | undefined
  let dismissMethod: string | null = null

  const above = () => r.rangeIds(props.anchor.id, 'above').length
  const below = () => r.rangeIds(props.anchor.id, 'below').length

  const place = (): void => {
    if (!panelEl) return
    const rect = props.anchor.element.getBoundingClientRect()
    const placement = computePopoverPlacement({
      rect,
      viewportWidth: window.visualViewport?.width ?? window.innerWidth,
      viewportHeight: window.visualViewport?.height ?? window.innerHeight,
      isDesktop: matchMedia('(min-width: 48rem)').matches,
    })
    panelEl.style.left = `${placement.left}px`
    panelEl.style.width = `${placement.width}px`

    // Below the button by default. Near the bottom of the pane there is not
    // enough room for two rows, and a clamped sliver that scrolls is worse than
    // a flip, so open upward instead.
    if (placement.maxHeight < MENU_HEIGHT && rect.top > MENU_HEIGHT) {
      const height = Math.min(MENU_HEIGHT, Math.round(rect.top - POPOVER_MARGIN - POPOVER_GAP))
      panelEl.style.top = `${Math.round(rect.top - POPOVER_GAP - height)}px`
      panelEl.style.maxHeight = `${height}px`
      return
    }
    panelEl.style.top = `${placement.top}px`
    panelEl.style.maxHeight = `${placement.maxHeight}px`
  }

  onSettled(() => {
    place()
    panelEl?.showModal()
    hapticSelect()
    noteDiagnosticMenu('entry', 'open')
  })

  const run = (direction: 'above' | 'below'): void => {
    dismissMethod = direction
    const ids = r.rangeIds(props.anchor.id, direction)
    const recovered = countUnreadPastReadLine(ids)
    r.markRange(props.anchor.id, direction)
    if (recovered > 0) {
      reportEventOnce('explicit-mark-recovery', 'reader.explicit_mark_recovered', {
        direction,
        marked_count: ids.length,
        past_read_line_count: recovered,
        ...r.diagnosticSnapshot(),
      })
    }
    panelEl?.close()
  }

  /** A click on the dialog element itself landed on the backdrop. */
  const onPanelClick = (event: MouseEvent): void => {
    if (event.target === panelEl) {
      dismissMethod = 'backdrop'
      panelEl.close()
    }
  }

  return (
    <dialog
      ref={(element) => {
        panelEl = element
      }}
      aria-label="Entry actions"
      class="inset-auto m-0 max-w-none max-h-none bg-white border border-line rounded-xl shadow-xl text-sm overflow-y-auto overscroll-contain backdrop:bg-black/40"
      onClick={onPanelClick}
      onClose={() => {
        noteDiagnosticMenu('entry', 'close', dismissMethod ?? 'native')
        dismissMethod = null
        armAutoReadWatchdog()
        props.onClose()
      }}
    >
      <div class="p-2 flex flex-col gap-1">
        <button
          type="button"
          class="menu-row disabled:opacity-50 disabled:cursor-default"
          data-testid="entry-mark-above"
          disabled={above() === 0}
          onClick={() => run('above')}
        >
          <span>Mark above read</span>
          <span class="ml-auto text-xs text-muted">{above()}</span>
        </button>
        <button
          type="button"
          class="menu-row disabled:opacity-50 disabled:cursor-default"
          data-testid="entry-mark-below"
          disabled={below() === 0}
          onClick={() => run('below')}
        >
          <span>Mark below read</span>
          <span class="ml-auto text-xs text-muted">{below()}</span>
        </button>
      </div>
    </dialog>
  )
}

export default EntryMenu
