import { expect, test } from 'bun:test'

import { estimateReadingTime } from '../src/server/reader/reading-time'

test('empty and markup-only content has no reading time', () => {
  expect(estimateReadingTime('')).toBe(0)
  expect(estimateReadingTime('   \n\t')).toBe(0)
  expect(estimateReadingTime('<p> </p><div></div>')).toBe(0)
})

test('English words round up at 200 words per minute', () => {
  expect(estimateReadingTime('one two three')).toBe(1)
  expect(estimateReadingTime(Array.from({ length: 200 }, (_, i) => `w${i}`).join(' '))).toBe(1)
  expect(estimateReadingTime(Array.from({ length: 201 }, (_, i) => `w${i}`).join(' '))).toBe(2)
})

test('markup is stripped before words are counted', () => {
  expect(estimateReadingTime('<p>one</p><p>two</p>')).toBe(1)
  expect(estimateReadingTime('<p>one two</p><p>three four</p>')).toBe(1)
  expect(estimateReadingTime('<p>one two three four</p>')).toBe(1)
})

test('whitespace splits words without counting empty pieces', () => {
  expect(estimateReadingTime('  one\n\ttwo   three  ')).toBe(1)
  expect(estimateReadingTime(Array.from({ length: 201 }, (_, i) => `w${i}`).join('\n\t'))).toBe(2)
})

test('CJK text is measured in characters at 500 per minute', () => {
  expect(estimateReadingTime('字'.repeat(500))).toBe(1)
  expect(estimateReadingTime('字'.repeat(501))).toBe(2)
})

test('every CJK range is recognized', () => {
  for (const ch of [
    'あ', // Hiragana
    'ア', // Katakana
    '㐀', // CJK Extension A
    '一', // Han
    '豈', // CJK Compatibility Ideographs
    '가', // Hangul
    'ㄱ', // Hangul Compatibility Jamo
    'ㇰ', // Katakana Phonetic Extensions
    'ㄅ', // Bopomofo
    'ꀀ', // Yi
  ]) {
    expect(estimateReadingTime(ch.repeat(600))).toBe(2)
  }
})

test('only letters decide whether CJK dominates', () => {
  const numbers = '0'.repeat(600)
  expect(estimateReadingTime(`${numbers}字字字`)).toBe(2)
  expect(estimateReadingTime(`${numbers}aaa`)).toBe(1)
})

test('the CJK check looks at only the first 100 letters', () => {
  const lateCjk = `${'a'.repeat(101)}字`.repeat(3)
  expect(estimateReadingTime(lateCjk)).toBe(1)
})
