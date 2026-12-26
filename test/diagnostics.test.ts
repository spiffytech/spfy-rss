import { afterEach, describe, expect, test } from 'bun:test'

import Honeybadger from '@honeybadger-io/js'

import {
  configureClientDiagnostics,
  getDiagnosticContext,
  noteReaderScrollEvent,
  recordDiagnosticBreadcrumb,
  reportDiagnosticAnomaly,
  reportEventOnce,
  resetDiagnosticsForTests,
  sampleBaseline,
  setDiagnosticSnapshotProvider,
} from '../src/lib/diagnostics'

afterEach(() => {
  resetDiagnosticsForTests()
  delete (globalThis as { window?: unknown }).window
  delete (globalThis as { document?: unknown }).document
  delete (globalThis as { PerformanceObserver?: unknown }).PerformanceObserver
})

describe('sampleBaseline', () => {
  test('samples one in 25 sessions at the boundary', () => {
    expect(sampleBaseline(() => 0)).toBe(true)
    expect(sampleBaseline(() => 0.039)).toBe(true)
    expect(sampleBaseline(() => 0.04)).toBe(false)
    expect(sampleBaseline(() => 0.999)).toBe(false)
  })
})

describe('diagnostic ring', () => {
  test('attaches the snapshot and recent events to error context', () => {
    setDiagnosticSnapshotProvider(() => ({ view_mode: 'expanded', entry_count: 12 }))
    recordDiagnosticBreadcrumb('entry_menu.open', { menu: 'entry' })
    const context = getDiagnosticContext()
    expect(context.view_mode).toBe('expanded')
    expect(context.entry_count).toBe(12)
    expect(context.recent_diagnostics).toEqual([
      expect.objectContaining({ name: 'entry_menu.open' }),
    ])
  })

  test('once and anomaly reports dedupe by key even when reporting is disabled', () => {
    reportEventOnce('same-event', 'reader.test', { n: 1 })
    reportEventOnce('same-event', 'reader.test', { n: 2 })
    reportDiagnosticAnomaly('same-fault', 'scroll_watchdog', { moved: 10 })
    reportDiagnosticAnomaly('same-fault', 'scroll_watchdog', { moved: 20 })
    const names = (getDiagnosticContext().recent_diagnostics as Array<{ name: string }>).map(
      (event) => event.name,
    )
    expect(names).toEqual(['reader.test', 'scroll_watchdog'])
  })
})

describe('browser wiring', () => {
  test('sends a sampled baseline event on pagehide and flushes Insights', () => {
    const windowListeners = new Map<string, Array<() => void>>()
    const documentListeners = new Map<string, Array<() => void>>()
    const fakeWindow = {
      addEventListener(name: string, fn: () => void) {
        windowListeners.set(name, [...(windowListeners.get(name) ?? []), fn])
      },
    }
    const fakeDocument = {
      visibilityState: 'visible',
      addEventListener(name: string, fn: () => void) {
        documentListeners.set(name, [...(documentListeners.get(name) ?? []), fn])
      },
      querySelector: () => null,
      activeElement: null,
    }
    ;(globalThis as { window?: unknown }).window = fakeWindow
    ;(globalThis as { document?: unknown }).document = fakeDocument
    ;(globalThis as { PerformanceObserver?: unknown }).PerformanceObserver = undefined

    const events: Array<{ type: string; data: Record<string, unknown> }> = []
    let flushed = 0
    const originalEvent = Honeybadger.event
    const originalFlush = Honeybadger.flushAsync
    const originalRandom = Math.random
    Honeybadger.event = ((type: string, data: Record<string, unknown>) => {
      events.push({ type, data })
    }) as typeof Honeybadger.event
    Honeybadger.flushAsync = (() => {
      flushed++
      return Promise.resolve()
    }) as typeof Honeybadger.flushAsync
    Math.random = () => 0
    try {
      configureClientDiagnostics()
      noteReaderScrollEvent()
      for (const handler of windowListeners.get('pagehide') ?? []) handler()
      expect(events).toHaveLength(1)
      expect(events[0]!.type).toBe('reader.session_baseline')
      expect(events[0]!.data).toEqual(
        expect.objectContaining({ scroll_events: 1, write_attempts: 0 }),
      )
      expect(flushed).toBe(1)
    } finally {
      Honeybadger.event = originalEvent
      Honeybadger.flushAsync = originalFlush
      Math.random = originalRandom
    }
  })
})
