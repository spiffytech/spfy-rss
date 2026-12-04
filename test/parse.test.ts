import { describe, expect, test } from 'bun:test'

import { parseFeedBody } from '../src/server/fetch/parse'
import { epochMs } from '../src/shared/ids'

const sha = (v: string) => new Bun.CryptoHasher('sha256').update(v).digest('hex')
const NOW = 1_750_000_000_000
const opts = { now: NOW, jitterSeconds: () => 0 }

const rssFeed = (items: string) => `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>Blog</title>
    <link>https://a.example/</link>
    ${items}
  </channel>
</rss>`

describe('parse pipeline (feedsmith + quirks + MF hashes)', () => {
  test('RSS: MF hash chain end-to-end (MF vector guid "1234")', () => {
    const feed = parseFeedBody(
      rssFeed(`<item><title>One</title><guid isPermaLink="false">1234</guid></item>`),
      'https://a.example/feed',
      opts,
    )
    expect(feed.items[0]!.hash).toBe(
      '03ac674216f3e15c761ee1a5e255f067953623c8b388b4459e13f978d7c846f4',
    )
  })

  test('RSS: NB content selection stores the long html body while identity stays guid-based', () => {
    const feed = parseFeedBody(
      rssFeed(`<item>
        <title>One</title>
        <link>https://a.example/1</link>
        <guid isPermaLink="false">g1</guid>
        <description>short</description>
        <content:encoded><![CDATA[<p>long body here</p>]]></content:encoded>
      </item>`),
      'https://a.example/feed',
      opts,
    )
    const item = feed.items[0]!
    expect(item.hash).toBe(sha('g1'))
    expect(item.content).toBe('<p>long body here</p>')
    expect(item.url).toBe('https://a.example/1')
  })

  test('RSS: duplicate guids go through MF’s ladder (supersedes NB’s replacement)', () => {
    const feed = parseFeedBody(
      rssFeed(`<item>
        <guid isPermaLink="false">dup</guid>
        <title>A</title>
        <link>https://a.example/a</link>
      </item>
      <item>
        <guid isPermaLink="false">dup</guid>
        <title>B</title>
        <link>https://a.example/b</link>
      </item>`),
      'https://a.example/feed',
      opts,
    )
    expect(feed.items.map((i) => i.hash)).toEqual([sha('dup'), sha('dup|https://a.example/b')])
  })

  test('RSS: no guid → SHA256(raw url)', () => {
    const feed = parseFeedBody(
      rssFeed(`<item><title>One</title><link>https://a.example/post</link></item>`),
      'https://a.example/feed',
      opts,
    )
    expect(feed.items[0]!.hash).toBe(sha('https://a.example/post'))
  })

  test('mojibake repair applies before parsing', () => {
    const feed = parseFeedBody(
      rssFeed(
        `<item><title>Apple&acirc;&#128;&#153;s</title><guid isPermaLink="false">g</guid></item>`,
      ),
      'https://a.example/feed',
      opts,
    )
    expect(feed.items[0]!.title).toBe('Apple\u2019s')
  })

  test('malformed XML survives via control-char stripping', () => {
    const feed = parseFeedBody(
      rssFeed(`<item><title>One\u0007</title><guid isPermaLink="false">g</guid></item>`),
      'https://a.example/feed',
      opts,
    )
    expect(feed.items[0]!.title).toContain('One')
  })

  test('dates clamp per NB: 1999 stamps become the fetch time', () => {
    const feed = parseFeedBody(
      rssFeed(
        `<item><title>Old</title><guid isPermaLink="false">g</guid><pubDate>Fri, 01 Jan 1999 00:00:00 GMT</pubDate></item>`,
      ),
      'https://a.example/feed',
      opts,
    )
    expect(feed.items[0]!.publishedAt).toBe(epochMs(NOW))
  })

  test('Atom: identity is id first, link fallback', () => {
    const feed = parseFeedBody(
      `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>T</title>
        <link rel="alternate" href="https://a.example/"/>
        <entry>
          <id>urn:x:1</id>
          <title>One</title>
          <link rel="alternate" href="https://a.example/1"/>
          <updated>2024-01-01T10:00:00Z</updated>
          <content type="html">&lt;p&gt;hi&lt;/p&gt;</content>
        </entry>
      </feed>`,
      'https://a.example/feed',
      opts,
    )
    expect(feed.items[0]!.hash).toBe(sha('urn:x:1'))
    expect(feed.items[0]!.url).toBe('https://a.example/1')
  })

  test('JSON Feed: trimmed identity chain', () => {
    const feed = parseFeedBody(
      JSON.stringify({
        version: 'https://jsonfeed.org/version/1',
        title: 'T',
        home_page_url: 'https://a.example/',
        items: [
          {
            id: 'abc',
            url: 'https://a.example/1',
            content_html: '<p>hi</p>',
            date_published: '2024-01-01T10:00:00Z',
          },
        ],
      }),
      'https://a.example/feed',
      opts,
    )
    expect(feed.items[0]!.hash).toBe(sha('abc'))
    expect(feed.items[0]!.content).toBe('<p>hi</p>')
  })
})

