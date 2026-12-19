import { expect, test } from 'bun:test'

import {
  allowedAttributesFor,
  GLOBAL_ATTRS,
  POLICY,
  safeUrlProtocol,
  toDomPurifyConfig,
  toSanitizerConfig,
} from '../src/lib/display/policy'
import { usesAddImageTitle } from '../src/lib/display/rewrites'
import { resolveSafeUrl, resolveSrcset } from '../src/lib/display/urls'
import {
  formatVideoDuration,
  parseVideoTimeLabel,
  parseYouTubeUrl,
  youTubeTimeFromContent,
} from '../src/lib/display/youtube'

const FEED_BASE = 'https://example.com/feed'

test('srcset parsing keeps commas inside URLs and drops unsafe candidates', () => {
  const substack =
    'https://substackcdn.com/image/fetch/$s_!5FDb!,w_424,c_limit,f_webp,q_auto:good,fl_progressive:steep/https%3A%2F%2Fsubstack-post-media.s3.amazonaws.com%2Fpublic%2Fimages%2Fx.png 424w, https://substackcdn.com/image/fetch/$s_!5FDb!,w_848,c_limit,f_auto,q_auto:good,fl_progressive:steep/https%3A%2F%2Fsubstack-post-media.s3.amazonaws.com%2Fpublic%2Fimages%2Fx.png 848w'
  expect(resolveSrcset(substack, FEED_BASE)).toBe(substack)

  expect(
    resolveSrcset(
      '/small.png 1x, https://cdn.example/large.png 2x, javascript:alert(4) 3x',
      FEED_BASE,
    ),
  ).toBe('https://example.com/small.png 1x, https://cdn.example/large.png 2x')
})

test('srcset handles comma-separated candidates, whitespace, and empties', () => {
  expect(resolveSrcset('/a.png, /b.png 2x', FEED_BASE)).toBe(
    'https://example.com/a.png, https://example.com/b.png 2x',
  )
  expect(resolveSrcset('  /small.png   1x  ', FEED_BASE)).toBe('https://example.com/small.png 1x')
  expect(resolveSrcset('javascript:alert(1), data:image/svg+xml,<svg/>', FEED_BASE)).toBeNull()
  expect(resolveSrcset(' , , ', FEED_BASE)).toBeNull()
})

test('single URL resolution gates protocols after base resolution', () => {
  expect(resolveSafeUrl('/a,b', FEED_BASE)).toBe('https://example.com/a,b')
  expect(resolveSafeUrl('#frag', FEED_BASE)).toBe('#frag')
  expect(resolveSafeUrl('javascript:alert(1)', FEED_BASE)).toBeNull()
  expect(resolveSafeUrl('http://[', FEED_BASE)).toBe('http://[')
})

test('YouTube URL shapes all resolve to one embed', () => {
  for (const url of [
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://youtu.be/dQw4w9WgXcQ',
    'https://www.youtube.com/embed/dQw4w9WgXcQ',
    'https://m.youtube.com/shorts/dQw4w9WgXcQ',
    'https://www.youtube-nocookie.com/v/dQw4w9WgXcQ',
  ]) {
    expect(parseYouTubeUrl(url)?.videoId).toBe('dQw4w9WgXcQ')
  }
})

test('playback params survive, video id does not', () => {
  const embed = parseYouTubeUrl(
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ&start=42&list=PL1&junk=1',
  )
  expect(embed).toEqual({ videoId: 'dQw4w9WgXcQ', params: 'start=42&list=PL1' })
  expect(parseYouTubeUrl('https://youtu.be/dQw4w9WgXcQ?t=90')?.params).toBe('t=90')
})

test('non-YouTube and garbage URLs are refused', () => {
  expect(parseYouTubeUrl('https://vimeo.com/12345')).toBeNull()
  expect(parseYouTubeUrl('https://evil.com/watch?v=dQw4w9WgXcQ')).toBeNull()
  expect(parseYouTubeUrl('not a url')).toBeNull()
  expect(parseYouTubeUrl('https://www.youtube.com/watch?v=')).toBeNull()
  expect(parseYouTubeUrl('https://www.youtube.com/watch?v=has spaces')).toBeNull()
})

test('video lengths format the way BazQux wrote them', () => {
  expect(formatVideoDuration(35)).toBe('0:35')
  expect(formatVideoDuration(942)).toBe('15:42')
  expect(formatVideoDuration(4308)).toBe('1:11:48')
  expect(formatVideoDuration(0)).toBe('0:00')
})

