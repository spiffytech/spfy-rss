import { expect, test } from 'bun:test'

import { isBackForwardType, navigationWasBackForward } from '../src/lib/nav-intent'

/**
 * The read mode is gated on a history move. `navigate` and `reload` must never
 * count; the browser entry is the only thing distinguishing them on a full
 * document load.
 */
test('only a back_forward navigation entry is a history move', () => {
  expect(isBackForwardType('back_forward')).toBe(true)
  expect(isBackForwardType('navigate')).toBe(false)
  expect(isBackForwardType('reload')).toBe(false)
  expect(isBackForwardType(undefined)).toBe(false)
})

/**
 * The fresh-document half: a page reached by a cross-document back/forward has
 * no popstate listener to hear it, so the Navigation Timing entry is the only
 * signal. This is the helper the browser path (no bfcache) depends on.
 */
test('a fresh document reached by back/forward is recognised', () => {
  const browser = globalThis as unknown as { window?: unknown }
  const originalWindow = browser.window
  const originalPerformance = Object.getOwnPropertyDescriptor(globalThis, 'performance')

  const stub = (entries: Array<{ type: string }> | undefined, legacyType?: number): void => {
    browser.window = {}
    Object.defineProperty(globalThis, 'performance', {
      configurable: true,
      value: {
        getEntriesByType: entries === undefined ? undefined : () => entries,
        ...(legacyType === undefined ? {} : { navigation: { type: legacyType } }),
      },
    })
  }

  try {
    stub([{ type: 'back_forward' }])
    expect(navigationWasBackForward()).toBe(true)
    stub([{ type: 'navigate' }])
    expect(navigationWasBackForward()).toBe(false)
    stub([{ type: 'reload' }])
    expect(navigationWasBackForward()).toBe(false)
    // No Navigation Timing entry: the deprecated numeric fallback (2 = back_forward).
    stub(undefined, 2)
    expect(navigationWasBackForward()).toBe(true)
    stub(undefined, 0)
    expect(navigationWasBackForward()).toBe(false)
  } finally {
    if (originalPerformance) {
      Object.defineProperty(globalThis, 'performance', originalPerformance)
    }
    if (originalWindow === undefined) delete browser.window
    else browser.window = originalWindow
  }
})