// feedsmith pluralizes the author and Dublin Core elements (`authors`,
// `dc.creators`), so reading the singular names silently yields nothing. These
// cover Miniflux's own chains, which the imported data came from.
describe('parse: author and Dublin Core fields', () => {
  const rss = (channel: string, items: string) => `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:googleplay="http://www.google.com/schemas/play-podcasts/1.0">
  <channel><title>Blog</title><link>https://a.example/</link>${channel}${items}</channel>
</rss>`

  const item = (body: string) =>
    parseFeedBody(
      rss('', `<item><title>X</title><link>https://a.example/x</link>${body}</item>`),
      'https://a.example/feed',
      opts,
    ).items[0]!

  test('RSS: a plain-text <author> is the submitter (lobste.rs shape)', () => {
    expect(item('<author>purplesyringa.moe via valdemar</author>').author).toBe(
      'purplesyringa.moe via valdemar',
    )
  })

  test('RSS: "email (Name)" keeps the name, as MF PersonName does', () => {
    expect(item('<author>plain@e.com (Plain Name)</author>').author).toBe('Plain Name')
  })

  test('RSS: dc:creator and itunes:author outrank <author> (MF order)', () => {
    expect(item('<author>plain@e.com</author><dc:creator>Alice</dc:creator>').author).toBe('Alice')
    expect(
      item('<dc:creator>Alice</dc:creator><itunes:author>Podcast Host</itunes:author>').author,
    ).toBe('Podcast Host')
  })

  test('RSS: falls back to the channel author (MF findFeedAuthor)', () => {
    const feed = parseFeedBody(
      rss(
        '<managingEditor>me@e.com (Editor)</managingEditor>',
        '<item><title>X</title><link>https://a.example/x</link></item>',
      ),
      'https://a.example/feed',
      opts,
    )
    expect(feed.items[0]!.author).toBe('Editor')
  })

  test('RSS: dc:date and dc:title are read', () => {
    const one = item(
      '<dc:date>2025-01-02T03:04:05Z</dc:date><dc:language>en</dc:language><dc:title>Dublin</dc:title>',
    )
    expect(one.publishedAt).toBe(epochMs(Date.parse('2025-01-02T03:04:05Z')))
    expect(one.title).toBe('Dublin')
  })

  test('RDF: item dc:creator, falling back to the channel', () => {
    const rdf = (channel: string, body: string) => `<?xml version="1.0"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel rdf:about="https://a.example/"><title>Blog</title><link>https://a.example/</link>${channel}</channel>
  <item rdf:about="https://a.example/x"><title>X</title><link>https://a.example/x</link><description>d</description>${body}</item>
</rdf:RDF>`
    const parse = (xml: string) => parseFeedBody(xml, 'https://a.example/feed', opts).items[0]!
    expect(parse(rdf('', '<dc:creator>Bob</dc:creator>')).author).toBe('Bob')
    expect(parse(rdf('<dc:creator>Chan</dc:creator>', '')).author).toBe('Chan')
  })
})

// Atom `type="html"` titles are HTML, and publishers escape them: the XML layer
// decodes one level, leaving a literal `&#8217;` that would otherwise be shown
// as text in the reader (brucelawson.co.uk).
describe('parse: text encoding', () => {
  test('Atom: type=html titles and feed title are entity-decoded', () => {
    const xml = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title type="html">Bruce Lawson&amp;#039;s personal site</title>
  <link href="https://brucelawson.co.uk/"/>
  <entry>
    <title type="html">EU, EU, It&amp;#8217;s off to work we go</title>
    <link href="https://brucelawson.co.uk/2026/eu-eu-its-off-to-work-we-go/"/>
    <id>tag:brucelawson.co.uk,2026:1</id>
    <updated>2025-01-02T03:04:05Z</updated>
  </entry>
</feed>`
    const feed = parseFeedBody(xml, 'https://brucelawson.co.uk/feed/atom/', opts)
    expect(feed.title).toBe("Bruce Lawson's personal site") // &#039; is U+0027
    expect(feed.items[0]!.title).toBe('EU, EU, It\u2019s off to work we go')
  })

  test('Atom: a plain-text title is left alone', () => {
    const xml = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Plain</title>
  <entry><title>Rust &amp; C++</title><id>1</id><link href="https://a.example/1"/></entry>
</feed>`
    expect(parseFeedBody(xml, 'https://a.example/feed', opts).items[0]!.title).toBe('Rust & C++')
  })
})

