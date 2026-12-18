import { afterEach, expect, spyOn, test } from 'bun:test'
import Honeybadger from '@honeybadger-io/js'

import {
  configureErrorReporting,
  reportError,
  resetErrorReportingForTests,
} from '../src/server/observability'

afterEach(() => {
  resetErrorReportingForTests()
})

test('without a key, configuration warns once and reportError falls back to console.error', () => {
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  const error = spyOn(console, 'error').mockImplementation(() => {})
  const configure = spyOn(Honeybadger, 'configure').mockImplementation(() => Honeybadger)
  const notify = spyOn(Honeybadger, 'notify').mockImplementation(() => true)
  try {
    expect(configureErrorReporting(undefined)).toBe(false)
    expect(configureErrorReporting(undefined)).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(configure).not.toHaveBeenCalled()

    const failure = new Error('local failure')
    reportError(failure, { task: 'scheduler tick' })
    expect(error).toHaveBeenCalledTimes(1)
    expect(error.mock.calls[0]?.[1]).toBe(failure)
    expect(notify).not.toHaveBeenCalled()
  } finally {
    warn.mockRestore()
    error.mockRestore()
    configure.mockRestore()
    notify.mockRestore()
  }
})

test('with a key, configuration runs once and reportError notifies with task and context', () => {
  const log = spyOn(console, 'log').mockImplementation(() => {})
  const configure = spyOn(Honeybadger, 'configure').mockImplementation(() => Honeybadger)
  const notify = spyOn(Honeybadger, 'notify').mockImplementation(() => true)
  try {
    expect(configureErrorReporting('test-key')).toBe(true)
    expect(configureErrorReporting('another-key')).toBe(true)
    expect(configure).toHaveBeenCalledTimes(1)
    expect(configure.mock.calls[0]?.[0]).toMatchObject({
      apiKey: 'test-key',
      developmentEnvironments: [],
    })

    const failure = new Error('boom')
    reportError(failure, { task: 'scheduler fetch', feedId: 'feed-1' })
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify.mock.calls[0]?.[0]).toBe(failure)
    expect(notify.mock.calls[0]?.[1]).toMatchObject({
      name: 'scheduler fetch: boom',
      context: { task: 'scheduler fetch', feedId: 'feed-1' },
    })
  } finally {
    log.mockRestore()
    configure.mockRestore()
    notify.mockRestore()
  }
})
