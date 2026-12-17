import { afterEach, expect, test } from 'bun:test'

import {
  hapticOff,
  hapticOn,
  hapticPressDown,
  hapticPressUp,
  hapticSelect,
} from '../src/lib/haptics'

const original = navigator.vibrate

const stubVibrate = (value: unknown): void => {
  Object.defineProperty(navigator, 'vibrate', { configurable: true, writable: true, value })
}

const recordVibrations = (): Array<number | number[]> => {
  const calls: Array<number | number[]> = []
  stubVibrate((pattern: number | number[]) => {
    calls.push(pattern)
    return true
  })
  return calls
}

afterEach(() => {
  stubVibrate(original)
})

test('each intent asks for its own pulse length', () => {
  const calls = recordVibrations()

  hapticPressDown()
  hapticPressUp()
  hapticSelect()
  hapticOn()
  hapticOff()

  // Firmer is longer: on > press down > select > off > press up.
  expect(calls).toEqual([12, 6, 10, 20, 8])
})

test('a missing vibrator is a no-op', () => {
  stubVibrate(undefined)
  expect(() => hapticOn()).not.toThrow()
  expect(() => hapticPressDown()).not.toThrow()
})

test('a rejected vibration does not escape to the caller', () => {
  stubVibrate(() => {
    throw new Error('blocked')
  })
  expect(() => hapticOn()).not.toThrow()
})