describe('parse: link, author, and fallback chains', () => {
  test('Atom links pick the alternate URL and resolve entries against it', () => {
    const feed = parseFeedBody(
      `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>T</title>
        <link rel="self" href="https://a.example/self"/>
        <link rel="ALTERNATE" href=" https://a.example/home "/>
        <link rel="edit" href="https://a.example/edit"/>
        <entry>
          <title>One</title>
          <id>1</id>
          <link rel="self" href="/self"/>
          <link rel="alternate" href="/one"/>
          <author><name></name></author>
          <author><name>Ann</name></author>
        </entry>
      </feed>`,
      'https://feed.example/feed',
      opts,
    )
    expect(feed.siteUrl).toBe('https://a.example/home')
    expect(feed.items[0]!.url).toBe('https://a.example/one')
    expect(feed.items[0]!.author).toBe('Ann')
  })

  test('Atom keeps a self-only feed out of the site URL and an empty link out of entries', () => {
    const feed = parseFeedBody(
      `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>T</title>
        <link rel="self" href="https://a.example/self"/>
        <entry><title>One</title><id>1</id><link rel="edit" href=""/></entry>
      </feed>`,
      'https://feed.example/feed',
      opts,
    )
    expect(feed.siteUrl).toBeNull()
    expect(feed.items[0]!.url).toBeNull()
  })

  test('JSON site and item URLs resolve from home_page_url and never keep empty links', () => {
    const feed = parseFeedBody(
      JSON.stringify({
        version: 'https://jsonfeed.org/version/1',
        title: 'T',
        home_page_url: 'https://a.example/from-url',
        items: [
          {
            id: 'a',
            url: '/a',
            content_text: 'text',
            date_published: '2024-01-01T10:00:00Z',
          },
          {
            id: 'b',
            url: '',
            content_text: 'other',
            date_modified: '2024-02-01T10:00:00Z',
          },
        ],
      }),
      'https://feed.example/feed',
      opts,
    )
    expect(feed.siteUrl).toBe('https://a.example/from-url')
    expect(feed.items[0]!.url).toBe('https://a.example/a')
    expect(feed.items[0]!.publishedAt).toBe(epochMs(Date.parse('2024-01-01T10:00:00Z')))
    expect(feed.items[1]!.url).toBeNull()
    expect(feed.items[1]!.publishedAt).toBe(epochMs(Date.parse('2024-02-01T10:00:00Z')))
  })

  test('RDF falls back through title, link, creator, and date fields', () => {
    const parse = (body: string) =>
      parseFeedBody(
        `<?xml version="1.0"?>
        <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/">
          <channel rdf:about="https://a.example/">
            <title>Blog</title><link>https://a.example/</link>
            <dc:creator>Chan</dc:creator>
          </channel>
          <item rdf:about="https://a.example/x">${body}</item>
        </rdf:RDF>`,
        'https://feed.example/feed',
        opts,
      ).items[0]!

    const noTitle = parse('<link>https://a.example/post</link><description>d</description>')
    expect(noTitle.title).toBe('https://a.example/post')
    expect(noTitle.url).toBe('https://a.example/post')
    expect(noTitle.author).toBe('Chan')

    const titled = parse(
      '<link>https://a.example/post</link><dc:title> RDF title </dc:title><dc:creator>Bob</dc:creator><dc:date>2025-01-02T03:04:05Z</dc:date>',
    )
    expect(titled.title).toBe('RDF title')
    expect(titled.author).toBe('Bob')
    expect(titled.publishedAt).toBe(epochMs(Date.parse('2025-01-02T03:04:05Z')))
  })

  test('invalid bases keep the original URL', () => {
    const feed = parseFeedBody(
      `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>T</title>
        <entry><title>One</title><id>1</id><link rel="alternate" href="/relative"/></entry>
      </feed>`,
      'not a url',
      opts,
    )
    expect(feed.items[0]!.url).toBe('/relative')
    expect(feed.items[0]!.title).toBe('One')
  })
})

