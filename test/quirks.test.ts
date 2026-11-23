import { describe, expect, test } from 'bun:test'

import {
  assumeUtf8Charset,
  htmlUnescape,
  capEntries,
  chooseContent,
  clampStoryDate,
  decodeBody,
  preprocessFeedEncoding,
} from '../src/server/fetch/quirks'
import { epochMs } from '../src/shared/ids'

const NOW = 1_750_000_000_000

describe('NewsBlur quirk layer', () => {
  test('mojibake repair: entities-unescape then latin1→utf8 (NB vector)', () => {
    expect(preprocessFeedEncoding('Apple&acirc;&#128;&#153;s')).toBe('Apple\u2019s')
    // ASCII-adjacent entities ride along intact
    expect(preprocessFeedEncoding('<t>caf&amp;&acirc;&#128;&#153;</t>')).toBe('<t>caf&\u2019</t>')
    // non-ASCII latin-1 survivors decode lossy (Python errors='replace' parity)
    expect(preprocessFeedEncoding('<t>caf&copy;&acirc;&#128;&#153;</t>')).toBe(
      '<t>caf\ufffd\u2019</t>',
    )
  })

  test('mojibake repair leaves clean text and out-of-latin1 docs alone', () => {
    expect(preprocessFeedEncoding('<rss>clean text &amp; entities</rss>')).toBe(
      '<rss>clean text &amp; entities</rss>',
    )
    // U+4E2D cannot round-trip through latin1 — Python raises, NB returns the original
    expect(preprocessFeedEncoding('Apple&acirc;&#128;&#153;s \u4e2d')).toBe(
      'Apple&acirc;&#128;&#153;s \u4e2d',
    )
  })

  test('charset fallback: missing charset means UTF-8, not Windows-1252', () => {
    expect(assumeUtf8Charset('text/xml')).toBe('text/xml; charset=utf-8')
    expect(assumeUtf8Charset('text/xml; charset=ISO-8859-1')).toBe('text/xml; charset=ISO-8859-1')
    expect(assumeUtf8Charset(null)).toBe('utf-8')
  })

  test('decodeBody honors the charset and stays lossy', () => {
    const utf8 = new TextEncoder().encode('café')
    expect(decodeBody(utf8, 'text/xml')).toBe('café')
    expect(decodeBody(utf8, 'text/xml; charset=iso-8859-1')).not.toBe('café') // misread per header
  })

  test('date clamping: missing → now+jitter, pre-2000 → now, future → now+jitter', () => {
    const jitter = () => 30
    expect(clampStoryDate(null, NOW, jitter)).toBe(epochMs(NOW + 30_000))
    expect(clampStoryDate(new Date(Date.UTC(1999, 5, 1)), NOW, jitter)).toBe(epochMs(NOW))
    expect(clampStoryDate(new Date(NOW + 86_400_000), NOW, jitter)).toBe(epochMs(NOW + 30_000))
    expect(clampStoryDate(new Date(NOW - 1000), NOW, jitter)).toBe(epochMs(NOW - 1000))
  })

  test('entry cap: newest 100 survive', () => {
    const items = Array.from({ length: 150 }, (_, i) => ({ publishedAt: epochMs(1_000_000 + i) }))
    const capped = capEntries(items)
    expect(capped).toHaveLength(100)
    expect(capped[0]!.publishedAt).toBe(epochMs(1_000_149))
  })

  test('content selection: longest text/html wins, then longest any, summary, subtitle', () => {
    expect(
      chooseContent({
        contentItems: [
          { type: 'text/html', value: '<p>real article body</p>' },
          {
            type: 'text/plain',
            value: 'a much much much longer plain caption that would win if types were ignored',
          },
        ],
        summary: 'short',
      }),
    ).toBe('<p>real article body</p>')
    expect(chooseContent({ contentItems: [{ value: 'aaa' }, { value: 'bb' }], summary: 'c' })).toBe(
      'aaa',
    )
    expect(chooseContent({ contentItems: [], summary: 'summary text' })).toBe('summary text')
    expect(chooseContent({ contentItems: [], summary: '', subtitle: '  subtitle  ' })).toBe(
      'subtitle',
    )
  })
})

