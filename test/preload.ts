/**
 * The test environment, set before any test file imports app code.
 *
 *  - `SESSION_SECRET` is required by every run (see src/server/auth.ts), and a
 *    test run has no .env to supply it.
 *  - `READER_ALLOW_PRIVATE_FETCH` lets the suite fetch from the local
 *    `Bun.serve` fixtures (`http://localhost:<port>`), which the outbound guard
 *    refuses in production. The guard's own tests turn it off to assert blocking.
 */
process.env.SESSION_SECRET ||= 'test-only-secret'
process.env.READER_ALLOW_PRIVATE_FETCH ||= '1'
