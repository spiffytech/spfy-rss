/**
 * Behavior suite: real browser, real sanitization (Bun.WebView).
 *
 * Runs on demand (`bun run test:webview`): it needs a display/headless-Chrome
 * environment, so it is skipped in plain `bun test` runs. On Linux Bun.WebView
 * drives Chrome — exercising the `Element.setHTML()` sink; on macOS it is
 * WKWebView — exercising the DOMPurify fallback. Both paths run the same
 * assertions, and the suite reports which sink was live.
 *
 * The fixture entry is hostile feed HTML: script, event handler, javascript:
 * URL, relative URL, and a YouTube iframe (must become <lite-youtube>).
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openDatabase } from '../src/server/db'
import { rebuildEntrySearch } from '../src/server/db/search-sync'
import { epochMs, newCategoryId, newEntryId, newFeedId, newUserId } from '../src/shared/ids'

const enabled = process.env.WEBVIEW === '1'

/**
 * Mutation testing runs several copies of this suite at once. `WEBVIEW_PORT=0`
 * gives each copy its own port; ordinary runs keep the fixed port so a leftover
 * server is still easy to spot. Bind :0, keep the number, then release it.
 */
const freePort = (): number => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response(null, { status: 204 }) })
  const { port } = probe
  probe.stop(true)
  return port!
}
const requestedPort = process.env.WEBVIEW_PORT
const PORT = requestedPort === '0' ? freePort() : Number(requestedPort ?? 4820)
const BASE = `http://localhost:${PORT}`

const HOSTILE_HTML = [
  '<p onclick="alert(1)">hello</p>',
  '<script>alert(2)</script>',
  '<iframe title="Feed video" src="https://www.youtube.com/watch?v=dQw4w9WgXcQ&start=42"></iframe>',
  '<a href="/relative">rel</a>',
  '<a class="empty-link" href="">empty</a>',
  '<video class="video clip" title="Clip" lang="en" dir="ltr" data-evil="x" src="/movie.mp4" poster="/poster.jpg" controls width="640" height="360"></video>',
  '<audio class="audio" src="/audio.mp3" controls></audio>',
  '<picture><source class="srcset" srcset="/small.png 1x, https://cdn.example/large.png 2x, javascript:alert(4) 3x"></picture>',
  // Substack-shaped srcset: commas inside the URL are not separators.
  '<picture><source class="comma-srcset" type="image/webp" srcset="https://substackcdn.com/image/fetch/$s_!5FDb!,w_424,c_limit,f_webp,q_auto:good/https%3A%2F%2Fsubstack-post-media.s3.amazonaws.com%2Fpublic%2Fimages%2Fx.png 424w, https://substackcdn.com/image/fetch/$s_!5FDb!,w_848,c_limit,f_webp,q_auto:good/https%3A%2F%2Fsubstack-post-media.s3.amazonaws.com%2Fpublic%2Fimages%2Fx.png 848w"><img src="https://substackcdn.com/image/fetch/$s_!5FDb!,w_1456,c_limit,f_auto,q_auto:good/https%3A%2F%2Fsubstack-post-media.s3.amazonaws.com%2Fpublic%2Fimages%2Fx.png"></picture>',
  '<blockquote class="quote" cite="/source"><p>Quote</p></blockquote>',
  '<img class="eager" src="/eager.png" loading="eager">',
  '<img class="blank-title" src="/blank-title.png" title="">',
  '<img src="javascript:alert(3)">',
  // xkcd's shape: the image title is the joke (Miniflux's add_image_title).
  '<img class="comic" src="https://imgs.xkcd.com/comics/standards.png" alt="Alt kept" title="Alt text: the comic joke">',
  // A second joke without an alt: "no alt" is an empty alt, never invented.
  '<img class="second-comic" src="https://imgs.xkcd.com/comics/other.png" title="Alt text: the second joke">',
  // Whitespace and fragments: a blank href is dropped, a fragment is kept.
  '<a class="spaced" href="   ">spaced</a>',
  '<a class="fragment" href="#quote">frag</a>',
  // A comma is part of a URL, not a candidate separator (that is srcset's job).
  '<a class="commas" href="/a,b">commas</a>',
  // A URL the parser refuses is left as written, not dropped or invented.
  '<a class="broken" href="http://[">broken</a>',
  // <base> would re-target every relative URL above — it never survives.
  '<base href="https://evil.example/">',
  '<picture><source class="squeezed" srcset="/small.png  1x"></picture>',
  '<picture><source class="evil-only" srcset="javascript:alert(5)"></picture>',
  // A title without an image is not a caption; a blank title is not a joke.
  '<img class="no-src" title="Caption?">',
  '<img class="spaced-title" src="/s.png" title="   ">',
  // Non-YouTube embeds vanish; a YouTube one with no extras has no extras.
  '<iframe src="https://vimeo.com/123"></iframe>',
  '<iframe src="https://www.youtube.com/watch?v=AAAAAAAAAAA"></iframe>',
].join('')

let server: ReturnType<typeof spawn> | undefined
let fixtureDbPath = ''

