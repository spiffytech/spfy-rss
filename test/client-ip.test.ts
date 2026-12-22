import { expect, test } from 'bun:test'

import { clientIp, rememberSocketIp } from '../src/server/client-ip'

const request = (forwarded?: string, extra: Record<string, string> = {}): Request =>
  new Request('http://reader.test/login', {
    headers: { ...(forwarded ? { 'x-forwarded-for': forwarded } : {}), ...extra },
  })

test('a proxied connection: the header is what the proxy wrote', () => {
  const req = request('203.0.113.9')
  rememberSocketIp(req, '127.0.0.1')
  expect(clientIp(req)).toBe('203.0.113.9')

  const bridged = request('203.0.113.9')
  rememberSocketIp(bridged, '172.18.0.4')
  expect(clientIp(bridged)).toBe('203.0.113.9')
})

test('a direct connection: the header is a claim and the socket wins', () => {
  const req = request('203.0.113.9')
  rememberSocketIp(req, '93.184.216.34')
  expect(clientIp(req)).toBe('93.184.216.34')
})

test('no socket at all (dev): the header is the only thing there is', () => {
  expect(clientIp(request('203.0.113.9'))).toBe('203.0.113.9')
  expect(clientIp(request())).toBe('')
})

test('a proxy chain trusts the rightmost hop, not a client-supplied leftmost one', () => {
  const req = request('198.51.100.7, 203.0.113.9')
  rememberSocketIp(req, '127.0.0.1')
  expect(clientIp(req)).toBe('203.0.113.9')
})

test('Cloudflare visitors behind cloudflared use CF-Connecting-IP', () => {
  const req = request('127.0.0.1', { 'cf-connecting-ip': '203.0.113.20' })
  rememberSocketIp(req, '127.0.0.1')
  expect(clientIp(req)).toBe('203.0.113.20')
})

test('a direct LAN client cannot spoof CF-Connecting-IP through Caddy', () => {
  const req = request('192.168.73.5', { 'cf-connecting-ip': '203.0.113.20' })
  rememberSocketIp(req, '127.0.0.1')
  expect(clientIp(req)).toBe('192.168.73.5')
})
