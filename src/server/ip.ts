/**
 * Address classification, shared by two decisions: which outbound requests may
 * leave this process (src/server/fetch/outbound.ts) and whether a connection
 * comes from our own side of the network (src/server/client-ip.ts).
 *
 * One table of the ranges that are not "somebody's public server": this host, a
 * private or carrier-grade network, a link-local address (cloud metadata lives
 * there), a multicast or reserved block, and the documentation ranges. IPv6
 * tunnels (6to4, Teredo, NAT64) are refused outright rather than unwrapped,
 * because an embedded IPv4 address inside one is the same attack from another
 * angle.
 */
type Net = { bytes: Uint8Array; prefix: number }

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
  'fec0::/10',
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
 *
 * This is hand-rolled rather than `node:net`'s `BlockList`, which was checked:
 * BlockList does not see through the mapped form (`check('::ffff:127.0.0.1')`
 * misses an IPv4 loopback range), so it would need the same normalization in
 * front of it.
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

/** This host's own addresses — the one thing a test or a bare-metal operator is
 *  likely to want back. */
const LOOPBACK_NETS = ['127.0.0.0/8', '::1/128'].map(parseCidr)

/**
 * What `READER_ALLOW_PRIVATE_FETCH` asks for: the default polices every
 * address, `loopback` gives back this host's own addresses, `1` (or `private`)
 * polices nothing at all.
 */
export type AddressPolicy = 'public-only' | 'loopback-too' | 'anything'

export const addressPolicy = (): AddressPolicy => {
  const mode = (process.env.READER_ALLOW_PRIVATE_FETCH ?? '').toLowerCase()
  if (mode === '1' || mode === 'private') return 'anything'
  if (mode === 'loopback') return 'loopback-too'
  return 'public-only'
}

/** Does this name parse as an IP address (v4 or v6), rather than a host name? */
export function isAddressLiteral(host: string): boolean {
  return ipToBytes(host) !== null
}

/**
 * Is this an address on the public internet? Anything else — loopback, a
 * private or link-local range, an address we cannot even parse — is not. The
 * operator escape hatch does not touch this answer: "is it public" is a fact,
 * "may we fetch it" is a policy.
 */
export function isPublicAddress(ip: string): boolean {
  const bytes = ipToBytes(ip)
  if (bytes === null) return false
  return !BLOCKED_NETS.some((net) => inNet(bytes, net))
}

/** May an outbound request go to this address, under the operator's policy? */
export function isFetchableAddress(ip: string, policy: AddressPolicy): boolean {
  const bytes = ipToBytes(ip)
  if (bytes === null) return false
  if (policy === 'anything') return true
  if (!BLOCKED_NETS.some((net) => inNet(bytes, net))) return true
  return policy === 'loopback-too' && LOOPBACK_NETS.some((net) => inNet(bytes, net))
}
