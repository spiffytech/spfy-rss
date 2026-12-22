import { describe, expect, test } from 'bun:test'

import { classifyReadFailure, shouldReportClientError } from '../src/lib/reader'

describe('classifyReadFailure', () => {
  test('unauthenticated and forbidden win over a stale-client check', () => {
    expect(classifyReadFailure(new Response('', { status: 401 }))).toBe('unauthenticated')
    expect(classifyReadFailure(new Response('', { status: 403 }))).toBe('forbidden')
    expect(classifyReadFailure(new Response('', { status: 401 }), { staleClient: true })).toBe(
      'unauthenticated',
    )
    expect(classifyReadFailure(new Response('', { status: 403 }), { staleClient: true })).toBe(
      'forbidden',
    )
  })

  test('a stale client or an unknown server function is stale', () => {
    expect(classifyReadFailure(new Error('unknown'), { staleClient: true })).toBe('stale')
    expect(classifyReadFailure(Object.assign(new Error('gone'), { unknownFunction: true }))).toBe(
      'stale',
    )
  })

  test('fetch failures and gateway errors are offline', () => {
    expect(classifyReadFailure(new TypeError('Failed to fetch'))).toBe('offline')
    expect(classifyReadFailure(new TypeError('Load failed'))).toBe('offline')
    expect(classifyReadFailure(new Response('', { status: 502 }))).toBe('offline')
    expect(classifyReadFailure(new Response('', { status: 503 }))).toBe('offline')
    expect(classifyReadFailure(new Response('', { status: 504 }))).toBe('offline')
  })

  test('server errors and plain exceptions are faults', () => {
    expect(classifyReadFailure(new Response('', { status: 500 }))).toBe('fault')
    expect(classifyReadFailure(new Error('boom'))).toBe('fault')
  })
})

describe('shouldReportClientError', () => {
  test('does not report connectivity, skew, auth or server failures', () => {
    expect(shouldReportClientError(new Response('', { status: 401 }))).toBe(false)
    expect(shouldReportClientError(new Response('', { status: 403 }))).toBe(false)
    expect(
      shouldReportClientError(Object.assign(new Error('gone'), { unknownFunction: true })),
    ).toBe(false)
    expect(shouldReportClientError(new TypeError('Failed to fetch'))).toBe(false)
    expect(shouldReportClientError(new Response('', { status: 503 }))).toBe(false)
    expect(shouldReportClientError(new Response('', { status: 500 }))).toBe(false)
    expect(shouldReportClientError(Object.assign(new Error('server down'), { status: 500 }))).toBe(
      false,
    )
  })

  test('reports genuine client-side exceptions', () => {
    expect(shouldReportClientError(new Error('boom'))).toBe(true)
    expect(shouldReportClientError('unexpected')).toBe(true)
  })
})