describe('parse: malformed text and metadata', () => {
  test('control characters across the forbidden C0 range are stripped on retry', () => {
    for (const code of [0, 7, 11, 12, 14, 31]) {
      const control = String.fromCharCode(code)
      const feed = parseFeedBody(
        rssFeed(`<item><title>One${control}</title><guid isPermaLink="false">g</guid></item>`),
        'https://a.example/feed',
        opts,
      )
      expect(feed.items[0]!.title).toContain('One')
    }
  })

  test('a title derived from HTML collapses whitespace and decodes entities', () => {
    const feed = parseFeedBody(
      rssFeed(
        `<item><guid isPermaLink="false">g</guid><description><![CDATA[<p>  hello   <b>world</b> &amp; more  </p>]]></description></item>`,
      ),
      'https://a.example/feed',
      opts,
    )
    expect(feed.items[0]!.title).toBe('hello world & more')
  })

  test('categories and JSON tags drop empty values', () => {
    const rss = parseFeedBody(
      rssFeed(
        `<item><guid isPermaLink="false">g</guid><title>X</title>
          <category></category>
          <category>one</category>
        </item>`,
      ),
      'https://a.example/feed',
      opts,
    )
    expect(rss.items[0]!.tags).toEqual(['one'])

    const json = parseFeedBody(
      JSON.stringify({
        version: 'https://jsonfeed.org/version/1',
        title: 'T',
        home_page_url: 'https://a.example/',
        items: [{ id: 'g', title: 'X', tags: ['one', '', 3, 'two'] }],
      }),
      'https://a.example/feed',
      opts,
    )
    // feedsmith normalizes JSON tag values to strings before parse sees them.
    expect(json.items[0]!.tags).toEqual(['one', '3', 'two'])
  })
})

