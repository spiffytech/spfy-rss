import { expect, test } from 'bun:test'

import { createLoginLimiter } from '../src/server/login-limiter'

const NOW = 1_760_000_000_000

test('ten failures per account and address are free, the eleventh waits', () => {
  const limiter = createLoginLimiter()
  for (let i = 0; i < 10; i++) {
    expect(limiter.retryAfterMs('spiffy', '198.51.100.7', NOW)).toBe(0)
    limiter.failed('spiffy', '198.51.100.7', NOW)
  }
  expect(limiter.retryAfterMs('spiffy', '198.51.100.7', NOW)).toBeGreaterThan(0)
  // ...and the account is still reachable from somewhere else.
  expect(limiter.retryAfterMs('spiffy', '198.51.100.8', NOW)).toBe(0)
})

test('one address trying many accounts runs into the address limit', () => {
  const limiter = createLoginLimiter()
  for (let i = 0; i < 60; i++) limiter.failed(`victim${i}`, '203.0.113.9', NOW)
  expect(limiter.retryAfterMs('someone-new', '203.0.113.9', NOW)).toBeGreaterThan(0)
  expect(limiter.retryAfterMs('someone-new', '203.0.113.10', NOW)).toBe(0)
})

test('many addresses against one account run into the account limit', () => {
  const limiter = createLoginLimiter()
  for (let i = 0; i < 25; i++) limiter.failed('spiffy', `203.0.113.${i}`, NOW)
  expect(limiter.retryAfterMs('spiffy', '203.0.113.200', NOW)).toBeGreaterThan(0)
  expect(limiter.retryAfterMs('someone-else', '203.0.113.200', NOW)).toBe(0)
})

test('a successful login clears the slate for that attempt', () => {
  const limiter = createLoginLimiter()
  for (let i = 0; i < 10; i++) limiter.failed('spiffy', '198.51.100.7', NOW)
  expect(limiter.retryAfterMs('spiffy', '198.51.100.7', NOW)).toBeGreaterThan(0)
  limiter.passed('spiffy', '198.51.100.7')
  expect(limiter.retryAfterMs('spiffy', '198.51.100.7', NOW)).toBe(0)
})

test('usernames are one key however they are cased', () => {
  const limiter = createLoginLimiter()
  for (let i = 0; i < 10; i++) limiter.failed('Spiffy', '198.51.100.7', NOW)
  expect(limiter.retryAfterMs('spiffy', '198.51.100.7', NOW)).toBeGreaterThan(0)
})

test('the window starts at the first failure and then expires', () => {
  const limiter = createLoginLimiter()
  const windowMs = 15 * 60_000
  for (let i = 0; i < 10; i++) limiter.failed('spiffy', '198.51.100.7', NOW)
  // Inside the window the count holds, however the clock moves.
  expect(limiter.retryAfterMs('spiffy', '198.51.100.7', NOW + windowMs - 1)).toBeGreaterThan(0)
  // Past it: a fresh window, so the next attempt may run.
  expect(limiter.retryAfterMs('spiffy', '198.51.100.7', NOW + windowMs)).toBe(0)
})
