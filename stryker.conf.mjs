// @ts-check
/**
 * Mutation testing: does *any* test fail when this code changes?
 *
 * Unit suite only. `bun test` is hermetic and runs in about a second, so a full
 * pass over the app takes a couple of minutes. The behavior suite
 * (`test/webview.test.ts`) is a separate, much slower affair — it drives a
 * built `dist/`, so every mutant costs a `bun run build` — and is deliberately
 * not wired up here.
 *
 *   bun run mutation              # incremental: re-tests only what changed
 *   bun run mutation -- --force   # full re-score
 *
 * The report lands in `reports/mutation/` (open the HTML file to drill down).
 */
/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  appendPlugins: ['@hughescr/stryker-bun-runner'],
  testRunner: 'bun',
  coverageAnalysis: 'perTest',

  // Everything but the dev worker entrypoint. Its module body starts the
  // scheduler, and the runner imports every mutated file to record per-test
  // coverage — leaving it in starts a second poller inside the test run, which
  // makes `test/cache-policy.test.ts` fail for reasons that look like app bugs.
  mutate: ['src/**/*.ts', 'src/**/*.tsx', '!src/startup-cli.ts'],

  // Never copied into a worker's sandbox: the live database and the Miniflux
  // export are hundreds of megabytes, and `dist`/`reports` are build output.
  ignorePatterns: ['data', 'import-dump', 'playground', 'dist', 'reports', '.stryker-tmp'],

  concurrency: '50%',
  // A mutant that hangs should be scored Timeout, not cost a whole run; the
  // dry run is ~1s and static mutants re-run the full suite, so leave headroom.
  timeoutMS: 10_000,
  incremental: true,

  // Report only. The total includes `components/` and `pages/`, which no unit
  // test reaches, so the meaningful number is the covered score in the report.
  thresholds: { high: 80, low: 60, break: null },

  reporters: ['clear-text', 'json', 'html'],
  // The runner's own dry-run limit; generous, since the suite is fast.
  bun: { timeout: 60_000 },
}