// The chains above are the happy paths; these are the terms that only matter
// when the first choice is missing, empty, or in a shape the adapter has to
// unwrap. Each one changes what reaches the database.
describe('parse: remaining fallback chains', () => {
  const channel = (extra: string, items: string) => `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:googleplay="http://www.google.com/schemas/play-podcasts/1.0" xmlns:feedburner="http://rssnamespace.org/feedburner/ext/1.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel><title>Blog</title><link>https://a.example/</link>${extra}${items}</channel>
</rss>`

  const rssItem = (body: string, extra = '') =>
    parseFeedBody(
      channel(
        extra,
        `<item><guid isPermaLink="false">g</guid><link>https://a.example/x</link>${body}</item>`,
      ),
      'https://a.example/feed',
      opts,
    ).items[0]!

  test('RSS: a missing title comes from the content text, capped at 100 characters', () => {
    expect(rssItem('<description><![CDATA[<p>hello <b>world</b></p>]]></description>').title).toBe(
      'hello world',
    )
    expect(rssItem(`<description>${'word '.repeat(40)}</description>`).title).toHaveLength(100)
  })

  test('RSS: no title and no content — the entry URL is the title', () => {
    expect(rssItem('').title).toBe('https://a.example/x')
  })

  test('RSS: an item without a link takes the site URL, and an enclosure is the last resort', () => {
    // With a channel link, a linkless item points at the site, not its media.
    const withSite = parseFeedBody(
      channel(
        '',
        '<item><title>One</title><link>https://feedproxy.example/x</link></item><item><title>Two</title><enclosure url="https://a.example/audio.mp3" type="audio/mpeg"/></item>',
      ),
      'https://a.example/feed',
      opts,
    )
    expect(withSite.items[0]!.url).toBe('https://feedproxy.example/x')
    expect(withSite.items[1]!.url).toBe('https://a.example/')

    // Without one, the enclosure is what is left.
    const withoutSite = parseFeedBody(
      `<?xml version="1.0"?><rss version="2.0"><channel><title>B</title>
        <item><title>Two</title><enclosure url="https://a.example/audio.mp3" type="audio/mpeg"/></item>
        <item><title>Three</title></item>
      </channel></rss>`,
      'https://a.example/feed',
      opts,
    )
    expect(withoutSite.siteUrl).toBeNull()
    expect(withoutSite.items[0]!.url).toBe('https://a.example/audio.mp3')
    expect(withoutSite.items[1]!.url).toBeNull()
  })

  test('RSS: the feed-level author chain reaches itunes owner and webMaster', () => {
    const authorOf = (extra: string) =>
      parseFeedBody(
        channel(extra, '<item><title>X</title><link>https://a.example/x</link></item>'),
        'https://a.example/feed',
        opts,
      ).items[0]!.author
    expect(
      authorOf(
        '<itunes:owner><itunes:name>Owner</itunes:name><itunes:email>o@e.com</itunes:email></itunes:owner>',
      ),
    ).toBe('Owner')
    expect(authorOf('<itunes:owner><itunes:email>o@e.com</itunes:email></itunes:owner>')).toBe(
      'o@e.com',
    )
    expect(authorOf('<webMaster>wm@e.com (Webmaster)</webMaster>')).toBe('Webmaster')
    expect(authorOf('<webmaster>low@e.com</webmaster>')).toBe('low@e.com')
    expect(authorOf('<googleplay:author>Play Author</googleplay:author>')).toBe('Play Author')
  })

  test('RSS: an item author object uses its name, then its address', () => {
    const feed = parseFeedBody(
      channel(
        '',
        '<item><title>X</title><link>https://a.example/x</link><author>a@e.com (Ann Author)</author></item>',
      ),
      'https://a.example/feed',
      opts,
    )
    expect(feed.items[0]!.author).toBe('Ann Author')
  })

  test('feed icons: resolved absolute, and only http(s) survives', () => {
    const feed = (extra: string, link = '<link>https://a.example/</link>') =>
      parseFeedBody(
        `<?xml version="1.0"?><rss version="2.0"><channel><title>B</title>${link}${extra}</channel></rss>`,
        'https://feed.example/feed',
        opts,
      )
    expect(feed('<image><url>/logo.png</url></image>').iconUrl).toBe('https://a.example/logo.png')
    expect(feed('<image><url>https://cdn.example/logo.png</url></image>').iconUrl).toBe(
      'https://cdn.example/logo.png',
    )
    expect(feed('<image><url>javascript:alert(1)</url></image>').iconUrl).toBe(null)
    // No site link: the feed's own URL is the base.
    expect(feed('<image><url>icon.png</url></image>', '').iconUrl).toBe(
      'https://feed.example/icon.png',
    )
    // Nothing declared is nothing to show.
    expect(feed('').iconUrl).toBe(null)
  })

  test('Atom and JSON icons are read from their own fields', () => {
    const atom = parseFeedBody(
      `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>T</title><link href="https://a.example/"/><icon>/i.png</icon></feed>`,
      'https://feed.example/feed',
      opts,
    )
    expect(atom.iconUrl).toBe('https://a.example/i.png')
    const json = parseFeedBody(
      JSON.stringify({
        version: 'https://jsonfeed.org/version/1',
        title: 'T',
        home_page_url: 'https://a.example/',
        icon: '/i.png',
        items: [],
      }),
      'https://feed.example/feed',
      opts,
    )
    expect(json.iconUrl).toBe('https://a.example/i.png')
  })

  test('Atom: the summary stands in for missing content, and authors may be several', () => {
    const feed = parseFeedBody(
      `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>T</title><link href="https://a.example/"/>
        <entry><title>One</title><id>1</id><link href="https://a.example/1"/>
          <summary>Only a summary</summary>
          <author><name></name></author><author><name>Ann</name></author>
          <published>2024-01-01T00:00:00Z</published><updated>2024-06-01T00:00:00Z</updated>
        </entry>
      </feed>`,
      'https://a.example/feed',
      opts,
    )
    expect(feed.items[0]!.content).toBe('Only a summary')
    expect(feed.items[0]!.author).toBe('Ann')
    expect(feed.items[0]!.publishedAt).toBe(epochMs(Date.parse('2024-01-01T00:00:00Z')))
  })

  test('Atom: a content element carries its own type', () => {
    const feed = parseFeedBody(
      `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>T</title>
        <entry><title>One</title><id>1</id><content type="text"> plain text </content></entry>
      </feed>`,
      'https://a.example/feed',
      opts,
    )
    expect(feed.items[0]!.content).toBe('plain text')
  })

  test('Atom: YouTube media:description is the body when there is no atom content', () => {
    const feed = parseFeedBody(
      `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/">
        <title>T</title>
        <entry><title>Video</title><id>yt:video:abc</id>
          <link href="https://www.youtube.com/watch?v=abc"/>
          <media:group><media:description>First line

Second &amp; more</media:description></media:group>
        </entry>
      </feed>`,
      'https://www.youtube.com/feeds/videos.xml?channel_id=x',
      opts,
    )
    expect(feed.items[0]!.content).toBe('<p>First line</p><p>Second &amp; more</p>')
    expect(feed.items[0]!.contentFromMedia).toBe(true)
  })

  test('Atom: a real body wins over media:description', () => {
    const feed = parseFeedBody(
      `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/">
        <title>T</title>
        <entry><title>Video</title><id>1</id>
          <content type="html">&lt;p&gt;real body&lt;/p&gt;</content>
          <media:group><media:description>media fallback</media:description></media:group>
        </entry>
      </feed>`,
      'https://a.example/feed',
      opts,
    )
    expect(feed.items[0]!.content).toBe('<p>real body</p>')
    expect(feed.items[0]!.contentFromMedia).toBe(false)
  })

  test('RDF: content comes from content:encoded, then the description', () => {
    const parse = (body: string) =>
      parseFeedBody(
        `<?xml version="1.0"?>
        <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/" xmlns:content="http://purl.org/rss/1.0/modules/content/">
          <channel rdf:about="https://a.example/"><title>Blog</title><link>https://a.example/</link></channel>
          <item rdf:about="https://a.example/x"><title>X</title><link>https://a.example/x</link>${body}</item>
        </rdf:RDF>`,
        'https://a.example/feed',
        opts,
      ).items[0]!
    expect(
      parse(
        '<content:encoded><![CDATA[<p>long body</p>]]></content:encoded><description>short</description>',
      ).content,
    ).toBe('<p>long body</p>')
    expect(parse('<description>short</description>').content).toBe('short')
    expect(parse('<description>short</description>').tags).toEqual([])
  })

  test('JSON: text-only content is not lost when the item has no content_html', () => {
    const feed = parseFeedBody(
      JSON.stringify({
        version: 'https://jsonfeed.org/version/1',
        title: 'T',
        home_page_url: 'https://a.example/',
        items: [
          { id: 'a', content_text: 'plain body', summary: 'sum' },
          { id: 'b', content_html: '<p>html</p>', content_text: 'plain' },
        ],
      }),
      'https://a.example/feed',
      opts,
    )
    expect(feed.items[0]!.content).toBe('plain body')
    expect(feed.items[1]!.content).toBe('<p>html</p>')
  })

  test('a padded guid is trimmed before it becomes the identity', () => {
    const feed = parseFeedBody(
      channel('', '<item><title>X</title><guid isPermaLink="false">  g1  </guid></item>'),
      'https://a.example/feed',
      opts,
    )
    expect(feed.items[0]!.hash).toBe(sha('g1'))
  })

  test('the default date jitter is a whole number of seconds under a minute', () => {
    const random = Math.random
    Math.random = () => 0.5
    try {
      const feed = parseFeedBody(
        channel(
          '',
          '<item><title>X</title><guid isPermaLink="false">g</guid><pubDate>not a date</pubDate></item>',
        ),
        'https://a.example/feed',
        { now: NOW },
      )
      expect(feed.items[0]!.publishedAt).toBe(epochMs(NOW + 30_000))
    } finally {
      Math.random = random
    }
  })
})

