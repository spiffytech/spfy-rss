import { expect, test } from 'bun:test'

import { blockedUrlReason, outboundFetch } from '../src/server/fetch/outbound'
import { fetchFeed } from '../src/server/fetch/transport'
import { withAllowedOrigins } from './allow-origin'

test('loopback, private and link-local addresses are refused', async () => {
  await withAllowedOrigins('', async () => {
    for (const url of [
      'http://127.0.0.1:8080/feed',
      'http://localhost/feed',
      'http://0.0.0.0/feed',
      'http://10.1.2.3/feed',
      'http://100.64.0.1/feed',
      'http://169.254.169.254/latest/meta-data/',
      'http://172.16.0.1/feed',
      'http://192.168.1.10/feed',
      'http://[::1]/feed',
      'http://[fc00::1]/feed',
      'http://[fec0::1]/feed',
      'http://[fe80::1]/feed',
    ]) {
      expect(await blockedUrlReason(url)).not.toBeNull()
    }
  })
})

test('an IPv4-mapped IPv6 literal is judged as its IPv4 address', async () => {
  await withAllowedOrigins('', async () => {
    // The URL parser rewrites the embedded address to hex groups, so what is
    // checked is `::ffff:7f00:1` — it has to come out as 127.0.0.1 either way.
    for (const url of ['http://[::ffff:127.0.0.1]/feed', 'http://[::ffff:10.0.0.1]/feed']) {
      expect(await blockedUrlReason(url)).not.toBeNull()
    }
    expect(await blockedUrlReason('http://[::ffff:93.184.216.34]/feed')).toBeNull()
  })
})

test('the parser-normalized spellings of an address are refused too', async () => {
  await withAllowedOrigins('', async () => {
    for (const url of [
      'http://0x7f000001/feed', // hex
      'http://2130706433/feed', // decimal
      'http://127.1/feed', // short form
    ]) {
      expect(await blockedUrlReason(url)).not.toBeNull()
    }
  })
})

test('public addresses are allowed, and only over http(s)', async () => {
  await withAllowedOrigins('', async () => {
    expect(await blockedUrlReason('http://93.184.216.34/feed')).toBeNull()
    expect(await blockedUrlReason('https://93.184.216.34/feed')).toBeNull()
    for (const url of [
      'file:///etc/passwd',
      'ftp://example.com/feed',
      'gopher://example.com/feed',
      'javascript:alert(1)',
      'data:text/html,<script>',
      'not a url',
    ]) {
      expect(await blockedUrlReason(url)).not.toBeNull()
    }
  })
})

test('an allowlisted origin skips the address rule, with exact scheme, host and port', async () => {
  await withAllowedOrigins('https://twitter-rss.spiffy.tech', async () => {
    // Allowed before DNS: the origin is trusted, so no lookup is needed.
    expect(await blockedUrlReason('https://twitter-rss.spiffy.tech/feed')).toBeNull()
    // Every part of the origin has to match.
    expect(await blockedUrlReason('http://twitter-rss.spiffy.tech/feed')).not.toBeNull()
    expect(await blockedUrlReason('https://twitter-rss.spiffy.tech:8443/feed')).not.toBeNull()
    expect(await blockedUrlReason('https://reader.twitter-rss.spiffy.tech/feed')).not.toBeNull()
    // Other private destinations stay closed, and the scheme rule still applies.
    expect(await blockedUrlReason('http://10.1.2.3/feed')).not.toBeNull()
    expect(await blockedUrlReason('http://169.254.169.254/latest/meta-data/')).not.toBeNull()
    expect(await blockedUrlReason('ftp://twitter-rss.spiffy.tech/feed')).toContain('scheme ftp:')
  })
})

test('the allowlist takes a comma list and normalizes origins, ignoring junk', async () => {
  await withAllowedOrigins(
    ' https://EXAMPLE.com:443/ , not-an-origin, http://localhost:8080 ',
    async () => {
      expect(await blockedUrlReason('https://example.com/feed')).toBeNull()
      expect(await blockedUrlReason('http://localhost:8080/feed')).toBeNull()
      expect(await blockedUrlReason('http://localhost:8081/feed')).not.toBeNull()
      expect(await blockedUrlReason('http://localhost/feed')).not.toBeNull()
    },
  )
})

test('outboundFetch refuses a blocked URL before touching the network', async () => {
  await withAllowedOrigins('', async () => {
    await expect(outboundFetch('http://127.0.0.1:1/feed')).rejects.toThrow('is not public')
  })
})

test('every redirect hop is checked again, whatever the caller', async () => {
  const server = Bun.serve({
    port: 0,
    fetch: () => Response.redirect('http://10.255.255.1/feed', 302),
  })
  try {
    await withAllowedOrigins(`http://localhost:${server.port}`, async () => {
      // Hop one is a local fixture (explicitly allowlisted), so a refusal can
      // only come from the redirect target. This is the whole point of the
      // chokepoint: the caller passes no redirect option and is still covered.
      await expect(outboundFetch(`http://localhost:${server.port}/feed`)).rejects.toThrow(
        'is not public',
      )
      const outcome = await fetchFeed(`http://localhost:${server.port}/feed`)
      expect(outcome.kind).toBe('error')
      if (outcome.kind === 'error') expect(outcome.message).toContain('is not public')
    })
  } finally {
    server.stop(true)
  }
})

test('a redirect chain is bounded and its failures are named', async () => {
  const noLocation = Bun.serve({
    port: 0,
    fetch: () => new Response(null, { status: 302 }),
  })
  const bounce: ReturnType<typeof Bun.serve> = Bun.serve({
    port: 0,
    fetch: () => Response.redirect(`http://localhost:${bounce.port}/feed`, 302),
  })
  try {
    await withAllowedOrigins(
      `http://localhost:${noLocation.port}, http://localhost:${bounce.port}`,
      async () => {
        await expect(outboundFetch(`http://localhost:${noLocation.port}/feed`)).rejects.toThrow(
          'redirect without location',
        )
        await expect(outboundFetch(`http://localhost:${bounce.port}/feed`)).rejects.toThrow(
          'too many redirects',
        )
      },
    )
  } finally {
    noLocation.stop(true)
    bounce.stop(true)
  }
})
