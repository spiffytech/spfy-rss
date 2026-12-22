/**
 * The client address, for rate limiting. Two sources:
 *
 *  - the socket address, which is what a direct connection gives us — and what
 *    a proxied connection gives us too, since there it is the proxy's address;
 *  - `x-forwarded-for`, which a proxy on our side of the network writes.
 *
 * The header is believed only when the socket is one of ours (a non-public
 * address: the tunnel, Caddy on the same host, the docker bridge). On a direct
 * connection the header is the client's own claim and the socket wins, so a
 * caller cannot rotate its way past the limiter. When a proxy chain is present,
 * the rightmost entry is the hop our own Caddy saw; earlier entries can be
 * client-supplied. Cloudflare visitors reach Caddy through cloudflared on
 * loopback, where Caddy records `127.0.0.1` as the peer; only then do we trust
 * Cloudflare's `CF-Connecting-IP` (which Cloudflare overwrites) for the real
 * client. The limiter keys on the account as well as the address for the same
 * reason (see login-limiter.ts).
 */
import { isPublicAddress } from './ip'

const socketIps = new WeakMap<Request, string>()

const isLoopback = (ip: string): boolean => ip === '127.0.0.1' || ip === '::1'

/** Called once per request at the server entry, before the handler sees it. */
export const rememberSocketIp = (request: Request, address: string | undefined): void => {
  if (address) socketIps.set(request, address)
}

export const clientIp = (request: Request): string => {
  const socket = socketIps.get(request) ?? ''
  const forwarded = (request.headers.get('x-forwarded-for') ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '')
  const nearest = forwarded.at(-1) ?? ''
  const behindOurProxy = socket !== '' && !isPublicAddress(socket)
  if (behindOurProxy) {
    if (nearest !== '') {
      if (isLoopback(nearest)) {
        const cloudflare = request.headers.get('cf-connecting-ip')?.trim() ?? ''
        if (cloudflare !== '') return cloudflare
      }
      return nearest
    }
    return socket
  }
  return socket !== '' ? socket : (forwarded[0] ?? '')
}