describe('quirk boundaries', () => {
  test('entities decode decimal, hex, uppercase hex, and named forms', () => {
    expect(htmlUnescape('&#65;&#x42;&#X43;')).toBe('ABC')
    for (const [entity, expected] of [
      ['amp', '&'],
      ['lt', '<'],
      ['gt', '>'],
      ['quot', '"'],
      ['apos', "'"],
      ['nbsp', '\u00a0'],
      ['copy', '\u00a9'],
      ['reg', '\u00ae'],
      ['para', '\u00b6'],
      ['sup2', '\u00b2'],
      ['sup3', '\u00b3'],
      ['sup1', '\u00b9'],
      ['deg', '\u00b0'],
      ['frac12', '\u00bd'],
      ['frac14', '\u00bc'],
      ['frac34', '\u00be'],
      ['Aring', '\u00c5'],
      ['Atilde', '\u00c3'],
      ['acirc', '\u00e2'],
      ['eacute', '\u00e9'],
      ['egrave', '\u00e8'],
      ['agrave', '\u00e0'],
      ['auml', '\u00e4'],
      ['ouml', '\u00f6'],
      ['uuml', '\u00fc'],
      ['iuml', '\u00ef'],
      ['ouml2', '\u00f6'],
      ['ccedil', '\u00e7'],
      ['ntilde', '\u00f1'],
      ['oacute', '\u00f3'],
      ['uacute', '\u00fa'],
      ['iacute', '\u00ed'],
      ['szlig', '\u00df'],
      ['ndash', '\u2013'],
      ['mdash', '\u2014'],
      ['lsquo', '\u2018'],
      ['rsquo', '\u2019'],
      ['ldquo', '\u201c'],
      ['rdquo', '\u201d'],
      ['hellip', '\u2026'],
      ['bull', '\u2022'],
      ['middot', '\u00b7'],
      ['laquo', '\u00ab'],
      ['raquo', '\u00bb'],
      ['times', '\u00d7'],
      ['divide', '\u00f7'],
      ['plusmn', '\u00b1'],
      ['micro', '\u00b5'],
      ['sect', '\u00a7'],
      ['yen', '\u00a5'],
      ['cent', '\u00a2'],
      ['pound', '\u00a3'],
      ['curren', '\u00a4'],
      ['iquest', '\u00bf'],
      ['iexcl', '\u00a1'],
      ['ordf', '\u00aa'],
      ['ordm', '\u00ba'],
      ['not', '\u00ac'],
      ['shy', '\u00ad'],
      ['macr', '\u00af'],
      ['acute', '\u00b4'],
      ['cedil', '\u00b8'],
      ['uml', '\u00a8'],
      ['eth', '\u00f0'],
      ['thorn', '\u00fe'],
      ['ETH', '\u00d0'],
      ['THORN', '\u00de'],
      ['aelig', '\u00e6'],
      ['AElig', '\u00c6'],
      ['oslash', '\u00f8'],
      ['Oslash', '\u00d8'],
      ['scaron', '\u0161'],
      ['Scaron', '\u0160'],
      ['oelig', '\u0153'],
      ['OElig', '\u0152'],
      ['Yuml', '\u0178'],
      ['fnof', '\u0192'],
      ['circ', '\u02c6'],
      ['tilde', '\u02dc'],
    ]) {
      expect(htmlUnescape(`&${entity};`)).toBe(expected!)
    }
  })

  test('invalid numeric entities stay literal instead of throwing', () => {
    for (const entity of ['&#999999999;', '&#xD800;', '&#xFFFFFF;', '&#0;', ' &#55296;']) {
      expect(htmlUnescape(entity)).toBe(entity)
    }
  })

  test('charset names accept quotes, and unknown charsets fall back to UTF-8', () => {
    expect(assumeUtf8Charset('text/xml; charset="utf-8"')).toBe('text/xml; charset="utf-8"')
    const utf8 = new TextEncoder().encode('café')
    expect(decodeBody(utf8, 'text/xml; charset="utf-8"')).toBe('café')
    expect(decodeBody(utf8, 'text/xml; charset=bogus')).toBe('café')
  })

  test('date clamping covers invalid, boundary, and exact cases', () => {
    const jitter = () => 30
    expect(clampStoryDate(new Date(Number.NaN), NOW, jitter)).toBe(epochMs(NOW + 30_000))
    expect(clampStoryDate(new Date(Date.UTC(2000, 0, 1)), NOW, jitter)).toBe(
      epochMs(Date.UTC(2000, 0, 1)),
    )
    expect(clampStoryDate(new Date(NOW), NOW, jitter)).toBe(epochMs(NOW))
    expect(clampStoryDate(new Date(NOW + 1), NOW, jitter)).toBe(epochMs(NOW + 30_000))
  })

  test('entry cap keeps order at the boundary and cuts only the excess', () => {
    const exact = Array.from({ length: 100 }, (_, i) => ({ publishedAt: epochMs(i) }))
    expect(capEntries(exact)).toBe(exact)
    const over = Array.from({ length: 101 }, (_, i) => ({ publishedAt: epochMs(i) }))
    const capped = capEntries(over)
    expect(capped).toHaveLength(100)
    expect(capped[0]!.publishedAt).toBe(epochMs(100))
    expect(capped[99]!.publishedAt).toBe(epochMs(1))
  })

  test('content selection keeps the first item at equal length', () => {
    expect(chooseContent({ contentItems: [{ value: 'aa' }, { value: 'bb' }] })).toBe('aa')
    expect(chooseContent({ contentItems: [{ type: 'text/html', value: '' }], summary: '' })).toBe(
      '',
    )
  })
})