beforeAll(async () => {
  if (!enabled) return
  // A server left behind by an interrupted run would silently serve *its*
  // database — the suite would read another run's state and fail in ways that
  // look like application bugs.
  const leftover = await fetch(`${BASE}/health`).then(
    (res) => res.ok,
    () => false,
  )
  if (leftover) throw new Error(`port ${PORT} is already serving — kill the leftover server first`)
  const dbPath = join(mkdtempSync(join(tmpdir(), 'webview-db-')), 'reader.sqlite')
  fixtureDbPath = dbPath
  const handle = openDatabase(dbPath)
  const now = epochMs(Date.now())
  const userId = newUserId(now)
  handle.sqlite.run(
    'INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)',
    [userId, 'spiffy', Bun.password.hashSync('correct-horse', { algorithm: 'argon2id' }), now],
  )
  handle.sqlite.run('INSERT INTO categories (id, user_id, title, created_at) VALUES (?, ?, ?, ?)', [
    newCategoryId(now),
    userId,
    'Tech',
    now,
  ])
  const feedId = newFeedId(now)
  handle.sqlite.run(
    'INSERT INTO feeds (id, user_id, category_id, title, feed_url, site_url, created_at) VALUES (?, ?, (SELECT id FROM categories), ?, ?, ?, ?)',
    [feedId, userId, 'Blog', 'https://example.com/feed', 'https://example.com/', now],
  )
  // A hostile TITLE, not just hostile content: titles are rendered as text, so
  // nothing here may become markup or execute. (TITLE-XSS-MARKER locates it.)
  const HOSTILE_TITLE = '<img src=x onerror="window.__titleXss=1"> TITLE-XSS-MARKER'
  // Tags are feed text too. One is markup, and five of them overflow the chip
  // row (TAG_CHIPS = 4), so the fifth becomes a count.
  const HOSTILE_TAGS = JSON.stringify([
    'notes',
    'link',
    'book',
    '<img src=x onerror="window.__tagXss=1">',
    'spare',
  ])
  handle.sqlite.run(
    `INSERT INTO entries (id, user_id, feed_id, hash, title, url, content, tags, published_at, created_at, changed_at)
     VALUES (?, ?, ?, 'h1', ?, 'https://xkcd.com/927/', ?, ?, ?, ?, ?)`,
    [newEntryId(now), userId, feedId, HOSTILE_TITLE, HOSTILE_HTML, HOSTILE_TAGS, now, now, now],
  )
  // A window's worth of plain rows (VIEW_PAGE_SIZE = 100) so the sentinel has a
  // second page to pull and auto-read has entries to scroll past.
  const insert = handle.sqlite.prepare(
    `INSERT INTO entries (id, user_id, feed_id, hash, title, content, published_at, created_at, changed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  for (let i = 1; i <= 119; i++) {
    // The entry at #50 carries a titled image on a NON-comic URL: the rewrite
    // must leave it alone (the rule keys off the entry's domain). #50 is inside
    // the first window whichever way the list is ordered.
    const content =
      i === 50
        ? '<p>body</p><img src="https://example.com/x.png" title="Not a comic">'
        : i === 119
          ? // The last row is where the sink-fallback tests scroll: it carries an
            // image (embed hints) and live handler/script bait (sanitization).
            '<p>body</p><img class="late-img" src="https://example.com/late.png"><b onclick="window.__fallbackXss=1">bold</b><script>window.__fallbackXss=2</script>'
          : '<p>body</p>'
    insert.run(
      newEntryId(now),
      userId,
      feedId,
      `plain-${i}`,
      `Plain ${i}`,
      content,
      now + i * 1000,
      now,
      now,
    )
  }
  handle.sqlite.run('UPDATE feeds SET parsing_error_count = 1 WHERE id = ?', [feedId])
  // Searches in this suite must have rows to find: the index is app-maintained
  // (imports and the fetch pipeline call the sync), and these inserts bypassed it.
  rebuildEntrySearch(handle.sqlite)
  handle.sqlite.close()

  server = spawn('bun', ['server.ts'], {
    env: {
      ...process.env,
      READER_DB_PATH: dbPath,
      PORT: String(PORT),
      SESSION_SECRET: 'webview-smoke',
      NODE_ENV: 'production',
      SCHEDULER_ENABLED: '0',
    },
    stdio: 'ignore',
  })
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(`${BASE}/health`)
      if (res.ok) break
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100))
  }
})

afterAll(() => {
  if (typeof Bun !== 'undefined' && 'WebView' in Bun) Bun.WebView.closeAll()
  server?.kill()
})

const it = enabled ? test : test.skip

/** Poll a page-side expression until it is truthy (or the deadline passes). */
const until = (script: string, timeoutMs = 15_000): string => `
  (() => {
    const deadline = Date.now() + ${timeoutMs}
    return new Promise((resolve) => {
      const tick = () => {
        const v = (() => { ${script} })()
        if (v) return resolve(v)
        if (Date.now() > deadline) return resolve(v)
        setTimeout(tick, 100)
      }
      tick()
    })
  })()
`

/**
 * A deliberately simple HTTP cache in front of the app.
 *
 * This is the stale-document failure made deterministic. A real browser may or
 * may not reuse a document heuristically; a CDN configured with "cache
 * everything" will, and so will some tab-restore paths. The proxy replays a
 * document only when the response gave it permission to store it (no
 * `no-cache`/`no-store`/`must-revalidate`/`max-age=0`), so the header contract
 * is what the test exercises.
 */
const startCacheProxy = (upstream: string) => {
  let staleHits = 0
  const store = new Map<string, { status: number; headers: Headers; body: ArrayBuffer }>()
  const mayStore = (cacheControl: string | null): boolean => {
    if (!cacheControl) return true
    const value = cacheControl.toLowerCase()
    return (
      !value.includes('no-store') &&
      !value.includes('no-cache') &&
      !value.includes('must-revalidate') &&
      !/(^|,)\s*max-age=0\b/.test(value)
    )
  }

  const proxy = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      const key = url.pathname + url.search
      const isDocument =
        req.method === 'GET' &&
        !url.pathname.startsWith('/_server') &&
        !url.pathname.startsWith('/assets') &&
        !url.pathname.startsWith('/api/')

      if (isDocument) {
        const hit = store.get(key)
        if (hit) {
          staleHits++
          return new Response(hit.body.slice(0), {
            status: hit.status,
            headers: new Headers(hit.headers),
          })
        }
      }

      const upstreamResponse = await fetch(`${upstream}${key}`, {
        method: req.method,
        headers: req.headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : req.body,
        redirect: 'manual',
      })
      const body = await upstreamResponse.arrayBuffer()
      const headers = new Headers(upstreamResponse.headers)
      if (
        isDocument &&
        upstreamResponse.status === 200 &&
        (headers.get('content-type') ?? '').includes('text/html') &&
        mayStore(headers.get('cache-control'))
      ) {
        store.set(key, { status: upstreamResponse.status, headers, body: body.slice(0) })
      }
      return new Response(body, { status: upstreamResponse.status, headers })
    },
  })

  return {
    base: `http://localhost:${proxy.port}`,
    hits: () => staleHits,
    reset: () => {
      staleHits = 0
    },
    stop: () => proxy.stop(true),
  }
}

/**
 * Signs the fixture account in through the real login form.
 *
 * The suite used to call the SvelteKit `/api/login` endpoint directly. Those
 * endpoints are gone — every read and mutation is a Solid start-mode server
 * function now, and its wire protocol is internal. Driving the form with real
 * input (a programmatic `.value =` does not reach Solid's handler) is both more
 * faithful and immune to that protocol changing.
 */
/** The fixture's only feed, read from the database so the URL is stable even
 *  when the sidebar hides it (hideEmptyFeeds, everything read). */
const fixtureFeedId = (): string => {
  const handle = openDatabase(fixtureDbPath)
  const row = handle.sqlite.query('SELECT id FROM feeds LIMIT 1').get() as { id: string }
  handle.sqlite.close()
  return row.id
}

/** Everything unread again — tests share one database, and a reading-surface
 *  test needs rows to read. */
const restoreUnread = (): void => {
  const handle = openDatabase(fixtureDbPath)
  handle.sqlite.run('UPDATE entries SET read_at = NULL, removed_at = NULL')
  handle.sqlite.close()
}

/** Wait for a mark-read write to land, so a later history navigation reads it. */
const waitForReadRows = async (): Promise<void> => {
  for (let i = 0; i < 50; i++) {
    const handle = openDatabase(fixtureDbPath)
    const n = (
      handle.sqlite.query('SELECT count(*) AS n FROM entries WHERE read_at IS NOT NULL').get() as {
        n: number
      }
    ).n
    handle.sqlite.close()
    if (n > 0) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error('mark-read did not reach the database')
}

/** The fallback tests scroll the list to its last row; the scroll position is
 *  persisted per view, so it must not outlive the test or the next one opens
 *  the list at the bottom and windowing mounts only the tail. */
const clearScrollMemory = async (view: Bun.WebView): Promise<void> => {
  await view.evaluate(`
    (() => {
      sessionStorage.removeItem('mf-scroll')
      sessionStorage.removeItem('mf-scroll:2')
      return true
    })()
  `)
}

/** Open a feed's reading view. Replaces `navigate("/")`, which is now the home
 *  page (links, not entries). */
const openFeedView = async (
  view: Bun.WebView,
  feedId = fixtureFeedId(),
  base = BASE,
): Promise<void> => {
  await view.navigate(`${base}/?feed=${feedId}`)
  await view.evaluate(
    until('const n = document.querySelectorAll("[data-entry-id]").length; return n > 0 ? n : 0'),
  )
}

const signIn = async (view: Bun.WebView, base = BASE): Promise<void> => {
  await view.navigate(`${base}/login`)

  // Chrome is spawned once per process and keeps its cookie store, so a later
  // test's fresh WebView may already be signed in — in which case /login
  // redirects to the reader and there is no form to fill.
  const landed = await view.evaluate(`
    (() => {
      const deadline = Date.now() + 10000
      return new Promise((resolve) => {
        const tick = () => {
          if (document.querySelector('input[name="username"]')) return resolve('login')
          if (document.querySelector('[data-testid="feed-menu-trigger"]')) return resolve('reader')
          if (Date.now() > deadline) return resolve('none')
          setTimeout(tick, 50)
        }
        tick()
      })
    })()
  `)
  if (landed === 'reader') return
  if (landed !== 'login') throw new Error(`login page did not render (got ${landed})`)

  await view.click('input[name="username"]')
  await view.type('spiffy')
  await view.click('input[name="password"]')
  await view.type('correct-horse')
  await view.click('button[type="submit"]')

  // The reader shell mounts after the login RPC resolves and the router lands on /.
  const ready = await view.evaluate(`
    (() => {
      const deadline = Date.now() + 10000
      return new Promise((resolve) => {
        const tick = () => {
          const shell = document.querySelector('[data-testid="feed-menu-trigger"]')
          const sidebar = document.querySelector('[data-testid="feed-panel"]')
          if (shell && sidebar) return resolve(true)
          if (Date.now() > deadline) return resolve(false)
          setTimeout(tick, 50)
        }
        tick()
      })
    })()
  `)
  if (!ready) throw new Error('reader did not render after sign-in')
}

it('display pipeline sanitizes hostile HTML in a real browser', async () => {
  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    await openFeedView(view)
    // Wait for the entry card to fetch and sink its body.
    await view.evaluate(`
      (() => {
        const deadline = Date.now() + 5000
        return new Promise((resolve) => {
          const tick = () => {
            const content = document.querySelector('.reading')
            if ((content && content.childNodes.length > 0) || Date.now() > deadline) return resolve(true)
            setTimeout(tick, 50)
          }
          tick()
        })
      })()
    `)

    const report = (await view.evaluate(`
      (() => {
        const content = document.querySelector('.reading')
        const link = content && content.querySelector('a')
        return {
          sink: typeof Element.prototype.setHTML === 'function' ? 'setHTML' : 'dompurify',
          probe: (() => {
            const out = {}
            try {
              const a = document.createElement('div')
              a.setHTML('<lite-youtube videoid="x"></lite-youtube><b onclick="y">z</b>', {
                sanitizer: new Sanitizer({
                  elements: ['lite-youtube', 'b'],
                  attributes: { 'lite-youtube': ['videoid'], b: [] },
                  allowCustomElements: true,
                }),
              })
              out.policyShape = a.innerHTML
            } catch (e) {
              out.policyError = String(e)
            }
            const b = document.createElement('div')
            b.setHTML('<lite-youtube videoid="x"></lite-youtube><a href="https://x.example/y">z</a>')
            out.defaultShape = b.innerHTML
            const c = document.createElement('div')
            c.setHTML('<lite-youtube videoid="x"></lite-youtube>', {
              sanitizer: new Sanitizer({
                elements: [{ name: 'lite-youtube', attributes: ['videoid'] }, 'b'],
                allowCustomElements: true,
              }),
            })
            out.elementObjectsShape = c.innerHTML
            const d = document.createElement('div')
            d.setHTML('<foo-bar>x</foo-bar><b>ok</b>', {
              sanitizer: new Sanitizer({
                elements: [{ name: 'lite-youtube', attributes: ['videoid'] }, 'b'],
                allowCustomElements: true,
              }),
            })
            out.unlistedCustomAllowed = d.innerHTML
            const e = document.createElement('div')
            e.setHTML('<foo-bar>x</foo-bar><lite-youtube videoid="y"></lite-youtube><b>ok</b>', {
              sanitizer: new Sanitizer({
                elements: [{ name: 'lite-youtube', attributes: ['videoid'] }, 'b'],
                allowCustomElements: false,
              }),
            })
            out.customFalseShape = e.innerHTML
            return out
          })(),
          contentHtml: content ? content.innerHTML : null,
          path: location.pathname,
          articles: document.querySelectorAll('article').length,
          mainText: (document.querySelector('main') || document.body).innerText.slice(0, 200),
          diag: window.__diag || null,
          sidebarPanel: !!document.querySelector('[data-testid="feed-panel"]'),
          sections: document.querySelector('[data-testid="feed-panel"]')?.textContent?.includes('Sections') ?? false,
          hasLatest: document.querySelector('[data-testid="feed-panel"]')?.textContent?.includes('Latest') ?? false,
          hasStarred: document.querySelector('[data-testid="feed-panel"]')?.textContent?.includes('Starred') ?? false,
          hasBrand: document.body.textContent?.includes('spfy rss') ?? false,
          feedMenu: !!document.querySelector('[data-testid="feed-menu-trigger"]'),
          bodyOverflow: getComputedStyle(document.body).overflow,
          documentScrolls: (document.scrollingElement?.scrollHeight ?? 0) > window.innerHeight + 1,
          listScrolls: (() => {
            const el = document.querySelector('[data-testid="entry-scroll"]')
            if (!el) return false
            el.scrollTop = 50
            return el.scrollTop > 0
          })(),
          sinkFallback: !!content && content.hasAttribute('data-sink-fallback'),
          sinkError: content ? content.getAttribute('data-sink-error') : null,
          hasScript: !!content && !!content.querySelector('script'),
          hasOnclick: !!content && !!content.querySelector('[onclick]'),
          hasJsUrl: !!content && Array.from(content.querySelectorAll('img')).some((i) => (i.getAttribute('src') || '').startsWith('javascript:')),
          imgLoading: content?.querySelector('img:not([class])')?.getAttribute('loading') ?? null,
          hasLiteYoutube: !!content && !!content.querySelector('lite-youtube'),
          liteVideoId: content && content.querySelector('lite-youtube') ? content.querySelector('lite-youtube').getAttribute('videoid') : null,
          liteParams: content?.querySelector('lite-youtube')?.getAttribute('params') ?? null,
          liteTitle: content?.querySelector('lite-youtube')?.getAttribute('title') ?? null,
          // The element existing is not enough: the lite-youtube-embed module must
          // have been imported, or the custom element never upgrades and nothing
          // renders. It builds light DOM (a play button), not a shadow root.
          liteDefined: !!customElements.get('lite-youtube'),
          liteUpgraded: !!(content && content.querySelector('lite-youtube .lyt-playbtn')),
          // …and its stylesheet must be loaded too: the package ships the CSS as a
          // separate file (its "style" field), unstyled the poster never appears.
          // …and the package's stylesheet must be applied: it ships the CSS as a
          // separate file (its "style" field). Unstyled, the element stays
          // display:inline with no poster — just a bare "Play" button.
          liteStyled: (() => {
            const el = content && content.querySelector('lite-youtube')
            return !!el && getComputedStyle(el).display === 'block'
          })(),
          // Miniflux's add_image_title: the comic image's title (xkcd's joke)
          // becomes a visible caption, and the tooltip is dropped.
          comicCaption: content ? (content.querySelector('figcaption')?.textContent ?? null) : null,
          comicImgTitle: content?.querySelector('figure img')?.getAttribute('title') ?? null,
          // Titles are text: a hostile title must not create elements or run.
          titleText: (() => {
            const a = [...document.querySelectorAll('.msubject')].find((el) =>
              (el.textContent ?? '').includes('TITLE-XSS-MARKER'),
            )
            return a ? a.textContent : null
          })(),
          titleImg: !!document.querySelector('.msubject img'),
          titleXss: !!window.__titleXss,
          // Tags sit on the byline as plain text; the overflow is a count.
          tagText: document.querySelector('[data-testid="entry-tags"]')?.textContent ?? null,
          tagImg: !!document.querySelector('[data-testid="entry-tags"] img'),
          tagXss: !!window.__tagXss,
          linkHref: link ? link.getAttribute('href') : null,
          linkRel: link ? link.getAttribute('rel') : null,
          linkTarget: link ? link.getAttribute('target') : null,
          emptyLinkHref: content?.querySelector('.empty-link')?.getAttribute('href') ?? null,
          videoSrc: content?.querySelector('.video')?.getAttribute('src') ?? null,
          videoPoster: content?.querySelector('.video')?.getAttribute('poster') ?? null,
          videoControls: content?.querySelector('.video')?.hasAttribute('controls') ?? false,
          audioSrc: content?.querySelector('.audio')?.getAttribute('src') ?? null,
          sourceSrcset: content?.querySelector('.srcset')?.getAttribute('srcset') ?? null,
          commaSrcset: content?.querySelector('.comma-srcset')?.getAttribute('srcset') ?? null,
          quoteCite: content?.querySelector('.quote')?.getAttribute('cite') ?? null,
          videoClass: content?.querySelector('.video')?.getAttribute('class') ?? null,
          videoTitle: content?.querySelector('.video')?.getAttribute('title') ?? null,
          videoLang: content?.querySelector('.video')?.getAttribute('lang') ?? null,
          videoDir: content?.querySelector('.video')?.getAttribute('dir') ?? null,
          videoDataEvil: content?.querySelector('.video')?.getAttribute('data-evil') ?? null,
          eagerLoading: content?.querySelector('.eager')?.getAttribute('loading') ?? null,
          figureCount: content?.querySelectorAll('figure').length ?? 0,
          figureAlts: content ? Array.from(content.querySelectorAll('figure img')).map((i) => i.getAttribute('alt')) : null,
          noSrcWrapped: !!(content && content.querySelector('img.no-src')?.closest('figure')),
          spacedTitleWrapped: !!(content && content.querySelector('img.spaced-title')?.closest('figure')),
          iframeCount: content?.querySelectorAll('iframe').length ?? 0,
          liteCount: content?.querySelectorAll('lite-youtube').length ?? 0,
          liteSecondParams: content?.querySelectorAll('lite-youtube')[1]?.hasAttribute('params') ?? false,
          liteSecondTitle: content?.querySelectorAll('lite-youtube')[1]?.hasAttribute('title') ?? false,
          spacedHref: content?.querySelector('a.spaced')?.hasAttribute('href') ?? null,
          fragmentHref: content?.querySelector('a.fragment')?.getAttribute('href') ?? null,
          commaHref: content?.querySelector('a.commas')?.getAttribute('href') ?? null,
          brokenHref: content?.querySelector('a.broken')?.getAttribute('href') ?? null,
          baseCount: content?.querySelectorAll('base').length ?? 0,
          squeezedSrcset: content?.querySelector('source.squeezed')?.getAttribute('srcset') ?? null,
          evilOnlySrcset: content?.querySelector('source.evil-only')?.getAttribute('srcset') ?? null,
          warnEmoji: /\\u26A0\\uFE0F/.test(document.body.textContent ?? ''),
          warnBare: /\\u26A0(?!\\uFE0F)/.test(document.body.textContent ?? ''),
        }
      })()
    `)) as {
      sink: string
      probe: Record<string, string>
      contentHtml: string | null
      sinkFallback: boolean
      sinkError: string | null
      path: string
      articles: number
      mainText: string
      diag: unknown
      sidebarPanel: boolean
      sections: boolean
      hasLatest: boolean
      hasStarred: boolean
      hasBrand: boolean
      feedMenu: boolean
      bodyOverflow: string
      documentScrolls: boolean
      listScrolls: boolean
      hasScript: boolean
      hasOnclick: boolean
      hasJsUrl: boolean
      imgLoading: string | null
      hasLiteYoutube: boolean
      liteVideoId: string | null
      liteParams: string | null
      liteTitle: string | null
      liteDefined: boolean
      liteUpgraded: boolean
      liteStyled: boolean
      comicCaption: string | null
      comicImgTitle: string | null
      titleText: string | null
      titleImg: boolean
      titleXss: boolean
      tagText: string | null
      tagImg: boolean
      tagXss: boolean
      linkHref: string | null
      linkRel: string | null
      linkTarget: string | null
      emptyLinkHref: string | null
      videoSrc: string | null
      videoPoster: string | null
      videoControls: boolean
      audioSrc: string | null
      sourceSrcset: string | null
      commaSrcset: string | null
      quoteCite: string | null
      videoClass: string | null
      videoTitle: string | null
      videoLang: string | null
      videoDir: string | null
      videoDataEvil: string | null
      eagerLoading: string | null
      figureCount: number
      figureAlts: (string | null)[] | null
      noSrcWrapped: boolean
      spacedTitleWrapped: boolean
      iframeCount: number
      liteCount: number
      liteSecondParams: boolean
      liteSecondTitle: boolean
      spacedHref: boolean | null
      fragmentHref: string | null
      commaHref: string | null
      brokenHref: string | null
      baseCount: number
      squeezedSrcset: string | null
      evilOnlySrcset: string | null
      warnEmoji: boolean
      warnBare: boolean
    }

    console.log(`display sink under test: ${report.sink}`)
    console.log('sanitizer probe:', JSON.stringify(report.probe))
    console.log(
      'content html:',
      JSON.stringify(report.contentHtml),
      'fallback:',
      report.sinkFallback,
      'error:',
      report.sinkError,
      'path:',
      report.path,
    )
    console.log(
      'diag:',
      JSON.stringify(report.diag),
      'articles:',
      report.articles,
      'main:',
      JSON.stringify(report.mainText),
    )
    const pencil = (await view.evaluate(`
      (() => {
        const b = document.querySelector('button[title="Edit feed"]')
        if (!b) return { exists: false }
        const r = b.getBoundingClientRect()
        const cs = getComputedStyle(b)
        return { exists: true, w: r.width, h: r.height, x: r.x, y: r.y, opacity: cs.opacity, display: cs.display, visibility: cs.visibility, text: b.textContent }
      })()
    `)) as Record<string, unknown>
    console.log('pencil probe:', JSON.stringify(pencil))
    // Click the hover-pencil: the edit form must open with the URL field focused.
    const editFocus = (await view.evaluate(`
      (() => {
        document.querySelector('button[title="Edit feed"]').click()
        return new Promise((resolve) => {
          const deadline = Date.now() + 2000
          const tick = () => {
            const input = document.querySelector('dialog[open] #feed-url')
            if (input && document.activeElement === input) return resolve({ found: true, focused: true })
            if (Date.now() > deadline) return resolve({ found: !!input, focused: false })
            setTimeout(tick, 25)
          }
          tick()
        })
      })()
    `)) as { found: boolean; focused: boolean }
    console.log('edit focus probe:', JSON.stringify(editFocus))
    expect(report.hasScript).toBe(false) // <script> stripped
    // The chrome itself — the navbar and sidebar the old app had (regression
    // guard for the port: these must survive any future restyle pass).
    expect(report.sidebarPanel).toBe(true) // FeedPanel aside present
    expect(report.sections).toBe(true) // "Sections" heading
    expect(report.hasLatest).toBe(false) // no aggregate row: home is a link list
    expect(report.hasStarred).toBe(true) // Starred row
    expect(report.hasBrand).toBe(true) // "spfy rss" brand
    expect(report.feedMenu).toBe(true) // feed-menu trigger (per-feed options)
    // Scrolling contract: the document never scrolls; the panes do. Auto-read's
    // scroll listener, next/prev scrollToEntry and the sidebar all ride on it.
    expect(report.bodyOverflow).toBe('hidden')
    expect(report.documentScrolls).toBe(false)
    expect(report.listScrolls).toBe(true)
    expect(editFocus.focused).toBe(true) // edit form opens with the URL field focused
    expect(report.hasOnclick).toBe(false) // event handlers stripped
    expect(report.hasJsUrl).toBe(false) // javascript: URL stripped
    expect(report.imgLoading).toBe('lazy') // applyEmbedHints: the old lazyHtml pass
    expect(report.hasLiteYoutube).toBe(true) // YouTube iframe → custom element
    expect(report.liteVideoId).toBe('dQw4w9WgXcQ')
    expect(report.liteParams).toBe('start=42')
    expect(report.liteTitle).toBe('Feed video')
    expect(report.liteDefined).toBe(true) // lite-youtube-embed imported (defines the element)
    expect(report.liteUpgraded).toBe(true) // …so the preview actually rendered
    expect(report.liteStyled).toBe(true) // …and its stylesheet loaded (poster visible)
    expect(report.comicCaption).toBe('Alt text: the comic joke') // xkcd alt text rendered
    expect(report.comicImgTitle).toBe(null) // …and the tooltip dropped (MF parity)
    // A title is never markup: the tag stays text, no element appears, nothing runs.
    expect(report.titleText).toContain('<img src=x onerror=')
    expect(report.titleImg).toBe(false)
    expect(report.titleXss).toBe(false)
    // Tags: the feed's own words, inline on the byline as text. A hostile one
    // creates nothing, and the fifth becomes a count instead of a fifth label.
    expect(report.tagText).toBe('notes, link, book, <img src=x onerror="window.__tagXss=1"> +1')
    expect(report.tagImg).toBe(false)
    expect(report.tagXss).toBe(false)
    expect(report.linkHref).toBe('https://example.com/relative') // relative → absolute against feed base
    expect(report.linkRel).toBe('noopener noreferrer')
    expect(report.linkTarget).toBe('_blank')
    expect(report.emptyLinkHref).toBe(null)
    expect(report.videoSrc).toBe('https://example.com/movie.mp4')
    expect(report.videoPoster).toBe('https://example.com/poster.jpg')
    expect(report.videoControls).toBe(true)
    expect(report.audioSrc).toBe('https://example.com/audio.mp3')
    expect(report.sourceSrcset).toBe(
      'https://example.com/small.png 1x, https://cdn.example/large.png 2x',
    )
    expect(report.commaSrcset).toBe(
      'https://substackcdn.com/image/fetch/$s_!5FDb!,w_424,c_limit,f_webp,q_auto:good/https%3A%2F%2Fsubstack-post-media.s3.amazonaws.com%2Fpublic%2Fimages%2Fx.png 424w, https://substackcdn.com/image/fetch/$s_!5FDb!,w_848,c_limit,f_webp,q_auto:good/https%3A%2F%2Fsubstack-post-media.s3.amazonaws.com%2Fpublic%2Fimages%2Fx.png 848w',
    )
    expect(report.quoteCite).toBe('https://example.com/source')
    expect(report.videoClass).toBe('video clip')
    expect(report.videoTitle).toBe('Clip')
    expect(report.videoLang).toBe('en')
    expect(report.videoDir).toBe('ltr')
    expect(report.videoDataEvil).toBe(null)
    expect(report.eagerLoading).toBe('eager') // an explicit hint is never overwritten
    expect(report.figureCount).toBe(2) // one figure per joke; a blank title is not one
    expect(report.figureAlts).toEqual(['Alt kept', '']) // a real alt survives; no alt stays empty
    expect(report.noSrcWrapped).toBe(false) // no image, no caption
    expect(report.spacedTitleWrapped).toBe(false) // a blank title is not a joke
    expect(report.iframeCount).toBe(0) // the policy strips ordinary iframes
    expect(report.liteCount).toBe(2) // only YouTube embeds become lite-youtube
    expect(report.liteSecondParams).toBe(false) // no params in the URL, no attribute
    expect(report.liteSecondTitle).toBe(false) // no title on the iframe, no attribute
    expect(report.spacedHref).toBe(false) // a whitespace-only href is dropped
    expect(report.fragmentHref).toBe('#quote') // in-page fragments are left as written
    expect(report.commaHref).toBe('https://example.com/a,b') // a comma is part of a URL
    expect(report.brokenHref).toBe('http://[') // an unparseable URL is kept as written
    expect(report.baseCount).toBe(0) // <base> never re-targets the URLs above
    expect(report.squeezedSrcset).toBe('https://example.com/small.png 1x') // whitespace normalized
    expect(report.evilOnlySrcset).toBe(null) // nothing safe left, nothing left at all
    // fetch-error glyph: yellow ⚠️ (emoji presentation), never a bare/text ⚠ (renders red).
    expect(report.warnEmoji).toBe(true)
    expect(report.warnBare).toBe(false)
  } finally {
    await view.close()
  }
}, 30_000)

/**
 * The sink has two fallbacks a healthy engine never reaches: the policy config
 * being refused, and no `setHTML` at all. Each test breaks the engine on
 * purpose after load, then scrolls the last row into view — windowing keeps
 * off-screen rows unmounted, so that body is transformed and sunk through the
 * fallback under test.
 */
it('display pipeline falls back to the engine default sanitizer when the policy config is refused', async () => {
  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    restoreUnread()
    await openFeedView(view)
    await view.evaluate(`
      (() => {
        globalThis.Sanitizer = class Refused { constructor() { throw new Error('config refused') } }
        return true
      })()
    `)
    // Keep scrolling to the bottom until a row mounted after the override has
    // been sunk: the second page appends after the first scroll, so one scroll
    // is a race. The engine's DEFAULT sanitizer drops images outright, so it is
    // the marker on the body — not an image inside it — that says which sink ran.
    const raw = (await view.evaluate(
      until(`
      const el = document.querySelector('[data-testid="entry-scroll"]')
      el.scrollTop = el.scrollHeight
      const body = [...document.querySelectorAll('[data-entry-id]')]
        .map((card) => card.querySelector('.reading'))
        .find((b) => b && b.hasAttribute('data-sink-fallback'))
      if (!body) return 0
      return JSON.stringify({
        fallback: body.getAttribute('data-sink-fallback'),
        error: body.getAttribute('data-sink-error'),
        length: body.innerHTML.length,
        text: body.textContent.slice(0, 20),
        hasScript: !!body.querySelector('script'),
        hasOnclick: !!body.querySelector('[onclick]'),
        xss: !!window.__fallbackXss,
      })
    `),
    )) as string | 0
    const report = JSON.parse(String(raw)) as {
      fallback: string | null
      error: string | null
      length: number
      text: string
      hasScript: boolean
      hasOnclick: boolean
      xss: boolean
    }

    expect(report.fallback).toBe('') // the refusal is recorded, as an empty marker…
    expect(report.error).toContain('config refused') // …with its reason
    expect(report.length).toBeGreaterThan(0) // …and the body still lands
    expect(report.text).toContain('body')
    expect(report.hasScript).toBe(false) // the default sanitizer is still a sanitizer
    expect(report.hasOnclick).toBe(false)
    expect(report.xss).toBe(false)
  } finally {
    // The auto-read marks this test's scroll left in flight must land before
    // the reset, or they arrive after it and re-read rows the next test needs.
    await new Promise((resolve) => setTimeout(resolve, 300))
    restoreUnread()
    await clearScrollMemory(view)
    await view.close()
  }
}, 30_000)

it('display pipeline falls back to DOMPurify when the engine has no setHTML', async () => {
  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    restoreUnread()
    await openFeedView(view)
    await view.evaluate(`
      (() => {
        delete Element.prototype.setHTML
        return true
      })()
    `)
    // The same polled scroll: the last row mounts once its page is appended.
    const raw = (await view.evaluate(
      until(`
      const el = document.querySelector('[data-testid="entry-scroll"]')
      el.scrollTop = el.scrollHeight
      const img = document.querySelector('img.late-img')
      if (!img) return 0
      const body = img.closest('.reading')
      return JSON.stringify({
        sink: typeof Element.prototype.setHTML === 'function' ? 'setHTML' : 'dompurify',
        fallback: body.getAttribute('data-sink-fallback'),
        length: body.innerHTML.length,
        hasScript: !!body.querySelector('script'),
        hasOnclick: !!body.querySelector('[onclick]'),
        imgLoading: body.querySelector('img')?.getAttribute('loading') ?? null,
        xss: !!window.__fallbackXss,
      })
    `),
    )) as string | 0
    const report = JSON.parse(String(raw)) as {
      sink: string
      fallback: string | null
      length: number
      hasScript: boolean
      hasOnclick: boolean
      imgLoading: string | null
      xss: boolean
    }

    expect(report.sink).toBe('dompurify') // this fallback really is the one under test
    expect(report.fallback).toBeNull() // it records nothing: the output is the proof
    expect(report.length).toBeGreaterThan(0)
    expect(report.hasScript).toBe(false)
    expect(report.hasOnclick).toBe(false)
    expect(report.xss).toBe(false)
    expect(report.imgLoading).toBe('lazy') // …and hints apply here too
  } finally {
    // The auto-read marks this test's scroll left in flight must land before
    // the reset, or they arrive after it and re-read rows the next test needs.
    await new Promise((resolve) => setTimeout(resolve, 300))
    restoreUnread()
    await clearScrollMemory(view)
    await view.close()
  }
}, 30_000)

