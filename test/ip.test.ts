/**
 * Address classification: the one table that decides which outbound requests
 * may leave this process and whether a connection is from our own side of the
 * network. Both answers are security decisions, so the edges of every range are
 * pinned here — first and last address inside, neighbours outside — along with
 * the spellings an attacker would try to slip past the table.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test'

import {
  addressPolicy,
  isAddressLiteral,
  isFetchableAddress,
  isPublicAddress,
} from '../src/server/ip'

const NOT_PUBLIC = [
  // IPv4: both ends of every blocked range, and the shapes in between.
  '0.0.0.0',
  '0.255.255.255',
  '10.0.0.0',
  '10.255.255.255',
  '100.64.0.0', // the /10 mask, not a /8: 100.0.0.0 is public
  '100.127.255.255',
  '127.0.0.1',
  '127.255.255.254',
  '169.254.0.1',
  '169.254.169.254', // cloud metadata
  '172.16.0.0', // the /12 mask: 172.15.x is public
  '172.31.255.255',
  '192.0.0.1',
  '192.0.2.1', // TEST-NET-1
  '192.88.99.1', // 6to4 relay anycast
  '192.168.0.1',
  '192.168.255.255',
  '198.18.0.0', // the /15 mask
  '198.19.255.255',
  '198.51.100.1', // TEST-NET-2
  '203.0.113.1', // TEST-NET-3
  '224.0.0.1', // the /4 mask: 223.x is public
  '239.255.255.255',
  '240.0.0.0',
  '255.255.255.255',
  // IPv6.
  '::',
  '::1',
  '64:ff9b::1', // NAT64: an embedded IPv4 is the same attack from another angle
  '100::1',
  '2001::1', // Teredo
  '2001:0:4136:e378::1',
  '2001:db8::1', // documentation
  '2002::1', // 6to4
  'fc00::1',
  'fd12:3456:789a::1',
  'fec0::1', // deprecated site-local, still routable on some networks
  'fe80::1',
  'fe80::1%eth0', // zone id
  'ff02::1',
  // The mapped and compatible IPv4 forms must not be a way around the table.
  '::ffff:127.0.0.1',
  '::ffff:10.0.0.1',
  '::ffff:192.168.1.1',
  '::127.0.0.1',
]

const PUBLIC = [
  '1.1.1.1',
  '8.8.8.8',
  '9.255.255.255', // just below 10/8
  '11.0.0.1', // just above it
  '100.63.255.255', // just below 100.64/10
  '100.128.0.0', // just above it
  '126.255.255.255',
  '128.0.0.1',
  '169.253.255.255',
  '169.255.0.0',
  '172.15.255.255', // just below 172.16/12
  '172.32.0.0', // just above it
  '192.0.1.1',
  '192.167.255.255',
  '192.169.0.0',
  '198.17.255.255', // just below 198.18/15
  '198.20.0.0', // just above it
  '223.255.255.255', // just below 224/4
  '93.184.216.34',
  '2606:4700:4700::1111',
  '2001:4860:4860::8888', // not in 2001:0000::/32
  '::ffff:8.8.8.8', // mapped form of a public address
  '::8.8.8.8', // deprecated compatible form
]

/** Every address the table covers, in every spelling it covers it in. */
test('only public addresses are public, on both sides of every range', () => {
  for (const ip of NOT_PUBLIC) expect(isPublicAddress(ip)).toBe(false)
  for (const ip of PUBLIC) expect(isPublicAddress(ip)).toBe(true)
})

test('an unparseable address is not public: the answer is a fact, not a guess', () => {
  for (const ip of [
    '',
    'not-an-ip',
    '1.2.3',
    '1.2.3.4.5',
    '256.1.1.1',
    '1.2.3.-1',
    ':::',
    '1::2::3',
    '12345::1',
    'gggg::1',
    '::ffff:1.2.3',
    '1:2:3:4:5:6:7:8:9',
  ]) {
    expect(isPublicAddress(ip)).toBe(false)
    expect(isAddressLiteral(ip)).toBe(false)
  }
})

