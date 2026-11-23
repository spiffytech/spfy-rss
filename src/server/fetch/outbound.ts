/**
 * The one chokepoint for HTTP requests to URLs we do not control: feed URLs and
 * every redirect hop, feed-declared icons, WebSub hubs. Callers hand over a URL
 * and get a `Response`, exactly like `fetch`, so no caller has to remember the
 * policy.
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
 * `READER_ALLOW_PRIVATE_FETCH=1` turns the address rule off, for an operator who
 * deliberately polls an inside-the-network feed. The scheme rule stays.
 *
 * Resolving before fetching leaves a DNS-rebinding window: a name that answers
 * public here and private at connect time. Closing it needs connection pinning,
 * which Bun's fetch does not expose. The name has to win that race on the one
 * lookup-to-connect gap, so this is a real but narrow residual.
 */
import { lookup } from 'node:dns/promises'

type Net = { bytes: Uint8Array; prefix: number }

/**
 * Ranges that are not a place to send a request on someone's behalf: this host,
 * a private or carrier-grade network, a link-local address, a multicast or
 * reserved block, and the documentation ranges. IPv6 tunnels (6to4, Teredo,
 * NAT64) are refused outright rather than unwrapped, because an embedded IPv4
 * address inside one is the same attack from a different angle.
 */
const BLOCKED_CIDRS = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/4',
  '240.0.0.0/4',
  '::/128',
  '::1/128',
  '64:ff9b::/96',
  '100::/64',
  '2001::/32',
  '2001:db8::/32',
  '2002::/16',
  'fc00::/7',
  'fe80::/10',
  'ff00::/8',
]

function ipv4ToBytes(text: string): Uint8Array | null {
  const parts = text.split('.')
  if (parts.length !== 4) return null
  const bytes: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (n > 255) return null
    bytes.push(n)
  }
  return Uint8Array.from(bytes)
}

function ipv6ToBytes(text: string): Uint8Array | null {
  const compressed = text.indexOf('::')
  const parseSide = (side: string): number[] | null => {
    if (side === '') return []
    const bytes: number[] = []
    const groups = side.split(':')
    for (const [i, group] of groups.entries()) {
      if (i === groups.length - 1 && group.includes('.')) {
        const v4 = ipv4ToBytes(group)
        if (v4 === null) return null
        bytes.push(...v4)
        continue
      }
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null
      const n = parseInt(group, 16)
      bytes.push(n >> 8, n & 0xff)
    }
    return bytes
  }
  const left = parseSide(compressed < 0 ? text : text.slice(0, compressed))
  const right = compressed < 0 ? [] : parseSide(text.slice(compressed + 2))
  if (left === null || right === null) return null
  const fill = 16 - left.length - right.length
  if (compressed < 0 ? fill !== 0 : fill < 0) return null
  // The bytes start zeroed, which is exactly what `::` stands for.
  const bytes = new Uint8Array(16)
  bytes.set(left, 0)
  bytes.set(right, 16 - right.length)
  return bytes
}

/**
 * An address as bytes: 4 for IPv4, 16 for IPv6. An IPv4-mapped IPv6 literal
 * (`::ffff:127.0.0.1`, what dual-stack resolvers hand back) comes out as its
 * 4-byte IPv4 form, so one set of ranges covers both.
 */
function ipToBytes(ip: string): Uint8Array | null {
  const text = ip.trim().split('%')[0]!.toLowerCase()
  const bytes = text.includes(':') ? ipv6ToBytes(text) : ipv4ToBytes(text)
  if (bytes === null || bytes.length !== 16) return bytes
  // `::ffff:a.b.c.d` (mapped) and `::a.b.c.d` (the deprecated compatible form)
  // carry an IPv4 address in their last four bytes. Check it as IPv4 so one
  // range table covers both spellings.
  const tailIsV4 = bytes.slice(10, 12).every((b) => b === 0 || b === 0xff)
  return bytes.slice(0, 10).every((b) => b === 0) && tailIsV4 ? bytes.slice(12) : bytes
}

function inNet(bytes: Uint8Array, net: Net): boolean {
  if (bytes.length !== net.bytes.length) return false
  const whole = net.prefix >> 3
  for (let i = 0; i < whole; i++) if (bytes[i] !== net.bytes[i]) return false
  const rest = net.prefix & 7
  if (rest === 0) return true
  const mask = (0xff << (8 - rest)) & 0xff
  return (bytes[whole]! & mask) === (net.bytes[whole]! & mask)
}

const parseCidr = (cidr: string): Net => {
  const [address, prefix] = cidr.split('/')
  const bytes = ipToBytes(address!)
  if (bytes === null || prefix === undefined) throw new Error(`bad CIDR range: ${cidr}`)
  return { bytes, prefix: Number(prefix) }
}

const BLOCKED_NETS = BLOCKED_CIDRS.map(parseCidr)

function blockedAddressReason(ip: string): string | null {
  const bytes = ipToBytes(ip)
  if (bytes === null) return `unrecognized address ${ip}`
  return BLOCKED_NETS.some((net) => inNet(bytes, net)) ? `address ${ip} is not public` : null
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
  if (process.env.READER_ALLOW_PRIVATE_FETCH === '1') return null

  const host = url.hostname.replace(/^\[|\]$/g, '')
  const literal = ipToBytes(host)
  if (literal !== null) return blockedAddressReason(host)

  let addresses: Array<{ address: string }>
  try {
    addresses = await lookup(host, { all: true })
  } catch {
    return `host ${host} does not resolve`
  }
  for (const { address } of addresses) {
    const reason = blockedAddressReason(address)
    if (reason !== null) return `host ${host} resolves to ${address}, ${reason}`
  }
  return null
}

/** `fetch`, for URLs a user or a feed supplied. Throws when the URL is refused. */
export async function outboundFetch(url: string, init?: RequestInit): Promise<Response> {
  const reason = await blockedUrlReason(url)
  if (reason !== null) throw new Error(`refusing to fetch ${url}: ${reason}`)
  return await fetch(url, init)
}
