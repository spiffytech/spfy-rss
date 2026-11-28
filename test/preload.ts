/**
 * The test environment, set before any test file imports app code.
 *
 *  - `SESSION_SECRET` is required by every run (see src/server/auth.ts), and a
 *    test run has no .env to supply it.
 *  - `READER_ALLOW_PRIVATE_FETCH=loopback` lets the suite fetch from the local
 *    `Bun.serve` fixtures (`http://localhost:<port>`) while the address rule
 *    stays live — a regression that weakens it shows up here. The guard's own
 *    tests turn the rule stricter or looser as they need.
 */
process.env.SESSION_SECRET ||= 'test-only-secret'
process.env.READER_ALLOW_PRIVATE_FETCH ||= 'loopback'