it('reading behaviours: windowing, auto-read on scroll, and click semantics', async () => {
  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    // Shared fixture: the row states are part of the assertions here, so start
    // from "nothing read" rather than from whatever earlier tests left behind.
    restoreUnread()
    await openFeedView(view)

    const readState = (i: number): string =>
      `const a = document.querySelectorAll("article")[${i}]; return a && a.className.includes("bg-gray-100") ? "read" : "unread"`

    // First window only (VIEW_PAGE_SIZE), and nothing is read before the user
    // has scrolled — visibility alone marks nothing (old auto-read.spec).
    const firstWindow = (await view.evaluate(
      until('const n = document.querySelectorAll("article").length; return n > 0 ? n : 0'),
    )) as number
    console.log(
      'first window:',
      firstWindow,
      '| article 0:',
      await view.evaluate(`(() => { ${readState(0)} })()`),
    )
    expect(firstWindow).toBe(100)
    expect((await view.evaluate(`(() => { ${readState(0)} })()`)) as string).toBe('unread')

    // Scrolling to the sentinel pulls the next window (old pagination.spec).
    // Target the sentinel itself: the list's 100dvh bottom padding sits below
    // it, so jumping to scrollHeight overshoots the observer's rootMargin. Keep
    // nudging it into view — card heights shift as bodies land, so one computed
    // position sometimes leaves the sentinel just outside the margin.
    const scrolled = (await view.evaluate(`
        (async () => {
          const el = document.querySelector('[data-testid="entry-scroll"]')
          for (let i = 0; i < 20 && document.querySelectorAll('article').length <= 100; i++) {
            const s = document.getElementById('entry-sentinel')
            if (s) {
              const top = s.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop
              el.scrollTop = top - el.clientHeight + 100
            }
            await new Promise((r) => setTimeout(r, 100))
          }
          return Math.round(el.scrollTop)
        })()
      `)) as number
    const articles = (await view.evaluate(
      // More than the first window: the exact total depends on how many of the
      // fixture rows earlier tests left unread, so assert the paging, not 120.
      until('const n = document.querySelectorAll("article").length; return n > 100 ? n : 0'),
    )) as number
    console.log('scrolled to sentinel:', scrolled, '| windowed articles:', articles)
    expect(articles).toBeGreaterThan(100)

    // Auto-read: entries the scroll carried above the band are read, the ones
    // still below it are not.
    await view.evaluate(
      `(() => { const el = document.querySelector('[data-testid="entry-scroll"]'); el.scrollTop = 2400; return el.scrollTop })()`,
    )
    const firstAfter = (await view.evaluate(
      until(`${readState(0)} === "read" ? "read" : ""`),
    )) as string
    const farState = (await view.evaluate(`(() => { ${readState(115)} })()`)) as string
    console.log('auto-read:', firstAfter, '| far entry:', farState)
    expect(firstAfter).toBe('read')
    expect(farState).toBe('unread')

    // Click semantics (restored): a link click marks read; a card-body click
    // only toggles the fold. Use entries the scroll left below the band.
    const unreadIds = (await view.evaluate(`
        (() => [...document.querySelectorAll('article')]
          .filter((a) => !a.className.includes('bg-gray-100'))
          .slice(-2)
          .map((a) => a.getAttribute('data-entry-id')))()
      `)) as string[]
    expect(unreadIds.length).toBe(2)
    const [linkId, cardId] = unreadIds as [string, string]

    await view.evaluate(
      `(() => { document.querySelector('[data-entry-id="${linkId}"] a').click(); return true })()`,
    )
    const linkRead = (await view.evaluate(
      until(
        `const a = document.querySelector('[data-entry-id="${linkId}"]'); return a && a.className.includes("bg-gray-100") ? "read" : ""`,
      ),
    )) as string
    expect(linkRead).toBe('read')

    const cardState = (await view.evaluate(
      `(() => { const a = document.querySelector('[data-entry-id="${cardId}"]'); return a.className.includes('bg-gray-100') ? 'read' : 'unread' })()`,
    )) as string
    console.log('link click ->', linkRead, '| card-body click state:', cardState)
    expect(cardState).toBe('unread')
  } finally {
    await view.close()
  }
}, 45_000)

// A card that crosses the read line while auto-read is blocked must stay
// eligible: once the guard clears, the next scroll pass marks it read. The old
// tracker deleted each card on its first crossing, so these rows stayed unread
// for the rest of the session.
it('auto-read recovers cards crossed while the feed setting was off', async () => {
  restoreUnread()
  const feedId = fixtureFeedId()
  setFixturePrefs({ viewMode: 'expanded', hideReadItems: false, sort: 'oldest' })
  const resetPrefs = openDatabase(fixtureDbPath)
  resetPrefs.sqlite.run('DELETE FROM user_prefs WHERE scope = ?', ['user'])
  resetPrefs.sqlite.close()

  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    await clearScrollMemory(view)
    await openFeedView(view, feedId)
    await view.evaluate(until('return document.querySelectorAll("[data-entry-id]").length >= 20'))

    const toggleAutoRead = async (): Promise<string> => {
      await view.click('[data-testid="feed-menu-trigger"]')
      await view.evaluate(until(`return document.querySelector('dialog[open]') ? 1 : 0`))
      const label = (await view.evaluate(
        `(() => { const b = [...document.querySelectorAll('dialog[open] button')].find((x) => (x.textContent ?? '').includes('Auto-read')); return b ? b.textContent.trim() : '' })()`,
      )) as string
      await view.evaluate(
        `(() => { const b = [...document.querySelectorAll('dialog[open] button')].find((x) => (x.textContent ?? '').includes('Auto-read')); b.click(); return true })()`,
      )
      await view.evaluate(until(`return document.querySelector('dialog[open]') ? 0 : 1`))
      return label
    }

    expect(await toggleAutoRead()).toContain('Auto-read: enabled')
    await view.evaluate(
      `(() => { const el = document.querySelector('[data-testid="entry-scroll"]'); el.scrollTop = 2400; return el.scrollTop })()`,
    )
    await Bun.sleep(400)
    const crossed = (await view.evaluate(`(() => {
      const el = document.querySelector('[data-testid="entry-scroll"]')
      const rect = el.getBoundingClientRect()
      const line = rect.top + rect.height * 0.15
      return JSON.stringify([...document.querySelectorAll('[data-entry-id]')]
        .filter((a) => a.getBoundingClientRect().top < line && !a.className.includes('bg-gray-100'))
        .map((a) => a.dataset.entryId))
    })()`)) as string
    const crossedIds = JSON.parse(crossed) as string[]
    expect(crossedIds.length).toBeGreaterThan(0)

    expect(await toggleAutoRead()).toContain('Auto-read: disabled')
    await view.evaluate(
      `(() => { const el = document.querySelector('[data-testid="entry-scroll"]'); el.scrollTop = 2800; return el.scrollTop })()`,
    )
    const healed = (await view.evaluate(
      until(
        `const ids = ${JSON.stringify(crossedIds)}; return ids.every((id) => { const a = document.getElementById('entry-' + id); return a && a.className.includes('bg-gray-100') }) ? 'read' : ''`,
        5_000,
      ),
    )) as string
    expect(healed).toBe('read')
  } finally {
    await view.close()
    const cleanup = openDatabase(fixtureDbPath)
    cleanup.sqlite.run('DELETE FROM user_prefs WHERE scope IN (?, ?)', ['user', `feed:${feedId}`])
    cleanup.sqlite.close()
  }
}, 60_000)

it('URL shape survives the back button', async () => {
  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    await view.navigate(`${BASE}/`)

    const href = (await view.evaluate(`
        (() => {
          const a = [...document.querySelectorAll('a')].find((x) => (x.getAttribute('href') ?? '').includes('feed='))
          if (!a) return null
          a.click()
          return a.getAttribute('href')
        })()
      `)) as string | null
    await view.evaluate(until('return location.search.includes("feed=") ? 1 : 0'))
    const afterClick = (await view.evaluate(`location.pathname + location.search`)) as string

    await view.evaluate(`history.back()`)
    await view.evaluate(until('return location.search.includes("feed=") ? 0 : 1'))
    const afterBack = (await view.evaluate(`location.pathname + location.search`)) as string
    console.log('URL probe — link:', href, '| after click:', afterClick, '| after back:', afterBack)
    expect(afterClick).toContain('feed=')
    expect(afterBack).toBe('/')
  } finally {
    await view.close()
  }
}, 45_000)

it('header names a feed the sidebar hides (everything read, unread-only view)', async () => {
  // Read every entry in the fixture: the feed now has nothing unread, so the
  // sidebar drops it — the header must still name it (it showed "Feed <uuid>").
  const handle = openDatabase(fixtureDbPath)
  const feedId = (handle.sqlite.query('SELECT id FROM feeds LIMIT 1').get() as { id: string }).id
  handle.sqlite.run(
    'UPDATE entries SET read_at = published_at; UPDATE feeds SET parsing_error_count = 0',
  )
  handle.sqlite.close()

  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)

    await view.navigate(`${BASE}/?feed=${feedId}`)
    // Wait for the CORRECT label (the id fallback renders first, so a
    // non-empty check would resolve instantly).
    const label = (await view.evaluate(
      until(
        `const t = document.querySelector('[data-testid="feed-menu-trigger"]'); const v = t ? t.textContent.trim() : ''; return v.startsWith('Blog') ? v : ''`,
        5000,
      ),
    )) as string
    const finalLabel = (await view.evaluate(
      `(() => { const t = document.querySelector('[data-testid="feed-menu-trigger"]'); return t ? t.textContent.trim() : '' })()`,
    )) as string
    // The sidebar keeps the view's own feed even with nothing unread in it —
    // the server is asked for the current feed for exactly this reason.
    const sidebarText = (await view.evaluate(
      `(() => { const p = document.querySelector('[data-testid="feed-panel"]'); return p ? p.textContent : '' })()`,
    )) as string
    const sidebarAge = (await view.evaluate(
      `(() => {
        const a = document.querySelector('[data-testid="feed-panel"] a[href="/?feed=${feedId}"]')
        const c = a && a.closest('li') && a.closest('li').querySelector('[data-testid="feed-age"]')
        return c ? c.textContent.trim() : null
      })()`,
    )) as string | null
    console.log('header label:', JSON.stringify(finalLabel), '| resolved:', JSON.stringify(label))
    expect(sidebarText).toContain('Blog')
    expect(sidebarAge).toBe('')
    expect(finalLabel.startsWith('Blog')).toBe(true)
    expect(finalLabel.includes(feedId)).toBe(false)
  } finally {
    await view.close()
  }
}, 45_000)

it('search stays inside the open view, says so, and can be widened', async () => {
  // Searching from a feed is scoped to that feed by design. The scope has to be
  // visible and escapable: the URL carries `feed` and `search` at once.
  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    restoreUnread()
    await signIn(view)
    await openFeedView(view)
    const feedId = fixtureFeedId()

    await view.click('#reader-search')
    await view.type('Plain')

    const scoped = (await view.evaluate(
      until(
        `const s = location.search; return s.includes('search=Plain') && s.includes('feed=') ? location.pathname + s : ''`,
      ),
    )) as string
    expect(scoped).toContain(`feed=${feedId}`)
    expect(scoped).toContain('search=Plain')

    // The header states the scope instead of only "Search: Plain".
    const label = (await view.evaluate(
      until(
        `const t = document.querySelector('[data-testid="feed-menu-trigger"]'); const v = t ? t.textContent.trim() : ''; return v.includes('Search in Blog: Plain') ? v : ''`,
        5000,
      ),
    )) as string
    expect(label.length).toBeGreaterThan(0)

    // The Auto-read toggle is meaningless during a search (the row would claim
    // "enabled" while scroll auto-read is off), so it is not offered.
    const menuText = (await view.evaluate(
      `(() => { const d = document.querySelector('dialog'); return d ? d.textContent : '' })()`,
    )) as string
    expect(menuText).not.toContain('Auto-read')

    // Auto-read stays off in a search: scrolling matches must not mark them
    // read. The first page may still be on the wire, so wait for rows first.
    await view.evaluate(
      until('const n = document.querySelectorAll("article").length; return n > 0 ? n : 0'),
    )
    const readStates = `(() => [...document.querySelectorAll('article')]
        .slice(0, 5)
        .map((a) => a.className.includes('bg-gray-100') ? 'read' : 'unread'))()`
    expect(await view.evaluate(readStates)).not.toContain('read')

    await view.evaluate(`
        (async () => {
          const el = document.querySelector('[data-testid="entry-scroll"]')
          el.scrollTop = 2400
          await new Promise((resolve) => setTimeout(resolve, 1500))
          return el.scrollTop
        })()
      `)
    expect(await view.evaluate(readStates)).not.toContain('read')

    // The spinner answers "a read is on the wire for this view". A read for a
    // view you have left (or one issued before the app was interactive) used to
    // keep it spinning forever, even with results on screen.
    const pendingAfterRows = await view.evaluate(`
      (async () => {
        const deadline = Date.now() + 5000
        while (Date.now() < deadline) {
          if (!document.querySelector('[data-testid="search-pending"]')) return 'gone'
          await new Promise((r) => setTimeout(r, 50))
        }
        return 'stuck'
      })()
    `)
    expect(pendingAfterRows).toBe('gone')

    // One click widens it: the term survives, the feed scope does not.
    await view.click('[data-testid="feed-menu-trigger"]')
    await view.evaluate(
      until(`return document.querySelector('[data-testid="search-all-feeds"]') ? 'ready' : ''`),
    )
    await view.click('[data-testid="search-all-feeds"]')
    const widened = (await view.evaluate(
      until(
        `const s = location.search; return s.includes('search=Plain') && !s.includes('feed=') ? s : ''`,
      ),
    )) as string
    expect(widened).not.toContain('feed=')
  } finally {
    await view.close()
  }
}, 45_000)

it('home lists favorited feeds and nothing else', async () => {
  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    // Earlier tests mark everything read, which hides the feed from the sidebar
    // (hideEmptyFeeds) and leaves nothing to click.
    restoreUnread()
    await signIn(view)

    // Home is links, not entries: no reading list, no Latest row.
    await view.navigate(`${BASE}/`)
    const home = (await view.evaluate(`
        (() => {
          const deadline = Date.now() + 5000
          return new Promise((resolve) => {
            const tick = () => {
              const panel = document.querySelector('[data-testid="feed-panel"]')
              const text = panel ? panel.textContent : ''
              if (text && text.includes('Blog')) return resolve({
                hasHome: !!document.querySelector('[data-testid="home"]'),
                noFavorites: !!document.querySelector('[data-testid="home-no-favorites"]'),
                links: document.querySelectorAll('[data-testid="home-favorite-link"]').length,
                entries: document.querySelectorAll('[data-entry-id]').length,
                hasLatest: text.includes('Latest'),
                hasStarred: text.includes('Starred'),
              })
              if (Date.now() > deadline) return resolve(null)
              setTimeout(tick, 50)
            }
            tick()
          })
        })()
      `)) as {
      hasHome: boolean
      noFavorites: boolean
      links: number
      entries: number
      hasLatest: boolean
      hasStarred: boolean
    } | null
    console.log('home before favoriting:', JSON.stringify(home))
    expect(home).not.toBeNull()
    expect(home!.hasHome).toBe(true)
    expect(home!.noFavorites).toBe(true)
    expect(home!.links).toBe(0)
    expect(home!.entries).toBe(0) // a navigation page, not a reading surface
    expect(home!.hasLatest).toBe(false) // the old aggregate is gone
    expect(home!.hasStarred).toBe(true)

    // Favorite the feed from its own menu. Open the feed first and let it load:
    // the menu's per-feed rows depend on the view being the feed view.
    await openFeedView(view)
    await view.click('[data-testid="feed-menu-trigger"]')
    const menuText = (await view.evaluate(
      `(() => { const d = document.getElementById('feed-menu'); return d ? d.textContent : '' })()`,
    )) as string
    expect(menuText).toContain('Favorite feed')
    await view.click('[data-testid="feed-menu-favorite"]')
    await Bun.sleep(300)
    // The row has now flipped its own label, which is the confirmation.
    await view.click('[data-testid="feed-menu-trigger"]')
    const flipped = (await view.evaluate(
      `(() => { const d = document.getElementById('feed-menu'); return d ? d.textContent : '' })()`,
    )) as string
    expect(flipped).toContain('Unfavorite feed')

    // Star sits immediately left of the newest-unread age. Scope to the favorited
    // feed row: categories carry the same testid on their own age.
    const clusterOrder = (await view.evaluate(
      `(() => {
        const star = document.querySelector('[data-testid="feed-favorite"]')
        if (!star) return ''
        const cluster = star.parentElement
        return [...cluster.children]
          .map((child) => child.getAttribute('data-testid') || child.tagName)
          .join(',')
      })()`,
    )) as string
    console.log('sidebar right-hand cluster:', clusterOrder)
    expect(clusterOrder).toContain('feed-favorite')
    expect(clusterOrder.indexOf('feed-favorite')).toBeLessThan(clusterOrder.indexOf('feed-age'))
    await view.press('Escape')

    // The link appears on the home page, and the feed stays in its category.
    await view.navigate(`${BASE}/`)
    const after = (await view.evaluate(`
        (() => {
          const deadline = Date.now() + 5000
          return new Promise((resolve) => {
            const tick = () => {
              const link = document.querySelector('[data-testid="home-favorite-link"]')
              if (link) return resolve({
                links: document.querySelectorAll('[data-testid="home-favorite-link"]').length,
                groups: document.querySelectorAll('[data-testid="home-category"]').length,
                category: (() => {
                  const group = link.closest('[data-testid="home-category"]')
                  const title = group?.querySelector('[data-testid="home-category-title"]')
                  return title ? title.textContent.trim() : ''
                })(),
                label: link.textContent.trim(),
                href: link.getAttribute('href'),
                starred: !!document.querySelector('[data-testid="feed-favorite"]'),
                age: (() => {
                  const c = link.querySelector('[data-testid="home-favorite-age"]')
                  return c ? c.textContent.trim() : null
                })(),
                ageTitle: (() => {
                  const c = link.querySelector('[data-testid="home-favorite-age"]')
                  return c ? c.getAttribute('title') : null
                })(),
              })
              if (Date.now() > deadline) return resolve(null)
              setTimeout(tick, 50)
            }
            tick()
          })
        })()
      `)) as {
      links: number
      groups: number
      category: string
      label: string
      href: string
      starred: boolean
      age: string | null
      ageTitle: string | null
    } | null
    console.log('home after favoriting:', JSON.stringify(after))
    expect(after).not.toBeNull()
    expect(after!.links).toBe(1)
    expect(after!.groups).toBe(1) // one heading, not one per link
    expect(after!.category).toBe('Tech') // the favorite sits under its category
    expect(after!.label).toContain('Blog')
    expect(after!.href).toMatch(/^\/?\?feed=/)
    expect(after!.starred).toBe(true) // sidebar marks it too
    // The newest-unread age rides along, so the home page shows how fresh the
    // unread backlog is without opening the feed. Its tooltip is a friendly
    // absolute date, not the raw relative label.
    expect(after!.age).toMatch(/^(now|\d+[mhdMy])$/)
    const newestUnread = (() => {
      const db = openDatabase(fixtureDbPath)
      const row = db.sqlite
        .query(
          'SELECT max(published_at) AS ms FROM entries WHERE feed_id = ? AND read_at IS NULL AND removed_at IS NULL',
        )
        .get(fixtureFeedId()) as { ms: number }
      db.sqlite.close()
      return row.ms
    })()
    expect(after!.ageTitle).toBe(await browserFriendlyDate(view, newestUnread))

    // A favorite with nothing unread is NOT listed — but the page must not
    // claim there are no favorites either. It has to say the real reason.
    const handle = openDatabase(fixtureDbPath)
    handle.sqlite.run('UPDATE entries SET read_at = published_at')
    handle.sqlite.close()
    await view.navigate(`${BASE}/`)
    const caughtUp = (await view.evaluate(
      until(
        `const m = document.querySelector('[data-testid="home-caught-up"]'); return m ? m.textContent.trim() : ''`,
      ),
    )) as string
    const linksWhileRead = (await view.evaluate(
      `document.querySelectorAll('[data-testid="home-favorite-link"]').length`,
    )) as number
    console.log('home with everything read:', JSON.stringify(caughtUp), '| links:', linksWhileRead)
    expect(caughtUp).toContain('Nothing unread')
    expect(linksWhileRead).toBe(0)

    // And unfavoriting returns it to the plain "no favorites" state. Everything
    // is read now, so open the feed directly: `openFeedView` waits for entries,
    // and the unread-only view has none.
    await view.navigate(`${BASE}/?feed=${fixtureFeedId()}`)
    await view.click('[data-testid="feed-menu-trigger"]')
    await view.click('[data-testid="feed-menu-favorite"]')
    await Bun.sleep(300)
    await view.navigate(`${BASE}/`)
    const emptied = (await view.evaluate(
      until(
        `const m = document.querySelector('[data-testid="home-no-favorites"]'); return m ? m.textContent.trim() : ''`,
      ),
    )) as string
    expect(emptied).toContain('No favorite feeds yet')
  } finally {
    await view.close()
  }
}, 45_000)

