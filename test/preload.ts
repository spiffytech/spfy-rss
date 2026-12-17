/**
 * The test environment, set before any test file imports app code.
 *
 *  - `SESSION_SECRET` is required by every run (see src/server/auth.ts), and a
 *    test run has no .env to supply it.
 *  - No private-fetch allowlist is set here: the guard stays fully live by
 *    default. Tests that use local `Bun.serve` fixtures allow just their own
 *    origin with `withAllowedOrigins`.
 */
process.env.SESSION_SECRET ||= 'test-only-secret'
