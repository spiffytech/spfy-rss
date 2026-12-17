/**
 * The one chokepoint for HTTP requests to URLs we do not control: feed URLs and
 * every redirect hop, feed-declared icons, WebSub hubs. Callers hand over a URL
 * and get the response plus where it came from; redirects are followed inside
 * this module so no caller has to remember to.
 *
 * Two rules, checked here and nowhere else:
 *  - http(s) only;
 *  - public addresses only. A feed URL is a destination the account holder hands
 *    to the server, so `169.254.169.254` (cloud metadata), the loopback and the
 *    private ranges are exactly what a reader is worth attacking for. Every
 *    address a hostname resolves to must be public, and every redirect hop is
 *    checked again: a public first hop that 302s to `http://127.0.0.1:5432` is
 *    the usual bypass.
 *
 * `READER_ALLOW_PRIVATE_ORIGINS` is the only exception: a comma-separated list
 * of exact origins (`scheme://host[:port]`, e.g. an inside-the-network feed) whose
 * URLs skip the address check. Every other URL and every redirect hop still
 * must resolve to public addresses; the scheme rule always applies.
 *
 * Resolving before fetching leaves a DNS-rebinding window: a name that answers
 * public here and private at connect time. Closing it needs connection pinning,
 * which Bun's fetch does not expose. The name has to win that race on the one
 * lookup-to-connect gap, so this is a real but narrow residual.
 */
import { lookup } from 'node:dns/promises'

import { isAddressLiteral, isPublicAddress } from '../ip'

/** Origins the operator explicitly allows to resolve to private addresses. */
const allowedPrivateOrigins = (): Set<string> => {
  const origins = new Set<string>()
  for (const entry of (process.env.READER_ALLOW_PRIVATE_ORIGINS ?? '').split(',')) {
    const trimmed = entry.trim()
    if (trimmed === '') continue
    try {
      const url = new URL(trimmed)
      if (url.protocol === 'http:' || url.protocol === 'https:') origins.add(url.origin)
    } catch {
      // Not an origin: ignore it rather than widening the exception.
    }
  }
  return origins
}

/** Why this URL must not be fetched, or null when it may be. */
export async function blockedUrlReason(rawUrl: string): Promise<string | null> {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return 'not an absolute URL'
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    return `scheme ${url.protocol} is not allowed`

  if (allowedPrivateOrigins().has(url.origin)) return null

  const host = url.hostname.replace(/^\[|\]$/g, '')
  // A literal address is decided by the table; a name has to resolve first, and
  // every address it answers with must be public. A name that does not resolve
  // is refused rather than passed through: a lookup that fails now and succeeds
  // at connect time is exactly the race the check exists for.
  if (isAddressLiteral(host)) {
    return isPublicAddress(host) ? null : `address ${host} is not public`
  }

  let addresses: Array<{ address: string }>
  try {
    addresses = await lookup(host, { all: true })
  } catch {
    return `host ${host} does not resolve`
  }
  for (const { address } of addresses) {
    if (!isPublicAddress(address))
      return `host ${host} resolves to ${address}, which is not public`
  }
  return null
}

/** A refusal or a malformed redirect chain, reported without an `Error:` prefix. */
export class OutboundError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OutboundError'
  }
}

export type OutboundResponse = {
  response: Response
  /** Where the response came from: the URL asked for, or the last hop. */
  finalUrl: string
  /** Whether any hop was a 301/308, which may mean a stored URL should move. */
  permanentlyMoved: boolean
}

const MAX_REDIRECTS = 5

/**
 * `fetch`, for URLs a user or a feed supplied. Redirects are followed here and
 * nowhere else, and every hop is checked again before it is fetched — so a
 * caller cannot get the protection wrong by forgetting an option. Throws
 * `OutboundError` when a URL is refused or the chain is malformed.
 */
export async function outboundFetch(
  url: string,
  init: RequestInit = {},
): Promise<OutboundResponse> {
  let current = url
  let permanentlyMoved = false
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const reason = await blockedUrlReason(current)
    if (reason !== null) throw new OutboundError(`refusing to fetch ${current}: ${reason}`)
    const response = await fetch(current, { ...init, redirect: 'manual' })
    const isRedirect = [301, 302, 303, 307, 308].includes(response.status)
    if (!isRedirect) return { response, finalUrl: current, permanentlyMoved }
    const location = response.headers.get('location')
    if (!location) {
      throw new OutboundError(`redirect without location (HTTP ${response.status})`)
    }
    if (response.status === 301 || response.status === 308) permanentlyMoved = true
    try {
      current = new URL(location, current).toString()
    } catch {
      throw new OutboundError(`unparseable redirect target: ${location}`)
    }
  }
  throw new OutboundError(`too many redirects (>${MAX_REDIRECTS})`)
}