test('a Time caption parses back to seconds, and prose does not', () => {
  expect(parseVideoTimeLabel('Time: 0:35')).toBe(35)
  expect(parseVideoTimeLabel('Time: 15:42')).toBe(942)
  expect(parseVideoTimeLabel('Time: 1:11:48')).toBe(4308)
  expect(parseVideoTimeLabel('1:11:48')).toBe(4308)
  expect(parseVideoTimeLabel('Time: 1:60')).toBeNull()
  expect(parseVideoTimeLabel('Time: well spent')).toBeNull()
})

test('the BazQux caption is read out of an imported body', () => {
  expect(
    youTubeTimeFromContent(
      '<iframe src="https://www.youtube.com/embed/x"></iframe><figcaption>Time: 1:11:48</figcaption><p>body</p>',
    ),
  ).toBe(4308)
  expect(youTubeTimeFromContent('<p>no caption here</p>')).toBeNull()
})

test('the policy table feeds both engines consistently', () => {
  const sanitizer = toSanitizerConfig()
  const purify = toDomPurifyConfig()
  const names = sanitizer.elements.map((e) => e.name)
  expect(names).toEqual(Object.keys(POLICY))
  expect(purify.ALLOWED_TAGS).toEqual(names)
  // every sanitized attr for a policy element is present in the purify list
  for (const [name, entry] of Object.entries(POLICY)) {
    const element = sanitizer.elements.find((e) => e.name === name)!
    for (const attr of [...entry.attrs, ...GLOBAL_ATTRS]) {
      expect(purify.ALLOWED_ATTR).toContain(attr)
      expect(element.attributes).toContain(attr)
    }
  }
  // the custom element is allowlisted with exactly its attribute set
  expect(sanitizer.elements.find((e) => e.name === 'lite-youtube')!.attributes).toContain('videoid')
  expect(purify.CUSTOM_ELEMENT_HANDLING.tagNameCheck.test('lite-youtube')).toBe(true)
  expect(purify.CUSTOM_ELEMENT_HANDLING.tagNameCheck.test('lite-evil')).toBe(false)
})

test('safe URL protocol gate', () => {
  expect(safeUrlProtocol('https://example.com/')).toBe(true)
  expect(safeUrlProtocol('http://example.com/')).toBe(true)
  expect(safeUrlProtocol('mailto:a@b.example')).toBe(true)
  expect(safeUrlProtocol('#section')).toBe(true)
  expect(safeUrlProtocol('javascript:alert(1)')).toBe(false)
  expect(safeUrlProtocol('data:text/html,<script>')).toBe(false)
  expect(safeUrlProtocol('  JAVASCRIPT:alert(1)')).toBe(false)
})

test('script-capable elements are absent from the policy', () => {
  for (const banned of [
    'script',
    'style',
    'iframe',
    'object',
    'embed',
    'link',
    'meta',
    'form',
    'input',
    'svg',
    'math',
  ]) {
    expect(POLICY[banned]).toBeUndefined()
  }
})

test('add_image_title keys off the entry URL domain, as Miniflux does', () => {
  expect(usesAddImageTitle('https://xkcd.com/927/')).toBe(true)
  expect(usesAddImageTitle('https://www.xkcd.com/927/')).toBe(true) // www stripped
  expect(usesAddImageTitle('https://explainxkcd.com/wiki/index.php/927')).toBe(true)
  expect(usesAddImageTitle('https://example.com/xkcd.com/927')).toBe(false) // path, not host
  expect(usesAddImageTitle('https://notxkcd.com/927/')).toBe(false)
  expect(usesAddImageTitle(null)).toBe(false)
  expect(usesAddImageTitle('not a url')).toBe(false)
})

test('safeUrlProtocol accepts only the intended absolute and fragment forms', () => {
  for (const url of [
    '',
    '   ',
    'https://example.com/',
    '  HTTPS://EXAMPLE.COM/',
    'http://example.com/',
    'mailto:a@b.example',
    '#section',
    '  #section  ',
  ]) {
    expect(safeUrlProtocol(url)).toBe(true)
  }
  for (const url of [
    '/relative',
    '//cdn.example/x',
    'tel:+15551212',
    'ftp://example.com/x',
    'https:example.com',
    'javascript:alert(1)',
    'data:text/html,<script>',
  ]) {
    expect(safeUrlProtocol(url)).toBe(false)
  }
})

test('attribute lists add globals once, including for unknown elements', () => {
  expect(GLOBAL_ATTRS).toEqual(['class', 'title', 'lang', 'dir'])
  expect(allowedAttributesFor('p')).toEqual([...GLOBAL_ATTRS])
  expect(allowedAttributesFor('not-allowed')).toEqual([...GLOBAL_ATTRS])
  const lite = allowedAttributesFor('lite-youtube')
  expect(lite).toEqual([...GLOBAL_ATTRS, 'videoid', 'playlabel', 'params', 'poster'])
  expect(new Set(lite).size).toBe(lite.length) // `title` is already global
})

