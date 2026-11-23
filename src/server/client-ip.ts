/**
 * The client address, for rate limiting. Two sources, in this order:
 *
 *  - `x-forwarded-for`, when a proxy in front of us set it. Every deployment is
 *    behind Caddy or a tunnel, where the socket address is the proxy and the
 *    header carries the client.
 *  - the socket address Bun reports, for a direct connection, where the header
 *    is the client's own claim and means nothing.
 *
 * Both are spoofable in some topologies, so the limiter keys on the username as
 * well (see login-limiter.ts): a rotating address gets a fresh ip key but not a
 * fresh account key.
 */
const socketIps = new WeakMap<Request, string>()

/** Called once per request at the server entry, before the handler sees it. */
export const rememberSocketIp = (request: Request, address: string | undefined): void => {
  if (address) socketIps.set(request, address)
}

export const clientIp = (request: Request): string => {
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
  if (forwarded) return forwarded
  return socketIps.get(request) ?? ''
}