// Runs last: it expands an entry (which marks it read).
it('the comic rewrite leaves other domains alone', async () => {
  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    // The previous test marks everything read, and the default view is
    // unread-only: restore the list so there are cards to expand.
    const handle = openDatabase(fixtureDbPath)
    handle.sqlite.run('UPDATE entries SET read_at = NULL, removed_at = NULL')
    handle.sqlite.close()
    await openFeedView(view)
    // Expand the entry whose image carries a title on a NON-comic URL.
    const clicked = (await view.evaluate(
      until(`
          const card = [...document.querySelectorAll('[data-entry-id]')].find(
            (c) => (c.querySelector('.msubject')?.textContent ?? '').trim() === 'Plain 50',
          )
          if (!card) return ''
          card.click()
          return card.getAttribute('aria-expanded') === 'true' ? 'expanded' : 'clicked'
        `),
    )) as string
    console.log('plain-entry expansion:', clicked)
    const kept = (await view.evaluate(
      until(`return document.querySelector('img[title="Not a comic"]') ? 'kept' : ''`),
    )) as string
    expect(kept).toBe('kept') // the rule keys off the entry's domain, not the feed
  } finally {
    await view.close()
  }
}, 45_000)

// Runs last: it adds feeds (with one unread item each, so the sidebar shows
// them) to assert the rendered order.
it('the sidebar puts favorites first, then sorts each group case-insensitively', async () => {
  const handle = openDatabase(fixtureDbPath)
  const now = epochMs(Date.now())
  for (const title of ['apple feed', 'cherry feed', 'Zebra feed']) {
    const feedId = newFeedId(now)
    const slug = title.replace(/\s+/g, '-')
    handle.sqlite.run(
      'INSERT INTO feeds (id, user_id, category_id, title, feed_url, site_url, created_at) VALUES (?, (SELECT id FROM users LIMIT 1), (SELECT id FROM categories LIMIT 1), ?, ?, ?, ?)',
      [feedId, title, `https://example.com/${slug}`, `https://example.com/${slug}/`, now],
    )
    handle.sqlite.run(
      `INSERT INTO entries (id, user_id, feed_id, hash, title, content, published_at, created_at, changed_at)
         VALUES (?, (SELECT id FROM users LIMIT 1), ?, ?, ?, '<p>body</p>', ?, ?, ?)`,
      [newEntryId(now), feedId, `case-${slug}`, `${title} item`, now, now, now],
    )
    if (title === 'cherry feed' || title === 'Zebra feed') {
      handle.sqlite.run(
        'INSERT INTO user_prefs (user_id, scope, prefs) VALUES ((SELECT id FROM users LIMIT 1), ?, ?)',
        [`feed:${feedId}`, JSON.stringify({ favorite: true })],
      )
    }
  }
  handle.sqlite.close()

  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    await view.navigate(`${BASE}/`)
    const order = (await view.evaluate(
      until(`
          const els = [...document.querySelectorAll('[data-testid="feed-panel"] a[href^="/?feed="] span')]
          return els.length >= 4 ? JSON.stringify(els.map((el) => el.textContent)) : ''
        `),
    )) as string
    console.log('sidebar feed order:', order)
    // Both the favorites and the remaining feeds retain alphabetical order.
    expect(JSON.parse(order)).toEqual(['cherry feed', 'Zebra feed', 'apple feed', 'Blog'])
  } finally {
    await view.close()
  }
}, 45_000)

// Pins a decision, not just behaviour: "mark all read" marks exactly the ids the
// view fetched (the loaded window), never a server-side re-lookup of candidates.
// A bulk implementation would mark all 100+ and fail this.
it('mark all read marks exactly the displayed window', async () => {
  const reset = openDatabase(fixtureDbPath)
  reset.sqlite.run('UPDATE entries SET read_at = NULL, removed_at = NULL')
  const total = (reset.sqlite.query('SELECT count(*) AS n FROM entries').get() as { n: number }).n
  reset.sqlite.close()

  const counts = () => {
    const handle = openDatabase(fixtureDbPath)
    const rows = handle.sqlite
      .query(
        "SELECT CASE WHEN read_at IS NULL THEN 'unread' ELSE 'read' END AS status, count(*) AS n FROM entries GROUP BY 1",
      )
      .all() as Array<{
      status: string
      n: number
    }>
    handle.sqlite.close()
    return Object.fromEntries(rows.map((row) => [row.status, row.n])) as Record<string, number>
  }

  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    await openFeedView(view)
    await view.evaluate(
      until(`return document.querySelectorAll('[data-entry-id]').length >= 100 ? 'ready' : ''`),
    )
    await view.evaluate(
      `(() => { document.querySelector('[data-testid="mark-all-read"]').click(); return true })()`,
    )
    let seen: Record<string, number> = {}
    for (let i = 0; i < 50; i++) {
      seen = counts()
      if ((seen.read ?? 0) >= 100) break
      await Bun.sleep(100)
    }
    console.log('statuses after mark-all:', JSON.stringify(seen), '| total:', total)
    expect(seen.read).toBe(100) // the loaded window only (VIEW_PAGE_SIZE)
    expect(seen.unread).toBe(total - 100) // everything past it stays unread
  } finally {
    await view.close()
  }
}, 45_000)

// A row you un-read on purpose is a keep, and a bulk mark must not sweep it.
// This pins both halves: the kept row survives, and the label admits it first.
it('mark all read leaves rows you un-read by hand alone', async () => {
  restoreUnread()
  const view = new Bun.WebView({ width: 1100, height: 900 })
  try {
    await signIn(view)
    await clearScrollMemory(view)
    await openFeedView(view)
    await view.evaluate(until('return document.querySelectorAll("[data-entry-id]").length >= 5'))

    // Read the first card, then un-read it: the second press is the keep.
    await view.press('j')
    await new Promise((resolve) => setTimeout(resolve, 400))
    await view.press('m')
    await new Promise((resolve) => setTimeout(resolve, 400))

    const label = (await view.evaluate(
      `(() => document.querySelector('[data-testid="mark-all-read"]')?.getAttribute('aria-label') ?? '')()`,
    )) as string
    expect(label).toContain('keep 1')

    const windowIds = (await view.evaluate(
      `[...document.querySelectorAll('[data-entry-id]')].map((card) => card.dataset.entryId)`,
    )) as string[]
    const keptId = windowIds[0]!

    await view.evaluate(
      `(() => { document.querySelector('[data-testid="mark-all-read"]').click(); return true })()`,
    )

    const unreadInWindow = () => {
      const db = openDatabase(fixtureDbPath)
      const rows = db.sqlite.query('SELECT id FROM entries WHERE read_at IS NULL').all() as Array<{
        id: string
      }>
      db.sqlite.close()
      const unread = new Set(rows.map((row) => row.id))
      return windowIds.filter((id) => unread.has(id))
    }
    let still: string[] = []
    for (let i = 0; i < 50; i++) {
      still = unreadInWindow()
      if (still.length <= 1) break
      await Bun.sleep(100)
    }
    expect(still).toEqual([keptId])
  } finally {
    await view.close()
  }
}, 60_000)

// The range commands anchor on the card whose menu was opened, and both ends
// exclude it: the card is the boundary you keep, not another row to clear.
it('the card menu marks only what is strictly above or below that card', async () => {
  restoreUnread()
  const view = new Bun.WebView({ width: 1100, height: 900 })
  try {
    await signIn(view)
    await clearScrollMemory(view)
    await openFeedView(view)
    await view.evaluate(until('return document.querySelectorAll("[data-entry-id]").length >= 6'))

    const ids = (await view.evaluate(
      `[...document.querySelectorAll('[data-entry-id]')].map((card) => card.dataset.entryId)`,
    )) as string[]
    const anchorId = ids[3]!

    await view.evaluate(`(() => {
      document.querySelectorAll('[data-entry-id]')[3]
        .querySelector('[data-testid="entry-actions"]').click()
      return true
    })()`)
    await view.evaluate(
      until(`return document.querySelector('[data-testid="entry-mark-above"]') ? 1 : 0`),
    )

    const count = (await view.evaluate(
      `document.querySelector('[data-testid="entry-mark-above"] span:last-child').textContent.trim()`,
    )) as string
    expect(count).toBe('3')

    await view.evaluate(
      `(() => { document.querySelector('[data-testid="entry-mark-above"]').click(); return true })()`,
    )

    const read = (id: string): boolean => {
      const db = openDatabase(fixtureDbPath)
      const row = db.sqlite.query('SELECT read_at FROM entries WHERE id = ?').get(id) as {
        read_at: number | null
      }
      db.sqlite.close()
      return row.read_at != null
    }
    let aboveRead = false
    for (let i = 0; i < 50; i++) {
      aboveRead = ids.slice(0, 3).every(read)
      if (aboveRead) break
      await Bun.sleep(100)
    }
    expect(aboveRead).toBe(true)
    expect(read(anchorId)).toBe(false)
    expect(read(ids[4]!)).toBe(false)
    expect(read(ids[5]!)).toBe(false)
  } finally {
    await view.close()
  }
}, 60_000)

// The View row used to derive the next mode from the raw override, which is null
// until a pref is saved: the first click set 'expanded' when 'expanded' was
// already in effect. Its label was always "expanded" because of a dead
// `(!x && true)` clause. Both the row and the `v` key now resolve the effective mode.
it('the View toggle flips on the first click, and reads truthfully', async () => {
  const view = new Bun.WebView({ width: 1100, height: 800 })
  // The row lives in the (closed) feed menu, whose content is in the DOM and
  // reactive, so its label is readable without opening the dialog. Poll for the
  // expected value: the click's re-render lands a tick later.
  const waitForLabel = (expected: string) =>
    until(`
      const row = [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('View:'))
      const text = row ? row.textContent.trim() : ''
      return text === ${JSON.stringify(expected)} ? text : ''
    `)
  const clickView = `(() => {
      [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('View:'))?.click()
      return true
    })()`
  try {
    await signIn(view)
    await view.navigate(`${BASE}/`)

    const before = (await view.evaluate(waitForLabel('View: expanded'))) as string
    await view.evaluate(clickView) // first click: must flip
    const afterFirstClick = (await view.evaluate(waitForLabel('View: list'))) as string

    console.log('view label:', JSON.stringify([before, afterFirstClick]))
    expect(before).toBe('View: expanded') // the default, and the label must say so
    expect(afterFirstClick).toBe('View: list') // the dead first click would read 'expanded'
    // The `v` key is not asserted here: the menu row unmounts with its dialog,
    // so reading it back after a keypress is racy. Both sites now call the same
    // effectiveViewMode() helper, so the click path covers the logic.
  } finally {
    await view.close()
  }
}, 45_000)

/**
 * Faults a page raised on its own: uncaught errors, unhandled rejections, and the
 * diagnostics Solid escalates to errors. Installed *after* the page settles,
 * because a fault during load is the load assertion's business.
 */
const watchForFaults = async (view: Bun.WebView): Promise<void> => {
  await view.evaluate(`
    (() => {
      window.__faults = []
      window.addEventListener('error', (e) =>
        window.__faults.push('error: ' + ((e.error && e.error.stack) || e.message)))
      window.addEventListener('unhandledrejection', (e) =>
        window.__faults.push('rejection: ' + ((e.reason && e.reason.stack) || String(e.reason))))
      return true
    })()
  `)
}

const faults = async (view: Bun.WebView): Promise<string[]> =>
  JSON.parse((await view.evaluate('JSON.stringify(window.__faults || [])')) as string) as string[]

it('clicking through feeds keeps working: navigation is not a one-shot', async () => {
  // The regression this exists for: the reading surface halted the reactive
  // system on the home page, so the *first* click navigated and every later one
  // was silently dropped. Every other test here reloads the document per test,
  // which hides that class of bug completely — a halted app still renders.
  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    await view.navigate(`${BASE}/`)
    await view.evaluate(
      until('return document.querySelectorAll(".app-sidebar a").length > 2 ? 1 : 0'),
    )
    await watchForFaults(view)

    const visited: string[] = []
    // By href, not by position: the sidebar also carries section links (Home,
    // Starred), which have no entries of their own to land in.
    const feedLinks = (await view.evaluate(
      `[...document.querySelectorAll('.app-sidebar a')].map((a) => a.getAttribute('href') || '').filter((href) => href.includes('feed=')).slice(0, 3)`,
    )) as string[]
    expect(feedLinks.length).toBe(3)

    for (const target of feedLinks) {
      await view.evaluate(
        `[...document.querySelectorAll('.app-sidebar a')].find((a) => a.getAttribute('href') === ${JSON.stringify(target)}).click()`,
      )
      const landed = (await view.evaluate(
        until(
          `const want = ${JSON.stringify(target)}; return location.pathname + location.search === want ? want : ''`,
          10_000,
        ),
      )) as string
      // The URL follows the click, and the click was not a full page load.
      expect(landed).toBe(target)
      visited.push(landed)

      // …and the view it landed on has entries, i.e. the projection re-read.
      const rows = (await view.evaluate(
        until(
          'const n = document.querySelectorAll("[data-entry-id]").length; return n > 0 ? n : 0',
        ),
      )) as number
      expect(rows).toBeGreaterThan(0)
    }

    // Different feeds, not the same one three times.
    expect(new Set(visited).size).toBe(visited.length)
    expect(await faults(view)).toEqual([])
  } finally {
    await view.close()
  }
}, 60_000)

it('one view costs one round trip of server calls, not one per row', async () => {
  // The regression this exists for: entry bodies used to be fetched per card, so
  // opening a feed fired ~100 requests to paint one screen. Every other test in
  // this file passed while that was true — the screen was correct, just expensive.
  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    await view.navigate(`${BASE}/`)
    await view.evaluate(
      until('return document.querySelectorAll(".app-sidebar a").length > 3 ? 1 : 0', 30_000),
    )

    const feedHref = (await view.evaluate(
      `[...document.querySelectorAll('.app-sidebar a')].map((a) => a.getAttribute('href') || '').find((href) => href.includes('feed=')) || ''`,
    )) as string
    expect(feedHref).not.toBe('')

    const report = (await view.evaluate(`
      (async () => {
        performance.clearResourceTimings()
        const link = [...document.querySelectorAll('.app-sidebar a')]
          .find((a) => a.getAttribute('href') === ${JSON.stringify(feedHref)})
        link.click()
        const deadline = Date.now() + 15000
        while (Date.now() < deadline) {
          if (document.querySelectorAll('article').length > 0) break
          await new Promise((r) => setTimeout(r, 50))
        }
        await new Promise((r) => setTimeout(r, 500))
        const calls = performance.getEntriesByType('resource')
          .filter((e) => e.name.includes('/_server'))
          .map((e) => e.name.split('/_server/data/')[1]?.split('-')[0] || e.name)
        return JSON.stringify({ rows: document.querySelectorAll('article').length, calls })
      })()
    `)) as string
    const { rows, calls } = JSON.parse(report) as { rows: number; calls: string[] }

    console.log('server calls for one feed view:', calls)
    expect(rows).toBeGreaterThan(0)
    // The view's entries and the sidebar: two reads, plus slack for one more.
    expect(calls.length).toBeLessThanOrEqual(3)
    // Nothing may be fetched per row.
    expect(calls).not.toContain('content')
  } finally {
    await view.close()
  }
}, 60_000)

it('a reading session raises no page faults', async () => {
  // Reads, auto-read on scroll, and a star: the writes that go through the
  // optimistic path. A rejected write is expected to be *reported* in the UI, not
  // to escape as an uncaught error.
  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    await openFeedView(view)
    await watchForFaults(view)

    await view.evaluate(`
      (() => {
        const el = document.querySelector('[data-testid="entry-scroll"]')
        el.scrollTop = 2400
        return el.scrollTop
      })()
    `)
    const read = (await view.evaluate(
      until(
        `const n = [...document.querySelectorAll('[data-entry-id]')].filter((a) => a.className.includes('bg-gray-100')).length; return n > 0 ? n : 0`,
      ),
    )) as number
    expect(read).toBeGreaterThan(0)
  } finally {
    await view.close()
  }
}, 60_000)

it('prev/next move relative to the card in view, without waiting on a write', async () => {
  // Two regressions here, both from the button path:
  //  - the anchor came from an IntersectionObserver that was rooted at the
  //    viewport (so it never fired) and the buttons indexed from -1, which sent a
  //    scrolled-down reader back to the top of the list;
  //  - the scroll ran in an effect whose flush can be deferred behind the
  //    mark-read write, so the view moved only after the server answered.
  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    // Shared fixture: earlier tests read everything and may leave hide-read on, so
    // start from a known list rather than from whatever they left behind.
    restoreUnread()
    await openFeedView(view)
    const cards = (await view.evaluate(
      until('const n = document.querySelectorAll("[data-entry-id]").length; return n > 5 ? n : 0'),
    )) as number
    expect(cards).toBeGreaterThan(5)

    // The same band the app uses: the first card reaching the top 15% of the list.
    const anchor = `(() => {
      const el = document.querySelector('[data-testid="entry-scroll"]')
      const cards = [...document.querySelectorAll('[data-entry-id]')]
      const bandTop = el.getBoundingClientRect().top + el.clientHeight * 0.15
      const index = cards.findIndex((c) => c.getBoundingClientRect().bottom > bandTop)
      return JSON.stringify({ index, top: Math.round(el.scrollTop) })
    })()`
    const at = async () =>
      JSON.parse((await view.evaluate(anchor)) as string) as { index: number; top: number }

    // Start well down the list, the way a reader arrives after scrolling by hand.
    await view.evaluate(`
      (() => {
        const el = document.querySelector('[data-testid="entry-scroll"]')
        const card = document.querySelectorAll('[data-entry-id]')[4]
        el.scrollTop = el.scrollTop + (card.getBoundingClientRect().top - el.getBoundingClientRect().top)
        return el.scrollTop
      })()
    `)
    await new Promise((resolve) => setTimeout(resolve, 300))
    const before = await at()

    await view.click('[aria-label="Next entry (j)"]')
    // Short wait on purpose: a scroll that waits for the write takes longer.
    await new Promise((resolve) => setTimeout(resolve, 150))
    const next = await at()
    expect(next.index).toBe(before.index + 1)
    expect(next.top).toBeGreaterThan(before.top)

    await view.click('[aria-label="Next entry (j)"]')
    await new Promise((resolve) => setTimeout(resolve, 150))
    const twice = await at()
    expect(twice.index).toBe(before.index + 2)

    await view.click('[aria-label="Previous entry (k)"]')
    await new Promise((resolve) => setTimeout(resolve, 150))
    const back = await at()
    expect(back.index).toBe(before.index + 1)
  } finally {
    await view.close()
  }
}, 60_000)

it('back opens the recently-read mode; an ordinary open does not', async () => {
  // The reported symptom: read the feed, leave, press back, land on read rows
  // instead of an empty unread list. A sidebar re-entry must stay unread-only.
  restoreUnread()
  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    await openFeedView(view)
    await view.click('[data-testid="mark-all-read"]')
    await waitForReadRows()

    await view.click('[data-testid="home-link"]')
    await view.evaluate(until('return location.pathname === "/" && location.search === "" ? 1 : 0'))
    await view.evaluate('history.back()')
    await view.evaluate(until('return location.search.includes("feed=") ? 1 : 0'))

    const bar = await view.evaluate(
      until(`return document.querySelector('[data-testid="read-mode-back"]') ? 1 : 0`),
    )
    expect(bar).toBeTruthy()
    const label = (await view.evaluate(
      `(() => { const t = document.querySelector('[data-testid="feed-menu-trigger"]'); return t ? t.textContent.trim() : '' })()`,
    )) as string
    expect(label).toContain('Recently read')
    const cards = (await view.evaluate(`
      (() => {
        const els = [...document.querySelectorAll('[data-entry-id]')]
        return { n: els.length, read: els.filter((e) => e.className.includes('bg-gray-100')).length }
      })()
    `)) as { n: number; read: number }
    expect(cards.n).toBeGreaterThan(0)
    expect(cards.read).toBe(cards.n)

    // The read mode is a mode, not a trap.
    await view.click('[data-testid="read-mode-back"]')
    await view.evaluate(
      until(`return document.querySelector('[data-testid="read-mode-back"]') ? 0 : 1`),
    )

    // Leave and re-enter from the sidebar: ordinary navigation, unread only.
    await view.click('[data-testid="home-link"]')
    await view.evaluate(until('return location.pathname === "/" ? 1 : 0'))
    const href = (await view.evaluate(`
      (() => {
        const a = [...document.querySelectorAll('a')].find((x) => (x.getAttribute('href') ?? '').includes('feed='))
        if (!a) return ''
        a.click()
        return a.getAttribute('href') ?? ''
      })()
    `)) as string
    expect(href).toContain('feed=')
    await view.evaluate(until('return location.search.includes("feed=") ? 1 : 0'))
    const noBar = await view.evaluate(
      until(`return document.querySelector('[data-testid="read-mode-back"]') ? 0 : 1`),
    )
    expect(noBar).toBe(1)
  } finally {
    await view.close()
  }
}, 60_000)

