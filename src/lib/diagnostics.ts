/**
 * Client-side operational diagnostics.
 *
 * Two channels:
 *  - Honeybadger Insights events (`Honeybadger.event`) for sampled session
 *    baselines and rate-limited anomalies that are not exceptions.
 *  - A bounded in-memory ring buffer attached to error reports, so a real fault
 *    carries the recent reader path that led to it.
 *
 * Payloads are structural only: counts, booleans, enums, geometry and testids.
 * Never include feed content, entry titles, URLs or search terms.
 *
 * Browser-only; every entry point is inert during SSR and unconfigured runs.
 */
import Honeybadger from '@honeybadger-io/js'

export const BASELINE_SAMPLE_ONE_IN = 25
export const WRITE_SLOW_MS = 5_000
const MAX_RECENT = 80
const LONG_TASK_MS = 2_000

type DiagnosticData = Record<string, unknown>
type RecentEvent = { t: number; name: string; data?: DiagnosticData }

const recent: RecentEvent[] = []
let enabled = false
let configured = false
let baselineSampled = false
let baselineSent = false
let snapshotProvider: (() => DiagnosticData) | null = null
const reportedOnce = new Set<string>()
const throttled = new Map<string, number>()
const startedAt = Date.now()

const counters = {
  scroll_events: 0,
  scroll_passes: 0,
  marked_cards: 0,
  write_attempts: 0,
  write_failures: 0,
  slow_writes: 0,
  menu_opens: 0,
  menu_closes: 0,
  watchdog_fired: 0,
  long_tasks: 0,
  visibility_hidden: 0,
  online_changes: 0,
}
const blockedReasons: Record<string, number> = {}

/** 1-in-25 by default; exposed as a pure seam for tests. */
export const sampleBaseline = (random: () => number = Math.random): boolean =>
  random() < 1 / BASELINE_SAMPLE_ONE_IN

const scrollTop = (): number | null => {
  if (typeof document === 'undefined') return null
  const el = document.querySelector<HTMLElement>('[data-testid="entry-scroll"]')
  return el ? Math.round(el.scrollTop) : null
}

const dialogOpen = (): boolean =>
  typeof document !== 'undefined' && Boolean(document.querySelector('dialog[open]'))

const activeElement = (): DiagnosticData | null => {
  if (typeof document === 'undefined') return null
  const el = document.activeElement as {
    tagName?: string
    id?: string
    getAttribute?: (name: string) => string | null
  } | null
  if (!el || typeof el.tagName !== 'string') return null
  return {
    tag: el.tagName.toLowerCase(),
    testid: el.getAttribute?.('data-testid') ?? undefined,
    id: el.id || undefined,
  }
}

const record = (name: string, data: DiagnosticData = {}): void => {
  recent.push({ t: Date.now(), name, data })
  if (recent.length > MAX_RECENT) recent.shift()
}

const rememberOnce = (key: string): boolean => {
  if (reportedOnce.has(key)) return false
  reportedOnce.add(key)
  return true
}

const baselinePayload = (): DiagnosticData => ({
  duration_ms: Date.now() - startedAt,
  ...counters,
  blocked_reasons: { ...blockedReasons },
  dialog_open: dialogOpen(),
  active_element: activeElement(),
  ...(typeof navigator !== 'undefined' ? { online: navigator.onLine } : {}),
  ...(typeof document !== 'undefined' ? { visibility: document.visibilityState } : {}),
})

const flushBaseline = (): void => {
  if (!enabled || !baselineSampled || baselineSent) return
  const active =
    counters.scroll_events > 0 ||
    counters.scroll_passes > 0 ||
    counters.menu_opens > 0 ||
    counters.write_attempts > 0
  if (!active) return
  baselineSent = true
  const snapshot = safeSnapshot()
  Honeybadger.event('reader.session_baseline', { ...baselinePayload(), ...snapshot })
  void Honeybadger.flushAsync().catch(() => {})
}

const safeSnapshot = (): DiagnosticData => {
  try {
    return snapshotProvider?.() ?? {}
  } catch {
    return {}
  }
}

