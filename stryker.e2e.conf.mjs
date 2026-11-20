// @ts-check
/**
 * Mutation testing for the client display pipeline, in a real browser.
 *
 * The Bun runner's per-test coverage cannot see code executing in Chrome, so
 * this uses Stryker's command runner instead: no coverage selection, no silent
 * NoCoverage, every mutant runs the browser tests. The command selects only the
 * two tests that exercise display behavior rather than the whole 54-second
 * behavior suite.
 *
 *   bun run mutation:e2e              # incremental: only what changed
 *   bun run mutation:e2e -- --force   # full re-score
 *
 * Each worker builds its own sandbox and picks its own port (`WEBVIEW_PORT=0`).
 * Four workers is the practical ceiling: each holds a Vite build plus a browser.
 */
/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  testRunner: 'command',
  commandRunner: {
    command:
      "WEBVIEW=1 WEBVIEW_PORT=0 bun test test/webview.test.ts --test-name-pattern 'display pipeline|comic rewrite' --bail",
  },

  mutate: ['src/lib/display/render.ts'],
  // The suite serves dist/, so the mutant must reach the client bundle.
  buildCommand: 'bun run build',

  ignorePatterns: ['data', 'import-dump', 'playground', 'dist', 'reports', '.stryker-tmp'],
  concurrency: 4,
  timeoutMS: 120_000,
  incremental: true,
  // Separate from the unit run's files so the two never overwrite each other.
  incrementalFile: 'reports/stryker-e2e-incremental.json',

  thresholds: { high: 80, low: 60, break: null },
  reporters: ['clear-text', 'json', 'html'],
  jsonReporter: { fileName: 'reports/mutation-e2e/mutation.json' },
  htmlReporter: { fileName: 'reports/mutation-e2e/mutation.html' },
}