it('the bottom link and the menu command open the recently-read mode', async () => {
  // An all-read feed makes the unread window empty and exhausted, so the
  // bottom link is present without paging through it first.
  const seed = openDatabase(fixtureDbPath)
  seed.sqlite.run('UPDATE entries SET read_at = published_at, removed_at = NULL')
  seed.sqlite.close()

  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    await view.navigate(`${BASE}/?feed=${fixtureFeedId()}`)
    const bottom = await view.evaluate(
      until(`return document.querySelector('[data-testid="read-mode-open"]') ? 1 : 0`),
    )
    expect(bottom).toBeTruthy()
    await view.evaluate(`document.querySelector('[data-testid="read-mode-open"]').click()`)
    await view.evaluate(
      until(`return document.querySelector('[data-testid="read-mode-back"]') ? 1 : 0`),
    )

    await view.click('[data-testid="feed-menu-trigger"]')
    await view.evaluate(
      until(`return document.querySelector('[data-testid="feed-menu-recent"]') ? 1 : 0`),
    )
    const label = (await view.evaluate(
      `document.querySelector('[data-testid="feed-menu-recent"]').textContent.trim()`,
    )) as string
    expect(label).toBe('Back to unread')
    await view.evaluate(`document.querySelector('[data-testid="feed-menu-recent"]').click()`)
    await view.evaluate(
      until(`return document.querySelector('[data-testid="read-mode-back"]') ? 0 : 1`),
    )

    await view.click('[data-testid="feed-menu-trigger"]')
    await view.evaluate(
      until(
        `const b = document.querySelector('[data-testid="feed-menu-recent"]'); return b && b.textContent.trim() === 'Recently read' ? 1 : 0`,
      ),
    )
  } finally {
    await view.close()
  }
}, 60_000)

it('recently read with nothing read falls back to unread, then retries', async () => {
  // The mode is not a trap: an unread feed has no recent rows, so the window
  // resolves to unread. Once a row is read, the explicit command retries and
  // lands in the read mode.
  restoreUnread()
  const view = new Bun.WebView({ width: 1100, height: 1000 })
  try {
    await signIn(view)
    await view.navigate(`${BASE}/?feed=${fixtureFeedId()}`)
    await view.evaluate(
      until('const n = document.querySelectorAll("[data-entry-id]").length; return n > 0 ? 1 : 0'),
    )

    const openRecent = async (): Promise<void> => {
      await view.click('[data-testid="feed-menu-trigger"]')
      await view.evaluate(
        until(`return document.querySelector('[data-testid="feed-menu-recent"]') ? 1 : 0`),
      )
      await view.evaluate(`document.querySelector('[data-testid="feed-menu-recent"]').click()`)
    }

    await openRecent()
    // Nothing read: the window is the ordinary unread list, with no mode bar.
    await new Promise((resolve) => setTimeout(resolve, 400))
    const fallback = (await view.evaluate(`
      (() => ({
        bar: !!document.querySelector('[data-testid="read-mode-back"]'),
        n: document.querySelectorAll('[data-entry-id]').length,
      }))()
    `)) as { bar: boolean; n: number }
    expect(fallback.bar).toBe(false)
    expect(fallback.n).toBeGreaterThan(0)

    // Read the card you are looking at, then retry the mode explicitly.
    await view.press('m')
    await new Promise((resolve) => setTimeout(resolve, 600))
    await openRecent()
    const bar = await view.evaluate(
      until(`return document.querySelector('[data-testid="read-mode-back"]') ? 1 : 0`),
    )
    expect(bar).toBeTruthy()
    const rows = (await view.evaluate(`
      (() => {
        const cards = [...document.querySelectorAll('[data-entry-id]')]
        return JSON.stringify({
          n: cards.length,
          read: cards.filter((c) => c.className.includes('bg-gray-100')).length,
        })
      })()
    `)) as string
    const report = JSON.parse(rows) as { n: number; read: number }
    expect(report.n).toBeGreaterThan(0)
    expect(report.read).toBe(report.n)
  } finally {
    await view.close()
  }
}, 60_000)

it('list view: j and k step one row, even when rows are shorter than the read line', async () => {
  // A collapsed row is shorter than the scroll pass's 15% line on a tall
  // window. The nav anchor must follow the card at the pane's top edge, or the
  // line points below it: j skips rows and k re-targets the row already at the
  // top, so k appears dead.
  restoreUnread()
  const prefs = openDatabase(fixtureDbPath)
  const feed = prefs.sqlite.query('SELECT id, user_id FROM feeds LIMIT 1').get() as {
    id: string
    user_id: string
  }
  prefs.sqlite.run(
    'INSERT INTO user_prefs (user_id, scope, prefs) VALUES (?, ?, ?) ON CONFLICT (user_id, scope) DO UPDATE SET prefs = excluded.prefs',
    [feed.user_id, `feed:${feed.id}`, JSON.stringify({ viewMode: 'list' })],
  )
  prefs.sqlite.close()

  const view = new Bun.WebView({ width: 1100, height: 1400 })
  try {
    await signIn(view)
    await openFeedView(view)
    // The list mode arrives with the prefs; wait for the rows to collapse.
    await view.evaluate(
      until(`const c = document.querySelector('[data-entry-id]')
        return c && c.getBoundingClientRect().height < 200 ? 1 : 0`),
    )
    const at = `(() => {
      const el = document.querySelector('[data-testid="entry-scroll"]')
      const pane = el.getBoundingClientRect()
      const cards = [...document.querySelectorAll('[data-entry-id]')]
      const index = cards.findIndex((c) => c.getBoundingClientRect().bottom > pane.top + 1)
      const card = cards[index]
      return JSON.stringify({
        index,
        row: Math.round(cards[0].getBoundingClientRect().height),
        readLine: Math.round(el.clientHeight * 0.15),
        offset: card ? Math.round(card.getBoundingClientRect().top - pane.top) : null,
      })
    })()`
    const measure = async () =>
      JSON.parse((await view.evaluate(at)) as string) as {
        index: number
        row: number
        readLine: number
        offset: number | null
      }
    const key = async (k: string) => {
      await view.press(k)
      await new Promise((resolve) => setTimeout(resolve, 300))
      return measure()
    }

    const start = await measure()
    // The precondition that used to break the line-based anchor.
    expect(start.row).toBeLessThan(start.readLine)
    expect(start.index).toBe(0)

    // List view does not auto-read, so the first press has nothing to "take"
    // and must advance rather than sit still.
    expect((await key('j')).index).toBe(1)
    expect((await key('j')).index).toBe(2)
    expect((await key('j')).index).toBe(3)
    const back1 = await key('k')
    expect(back1.index).toBe(2)
    expect(back1.offset).toBe(0)
    const back2 = await key('k')
    expect(back2.index).toBe(1)
    expect(back2.offset).toBe(0)
  } finally {
    await view.close()
    const cleanup = openDatabase(fixtureDbPath)
    cleanup.sqlite.run('DELETE FROM user_prefs WHERE scope = ?', [`feed:${feed.id}`])
    cleanup.sqlite.close()
  }
}, 60_000)

it('a manual un-read survives an immediate j', async () => {
  // The keep-unread guard must be in force the instant the toggle happens.
  // Solid queues store writes, so a guard kept in `session` was still empty
  // when the next keypress read it — and `j` marked the row read again.
  restoreUnread()
  const view = new Bun.WebView({ width: 1100, height: 900 })
  try {
    await signIn(view)
    await clearScrollMemory(view)
    await openFeedView(view)
    await view.evaluate(until('return document.querySelectorAll("[data-entry-id]").length >= 5'))
    const firstIsUnread = () =>
      view.evaluate(`(() => {
        const card = document.querySelector('[data-entry-id]')
        return card ? !card.className.includes('bg-gray-100') : null
      })()`)

    // Take the first entry with j, so it is read.
    await view.press('j')
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(await firstIsUnread()).toBe(false)

    // Un-read it, then move on immediately: no wait for the write to settle.
    await view.press('m')
    await view.press('j')
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(await firstIsUnread()).toBe(true)

    const db = openDatabase(fixtureDbPath)
    const row = db.sqlite
      .query('SELECT read_at FROM entries ORDER BY published_at LIMIT 1')
      .get() as {
      read_at: number | null
    }
    db.sqlite.close()
    expect(row.read_at).toBeNull()
  } finally {
    await view.close()
  }
}, 60_000)

it('recently read: the bar sits above the pane, and j/k/m act on the same list', async () => {
  // The mode bar must not live inside the scroll pane (a sticky overlay covered
  // the top of every article). With it outside, a jump lands the card at the
  // visible top exactly as an ordinary view does. A manual un-read keeps the
  // card in place: the window is fetched once, not re-read on every write.
  const seed = openDatabase(fixtureDbPath)
  seed.sqlite.run('UPDATE entries SET read_at = published_at, removed_at = NULL')
  seed.sqlite.close()

  const view = new Bun.WebView({ width: 1100, height: 1100 })
  try {
    await signIn(view)
    await view.navigate(`${BASE}/?feed=${fixtureFeedId()}`)
    await view.evaluate(
      until(`return document.querySelector('[data-testid="read-mode-open"]') ? 1 : 0`),
    )
    await view.evaluate(`document.querySelector('[data-testid="read-mode-open"]').click()`)
    await view.evaluate(
      until(`return document.querySelector('[data-testid="read-mode-back"]') ? 1 : 0`),
    )
    // Let the mode-change scroll reset land before the first keypress; a real
    // press arrives on a later frame.
    await new Promise((resolve) => setTimeout(resolve, 200))

    const barInPane = (await view.evaluate(`
      (() => {
        const bar = document.querySelector('[data-testid="read-mode-back"]')?.parentElement
        const pane = document.querySelector('[data-testid="entry-scroll"]')
        return !!(bar && pane && pane.contains(bar))
      })()
    `)) as boolean
    expect(barInPane).toBe(false)

    const at = `(() => {
      const el = document.querySelector('[data-testid="entry-scroll"]')
      const pane = el.getBoundingClientRect()
      const cards = [...document.querySelectorAll('[data-entry-id]')]
      const index = cards.findIndex((c) => c.getBoundingClientRect().bottom > pane.top + 1)
      const card = cards[index]
      return JSON.stringify({
        index,
        id: card ? card.getAttribute('data-entry-id') : null,
        offset: card ? Math.round(card.getBoundingClientRect().top - pane.top) : null,
        top: Math.round(el.scrollTop),
        unread: card ? !card.className.includes('bg-gray-100') : null,
        n: cards.length,
      })
    })()`
    const measure = async () =>
      JSON.parse((await view.evaluate(at)) as string) as {
        index: number
        id: string | null
        offset: number | null
        top: number
        unread: boolean | null
        n: number
      }
    const key = async (k: string) => {
      await view.press(k)
      await new Promise((resolve) => setTimeout(resolve, 350))
      return measure()
    }

    expect((await measure()).index).toBe(0)
    // Every row is already read, so the first press has nothing to take.
    const j1 = await key('j')
    expect(j1.index).toBe(1)
    expect(j1.offset).toBe(0) // lands at the pane's top, not under a bar
    expect((await key('j')).index).toBe(2)
    const back = await key('k')
    expect(back.index).toBe(1)
    expect(back.offset).toBe(0)

    const before = await measure()
    const after = await key('m')
    expect(after.id).toBe(before.id) // the card did not vanish
    expect(after.index).toBe(before.index)
    expect(after.top).toBe(before.top) // the list did not jump
    expect(after.n).toBe(before.n)
    expect(after.unread).toBe(true) // the toggle landed in place
  } finally {
    await view.close()
  }
}, 60_000)

it('the reading pane keeps its position across a reload', async () => {
  // The pane is an inner scroller and the document never scrolls, so the
  // browser restores nothing after a reload (and Android WebView has the same
  // failure for a bfcache resume). lib/scroll-memory keeps its own anchor.
  const view = new Bun.WebView({ width: 420, height: 800 })
  try {
    await signIn(view)
    restoreUnread()
    // The list must survive the reload unchanged: the default view hides read
    // items, and the rows auto-read on the way down would be filtered out of a
    // reloaded window, taking the anchor entry with them (the pixel fallback is
    // what handles that). Show read rows so the anchor is still there.
    const prefs = openDatabase(fixtureDbPath)
    const feed = prefs.sqlite.query('SELECT id, user_id FROM feeds LIMIT 1').get() as {
      id: string
      user_id: string
    }
    prefs.sqlite.run(
      'INSERT INTO user_prefs (user_id, scope, prefs) VALUES (?, ?, ?) ON CONFLICT (user_id, scope) DO UPDATE SET prefs = excluded.prefs',
      [feed.user_id, `feed:${feed.id}`, JSON.stringify({ hideReadItems: false })],
    )
    prefs.sqlite.close()
    await openFeedView(view)

    const at = `(() => {
      const el = document.querySelector('[data-testid="entry-scroll"]')
      const cards = [...document.querySelectorAll('[data-entry-id]')]
      const bandTop = el.getBoundingClientRect().top + el.clientHeight * 0.15
      const index = cards.findIndex((c) => c.getBoundingClientRect().bottom > bandTop)
      return JSON.stringify({ index, top: Math.round(el.scrollTop) })
    })()`

    // Start well down the list, the way the reader arrives after scrolling.
    await view.evaluate(`
      (() => {
        const el = document.querySelector('[data-testid="entry-scroll"]')
        const card = document.querySelectorAll('[data-entry-id]')[4]
        el.scrollTop = el.scrollTop + (card.getBoundingClientRect().top - el.getBoundingClientRect().top)
        return el.scrollTop
      })()
    `)
    await new Promise((resolve) => setTimeout(resolve, 300))
    const before = JSON.parse((await view.evaluate(at)) as string) as { index: number; top: number }
    expect(before.index).toBeGreaterThan(0)
    expect(before.top).toBeGreaterThan(0)

    await view.reload()
    // Wait for the saved position to be re-applied (it lands after hydration).
    const restored = (await view.evaluate(
      until(`const el = document.querySelector('[data-testid="entry-scroll"]')
        return el && el.scrollTop > 0 ? el.scrollTop : 0`),
    )) as number
    expect(restored).toBeGreaterThan(0)

    const after = JSON.parse((await view.evaluate(at)) as string) as { index: number; top: number }
    expect(after.index).toBe(before.index)
    expect(Math.abs(after.top - before.top)).toBeLessThanOrEqual(4)
  } finally {
    await view.close()
  }
}, 60_000)

it('saves the scroll position without waiting for pagehide', async () => {
  // Android can freeze or kill a tab without firing pagehide. A debounced save
  // while scrolling, plus the Page Lifecycle freeze event, keeps a position
  // available for the next document load.
  restoreUnread()
  const prefs = openDatabase(fixtureDbPath)
  const feed = prefs.sqlite.query('SELECT id, user_id FROM feeds LIMIT 1').get() as {
    id: string
    user_id: string
  }
  prefs.sqlite.run(
    'INSERT INTO user_prefs (user_id, scope, prefs) VALUES (?, ?, ?) ON CONFLICT (user_id, scope) DO UPDATE SET prefs = excluded.prefs',
    [feed.user_id, `feed:${feed.id}`, JSON.stringify({ hideReadItems: false, sort: 'oldest' })],
  )
  prefs.sqlite.close()

  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    const feedId = fixtureFeedId()
    await openFeedView(view, feedId)
    await view.evaluate(`
      (() => {
        const el = document.querySelector('[data-testid="entry-scroll"]')
        const card = document.querySelectorAll('[data-entry-id]')[6]
        el.scrollTop = el.scrollTop + (card.getBoundingClientRect().top - el.getBoundingClientRect().top)
        return el.scrollTop
      })()
    `)

    const raw = (await view.evaluate(
      until("return sessionStorage.getItem('mf-scroll:2')", 3000),
    )) as string | null
    expect(raw).not.toBeNull()
    const saved = JSON.parse(raw!) as { view: string; anchor: string; offset: number }
    expect(saved.view).toContain(feedId)
    expect(saved.anchor).toMatch(/^[0-9a-f-]{36}$/)
    expect(Number.isInteger(saved.offset)).toBe(true)

    // The freeze event saves immediately; it does not wait for the debounce.
    await view.evaluate(
      "(() => { sessionStorage.removeItem('mf-scroll:2'); document.dispatchEvent(new Event('freeze')); return true })()",
    )
    const frozen = JSON.parse(
      (await view.evaluate("sessionStorage.getItem('mf-scroll:2')")) as string,
    ) as { anchor: string }
    expect(frozen.anchor).toBe(saved.anchor)
  } finally {
    await view.close()
  }
}, 60_000)

it('restores an anchor that sits beyond the first window', async () => {
  // New entries arrive at the top while the tab is away, so the saved anchor
  // can be past the first page. Restore must page until the id is present, not
  // assume the old row count still reaches it.
  restoreUnread()
  const prefs = openDatabase(fixtureDbPath)
  const feed = prefs.sqlite.query('SELECT id, user_id FROM feeds LIMIT 1').get() as {
    id: string
    user_id: string
  }
  prefs.sqlite.run(
    'INSERT INTO user_prefs (user_id, scope, prefs) VALUES (?, ?, ?) ON CONFLICT (user_id, scope) DO UPDATE SET prefs = excluded.prefs',
    [feed.user_id, `feed:${feed.id}`, JSON.stringify({ hideReadItems: false, sort: 'oldest' })],
  )
  prefs.sqlite.close()

  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    await openFeedView(view)

    // Pull the second page, then park the first card of that page at the top.
    await view.evaluate(`
      (() => {
        const el = document.querySelector('[data-testid="entry-scroll"]')
        el.scrollTop = el.scrollHeight
        return el.scrollTop
      })()
    `)
    const paged = (await view.evaluate(
      until('return document.querySelectorAll("[data-entry-id]").length >= 110 ? 1 : 0', 5000),
    )) as number
    expect(paged).toBe(1)
    const anchorId = (await view.evaluate(`
      (() => {
        const el = document.querySelector('[data-testid="entry-scroll"]')
        const cards = document.querySelectorAll('[data-entry-id]')
        const card = cards[cards.length - 1]
        el.scrollTop = el.scrollTop + (card.getBoundingClientRect().top - el.getBoundingClientRect().top)
        return card.dataset.entryId
      })()
    `)) as string

    await new Promise((resolve) => setTimeout(resolve, 400))
    await view.reload()
    const restored = (await view.evaluate(
      until(
        `const el = document.querySelector('[data-testid="entry-scroll"]')
        const anchor = document.getElementById('entry-${anchorId}')
        if (!el || !anchor || el.scrollTop === 0) return 0
        return Math.abs(anchor.getBoundingClientRect().top - el.getBoundingClientRect().top) < 8 ? 1 : 0`,
        15_000,
      ),
    )) as number
    expect(restored).toBe(1)
    expect(
      (await view.evaluate('document.querySelectorAll("[data-entry-id]").length')) as number,
    ).toBeGreaterThan(100)
  } finally {
    await view.close()
  }
}, 60_000)