test('the HTML allow-list is an explicit, reviewed contract', () => {
  // Deliberately a second copy: this table is the security boundary. Relaxing
  // an element or attribute should require changing this test, not slip through.
  expect(POLICY).toEqual({
    p: { attrs: [] },
    br: { attrs: [] },
    hr: { attrs: [] },
    div: { attrs: [] },
    span: { attrs: [] },
    blockquote: { attrs: ['cite'], urlAttrs: ['cite'] },
    pre: { attrs: [] },
    code: { attrs: [] },
    kbd: { attrs: [] },
    samp: { attrs: [] },
    var: { attrs: [] },
    strong: { attrs: [] },
    b: { attrs: [] },
    em: { attrs: [] },
    i: { attrs: [] },
    u: { attrs: [] },
    s: { attrs: [] },
    del: { attrs: [] },
    ins: { attrs: [] },
    mark: { attrs: [] },
    small: { attrs: [] },
    sub: { attrs: [] },
    sup: { attrs: [] },
    abbr: { attrs: [] },
    cite: { attrs: [] },
    q: { attrs: [] },
    a: { attrs: ['href', 'rel', 'target'], urlAttrs: ['href'] },
    ul: { attrs: [] },
    ol: { attrs: ['start', 'reversed', 'type'] },
    li: { attrs: ['value'] },
    dl: { attrs: [] },
    dt: { attrs: [] },
    dd: { attrs: [] },
    table: { attrs: ['summary'] },
    caption: { attrs: [] },
    colgroup: { attrs: ['span'] },
    col: { attrs: ['span'] },
    thead: { attrs: [] },
    tbody: { attrs: [] },
    tfoot: { attrs: [] },
    tr: { attrs: [] },
    th: { attrs: ['colspan', 'rowspan', 'scope', 'headers'] },
    td: { attrs: ['colspan', 'rowspan', 'headers'] },
    img: { attrs: ['src', 'alt', 'width', 'height', 'loading'], urlAttrs: ['src'] },
    picture: { attrs: [] },
    source: { attrs: ['srcset', 'media', 'type'], urlAttrs: ['srcset'] },
    figure: { attrs: [] },
    figcaption: { attrs: [] },
    video: { attrs: ['src', 'controls', 'width', 'height', 'poster'], urlAttrs: ['src', 'poster'] },
    audio: { attrs: ['src', 'controls'], urlAttrs: ['src'] },
    details: { attrs: ['open'] },
    summary: { attrs: [] },
    h1: { attrs: [] },
    h2: { attrs: [] },
    h3: { attrs: [] },
    h4: { attrs: [] },
    h5: { attrs: [] },
    h6: { attrs: [] },
    'lite-youtube': {
      attrs: ['videoid', 'title', 'playlabel', 'params', 'poster'],
      urlAttrs: ['poster'],
    },
  })
})

test('both adapters keep custom elements and URI schemes tightly constrained', () => {
  expect(toSanitizerConfig().allowCustomElements).toBe(false)

  const purify = toDomPurifyConfig()
  expect(purify.CUSTOM_ELEMENT_HANDLING.allowCustomizedBuiltInElements).toBe(false)
  for (const attr of ['videoid', 'title', 'playlabel', 'params', 'poster']) {
    expect(purify.CUSTOM_ELEMENT_HANDLING.attributeNameCheck.test(attr)).toBe(true)
  }
  for (const attr of ['src', 'href', 'onclick', '']) {
    expect(purify.CUSTOM_ELEMENT_HANDLING.attributeNameCheck.test(attr)).toBe(false)
  }

  for (const url of [
    'https://example.com/',
    'http://example.com/',
    'mailto:a@b.example',
    'tel:+15551212',
    '#section',
    '//cdn.example/x',
  ]) {
    expect(purify.ALLOWED_URI_REGEXP.test(url)).toBe(true)
  }
  for (const url of ['/relative', 'javascript:alert(1)', 'data:text/html,x', 'ftp://x']) {
    expect(purify.ALLOWED_URI_REGEXP.test(url)).toBe(false)
  }
})

test('custom-element and URI regexes reject prefixes and suffixes too', () => {
  const purify = toDomPurifyConfig()
  for (const tag of ['lite-youtube-evil', 'evil-lite-youtube']) {
    expect(purify.CUSTOM_ELEMENT_HANDLING.tagNameCheck.test(tag)).toBe(false)
  }
  for (const attr of ['videoid-extra', 'data-videoid']) {
    expect(purify.CUSTOM_ELEMENT_HANDLING.attributeNameCheck.test(attr)).toBe(false)
  }
  for (const url of ['xhttps://example.com/', 'x#section']) {
    expect(purify.ALLOWED_URI_REGEXP.test(url)).toBe(false)
  }
})
