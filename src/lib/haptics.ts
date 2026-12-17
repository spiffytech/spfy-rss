/**
 * Haptic feedback for touch interactions.
 *
 * The Vibration API exists on Android browsers but not on iOS Safari, where
 * every call is a silent no-op. Amplitude is not portable, so "softer" and
 * "firmer" are expressed as shorter and longer pulses. Feedback is best-effort:
 * a missing vibrator, a blocked call, or a server render must never interrupt
 * the action itself.
 */

const PRESS_DOWN_MS = 12
const PRESS_UP_MS = 6
const TOGGLE_ON_MS = 20
const TOGGLE_OFF_MS = 8
const SELECT_MS = 10

const vibrate = (ms: number): void => {
  if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return
  try {
    navigator.vibrate(ms)
  } catch {
    // A browser that rejects the call (permissions policy, no user activation)
    // simply gets no tick.
  }
}

/** A control went active: toggled on, opened, expanded, starred, kept unread. */
export const hapticOn = (): void => vibrate(TOGGLE_ON_MS)
/** A control went back off: toggled off, closed, collapsed, read, unstarred. */
export const hapticOff = (): void => vibrate(TOGGLE_OFF_MS)
/** A neutral selection or navigation step (opening a panel counts once). */
export const hapticSelect = (): void => vibrate(SELECT_MS)

/** Finger down on a button, link, or other pressable control. */
export const hapticPressDown = (): void => vibrate(PRESS_DOWN_MS)
/** Finger lifted off the same control, without scrolling away in between. */
export const hapticPressUp = (): void => vibrate(PRESS_UP_MS)

const PRESS_SELECTOR = 'button, a[href], summary, [role="button"]'
const SKIP_SELECTOR = '[data-haptic-skip]'
/** Moving further than this between down and up is a scroll or drag, not a press. */
const PRESS_MOVE_LIMIT = 12

/**
 * Give every button and link the same press feel: a tick on touch-down and a
 * softer one on lift. Controls that carry a richer state-change haptic mark
 * themselves `data-haptic-skip` so a tap produces one signal, not three.
 *
 * Returns a cleanup function; call it from the `onSettled` cleanup.
 */
export const attachPressHaptics = (): (() => void) => {
  let pressed: { pointerId: number; control: Element; x: number; y: number } | null = null

  const controlFor = (target: EventTarget | null): Element | null => {
    const control = target instanceof Element ? target.closest(PRESS_SELECTOR) : null
    if (!control || control.closest(SKIP_SELECTOR)) return null
    if ((control as HTMLButtonElement).disabled) return null
    if (control.getAttribute('aria-disabled') === 'true') return null
    return control
  }

  const onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 || event.isPrimary === false) return
    const control = controlFor(event.target)
    if (!control) return
    pressed = { pointerId: event.pointerId, control, x: event.clientX, y: event.clientY }
    hapticPressDown()
  }

  const onPointerMove = (event: PointerEvent): void => {
    if (!pressed || event.pointerId !== pressed.pointerId) return
    const dx = event.clientX - pressed.x
    const dy = event.clientY - pressed.y
    if (dx * dx + dy * dy > PRESS_MOVE_LIMIT * PRESS_MOVE_LIMIT) pressed = null
  }

  const onPointerUp = (event: PointerEvent): void => {
    if (!pressed || event.pointerId !== pressed.pointerId) return
    const { control } = pressed
    pressed = null
    if (event.target instanceof Node && control.contains(event.target)) hapticPressUp()
  }

  const onPointerCancel = (event: PointerEvent): void => {
    if (pressed && event.pointerId === pressed.pointerId) pressed = null
  }

  window.addEventListener('pointerdown', onPointerDown)
  window.addEventListener('pointermove', onPointerMove)
  window.addEventListener('pointerup', onPointerUp)
  window.addEventListener('pointercancel', onPointerCancel)
  return () => {
    window.removeEventListener('pointerdown', onPointerDown)
    window.removeEventListener('pointermove', onPointerMove)
    window.removeEventListener('pointerup', onPointerUp)
    window.removeEventListener('pointercancel', onPointerCancel)
  }
}