test('address literals are recognized in every valid spelling', () => {
  for (const ip of [
    '1.2.3.4',
    '::1',
    '2001:db8::1',
    '::ffff:8.8.8.8',
    'fe80::1%eth0',
    '0:0:0:0:0:0:0:0',
  ]) {
    expect(isAddressLiteral(ip)).toBe(true)
  }
  for (const name of ['example.com', 'localhost', '1.2.3.4.example.com', '']) {
    expect(isAddressLiteral(name)).toBe(false)
  }
})

test('IPv4 in IPv6 keeps the IPv4 ranges in force', () => {
  // The mapped form is what a dual-stack resolver hands back.
  expect(isPublicAddress('::ffff:8.8.8.8')).toBe(true)
  expect(isPublicAddress('::ffff:10.0.0.1')).toBe(false)
  expect(isPublicAddress('::ffff:127.0.0.1')).toBe(false)
  // The compatible form carries the same address in its last four bytes.
  expect(isPublicAddress('::127.0.0.1')).toBe(false)
  expect(isPublicAddress('::1')).toBe(false)
})

test('an IPv4 address is never matched against an IPv6 range, or the reverse', () => {
  // 16 bytes against a 4-byte range (and back) must not compare byte prefixes.
  expect(isPublicAddress('::ffff:0:0')).toBe(false) // 0.0.0.0 in the mapped form
  expect(isPublicAddress('0:0:0:0:0:0:0:1')).toBe(false) // ::1 written out
  expect(isPublicAddress('0.0.0.1')).toBe(false)
})

const env = process.env.READER_ALLOW_PRIVATE_FETCH
const setMode = (mode: string | undefined) => {
  if (mode === undefined) delete process.env.READER_ALLOW_PRIVATE_FETCH
  else process.env.READER_ALLOW_PRIVATE_FETCH = mode
}
beforeEach(() => setMode(undefined))
afterEach(() => setMode(env))

test('the operator mode is read from the environment, case-insensitively', () => {
  expect(addressPolicy()).toBe('public-only') // unset: police everything
  setMode('1')
  expect(addressPolicy()).toBe('anything')
  setMode('private')
  expect(addressPolicy()).toBe('anything')
  setMode('PRIVATE')
  expect(addressPolicy()).toBe('anything')
  setMode('loopback')
  expect(addressPolicy()).toBe('loopback-too')
  setMode('LOOPBACK')
  expect(addressPolicy()).toBe('loopback-too')
  setMode('nonsense')
  expect(addressPolicy()).toBe('public-only')
})

test('the policy decides fetches: public is always fine, private only by choice', () => {
  expect(isFetchableAddress('8.8.8.8', 'public-only')).toBe(true)
  expect(isFetchableAddress('::ffff:8.8.8.8', 'public-only')).toBe(true)
  expect(isFetchableAddress('127.0.0.1', 'public-only')).toBe(false)
  expect(isFetchableAddress('10.1.2.3', 'public-only')).toBe(false)
  expect(isFetchableAddress('not-an-ip', 'public-only')).toBe(false)

  // loopback-too gives back this host's own addresses and nothing else.
  expect(isFetchableAddress('127.0.0.1', 'loopback-too')).toBe(true)
  expect(isFetchableAddress('::1', 'loopback-too')).toBe(true)
  expect(isFetchableAddress('10.1.2.3', 'loopback-too')).toBe(false)
  expect(isFetchableAddress('169.254.169.254', 'loopback-too')).toBe(false)

  // anything polices nothing at all — that is the point of the escape hatch.
  expect(isFetchableAddress('10.1.2.3', 'anything')).toBe(true)
  expect(isFetchableAddress('127.0.0.1', 'anything')).toBe(true)
  expect(isFetchableAddress('not-an-ip', 'anything')).toBe(false) // still not an address
})
