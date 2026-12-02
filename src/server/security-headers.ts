/**
 * Response headers every response carries, whatever served it. Two places apply
 * them, because two places build responses: middleware (app and RPC responses,
 * also under `vite dev`) and server.ts (where static files are answered before
 * the app is consulted).
 */
export const SECURITY_HEADERS = {
  // Sniffing turns a stored icon or a downloaded OPML into a document the
  // browser decides to render.
  'x-content-type-options': 'nosniff',
  // Same-origin framing only. `SameSite=Lax` stops a cross-site page from
  // carrying the session cookie into a frame, but not a sibling origin on the
  // same site, and the reader is a page of one-click state changes.
  'content-security-policy': "frame-ancestors 'self'",
  // Entry links already carry `rel=noreferrer`; this covers what is left. The
  // origin is kept because the RPC transport falls back to Referer for its
  // same-origin check when `Sec-Fetch-Site` and `Origin` are absent.
  'referrer-policy': 'strict-origin-when-cross-origin',
} as const

/**
 * Applies the defaults above, leaving alone any header the handler already
 * chose. A handler that answers with a stricter policy than the app's (a feed
 * icon carries a `sandbox` CSP) must not have it overwritten on the way out.
 */
export const withSecurityHeaders = (response: Response): Response => {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    if (!response.headers.has(name)) response.headers.set(name, value)
  }
  return response
}
