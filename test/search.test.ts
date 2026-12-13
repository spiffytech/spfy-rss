import { expect, test } from 'bun:test'

import { translateSearch, type SearchQuery } from '../src/server/query/search'

/** `fallback` is asserted only where the relaxation rung uses it. */
const terms = (match: string, fallback: string[]): SearchQuery => ({
  kind: 'terms',
  match,
  fallback,
})

test('bare terms AND together; each term is quoted so no FTS5 syntax leaks', () => {
  expect(translateSearch('alpha beta')).toEqual(
    terms('"alpha" AND "beta"', ['"alpha"*', '"beta"*']),
  )
  expect(translateSearch('foo:bar OR (baz')).toEqual(
    terms('"foobar" AND "OR" AND "baz"', ['"foobar"*', '"OR"*', '"baz"*']),
  )
})

test('quoted phrases survive as phrases', () => {
  expect(translateSearch('alpha "big phrase"')).toEqual(
    terms('"alpha" AND "big phrase"', ['"alpha"*', '"big phrase"*']),
  )
})

test('user -term exclusion becomes FTS5 binary NOT', () => {
  expect(translateSearch('alpha -beta')).toEqual(terms('"alpha" NOT "beta"', ['"alpha"*']))
  expect(translateSearch('a b -c -d')).toEqual(
    // Exclusions are not relaxed: asking for a word to be absent is not a guess.
    terms('"a" AND "b" NOT "c" NOT "d"', ['"a"*', '"b"*']),
  )
})

test('exclusion-only input becomes data (answered via NOT EXISTS MATCH)', () => {
  expect(translateSearch('-beta')).toEqual({ kind: 'exclusions', match: '"beta"' })
  expect(translateSearch('-a -b')).toEqual({ kind: 'exclusions', match: '"a" OR "b"' })
})

test('type-ahead appends * to the last positive term', () => {
  expect(translateSearch('alp', { typeAhead: true })).toEqual(terms('"alp"*', ['"alp"*']))
  expect(translateSearch('alpha "big phrase"', { typeAhead: true })).toEqual(
    terms('"alpha" AND "big phrase"*', ['"alpha"*', '"big phrase"*']),
  )
  expect(translateSearch('alpha -beta', { typeAhead: true })).toEqual(
    terms('"alpha"* NOT "beta"', ['"alpha"*']),
  )
})

test('empty input is empty', () => {
  expect(translateSearch('')).toEqual({ kind: 'empty' })
  expect(translateSearch('   ')).toEqual({ kind: 'empty' })
  expect(translateSearch('-')).toEqual({ kind: 'empty' })
})
