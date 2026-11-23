import { Show, createEffect, createSignal, onFlush, untrack } from 'solid-js'

import type { EntrySummary } from '../shared/types'
import { READING_TIME_DISPLAY_MIN } from '../shared/prefs'
import { timeAgo } from '../shared/util'
import { trackCard } from '../lib/observers'
import { safeUrlProtocol } from '../lib/display/policy'
import { sinkEntryContent, transformEntryContent } from '../lib/display/render'
import { useReader } from '../lib/reader-context'

/**
 * One entry card. Structure and classes come verbatim from the pre-port reader;
 * the body is rendered through the display pipeline (transform → sanitizer sink)
 * — never as raw HTML, because entry content is untrusted feed HTML and a server
 * render of it would be an unguarded sink.
 *
 * List-view expansion animates height by hand, as the old `<Transition :css>`
 * did: bodies load lazily, so the animation runs when the body arrives, not when
 * the row expands.
 */
export const EntryItem = (props: { entry: EntrySummary }) => {
  const r = useReader()
  const { canAutoRead, markRead, effectiveViewMode, toggleExpanded, toggleRead, toggleStar } = r
  // The row is the display source: a mark action writes it as an optimistic
  // guess, and the server's answer re-produces the same value at the settle.
  const unread = () => props.entry.status === 'unread'
  const starred = () => props.entry.starred
  const isExpandedView = () => effectiveViewMode() === 'expanded'
  const showContent = () => isExpandedView() || r.session.expandedIds.includes(props.entry.id)

  /**
   * The entry's own link. Feed-supplied like the body, so it becomes a link only
   * when it carries a scheme the display policy would keep: `javascript:` here
   * is script that runs in this origin when the reader clicks it.
   */
  const link = () => (props.entry.url && safeUrlProtocol(props.entry.url) ? props.entry.url : null)

  const [mounted, setMounted] = createSignal(false)
  const [contentEl, setContentEl] = createSignal<HTMLDivElement>()
  let loaded = false
  let collapsing = false

  createEffect(
    () => showContent(),
    (show) => {
      if (show) {
        // Mount after this flush. A ref that reads its row during the creation
        // pass can run while the list's derive is being re-asked, and that read
        // throws in Solid 2.0.x; deferring the body past the flush avoids it.
        onFlush(() => {
          if (showContent()) setMounted(true)
        })
        return
      }
      // Collapse animates out, then unmounts (collapsed cards never keep bodies).
      const el = contentEl()
      if (!mounted() || collapsing) return
      if (isExpandedView() || !el) {
        setMounted(false)
        return
      }
      collapsing = true
      animateHeight(el, 'auto', 0, () => {
        collapsing = false
        setMounted(false)
      })
    },
  )

  /**
   * Sink the body once its content is available.
   *
   * The read happens in an effect's compute, not in the ref: a ref runs outside
   * any tracking scope, so reading a row whose store is being re-asked throws
   * PENDING_ASYNC_UNTRACKED_READ in Solid 2.0.x. An effect holds until the row
   * has a value, then the apply writes it.
   */
  createEffect(
    () => {
      const el = contentEl()
      if (!el || loaded || !mounted()) return null
      const entry = props.entry
      return {
        el,
        content: entry.content ?? '',
        baseUrl: entry.feedBaseUrl ?? entry.url ?? 'https://invalid.invalid/',
        url: entry.url,
        expanded: isExpandedView(),
      }
    },
    (payload) => {
      if (!payload) return
      loaded = true
      sinkEntryContent(
        payload.el,
        transformEntryContent(payload.content, payload.baseUrl, payload.url),
      )
      // List-view expansion animates as the body appears.
      if (!payload.expanded) animateHeight(payload.el, 0, 'auto', () => {})
    },
  )

  const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches
  const DURATION = 150

  const animateHeight = (
    element: HTMLElement,
    from: number | 'auto',
    to: number | 'auto',
    done: () => void,
  ): void => {
    const settle = () => {
      element.style.transition = ''
      element.style.overflow = ''
      element.style.height = to === 'auto' ? '' : `${to}px`
    }
    if (reduceMotion()) {
      settle()
      done()
      return
    }
    let finished = false
    const onEnd = (event: TransitionEvent) => {
      if (event.target === element && event.propertyName === 'height') finish()
    }
    const finish = () => {
      if (finished) return
      finished = true
      element.removeEventListener('transitionend', onEnd)
      settle()
      done()
    }
    const start = from === 'auto' ? element.scrollHeight : from
    element.style.overflow = 'hidden'
    element.style.height = `${start}px`
    void element.offsetHeight
    element.style.transition = `height ${DURATION}ms ease`
    element.style.height = to === 'auto' ? `${element.scrollHeight}px` : `${to}px`
    element.addEventListener('transitionend', onEnd)
    window.setTimeout(finish, DURATION + 50)
  }

  const onCardClick = (event: MouseEvent) => {
    const target = event.target as HTMLElement
    // Star / keep-unread buttons have their own semantics — don't double-fire.
    if (target.closest('button')) return
    // Links open normally; clicks inside an expanded body don't fold it.
    if (!target.closest('a') && !target.closest('.reading')) {
      toggleExpanded(props.entry.id)
      return
    }
    // Clicking an entry is explicit: mark read even when mark-read-on-scroll is
    // disabled for the feed, and even in list view (canAutoRead owns the
    // keep-unread/search guards).
    if (canAutoRead(props.entry.id, false, { ignoreFeedSetting: true, explicit: true }))
      markRead([props.entry.id])
  }

  return (
    <article
      id={`entry-${props.entry.id}`}
      data-entry-id={props.entry.id}
      ref={(element) => {
        // A ref runs once per element, outside any tracking scope: the id is a
        // one-shot argument here, not a dependency of this element.
        const entryId = untrack(() => props.entry.id)
        return trackCard(element, entryId)
      }}
      class={[
        'msgFrame relative px-3 py-2.5 border-b border-gray-200',
        unread() ? 'bg-white' : 'bg-gray-100',
      ]}
      aria-expanded={showContent() ? 'true' : 'false'}
      onClick={onCardClick}
    >
      {/* Read marker: an edge rail on the minority state. Absolutely positioned
          so turning read on/off never shifts the card's content. */}
      <Show when={!unread()}>
        <span aria-hidden="true" class="absolute inset-y-0 left-0 w-1 bg-gray-400" />
      </Show>

      <div class="msgButtons flex items-center gap-x-1 md:gap-x-2 text-xs">
        <a
          class="mtime text-gray-500 hover:text-gray-700 px-1.5 min-h-11 md:min-h-9 flex items-center"
          href={link() ?? undefined}
          target="_blank"
          rel="noreferrer"
          title={new Date(props.entry.publishedAt).toISOString()}
        >
          {timeAgo(props.entry.publishedAt)}
        </a>
        <button
          type="button"
          class="entry-btn"
          title="Star (s)"
          aria-label={starred() ? 'Unstar' : 'Star'}
          onClick={() => void toggleStar(props.entry.id)}
        >
          <span aria-hidden="true" class={starred() ? 'text-yellow-500' : ''}>
            {starred() ? '★' : '☆'}
          </span>
        </button>
        <button
          type="button"
          class={['entry-btn', unread() ? 'text-gray-700' : 'text-gray-500']}
          title={unread() ? 'Mark read (m)' : 'Mark unread (m)'}
          aria-label={unread() ? 'Mark read' : 'Mark unread'}
          onClick={() => toggleRead(props.entry.id)}
        >
          <span aria-hidden="true">{unread() ? '●' : '○'}</span>
        </button>
      </div>

      <div class="msgBody mt-1">
        <a
          class={[
            'msubject inline-block leading-snug font-semibold hover:underline text-lg break-words',
            unread() ? 'text-gray-900' : 'text-gray-800',
          ]}
          href={link() ?? undefined}
          target="_blank"
          rel="noreferrer"
        >
          {props.entry.title || '(untitled)'}
        </a>
        <div class="text-xs mt-1 text-gray-500">
          from <span class="text-gray-700">{props.entry.feedTitle}</span>
          <Show when={props.entry.author && props.entry.author !== props.entry.feedTitle}>
            {' · '}
            {props.entry.author}
          </Show>
          <Show when={props.entry.readingTime > READING_TIME_DISPLAY_MIN}>
            {' · '}
            {props.entry.readingTime} min read
          </Show>
        </div>

        <Show when={mounted()}>
          <div
            ref={setContentEl}
            class={[
              'reading text-base mt-4 [&_blockquote]:my-4 [&_blockquote]:border-l-4 [&_blockquote]:border-gray-200 [&_blockquote]:pl-4 [&_blockquote]:text-gray-500 [&_blockquote]:italic [&_ul]:list-disc [&_ul]:pl-5 [&_ul]:my-4 [&_ul]:space-y-1 [&_ol]:list-decimal [&_ol]:pl-5 [&_ol]:my-4 [&_ol]:space-y-1 [&_h1]:text-2xl [&_h2]:text-xl [&_h3]:text-lg [&_h4]:text-base [&_h5]:text-sm [&_h6]:text-xs [&_h1]:font-bold [&_h2]:font-bold [&_h3]:font-semibold [&_h4]:font-semibold [&_h5]:font-semibold [&_h6]:font-semibold [&_h1]:mt-6 [&_h1]:mb-3 [&_h2]:mt-5 [&_h2]:mb-2 [&_h3]:mt-4 [&_h3]:mb-1 [&_h4]:mt-3 [&_h4]:mb-1 [&_h5]:mt-3 [&_h5]:mb-1 [&_h6]:mt-3 [&_h6]:mb-1 [&_code]:bg-black/5 [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:rounded [&_code]:text-[0.9em] [&_table]:w-full [&_table]:border-collapse [&_table]:my-4 [&_table]:text-sm [&_th]:border [&_th]:border-gray-200 [&_th]:px-2 [&_th]:py-1 [&_th]:bg-black/5 [&_td]:border [&_td]:border-gray-200 [&_td]:px-2 [&_td]:py-1 [&_figure]:my-4 [&_figcaption]:text-sm [&_figcaption]:text-gray-500 [&_figcaption]:mt-1',
              !unread() && 'reading-read',
            ]}
          />
        </Show>
      </div>
    </article>
  )
}

export default EntryItem
