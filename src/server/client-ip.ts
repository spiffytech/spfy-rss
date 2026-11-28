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
 * caller cannot rotate its way past the limiter. The limiter keys on the
 * account as well as the address for the same reason (see login-limiter.ts).
 */
import { isPublicAddress } from './ip'

const socketIps = new WeakMap<Request, string>()

/** Called once per request at the server entry, before the handler sees it. */
export const rememberSocketIp = (request: Request, address: string | undefined): void => {
  if (address) socketIps.set(request, address)
}

export const clientIp = (request: Request): string => {
  const socket = socketIps.get(request) ?? ''
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? ''
  const behindOurProxy = socket !== '' && !isPublicAddress(socket)
  if (behindOurProxy && forwarded !== '') return forwarded
  return socket !== '' ? socket : forwarded
}
