import { expect, test } from 'bun:test'

import { blockedUrlReason, outboundFetch } from '../src/server/fetch/outbound'
import { fetchFeed } from '../src/server/fetch/transport'

/** Run with a given `READER_ALLOW_PRIVATE_FETCH` mode and restore the suite's. */
const withPrivateFetch = async (mode: string, run: () => Promise<void>): Promise<void> => {
  const previous = process.env.READER_ALLOW_PRIVATE_FETCH
  process.env.READER_ALLOW_PRIVATE_FETCH = mode
  try {
    await run()
  } finally {
    if (previous === undefined) delete process.env.READER_ALLOW_PRIVATE_FETCH
    else process.env.READER_ALLOW_PRIVATE_FETCH = previous
  }
}

test('loopback, private and link-local addresses are refused', async () => {
  await withPrivateFetch('', async () => {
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
  await withPrivateFetch('', async () => {
    // The URL parser rewrites the embedded address to hex groups, so what is
    // checked is `::ffff:7f00:1` — it has to come out as 127.0.0.1 either way.
    for (const url of ['http://[::ffff:127.0.0.1]/feed', 'http://[::ffff:10.0.0.1]/feed']) {
      expect(await blockedUrlReason(url)).not.toBeNull()
    }
    expect(await blockedUrlReason('http://[::ffff:93.184.216.34]/feed')).toBeNull()
  })
})

test('the parser-normalized spellings of an address are refused too', async () => {
  await withPrivateFetch('', async () => {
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
  await withPrivateFetch('', async () => {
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

test('the escape hatch turns the address rule off, never the scheme rule', async () => {
  await withPrivateFetch('1', async () => {
    expect(await blockedUrlReason('http://127.0.0.1/feed')).toBeNull()
    expect(await blockedUrlReason('file:///etc/passwd')).toContain('scheme file:')
  })
  // `loopback` gives back this host's own addresses and nothing else.
  await withPrivateFetch('loopback', async () => {
    expect(await blockedUrlReason('http://127.0.0.1/feed')).toBeNull()
    expect(await blockedUrlReason('http://10.1.2.3/feed')).not.toBeNull()
    expect(await blockedUrlReason('http://169.254.169.254/latest/meta-data/')).not.toBeNull()
  })
})

test('outboundFetch refuses a blocked URL before touching the network', async () => {
  await withPrivateFetch('', async () => {
    await expect(outboundFetch('http://127.0.0.1:1/feed')).rejects.toThrow('is not public')
  })
})

test('every redirect hop is checked again, whatever the caller', async () => {
  const server = Bun.serve({
    port: 0,
    fetch: () => Response.redirect('http://10.255.255.1/feed', 302),
  })
  try {
    await withPrivateFetch('loopback', async () => {
      // Hop one is a local fixture (allowed by `loopback`), so a refusal can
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
    await withPrivateFetch('loopback', async () => {
      await expect(outboundFetch(`http://localhost:${noLocation.port}/feed`)).rejects.toThrow(
        'redirect without location',
      )
      await expect(outboundFetch(`http://localhost:${bounce.port}/feed`)).rejects.toThrow(
        'too many redirects',
      )
    })
  } finally {
    noLocation.stop(true)
    bounce.stop(true)
  }
})