it('a reload from a stale cached document cannot resurrect read entries', async () => {
  // The reported failure: after reading, a discarded tab reloads from a cache
  // that was allowed to store the document. The SSR payload still says every
  // entry is unread; the panel poll then updates the counter, so the list and
  // the sidebar disagree. The cache proxy replays a document only when its
  // headers permit storage; `private, no-cache` makes the reload revalidate.
  restoreUnread()
  const prefs = openDatabase(fixtureDbPath)
  const feed = prefs.sqlite.query('SELECT id, user_id FROM feeds LIMIT 1').get() as {
    id: string
    user_id: string
  }
  prefs.sqlite.run(
    'INSERT INTO user_prefs (user_id, scope, prefs) VALUES (?, ?, ?) ON CONFLICT (user_id, scope) DO UPDATE SET prefs = excluded.prefs',
    [feed.user_id, `feed:${feed.id}`, JSON.stringify({ hideReadItems: false })],
  )
  prefs.sqlite.close()

  const proxy = startCacheProxy(BASE)
  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view, proxy.base)
    const feedId = fixtureFeedId()
    await openFeedView(view, feedId, proxy.base)
    await view.evaluate(until('return document.querySelectorAll("[data-entry-id]").length >= 10'))

    // Read a batch the way a scroll does, leaving the cached document stale.
    await view.evaluate(`
      (() => {
        const el = document.querySelector('[data-testid="entry-scroll"]')
        el.scrollTop = 2400
        return el.scrollTop
      })()
    `)
    await new Promise((resolve) => setTimeout(resolve, 1000))

    const db = openDatabase(fixtureDbPath)
    const read = db.sqlite
      .query(
        'SELECT id FROM entries WHERE feed_id = ? AND read_at IS NOT NULL ORDER BY published_at LIMIT 1',
      )
      .get(feedId) as { id: string } | null
    db.sqlite.close()
    expect(read).not.toBeNull()

    proxy.reset()
    // A discarded tab may never fire pagehide. Model that worst case: no saved
    // scroll position, so no scroll-driven auto-read paints over the stale rows.
    await view.evaluate(
      '(() => { sessionStorage.clear(); Storage.prototype.setItem = function(){}; return true })()',
    )
    await view.reload()
    await view.evaluate(until('return document.querySelectorAll("[data-entry-id]").length >= 10'))

    const restoredClass = (await view.evaluate(`
      (() => {
        const el = document.getElementById('entry-${read!.id}')
        return el ? el.className : null
      })()
    `)) as string | null
    // The row the server knows is read must render read on the reloaded
    // document, not wait for an idle refresh or a scroll to correct it.
    expect(restoredClass).toContain('bg-gray-100')

    // The proxy must not have replayed the stale document at all.
    expect(proxy.hits()).toBe(0)
  } finally {
    await view.close()
    proxy.stop()
  }
}, 60_000)

it('a mark-read is painted while the next page is still loading', async () => {
  // The list's derive used to fetch the next page itself, and an async derive
  // holds the frame it runs in: while scrolling triggered a page read, a
  // mark-read made in the same frame stayed un-grey for the whole round trip.
  // Pages are now fetched ahead of the derive, so the paint never waits on them.
  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    restoreUnread()
    await openFeedView(view)
    await view.evaluate(until('return document.querySelectorAll("[data-entry-id]").length >= 90'))

    const report = (await view.evaluate(`(async () => {
      const el = document.querySelector('[data-testid="entry-scroll"]')
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
      const band = () => el.getBoundingClientRect().top + el.clientHeight * 0.15
      const unread = (c) => !c.className.includes('bg-gray-100')

      let pagePending = 0
      const realFetch = window.fetch
      window.fetch = async (...args) => {
        const [url, init] = args
        const body = typeof init?.body === 'string' ? init.body : ''
        const isPage = String(url).includes('viewEntries')
        if (isPage) pagePending++
        if (isPage) await sleep(800)
        try { return await realFetch(...args) } finally { if (isPage) pagePending-- }
      }

      el.scrollTop = 600
      await sleep(400)

      // Ask for the next page (the sentinel), then come back before it lands.
      const sentinel = document.getElementById('entry-sentinel')
      const sentinelTop = sentinel.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop
      el.scrollTop = sentinelTop - el.clientHeight + 100
      await sleep(80)
      const inFlight = pagePending
      el.scrollTop = 400
      await sleep(80)

      let node = null
      for (const c of document.querySelectorAll('[data-entry-id]')) {
        if (unread(c) && c.getBoundingClientRect().top > band() + 80) { node = c; break }
      }
      if (!node) return { error: 'no unread card below the band' }

      let changed = null
      const obs = new MutationObserver(() => {
        if (changed === null && !unread(node)) changed = Math.round(performance.now() - t0)
      })
      obs.observe(node, { attributes: true, attributeFilter: ['class'] })
      const t0 = performance.now()
      el.scrollTop = el.scrollTop + (node.getBoundingClientRect().top - band() + 10)
      await sleep(400)
      obs.disconnect()
      return { inFlight, latencyMs: changed, pendingWhenSettled: pagePending, endedRead: !unread(node) }
    })()`)) as Record<string, unknown>
    console.log('optimistic mark during paging:', JSON.stringify(report))

    expect(report.inFlight).toBeGreaterThan(0)
    expect(report.endedRead).toBe(true)
    // Well inside the 800ms page read: this is the paint, not the round trip.
    expect(report.latencyMs).toBeLessThan(250)
  } finally {
    await view.close()
  }
}, 60_000)

it('the sidebar shows newest-unread age and the top bar shows no unread count', async () => {
  const view = new Bun.WebView({ width: 1100, height: 800 })
  const feedId = fixtureFeedId()
  try {
    await signIn(view)
    restoreUnread()
    await openFeedView(view, feedId)
    await view.evaluate(until('return document.querySelectorAll("[data-entry-id]").length >= 90'))

    const report = (await view.evaluate(`(() => {
      const a = document.querySelector('[data-testid="feed-panel"] a[href="/?feed=${feedId}"]')
      const row = a && a.closest('li')
      const mtime = document.querySelector('.mtime')
      return {
        age: row?.querySelector('[data-testid="feed-age"]')?.textContent.trim() ?? '',
        ageTitle: row?.querySelector('[data-testid="feed-age"]')?.getAttribute('title') ?? null,
        ageHitSafe:
          row?.querySelector('[data-testid="feed-age"] > span.pointer-events-none') !== null,
        mtimeTitle: mtime?.getAttribute('title') ?? null,
        mtimeHitSafe: mtime?.querySelector(':scope > span.pointer-events-none') !== null,
        mtimeTag: mtime?.tagName ?? null,
        mtimeHref: mtime?.getAttribute('href') ?? null,
        mtimeEntryId: mtime?.closest('[data-entry-id]')?.getAttribute('data-entry-id') ?? null,
        counts: document.querySelectorAll('[data-testid="feed-count"]').length,
        topBarCount: document.querySelectorAll('[data-testid="feed-menu-count"]').length,
      }
    })()`)) as {
      age: string
      ageTitle: string | null
      ageHitSafe: boolean
      mtimeTitle: string | null
      mtimeHitSafe: boolean
      mtimeTag: string | null
      mtimeHref: string | null
      mtimeEntryId: string | null
      counts: number
      topBarCount: number
    }
    const db = openDatabase(fixtureDbPath)
    const latest = db.sqlite
      .query(
        'SELECT max(published_at) AS ms FROM entries WHERE feed_id = ? AND read_at IS NULL AND removed_at IS NULL',
      )
      .get(feedId) as { ms: number }
    const entry = db.sqlite
      .query('SELECT published_at AS ms FROM entries WHERE id = ?')
      .get(report.mtimeEntryId) as { ms: number } | null
    db.sqlite.close()
    expect(report.age).toMatch(/^(now|\d+[mhdMy])$/)
    expect(report.ageTitle).toBe(await browserFriendlyDate(view, latest.ms))
    expect(report.ageHitSafe).toBe(true)
    expect(entry).not.toBeNull()
    expect(report.mtimeTitle).toBe(await browserFriendlyDate(view, entry!.ms))
    expect(report.mtimeHitSafe).toBe(true)
    // The age is a label, not a duplicate of the title link.
    expect(report.mtimeTag).toBe('SPAN')
    expect(report.mtimeHref).toBeNull()
    expect(report.counts).toBe(0)
    expect(report.topBarCount).toBe(0)

    // A fetch-error warning that mentions when the feed was last tried carries
    // the friendly date beside the relative label.
    const errorAt = Date.now() - 5 * 60_000
    const update = openDatabase(fixtureDbPath)
    update.sqlite.run(
      'UPDATE feeds SET parsing_error_count = 2, last_error_at = ?, last_error = ? WHERE id = ?',
      [errorAt, 'boom', feedId],
    )
    update.sqlite.close()
    try {
      await view.navigate(`${BASE}/?feed=${feedId}`)
      const warning = (await view.evaluate(
        until(
          `const e = document.querySelector('[data-testid="feed-error"]'); return e ? (e.getAttribute('title') || '') : ''`,
          5_000,
        ),
      )) as string
      expect(warning).toContain(await browserFriendlyDate(view, errorAt))
    } finally {
      const restore = openDatabase(fixtureDbPath)
      restore.sqlite.run(
        'UPDATE feeds SET parsing_error_count = 1, last_error_at = NULL, last_error = NULL WHERE id = ?',
        [feedId],
      )
      restore.sqlite.close()
    }
  } finally {
    await view.close()
  }
}, 60_000)

it('relative-time labels refresh when the tab resumes', async () => {
  const view = new Bun.WebView({ width: 1100, height: 800 })
  const feedId = fixtureFeedId()
  try {
    await signIn(view)
    restoreUnread()
    await openFeedView(view, feedId)
    await view.evaluate(until('return document.querySelectorAll("[data-entry-id]").length >= 90'))

    const before = await sidebarAge(view, feedId)
    await view.evaluate(`(() => {
      const realNow = Date.now.bind(Date)
      Date.now = () => realNow() + 10 * 60_000
      document.dispatchEvent(new Event('visibilitychange'))
      return true
    })()`)
    const after = (await view.evaluate(
      until(
        `const a = document.querySelector('[data-testid="feed-panel"] a[href="/?feed=${feedId}"]')
        const c = a && a.closest('li') && a.closest('li').querySelector('[data-testid="feed-age"]')
        const t = c ? c.textContent.trim() : ''
        const mins = Number(t.slice(0, -1))
        return t.endsWith('m') && Number.isInteger(mins) && mins > 0 ? t : ''`,
        5_000,
      ),
    )) as string
    expect(after).not.toBe('')
    expect(after).not.toBe(before)
  } finally {
    await view.close()
  }
}, 60_000)

