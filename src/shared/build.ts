/**
 * Which build this module graph came from.
 *
 * A nonce minted once per `vite build` (and once per dev-server start) and
 * injected into both the client and the SSR bundles through Vite's `define`
 * (see vite.config.ts). It deliberately says nothing about *what* was built —
 * only whether the client and the server in front of it came from the same one.
 * Two questions need that answer: "did a deploy happen under me?" and "is this
 * write failure a stale client rather than a real fault?".
 *
 * The `typeof` guard is for everything that runs from source under Bun
 * (`server.ts`, tests, scripts), where the define does not exist.
 */
declare const __BUILD_ID__: string | undefined
declare const __REVISION__: string | undefined

export const BUILD_ID: string = typeof __BUILD_ID__ === 'undefined' ? 'dev' : __BUILD_ID__

/**
 * The source revision (git commit) this build came from, for Honeybadger. It
 * is intentionally separate from BUILD_ID: BUILD_ID is a per-build nonce for
 * stale-client detection, while REVISION identifies the code for traceability
 * and source-map matching.
 */
export const REVISION: string = typeof __REVISION__ === 'undefined' ? 'dev' : __REVISION__