/** Install lifecycle counters, sampled-baseline hooks and main-thread stalls. */
export const configureClientDiagnostics = (): void => {
  if (typeof window === 'undefined' || configured) return
  configured = true
  enabled = true
  baselineSampled = sampleBaseline()

  window.addEventListener('pagehide', flushBaseline)
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) record('session.pageshow_bfcache')
  })
  window.addEventListener('online', () => {
    counters.online_changes++
    record('session.online')
  })
  window.addEventListener('offline', () => {
    counters.online_changes++
    record('session.offline')
  })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      counters.visibility_hidden++
      record('session.hidden', { scroll_top: scrollTop() })
      flushBaseline()
    } else {
      record('session.visible', { scroll_top: scrollTop() })
    }
  })
  document.addEventListener('freeze', flushBaseline)

  if (typeof PerformanceObserver !== 'undefined') {
    try {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.duration < LONG_TASK_MS || document.visibilityState !== 'visible') continue
          counters.long_tasks++
          const data: DiagnosticData = {
            duration_ms: Math.round(entry.duration),
            scroll_top: scrollTop(),
            dialog_open: dialogOpen(),
            visibility: document.visibilityState,
          }
          record('main_thread.long_task', data)
          reportEventThrottled('long-task', 10_000, 'reader.long_task', data)
        }
      })
      observer.observe({ entryTypes: ['longtask'] })
    } catch {
      // Browser has no PerformanceObserver longtask support.
    }
  }
}

export const setDiagnosticSnapshotProvider = (provider: (() => DiagnosticData) | null): void => {
  snapshotProvider = provider
}

/** Context attached to real Honeybadger error notices. */
export const getDiagnosticContext = (): DiagnosticData => ({
  ...safeSnapshot(),
  recent_diagnostics: recent.slice(-30),
})

export const recordDiagnosticBreadcrumb = (name: string, data: DiagnosticData = {}): void => {
  record(name, data)
  if (!enabled) return
  Honeybadger.addBreadcrumb(name, { category: 'diagnostic', metadata: data })
}

export const reportDiagnosticEvent = (name: string, data: DiagnosticData = {}): void => {
  record(name, data)
  if (!enabled) return
  Honeybadger.event(name, data)
}

export const reportEventOnce = (key: string, name: string, data: DiagnosticData = {}): void => {
  if (!rememberOnce(key)) return
  reportDiagnosticEvent(name, data)
}

export const reportEventThrottled = (
  key: string,
  cooldownMs: number,
  name: string,
  data: DiagnosticData = {},
): void => {
  const last = throttled.get(key) ?? 0
  const now = Date.now()
  if (now - last < cooldownMs) return
  throttled.set(key, now)
  reportDiagnosticEvent(name, data)
}

/** Rare synthetic fault, at most once per key per page session. */
export const reportDiagnosticAnomaly = (
  key: string,
  name: string,
  data: DiagnosticData = {},
): void => {
  if (!rememberOnce(key)) return
  record(name, data)
  if (!enabled) return
  Honeybadger.notify(new Error(`Diagnostic: ${name}`), {
    context: { diagnostic: name, ...data, ...getDiagnosticContext() },
  })
}

export const noteReaderScrollEvent = (): void => {
  counters.scroll_events++
}

export const noteReaderScrollPass = (marked: number, blocked: Record<string, number>): void => {
  counters.scroll_passes++
  counters.marked_cards += marked
  for (const [reason, count] of Object.entries(blocked)) {
    if (count <= 0) continue
    blockedReasons[reason] = (blockedReasons[reason] ?? 0) + count
  }
}

export const noteReaderWrite = (
  action: string,
  durationMs: number,
  failure: { kind: string; status: number | null } | null,
): void => {
  counters.write_attempts++
  if (failure) counters.write_failures++
  else if (durationMs >= WRITE_SLOW_MS) counters.slow_writes++
  const base: DiagnosticData = {
    action,
    duration_ms: Math.round(durationMs),
    ...(failure ? { kind: failure.kind, status: failure.status } : {}),
  }
  if (failure) {
    reportEventThrottled(`write-failure:${action}`, 5_000, 'reader.write', {
      ...base,
      outcome: 'failed',
    })
  } else if (durationMs >= WRITE_SLOW_MS) {
    reportEventThrottled(`write-slow:${action}`, 30_000, 'reader.write', {
      ...base,
      outcome: 'slow',
    })
  }
}

export const noteDiagnosticMenu = (
  menu: 'entry' | 'feed',
  action: 'open' | 'close',
  method?: string,
): void => {
  if (action === 'open') counters.menu_opens++
  else counters.menu_closes++
  recordDiagnosticBreadcrumb(`menu.${action}`, {
    menu,
    ...(method ? { method } : {}),
    dialog_open: dialogOpen(),
  })
}

export const noteWatchdogFired = (): void => {
  counters.watchdog_fired++
}

/** Test seam: clear module state without touching the real Honeybadger client. */
export const resetDiagnosticsForTests = (): void => {
  recent.length = 0
  reportedOnce.clear()
  throttled.clear()
  snapshotProvider = null
  baselineSampled = false
  baselineSent = false
  enabled = false
  configured = false
  for (const key of Object.keys(counters) as Array<keyof typeof counters>) counters[key] = 0
  for (const key of Object.keys(blockedReasons)) delete blockedReasons[key]
}