it('a rejected mark-read puts the row back', async () => {
  // The card is an optimistic guess. The framework owns it now, so a rejection
  // reverts without a manual rollback.
  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    restoreUnread()
    await openFeedView(view)
    await view.evaluate(until('return document.querySelectorAll("[data-entry-id]").length >= 90'))

    const report = (await view.evaluate(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
      const unread = (c) => !c.className.includes('bg-gray-100')
      const waitFor = async (predicate, timeout = 3000) => {
        const start = performance.now()
        while (performance.now() - start < timeout) {
          if (predicate()) return true
          await sleep(25)
        }
        return false
      }

      const realFetch = window.fetch
      window.fetch = (...args) => {
        if (String(args[0]).includes('markRead') || String(args[0]).includes('markUnread')) {
          return Promise.resolve(new Response('nope', { status: 500 }))
        }
        return realFetch(...args)
      }

      const card = [...document.querySelectorAll('[data-entry-id]')].find(unread)
      if (!card) return { error: 'no unread card' }

      let becameRead = false
      const obs = new MutationObserver(() => { if (!unread(card)) becameRead = true })
      obs.observe(card, { attributes: true, attributeFilter: ['class'] })
      card.querySelector('button[aria-label="Mark read"]').click()

      const reverted = await waitFor(() => becameRead && unread(card))
      obs.disconnect()
      // The banner renders after the row reverts: wait for it, or a fast revert
      // reads the message before it exists.
      await waitFor(() => !!document.querySelector('[data-testid="write-error"]'))
      const banner = document.querySelector('[data-testid="write-error"]')
      const message = banner ? banner.textContent : null
      banner?.querySelector('button')?.click()
      return { becameRead, reverted, message }
    })()`)) as Record<string, unknown>
    console.log('rejected mark-read:', JSON.stringify(report))

    expect(report.becameRead).toBe(true)
    expect(report.reverted).toBe(true)
    expect(String(report.message)).toContain('Could not mark that read')
  } finally {
    await view.close()
  }
}, 60_000)

/**
 * Point the fixture feed at known view prefs.
 *
 * Earlier tests leave `hideReadItems: false` on it (they need read rows visible),
 * and these two depend on the default: read rows leave the screen when the view
 * is re-read.
 */
const setFixturePrefs = (prefs: Record<string, unknown>): void => {
  const handle = openDatabase(fixtureDbPath)
  const feed = handle.sqlite.query('SELECT user_id FROM feeds LIMIT 1').get() as { user_id: string }
  handle.sqlite.run(
    'INSERT INTO user_prefs (user_id, scope, prefs) VALUES (?, ?, ?) ON CONFLICT (user_id, scope) DO UPDATE SET prefs = excluded.prefs',
    [feed.user_id, `feed:${fixtureFeedId()}`, JSON.stringify(prefs)],
  )
  handle.sqlite.close()
}

/** Add one unread entry to the fixture feed, as a feed poll would. */
const insertArrival = (title: string): string => {
  const handle = openDatabase(fixtureDbPath)
  const feed = handle.sqlite
    .query(
      'SELECT id, user_id, (SELECT max(published_at) FROM entries WHERE feed_id = feeds.id) AS newest FROM feeds LIMIT 1',
    )
    .get() as { id: string; user_id: string; newest: number }
  const now = epochMs(Date.now())
  // After the newest row, whichever clock ran first — the fixture seeds entries
  // two minutes into its own future.
  const publishedAt = epochMs(Math.max(now, feed.newest) + 5_000)
  const id = newEntryId(now)
  handle.sqlite.run(
    `INSERT INTO entries (id, user_id, feed_id, hash, title, content, published_at, created_at, changed_at)
     VALUES (?, ?, ?, ?, ?, '<p>arrived</p>', ?, ?, ?)`,
    [id, feed.user_id, feed.id, `arrival-${id}`, title, publishedAt, now, now],
  )
  handle.sqlite.close()
  return id
}

/**
 * Wait for a page-side predicate without page timers.
 *
 * After the virtual-time skip below the page's own `setTimeout` no longer fires,
 * so the usual `until()` helper would never tick. Poll from Bun instead.
 */
const waitInPage = async (
  view: Bun.WebView,
  script: string,
  timeoutMs = 10_000,
): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await view.evaluate(script)) return true
    await Bun.sleep(100)
  }
  return false
}

/** How many entries the fixture feed currently has. */
const fixtureEntryCount = (): number => {
  const handle = openDatabase(fixtureDbPath)
  const n = (
    handle.sqlite
      .query('SELECT count(*) AS n FROM entries WHERE feed_id = ?')
      .get(fixtureFeedId()) as {
      n: number
    }
  ).n
  handle.sqlite.close()
  return n
}

/** How many rows in the fixture feed carry a read mark. */
const fixtureReadCount = (): number => {
  const handle = openDatabase(fixtureDbPath)
  const n = (
    handle.sqlite
      .query('SELECT count(*) AS n FROM entries WHERE feed_id = ? AND read_at IS NOT NULL')
      .get(fixtureFeedId()) as { n: number }
  ).n
  handle.sqlite.close()
  return n
}

/** The row a window opens on, in the order the server resolves (`published_at`, `id`). */
const fixtureEdgeEntryId = (edge: 'oldest' | 'newest'): string => {
  const handle = openDatabase(fixtureDbPath)
  const row = handle.sqlite
    .query(
      `SELECT id FROM entries WHERE feed_id = ? ORDER BY published_at ${edge === 'oldest' ? 'ASC' : 'DESC'}, id ${edge === 'oldest' ? 'ASC' : 'DESC'} LIMIT 1`,
    )
    .get(fixtureFeedId()) as { id: string }
  handle.sqlite.close()
  return row.id
}

/** Wait for a mark-read write to reach the database (the suite polls from Bun). */
const waitForReadCount = async (atLeast: number, timeoutMs = 5_000): Promise<number> => {
  const deadline = Date.now() + timeoutMs
  let n = fixtureReadCount()
  while (n < atLeast && Date.now() < deadline) {
    await Bun.sleep(100)
    n = fixtureReadCount()
  }
  return n
}

/**
 * Scroll until the window holds every row — the precondition for a tail append.
 *
 * Scroll the sentinel into view rather than to the absolute bottom: the list's
 * trailing 100dvh padding means a jump to `scrollHeight` parks the sentinel
 * *above* the viewport, where IntersectionObserver never reports it.
 */
const loadAllRows = async (view: Bun.WebView): Promise<{ rows: number; total: number }> => {
  const total = fixtureEntryCount()
  let previous = -1
  for (let attempt = 0; attempt < 15; attempt++) {
    await view.evaluate(`(() => {
      const el = document.querySelector('[data-testid="entry-scroll"]')
      const sentinel = document.getElementById('entry-sentinel')
      const sentinelTop = sentinel.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop
      el.scrollTop = sentinelTop - el.clientHeight / 2
      return true
    })()`)
    await Bun.sleep(300)
    const rows = (await view.evaluate(
      'document.querySelectorAll("[data-entry-id]").length',
    )) as number
    if (rows >= total && rows === previous) return { rows, total }
    previous = rows
  }
  return { rows: previous, total }
}

/** The friendly date title a relative-time label should carry, in the browser's locale/time zone. */
const browserFriendlyDate = (view: Bun.WebView, ms: number): Promise<string> =>
  view.evaluate(
    `new Date(${ms}).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })`,
  ) as Promise<string>

/** The newest-unread age label the sidebar shows for one feed. */
const sidebarAge = async (view: Bun.WebView, feedId: string): Promise<string> =>
  (await view.evaluate(`(() => {
    const a = document.querySelector('[data-testid="feed-panel"] a[href="/?feed=${feedId}"]')
    const c = a && a.closest('li') && a.closest('li').querySelector('[data-testid="feed-age"]')
    return c ? c.textContent.trim() : ''
  })()`)) as string

it('tapping the active feed re-opens the view, so read rows leave the screen', async () => {
  // Marking read deliberately leaves the row on screen ("a row you read cannot
  // vanish from under you"). Tapping the feed you are already on is the old
  // escape hatch: a fresh navigation, which re-reads and drops read rows.
  restoreUnread()
  setFixturePrefs({ hideReadItems: true, sort: 'oldest' })
  const feedId = fixtureFeedId()
  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    await openFeedView(view, feedId)

    const first = (await view.evaluate(`
      (() => {
        const card = document.querySelector('[data-entry-id]')
        const button = card && card.querySelector('button[aria-label="Mark read"]')
        if (!card || !button) return null
        button.click()
        return card.getAttribute('data-entry-id')
      })()
    `)) as string | null
    expect(first).not.toBeNull()

    // The optimistic write paints the row read, and the row stays.
    const painted = (await view.evaluate(
      until(
        `const el = document.querySelector('[data-entry-id="${first}"]'); return el && el.className.includes('bg-gray-100') ? 1 : 0`,
      ),
    )) as number
    expect(painted).toBe(1)

    await view.click(`[data-testid="feed-panel"] a[href="/?feed=${feedId}"]`)

    const dropped = (await view.evaluate(
      until(`return document.querySelector('[data-entry-id="${first}"]') ? 0 : 1`),
    )) as number
    expect(dropped).toBe(1)

    const after = (await view.evaluate(`({
      search: location.search,
      top: document.querySelector('[data-testid="entry-scroll"]').scrollTop,
      rows: document.querySelectorAll('[data-entry-id]').length,
    })`)) as { search: string; top: number; rows: number }
    expect(after.search).toBe(`?feed=${feedId}`) // in place, not a navigation
    expect(after.top).toBe(0)
    expect(after.rows).toBeGreaterThan(0)
  } finally {
    await view.close()
  }
}, 60_000)

it('switching the sort re-reads the window at the top and marks nothing read', async () => {
  // The sort row used to change only its own label. A window is a projection
  // over the prefs the server resolved into the filter, and the derive starts
  // over only for a new view, generation or mode — so nothing was ever asked
  // for. It now re-reads, which means the reader also has to land at the top:
  // the new order is not the list they were in.
  //
  // Careful part: that jump is programmatic. If it counted as the reader
  // scrolling, the scroll pass would sweep the new list at once — and at the
  // old depth it would be the whole thing.
  restoreUnread()
  setFixturePrefs({ hideReadItems: true, sort: 'newest' })
  const feedId = fixtureFeedId()
  const newestFirst = fixtureEdgeEntryId('newest')
  const oldestFirst = fixtureEdgeEntryId('oldest')
  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    await openFeedView(view, feedId)
    expect(
      await view.evaluate(
        `document.querySelector('[data-entry-id]').getAttribute('data-entry-id')`,
      ),
    ).toBe(newestFirst)

    // Read like a reader: scroll, and let the pass mark what went past.
    await view.evaluate(
      `(() => { const el = document.querySelector('[data-testid="entry-scroll"]'); el.scrollTop = 1200; return el.scrollTop })()`,
    )
    await waitForReadCount(1)
    // Let the write settle: this count is the baseline the jump must not move.
    await Bun.sleep(400)
    const before = fixtureReadCount()
    expect(before).toBeGreaterThan(0)

    await view.click('[data-testid="feed-menu-trigger"]')
    await view.click('[data-testid="feed-menu-sort"]')

    const swapped = await waitInPage(
      view,
      `(() => {
        const card = document.querySelector('[data-entry-id]')
        return card && card.getAttribute('data-entry-id') === '${oldestFirst}' ? 1 : 0
      })()`,
    )
    expect(swapped).toBe(true)

    const after = (await view.evaluate(`({
      top: document.querySelector('[data-testid="entry-scroll"]').scrollTop,
      first: document.querySelector('[data-entry-id]').getAttribute('data-entry-id'),
    })`)) as { top: number; first: string }
    expect(after.first).toBe(oldestFirst) // the window really was re-read
    expect(after.top).toBe(0) // …and starts at the top

    // The jump marked nothing: no row the reader never scrolled past is read.
    await Bun.sleep(600)
    expect(fixtureReadCount()).toBe(before)

    // The next gesture reaches only what it actually passed, not the backlog
    // the reader was standing in before the switch.
    await view.evaluate(
      `(() => { const el = document.querySelector('[data-testid="entry-scroll"]'); el.scrollTop = el.scrollTop + 120; return el.scrollTop })()`,
    )
    const nudged = await waitForReadCount(before + 1)
    expect(nudged).toBeGreaterThan(before)
    expect(nudged).toBeLessThan(before + 10)
  } finally {
    await view.close()
  }
}, 60_000)

it('hiding read items re-reads the window at the top, so the rows actually leave', async () => {
  // The same defect as the sort row: `hideReadItems` is folded into the filter
  // server-side, so the window has to be re-read for a read row to disappear.
  // It is the same reset, so it also lands at the top.
  restoreUnread()
  setFixturePrefs({ hideReadItems: false, sort: 'newest' })
  const feedId = fixtureFeedId()
  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    await openFeedView(view, feedId)

    const readId = (await view.evaluate(`
      (() => {
        const card = document.querySelector('[data-entry-id]')
        const button = card && card.querySelector('button[aria-label="Mark read"]')
        if (!card || !button) return null
        button.click()
        return card.getAttribute('data-entry-id')
      })()
    `)) as string | null
    expect(readId).not.toBeNull()
    expect(await waitForReadCount(1)).toBeGreaterThan(0)

    // Stand the reader somewhere else, so the reset is observable.
    await view.evaluate(
      `(() => { const el = document.querySelector('[data-testid="entry-scroll"]'); el.scrollTop = 600; return el.scrollTop })()`,
    )

    await view.click('[data-testid="feed-menu-trigger"]')
    await view.click('[data-testid="feed-menu-read-items"]')

    const gone = await waitInPage(
      view,
      `document.querySelector('[data-entry-id="${readId}"]') ? 0 : 1`,
    )
    expect(gone).toBe(true)

    const after = (await view.evaluate(`({
      top: document.querySelector('[data-testid="entry-scroll"]').scrollTop,
      rows: document.querySelectorAll('[data-entry-id]').length,
    })`)) as { top: number; rows: number }
    expect(after.top).toBe(0)
    expect(after.rows).toBeGreaterThan(0)
  } finally {
    await view.close()
  }
}, 60_000)

it('a poll appends arrivals to an oldest-first window without moving it', async () => {
  // The report: the sidebar polled and showed unreads, while the item list said
  // there were none. In an oldest-first view arrivals land after the last row, so
  // the list only has to ask for the page beyond the tail.
  restoreUnread()
  setFixturePrefs({ hideReadItems: true, sort: 'oldest' })
  const feedId = fixtureFeedId()

  // Chrome's virtual time is what makes this test fast: the 60s idle poll fires
  // as soon as the budget is granted. cdp() is Chrome-only, so ask for it.
  const view = new Bun.WebView({ backend: 'chrome', width: 1100, height: 800 })
  try {
    await signIn(view)
    await openFeedView(view, feedId)

    // Put the window at its end — the state a tail append starts from.
    const { rows, total } = await loadAllRows(view)
    expect(rows).toBe(total)

    const arrival = insertArrival('Poll arrival')
    const before = (await view.evaluate(`({
      top: document.querySelector('[data-testid="entry-scroll"]').scrollTop,
      count: document.querySelectorAll('[data-entry-id]').length,
    })`)) as { top: number; count: number }

    // 65s of virtual time: one poll tick, with virtual time paused while the
    // poll's requests are in flight.
    await view.cdp('Emulation.setVirtualTimePolicy', {
      policy: 'pauseIfNetworkFetchesPending',
      budget: 65_000,
    })

    const appeared = await waitInPage(view, `!!document.getElementById('entry-${arrival}') ? 1 : 0`)
    expect(appeared).toBe(true)

    const after = (await view.evaluate(`({
      top: document.querySelector('[data-testid="entry-scroll"]').scrollTop,
      count: document.querySelectorAll('[data-entry-id]').length,
      search: location.search,
    })`)) as { top: number; count: number; search: string }
    expect(after.count).toBe(before.count + 1)
    // Appended below the reading position: nothing moved.
    expect(after.top).toBe(before.top)
    expect(after.search).toBe(`?feed=${feedId}`)
  } finally {
    await view.close()
  }
}, 90_000)

it('two polls racing the tail do not append the same page twice', async () => {
  // The duplicate report: the arrivals rendered as `… A B A B` at the end of an
  // oldest-first window. Two polls asked the same "what came after your last
  // row?" question; the second answer landed after the first had been appended,
  // so the window grew to hold that page again. Every id then appeared on two
  // cards — both were marked read, and `j` circled between them because a card
  // is resolved by id, which finds the first copy.
  restoreUnread()
  setFixturePrefs({ hideReadItems: true, sort: 'oldest' })
  const feedId = fixtureFeedId()
  const view = new Bun.WebView({ backend: 'chrome', width: 1100, height: 800 })
  try {
    await signIn(view)
    await openFeedView(view, feedId)
    const { rows, total } = await loadAllRows(view)
    expect(rows).toBe(total)

    insertArrival('Race arrival one')
    insertArrival('Race arrival two')
    const before = (await view.evaluate(
      'document.querySelectorAll("[data-entry-id]").length',
    )) as number

    // Widen the tail request so the second poll starts while the first is still
    // on the wire: the timer, the return-to-tab trigger and the deferred poll do
    // not wait for each other, and none of them waits for an answer.
    await view.cdp('Network.enable', {})
    await view.cdp('Network.emulateNetworkConditions', {
      offline: false,
      latency: 2_500,
      downloadThroughput: -1,
      uploadThroughput: -1,
    })

    // A real visibilitychange can fire while the document settles; wait out the
    // trigger's 1s debounce so the polls below are not folded into it.
    await Bun.sleep(1_200)
    // Two polls, past the trigger debounce, with the first still fetching.
    await view.evaluate(`(document.dispatchEvent(new Event('visibilitychange')), true)`)
    await Bun.sleep(1_200)
    await view.evaluate(`(window.dispatchEvent(new Event('pageshow')), true)`)

    const appeared = await waitInPage(
      view,
      `document.querySelectorAll('[data-entry-id]').length >= ${before + 2} ? 1 : 0`,
      15_000,
    )
    expect(appeared).toBe(true)
    // The second poll's answer lands a fetch later; the page must not double.
    await Bun.sleep(3_500)

    const after = (await view.evaluate(`
      (() => {
        const ids = [...document.querySelectorAll('[data-entry-id]')].map((el) => el.getAttribute('data-entry-id'))
        return { count: ids.length, unique: new Set(ids).size }
      })()
    `)) as { count: number; unique: number }
    expect(after.count).toBe(before + 2)
    expect(after.unique).toBe(after.count)
  } finally {
    await view.close()
  }
}, 120_000)

it('coming back to the tab refreshes it at once, appending oldest-first arrivals', async () => {
  // A hidden tab does not poll (nobody can see it, and phones should not keep
  // the radio awake); the visibility trigger is what makes it current on return.
  // No timer is involved: the whole test runs in a couple of seconds.
  restoreUnread()
  setFixturePrefs({ hideReadItems: true, sort: 'oldest' })
  const feedId = fixtureFeedId()
  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    await openFeedView(view, feedId)
    const { rows, total } = await loadAllRows(view)
    expect(rows).toBe(total)

    const arrival = insertArrival('Return arrival')
    // A real visibilitychange can fire while the document settles; wait out the
    // trigger's 1s debounce so this one is not folded into it.
    await Bun.sleep(1_100)
    await view.evaluate(`(document.dispatchEvent(new Event('visibilitychange')), true)`)

    const appeared = (await view.evaluate(
      until(`return document.getElementById('entry-${arrival}') ? 1 : 0`, 5_000),
    )) as number
    expect(appeared).toBe(1)
    expect(await sidebarAge(view, feedId)).toMatch(/^(now|\d+[mhdMy])$/)
  } finally {
    await view.close()
  }
}, 60_000)

it('a newest-first view refreshes the sidebar on return but leaves the list alone', async () => {
  restoreUnread()
  setFixturePrefs({ hideReadItems: true, sort: 'newest' })
  const feedId = fixtureFeedId()
  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    await openFeedView(view, feedId)
    expect(await sidebarAge(view, feedId)).toMatch(/^(now|\d+[mhdMy])$/)

    const arrival = insertArrival('Newest arrival')
    await view.evaluate(`(() => {
      window.__panelReads = 0
      const realFetch = window.fetch
      window.fetch = (...args) => {
        if (String(args[0]).includes('viewPanel')) window.__panelReads++
        return realFetch(...args)
      }
      return true
    })()`)
    // Wait out any visibilitychange the browser fired while the page settled.
    await Bun.sleep(1_100)
    await view.evaluate(`(document.dispatchEvent(new Event('visibilitychange')), true)`)

    const reads = (await view.evaluate(
      until(`return window.__panelReads > 0 ? window.__panelReads : 0`, 5_000),
    )) as number
    expect(reads).toBeGreaterThan(0)
    // Newest-first arrivals land at the top, where inserting would move the
    // reader: the list waits for an explicit re-open.
    expect(await view.evaluate(`document.getElementById('entry-${arrival}') ? 1 : 0`)).toBe(0)
  } finally {
    await view.close()
  }
}, 60_000)

it('a failed poll keeps the last sidebar snapshot and says it is offline', async () => {
  restoreUnread()
  setFixturePrefs({ hideReadItems: true, sort: 'oldest' })
  const feedId = fixtureFeedId()
  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    await openFeedView(view, feedId)

    await view.evaluate(`(() => {
      window.__realFetch = window.fetch
      window.fetch = (...args) =>
        String(args[0]).includes('viewPanel')
          ? Promise.resolve(new Response('nope', { status: 500 }))
          : window.__realFetch(...args)
      return true
    })()`)
    // Wait out any visibilitychange the browser fired while the page settled.
    await Bun.sleep(1_100)
    await view.evaluate(`(document.dispatchEvent(new Event('visibilitychange')), true)`)

    const shown = (await view.evaluate(
      until(`return document.querySelector('[data-testid="offline"]') ? 1 : 0`, 5_000),
    )) as number
    expect(shown).toBe(1)
    // The snapshot is still there — a failed read is not a failed screen.
    expect(await sidebarAge(view, feedId)).toMatch(/^(now|\d+[mhdMy])$/)

    await view.evaluate(`(window.fetch = window.__realFetch, true)`)
    // The resume triggers debounce for a second; cross it before asking again.
    await Bun.sleep(1_100)
    await view.evaluate(`(document.dispatchEvent(new Event('visibilitychange')), true)`)
    const cleared = (await view.evaluate(
      until(`return document.querySelector('[data-testid="offline"]') ? 0 : 1`, 5_000),
    )) as number
    expect(cleared).toBe(1)
  } finally {
    await view.close()
  }
}, 60_000)

it('an offline poll on an empty view shows offline and recovers with an arrival', async () => {
  setFixturePrefs({ hideReadItems: true, sort: 'oldest' })
  const feedId = fixtureFeedId()
  const handle = openDatabase(fixtureDbPath)
  handle.sqlite.run('UPDATE entries SET read_at = 1 WHERE feed_id = ?', [feedId])
  handle.sqlite.close()
  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    await view.navigate(`${BASE}/?feed=${feedId}`)
    const empty = (await view.evaluate(
      until(
        `const text = document.querySelector('[data-testid="entry-list"]')?.textContent || ''
        return text.includes('No entries.') ? 1 : 0`,
        10_000,
      ),
    )) as number
    expect(empty).toBe(1)

    await view.evaluate(`(() => {
      window.__unhandled = 0
      window.addEventListener('unhandledrejection', () => { window.__unhandled++ })
      window.__realFetch = window.fetch
      window.fetch = () => Promise.reject(new TypeError('Failed to fetch'))
      return true
    })()`)
    await Bun.sleep(1_100)
    await view.evaluate(`(document.dispatchEvent(new Event('visibilitychange')), true)`)

    const shown = (await view.evaluate(
      until(`return document.querySelector('[data-testid="offline"]') ? 1 : 0`, 5_000),
    )) as number
    expect(shown).toBe(1)
    await Bun.sleep(200)
    expect(await view.evaluate('window.__unhandled')).toBe(0)

    await view.evaluate(`(window.fetch = window.__realFetch, true)`)
    const arrival = insertArrival('Offline recovery arrival')
    await Bun.sleep(1_100)
    await view.evaluate(`(document.dispatchEvent(new Event('visibilitychange')), true)`)

    const cleared = (await view.evaluate(
      until(`return document.querySelector('[data-testid="offline"]') ? 0 : 1`, 5_000),
    )) as number
    expect(cleared).toBe(1)
    const appeared = (await view.evaluate(
      until(`return document.querySelector('[data-entry-id="${arrival}"]') ? 1 : 0`, 5_000),
    )) as number
    expect(appeared).toBe(1)
    expect(await view.evaluate('window.__unhandled')).toBe(0)
  } finally {
    await view.close()
    restoreUnread()
  }
}, 60_000)

it('a failed feed load shows a read error that retries in place', async () => {
  restoreUnread()
  setFixturePrefs({ hideReadItems: true, sort: 'oldest' })
  const feedId = fixtureFeedId()
  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    await view.navigate(`${BASE}/`)
    const home = (await view.evaluate(
      until(`return document.querySelector('.app-sidebar a[href*="feed="]') ? 1 : 0`, 10_000),
    )) as number
    expect(home).toBe(1)

    await view.evaluate(`(() => {
      window.__unhandled = 0
      window.addEventListener('unhandledrejection', () => { window.__unhandled++ })
      window.__realFetch = window.fetch
      window.fetch = (...args) => {
        if (String(args[0]).includes('viewEntries')) {
          return Promise.reject(new TypeError('Failed to fetch'))
        }
        return window.__realFetch(...args)
      }
      return true
    })()`)
    const clicked = (await view.evaluate(`(() => {
      const link = [...document.querySelectorAll('.app-sidebar a')].find(
        (a) => a.getAttribute('href') === ${JSON.stringify(`/?feed=${feedId}`)},
      )
      if (!link) return ''
      link.click()
      return link.getAttribute('href')
    })()`)) as string
    expect(clicked).toBe(`/?feed=${feedId}`)

    const message = (await view.evaluate(
      until(
        `const el = document.querySelector('[data-testid="read-error"]')
        return el ? el.textContent : ''`,
        10_000,
      ),
    )) as string
    expect(message).toContain('Can’t reach the server.')
    const listText = (await view.evaluate(
      `document.querySelector('[data-testid="entry-list"]')?.textContent || ''`,
    )) as string
    expect(listText).not.toContain('No entries.')
    const chrome = (await view.evaluate(`({
      toolbar: !!document.querySelector('header'),
      sidebar: !!document.querySelector('[data-testid="feed-panel"]'),
    })`)) as { toolbar: boolean; sidebar: boolean }
    expect(chrome.toolbar).toBe(true)
    expect(chrome.sidebar).toBe(true)
    await Bun.sleep(200)
    expect(await view.evaluate('window.__unhandled')).toBe(0)

    await view.evaluate(`(window.fetch = window.__realFetch, true)`)
    await view.click('[data-testid="read-error-retry"]')
    const recovered = (await view.evaluate(
      until(
        `return !document.querySelector('[data-testid="read-error"]') &&
          document.querySelectorAll('[data-entry-id]').length > 0 ? 1 : 0`,
        10_000,
      ),
    )) as number
    expect(recovered).toBe(1)
    expect(await view.evaluate('window.__unhandled')).toBe(0)
    expect(await view.evaluate(`location.search`)).toBe(`?feed=${feedId}`)
  } finally {
    await view.close()
  }
}, 60_000)

it('the document title names the view', async () => {
  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    await openFeedView(view)
    const title = (await view.evaluate(
      until(`return document.title.includes('Blog') ? document.title : ''`, 5_000),
    )) as string
    expect(title).toBe('Blog — spfy rss')

    await view.navigate(`${BASE}/`)
    const home = (await view.evaluate(
      until(`return document.title === 'spfy rss' ? document.title : ''`, 5_000),
    )) as string
    expect(home).toBe('spfy rss')
  } finally {
    await view.close()
  }
}, 45_000)

it('a swipe right opens the mobile drawer; a left swipe closes it', async () => {
  const view = new Bun.WebView({ width: 420, height: 800 })
  try {
    await signIn(view)
    restoreUnread()
    await openFeedView(view)

    await view.evaluate(`
      (() => {
        window.__vibrations = []
        Object.defineProperty(navigator, 'vibrate', {
          configurable: true,
          value: (pattern) => { window.__vibrations.push(pattern); return true },
        })
        return true
      })()
    `)
    const vibrations = `window.__vibrations.join(',')`

    const drawerWidth = `(() => {
      const el = document.querySelector('.app-sidebar')
      return el ? Math.round(el.getBoundingClientRect().width) : -1
    })()`
    /** A synthetic pointer drag across the reading pane. Constructed
     *  PointerEvents default `isPrimary` to false, which the handler rejects. */
    const swipe = (fromX: number, toX: number) => `
      (() => {
        const target = document.querySelector('[data-testid="entry-scroll"]')
        window.getSelection()?.removeAllRanges()
        const fire = (type, x, buttons) => target.dispatchEvent(new PointerEvent(type, {
          bubbles: true, cancelable: true, pointerId: 1, isPrimary: true,
          pointerType: 'touch', button: 0, buttons, clientX: x, clientY: 200,
        }))
        fire('pointerdown', ${fromX}, 1)
        fire('pointermove', (${fromX} + ${toX}) / 2, 1)
        fire('pointermove', ${toX}, 1)
        fire('pointerup', ${toX}, 0)
        return true
      })()
    `

    expect(await view.evaluate(drawerWidth)).toBe(0)

    // A vertical drag is scrolling, not a drawer gesture.
    await view.evaluate(`
      (() => {
        const target = document.querySelector('[data-testid="entry-scroll"]')
        const fire = (type, x, y, buttons) => target.dispatchEvent(new PointerEvent(type, {
          bubbles: true, cancelable: true, pointerId: 1, isPrimary: true,
          pointerType: 'touch', button: 0, buttons, clientX: x, clientY: y,
        }))
        fire('pointerdown', 120, 100, 1)
        fire('pointermove', 140, 300, 1)
        fire('pointerup', 140, 300, 0)
        return true
      })()
    `)
    expect(await view.evaluate(drawerWidth)).toBe(0)
    expect(await view.evaluate(vibrations)).toBe('')

    await view.evaluate(swipe(120, 280))
    const opened = (await view.evaluate(
      until(
        `const el = document.querySelector('.app-sidebar')
         return el && el.getBoundingClientRect().width > 0 ? Math.round(el.getBoundingClientRect().width) : 0`,
      ),
    )) as number
    expect(opened).toBeGreaterThan(200)
    // Opening is the firm toggle-on pulse.
    expect(await view.evaluate(vibrations)).toBe('20')

    // Swiping left on the open drawer puts it away again, with the softer off pulse.
    await view.evaluate(swipe(280, 120))
    const closed = (await view.evaluate(
      until(
        `const el = document.querySelector('.app-sidebar')
         return el && el.getBoundingClientRect().width === 0 ? 1 : 0`,
      ),
    )) as number
    expect(closed).toBe(1)
    expect(await view.evaluate(vibrations)).toBe('20,8')

    // The hamburger carries the same on/off distinction and skips press feedback.
    // A pointerdown clears the swipe's click-swallow flag before the click lands.
    const tap = (selector: string) => `
      (() => {
        const el = document.querySelector(${JSON.stringify(selector)})
        el.dispatchEvent(new PointerEvent('pointerdown', {
          bubbles: true, cancelable: true, pointerId: 11, isPrimary: true,
          pointerType: 'touch', button: 0, buttons: 1, clientX: 20, clientY: 20,
        }))
        el.click()
        return true
      })()
    `
    await view.evaluate(tap('button[aria-label="Toggle feed list"]'))
    expect(await view.evaluate(drawerWidth)).toBeGreaterThan(200)
    await view.evaluate(tap('button[aria-label="Toggle feed list"]'))
    expect(await view.evaluate(drawerWidth)).toBe(0)
    expect(await view.evaluate(vibrations)).toBe('20,8,20,8')

    // Pressing a regular button ticks on down and softer on up; a drag that
    // scrolls away cancels the up tick.
    await view.evaluate(`
      (() => {
        const button = document.querySelector('button[aria-label="Next entry (j)"]')
        const fire = (type, x, buttons) => button.dispatchEvent(new PointerEvent(type, {
          bubbles: true, cancelable: true, pointerId: 9, isPrimary: true,
          pointerType: 'touch', button: 0, buttons, clientX: x, clientY: 40,
        }))
        fire('pointerdown', 200, 1)
        fire('pointerup', 200, 0)
        fire('pointerdown', 200, 1)
        fire('pointermove', 240, 1)
        fire('pointerup', 240, 0)
        return true
      })()
    `)
    expect(await view.evaluate(vibrations)).toBe('20,8,20,8,12,6,12')
  } finally {
    await view.close()
  }
}, 60_000)

it('YouTube entries show the video length in the collapsed row and the description', async () => {
  const now = Date.now()
  const setup = openDatabase(fixtureDbPath)
  const owner = setup.sqlite.query('SELECT user_id FROM feeds LIMIT 1').get() as {
    user_id: string
  }
  const feedId = newFeedId(epochMs(now))
  const entryId = newEntryId(epochMs(now))
  setup.sqlite.run(
    `INSERT INTO feeds (id, user_id, category_id, title, feed_url, site_url, created_at)
     VALUES (?, ?, (SELECT id FROM categories LIMIT 1), ?, ?, ?, ?)`,
    [
      feedId,
      owner.user_id,
      'YouTube',
      'https://www.youtube.com/feeds/videos.xml?channel_id=UCtest',
      'https://www.youtube.com/',
      now,
    ],
  )
  setup.sqlite.run(
    `INSERT INTO entries (id, user_id, feed_id, hash, title, url, content,
       published_at, created_at, changed_at, duration_seconds)
     VALUES (?, ?, ?, 'yt-duration-test', ?, ?, ?, ?, ?, ?, 942)`,
    [
      entryId,
      owner.user_id,
      feedId,
      'A YouTube video',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      '<p>First line.</p><p>Second line.</p>',
      now,
      now,
      now,
    ],
  )
  setup.sqlite.run(
    `INSERT INTO user_prefs (user_id, scope, prefs) VALUES (?, ?, ?)
     ON CONFLICT (user_id, scope) DO UPDATE SET prefs = excluded.prefs`,
    [owner.user_id, `feed:${feedId}`, JSON.stringify({ viewMode: 'list' })],
  )
  setup.sqlite.close()

  const view = new Bun.WebView({ width: 1100, height: 900 })
  try {
    await signIn(view)
    await view.navigate(`${BASE}/?feed=${feedId}`)
    await view.evaluate(
      until(`return document.querySelectorAll('[data-entry-id]').length > 0 ? 1 : 0`),
    )

    // Collapsed: the row carries the length, and no body is mounted.
    const collapsed = (await view.evaluate(`
      (() => {
        const card = document.querySelector('[data-entry-id]')
        return JSON.stringify({
          text: card.innerText.replace(/\\s+/g, ' ').trim(),
          hasBody: !!card.querySelector('.reading'),
        })
      })()
    `)) as string
    const row = JSON.parse(collapsed) as { text: string; hasBody: boolean }
    expect(row.text).toContain('Time: 15:42')
    expect(row.hasBody).toBe(false)

    // Expanded: the same length heads the description, then the body text.
    await view.evaluate(`document.querySelector('[data-entry-id]').click()`)
    await view.evaluate(until(`return document.querySelector('.reading') ? 1 : 0`))
    const body = (await view.evaluate(`
      (() => {
        const content = document.querySelector('.reading')
        return JSON.stringify({
          first: content.firstElementChild?.tagName.toLowerCase(),
          time: content.querySelector('figcaption')?.textContent,
          text: content.textContent,
        })
      })()
    `)) as string
    const expanded = JSON.parse(body) as { first: string; time: string; text: string }
    expect(expanded.first).toBe('figcaption')
    expect(expanded.time).toBe('Time: 15:42')
    expect(expanded.text).toContain('First line.')
    expect(expanded.text).toContain('Second line.')
  } finally {
    await view.close()
    const cleanup = openDatabase(fixtureDbPath)
    cleanup.sqlite.run('DELETE FROM entries WHERE id = ?', [entryId])
    cleanup.sqlite.run('DELETE FROM user_prefs WHERE scope = ?', [`feed:${feedId}`])
    cleanup.sqlite.run('DELETE FROM feeds WHERE id = ?', [feedId])
    cleanup.sqlite.close()
  }
}, 60_000)

it('k after G lands on the last entry, and k at index 0 leaves it unread', async () => {
  restoreUnread()
  const feedId = fixtureFeedId()
  const cleanupPrefs = openDatabase(fixtureDbPath)
  cleanupPrefs.sqlite.run('DELETE FROM user_prefs WHERE scope = ?', [`feed:${feedId}`])
  cleanupPrefs.sqlite.close()

  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    await clearScrollMemory(view)
    await openFeedView(view, feedId)
    await view.evaluate(until('return document.querySelectorAll("[data-entry-id]").length >= 5'))

    const measure = () =>
      view.evaluate(`(() => {
        const el = document.querySelector('[data-testid="entry-scroll"]')
        const pane = el.getBoundingClientRect()
        const cards = [...document.querySelectorAll('[data-entry-id]')]
        const index = cards.findIndex((c) => c.getBoundingClientRect().bottom > pane.top + 1)
        const card = index >= 0 ? cards[index] : null
        return JSON.stringify({
          index,
          n: cards.length,
          firstUnread: cards[0] ? !cards[0].className.includes('bg-gray-100') : null,
          lastBottomAbovePaneTop: cards[cards.length - 1].getBoundingClientRect().bottom <= pane.top,
          offset: card ? Math.round(card.getBoundingClientRect().top - pane.top) : null,
        })
      })()`)
    const readMeasure = async () =>
      JSON.parse((await measure()) as string) as {
        index: number
        n: number
        firstUnread: boolean | null
        lastBottomAbovePaneTop: boolean
        offset: number | null
      }

    // k at index 0 must be a no-op so the following j still takes entry 0.
    await view.press('k')
    await Bun.sleep(400)
    expect((await readMeasure()).firstUnread).toBe(true)

    await view.press('j')
    await Bun.sleep(400)
    expect((await readMeasure()).firstUnread).toBe(false)

    // Load all rows so G jumps straight to the bottom padding, then press k.
    await loadAllRows(view)
    await view.press('G')
    await Bun.sleep(200)
    const atBottom = await readMeasure()
    expect(atBottom.lastBottomAbovePaneTop).toBe(true)

    await view.press('k')
    await Bun.sleep(300)
    const afterK = await readMeasure()
    expect(afterK.index).toBe(afterK.n - 1)
    expect(Math.abs(afterK.offset ?? 999)).toBeLessThanOrEqual(2)
  } finally {
    await view.close()
  }
}, 60_000)

it('mid-glide j+m acts on the target entry, and g cancels an active glide', async () => {
  restoreUnread()
  const feedId = fixtureFeedId()
  setFixturePrefs({ viewMode: 'expanded', hideReadItems: false, sort: 'oldest' })

  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    await clearScrollMemory(view)
    await openFeedView(view, feedId)
    await view.evaluate(until('return document.querySelectorAll("[data-entry-id]").length >= 5'))

    const state = async () =>
      JSON.parse(
        (await view.evaluate(`(() => {
          const el = document.querySelector('[data-testid="entry-scroll"]')
          const pane = el.getBoundingClientRect()
          const cards = [...document.querySelectorAll('[data-entry-id]')]
          const index = cards.findIndex((c) => c.getBoundingClientRect().bottom > pane.top + 1)
          return JSON.stringify({
            index,
            scrollTop: Math.round(el.scrollTop),
            unread0: !cards[0].className.includes('bg-gray-100'),
            unread1: !cards[1].className.includes('bg-gray-100'),
          })
        })()`)) as string,
      ) as { index: number; scrollTop: number; unread0: boolean; unread1: boolean }

    // First j takes card 0.
    await view.press('j')
    await Bun.sleep(300)
    expect((await state()).unread0).toBe(false)

    // Press j to start gliding to card 1, then press m mid-glide (within ~25ms).
    await view.press('j')
    await Bun.sleep(25)
    await view.press('m')
    await Bun.sleep(400)
    const afterMidGlideM = await state()
    expect(afterMidGlideM.index).toBe(1)
    expect(afterMidGlideM.unread0).toBe(false)
    expect(afterMidGlideM.unread1).toBe(true)

    // Press j toward card 2, interrupt mid-glide with g, and verify the glide stays at 0.
    await view.press('j')
    await Bun.sleep(25)
    await view.press('g')
    await Bun.sleep(250)
    expect((await state()).scrollTop).toBe(0)

    // Pressing j right after g starts from index 0 (advancing to 1 since card 0 is read), not 3.
    await view.press('j')
    await Bun.sleep(250)
    expect((await state()).index).toBe(1)
  } finally {
    await view.close()
    const cleanup = openDatabase(fixtureDbPath)
    cleanup.sqlite.run('DELETE FROM user_prefs WHERE scope = ?', [`feed:${feedId}`])
    cleanup.sqlite.close()
  }
}, 60_000)

it('modified shortcuts and open dialogs do not trigger j/k navigation', async () => {
  restoreUnread()
  const feedId = fixtureFeedId()
  const cleanupPrefs = openDatabase(fixtureDbPath)
  cleanupPrefs.sqlite.run('DELETE FROM user_prefs WHERE scope = ?', [`feed:${feedId}`])
  cleanupPrefs.sqlite.close()

  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    await clearScrollMemory(view)
    await openFeedView(view, feedId)
    await view.evaluate(until('return document.querySelectorAll("[data-entry-id]").length >= 5'))

    // Take card 0 so scrollTop is still 0 and card 1 is still unread.
    await view.press('j')
    await Bun.sleep(300)

    await view.press('j', { modifiers: ['Control'] })
    await Bun.sleep(250)

    await view.click('[data-testid="feed-menu-trigger"]')
    await view.evaluate(until(`return document.querySelector('dialog[open]') ? 1 : 0`))
    await view.press('j')
    await view.press('ArrowDown')
    await Bun.sleep(250)
    await view.press('Escape')
    await view.evaluate(until(`return document.querySelector('dialog[open]') ? 0 : 1`))

    const after = JSON.parse(
      (await view.evaluate(`(() => {
        const el = document.querySelector('[data-testid="entry-scroll"]')
        const cards = [...document.querySelectorAll('[data-entry-id]')]
        return JSON.stringify({
          scrollTop: Math.round(el.scrollTop),
          unread1: !cards[1].className.includes('bg-gray-100'),
        })
      })()`)) as string,
    ) as { scrollTop: number; unread1: boolean }
    expect(after.scrollTop).toBe(0)
    expect(after.unread1).toBe(true)
  } finally {
    await view.close()
  }
}, 60_000)

it('list view: re-expanding renders the body, and j mid-collapse lands on the next row', async () => {
  restoreUnread()
  const feedId = fixtureFeedId()
  setFixturePrefs({ viewMode: 'list', hideReadItems: false, sort: 'oldest' })

  const view = new Bun.WebView({ width: 1100, height: 900 })
  try {
    await signIn(view)
    await clearScrollMemory(view)
    await openFeedView(view, feedId)
    await view.evaluate(
      until(`const c = document.querySelector('[data-entry-id]')
        return c && c.getBoundingClientRect().height < 200 ? 1 : 0`),
    )

    // Expand card 0, collapse it, then re-expand: the body must re-sink instead of staying blank.
    await view.evaluate(`document.querySelector('[data-entry-id]').click()`)
    await view.evaluate(
      until(
        `const b = document.querySelector('[data-entry-id] .reading'); return b && b.textContent.trim().length > 0 ? 1 : 0`,
      ),
    )
    await Bun.sleep(220)

    await view.evaluate(`document.querySelector('[data-entry-id]').click()`)
    await view.evaluate(until(`return document.querySelector('[data-entry-id] .reading') ? 0 : 1`))

    await view.evaluate(`document.querySelector('[data-entry-id]').click()`)
    await view.evaluate(
      until(
        `const b = document.querySelector('[data-entry-id] .reading'); return b && b.textContent.trim().length > 0 ? 1 : 0`,
      ),
    )
    await Bun.sleep(220)

    // Collapse card 0 and press j immediately during the 150ms CSS fold transition.
    await view.evaluate(`document.querySelector('[data-entry-id]').click()`)
    await Bun.sleep(20)
    await view.press('j')
    await Bun.sleep(300)

    const landed = JSON.parse(
      (await view.evaluate(`(() => {
        const el = document.querySelector('[data-testid="entry-scroll"]')
        const pane = el.getBoundingClientRect()
        const cards = [...document.querySelectorAll('[data-entry-id]')]
        const index = cards.findIndex((c) => c.getBoundingClientRect().bottom > pane.top + 1)
        const card = cards[index]
        return JSON.stringify({
          index,
          offset: card ? Math.round(card.getBoundingClientRect().top - pane.top) : null,
        })
      })()`)) as string,
    ) as { index: number; offset: number | null }
    expect(landed.index).toBe(1)
    expect(Math.abs(landed.offset ?? 999)).toBeLessThanOrEqual(4)

    // Double v toggle (list -> expanded -> list -> expanded) must also keep bodies populated.
    await view.press('v')
    await view.evaluate(
      until(
        `const b = document.querySelectorAll('[data-entry-id] .reading'); return b.length >= 2 ? 1 : 0`,
      ),
    )
    await view.press('v')
    await view.evaluate(until(`return document.querySelector('[data-entry-id] .reading') ? 0 : 1`))
    await view.press('v')
    await view.evaluate(
      until(
        `const b = document.querySelector('[data-entry-id] .reading'); return b && b.textContent.trim().length > 0 ? 1 : 0`,
      ),
    )
  } finally {
    await view.close()
    const cleanup = openDatabase(fixtureDbPath)
    cleanup.sqlite.run('DELETE FROM user_prefs WHERE scope = ?', [`feed:${feedId}`])
    cleanup.sqlite.close()
  }
}, 60_000)

it('returning to a freshly reopened feed after tab switch does not restore a stale scroll anchor', async () => {
  restoreUnread()
  const feedId = fixtureFeedId()
  setFixturePrefs({ viewMode: 'list', hideReadItems: false, sort: 'oldest' })

  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    await clearScrollMemory(view)
    await openFeedView(view, feedId)

    // Step down several rows and wait for scroll-memory to save.
    for (let i = 0; i < 5; i++) {
      await view.press('j')
      await Bun.sleep(160)
    }
    await view.evaluate(until(`return sessionStorage.getItem('mf-scroll:2')`))

    // Leave for Home, then re-open the same feed from the sidebar at top.
    await view.click('[data-testid="home-link"]')
    await view.evaluate(until(`return document.querySelector('[data-testid="home"]') ? 1 : 0`))
    await view.click(`[data-testid="feed-panel"] a[href="/?feed=${feedId}"]`)
    await view.evaluate(
      until(`return document.querySelectorAll('[data-entry-id]').length > 0 ? 1 : 0`),
    )
    await Bun.sleep(200)

    // Simulate opening an entry in another tab and returning (visibility hidden -> visible).
    const topAfterReturn = (await view.evaluate(`
      (async () => {
        try {
          Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
          document.dispatchEvent(new Event('visibilitychange'))
          Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
          document.dispatchEvent(new Event('visibilitychange'))
        } finally {
          delete document.visibilityState
        }
        await new Promise((r) => setTimeout(r, 200))
        return Math.round(document.querySelector('[data-testid="entry-scroll"]').scrollTop)
      })()
    `)) as number
    expect(topAfterReturn).toBe(0)
  } finally {
    await view.close()
    const cleanup = openDatabase(fixtureDbPath)
    cleanup.sqlite.run('DELETE FROM user_prefs WHERE scope = ?', [`feed:${feedId}`])
    cleanup.sqlite.close()
  }
}, 60_000)

it('a search with one word that matches nothing relaxes and says it did', async () => {
  // FTS5 AND's the terms, so one wrong remembered word used to return nothing
  // at all. The relaxation rung ranks by how many words each row matched, and
  // the list has to say the rows are near matches.
  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    await view.navigate(`${BASE}/?search=${encodeURIComponent('Plain zzzz')}`)
    const banner = (await view.evaluate(
      until(
        `const el = document.querySelector('[data-testid="search-loose"]'); return el ? el.textContent.trim() : ''`,
        5000,
      ),
    )) as string
    expect(banner).toContain('all of those words')
    const rows = (await view.evaluate(
      `document.querySelectorAll('[data-entry-id]').length`,
    )) as number
    expect(rows).toBeGreaterThan(0)
  } finally {
    await view.close()
  }
}, 45_000)

it('search pagination does not duplicate page-1 entries marked read before loading page 2', async () => {
  restoreUnread()
  const feedId = fixtureFeedId()
  const cleanupPrefs = openDatabase(fixtureDbPath)
  cleanupPrefs.sqlite.run('DELETE FROM user_prefs WHERE scope = ?', [`feed:${feedId}`])
  cleanupPrefs.sqlite.close()

  const view = new Bun.WebView({ width: 1100, height: 800 })
  try {
    await signIn(view)
    await clearScrollMemory(view)
    await view.navigate(`${BASE}/?search=Plain`)
    await view.evaluate(
      until('return document.querySelectorAll("[data-entry-id]").length === 100 ? 1 : 0'),
    )

    // Mark the first page-1 hit read, then load page 2: it must keep its place
    // and must not come back appended further down.
    const firstId = (await view.evaluate(
      `document.querySelector('[data-entry-id]').getAttribute('data-entry-id')`,
    )) as string
    await view.press('m')
    await view.evaluate(
      until(
        `const c = document.querySelector('[data-entry-id="${firstId}"]'); return c && c.className.includes('bg-gray-100') ? 1 : 0`,
      ),
    )
    await view.evaluate(`
      (async () => {
        const el = document.querySelector('[data-testid="entry-scroll"]')
        for (let i = 0; i < 20 && document.querySelectorAll('[data-entry-id]').length <= 100; i++) {
          const s = document.getElementById('entry-sentinel')
          if (s) {
            const top = s.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop
            el.scrollTop = top - el.clientHeight + 100
          }
          await new Promise((r) => setTimeout(r, 100))
        }
        return true
      })()
    `)
    await view.evaluate(
      until('return document.querySelectorAll("[data-entry-id]").length > 100 ? 1 : 0'),
    )

    const report = JSON.parse(
      (await view.evaluate(`(() => {
        const ids = [...document.querySelectorAll('[data-entry-id]')].map((el) => el.getAttribute('data-entry-id'))
        return JSON.stringify({
          total: ids.length,
          unique: new Set(ids).size,
          firstCount: ids.filter((id) => id === ${JSON.stringify(firstId)}).length,
        })
      })()`)) as string,
    ) as { total: number; unique: number; firstCount: number }
    expect(report.total).toBeGreaterThan(100)
    expect(report.unique).toBe(report.total)
    expect(report.firstCount).toBe(1)
  } finally {
    await view.close()
  }
}, 60_000)