describe('parse: text shapes the adapters must unwrap', () => {
  test('Atom: categories come from their term attribute', () => {
    const feed = parseFeedBody(
      `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>T</title>
        <entry><id>1</id><title>X</title><category term="one"/><category term=""/><category label="No Term"/></entry>
      </feed>`,
      'https://a.example/feed',
      opts,
    )
    expect(feed.items[0]!.tags).toEqual(['one'])
  })

  test('JSON: authors contribute their names, and empty names are skipped', () => {
    const feed = parseFeedBody(
      JSON.stringify({
        version: 'https://jsonfeed.org/version/1',
        title: 'T',
        items: [{ id: 'a', authors: [{ name: '' }, { name: 'Ann' }] }, { id: 'b' }],
      }),
      'https://a.example/feed',
      opts,
    )
    expect(feed.items[0]!.author).toBe('Ann')
    expect(feed.items[1]!.author).toBeNull()
  })

  test('RSS: a double-escaped title is decoded twice', () => {
    const feed = parseFeedBody(
      `<?xml version="1.0"?><rss version="2.0"><channel><title>B</title>
        <item><guid>g</guid><title>&amp;#8217;quoted</title></item>
      </channel></rss>`,
      'https://a.example/feed',
      opts,
    )
    expect(feed.items[0]!.title).toBe('\u2019quoted')
  })
})
