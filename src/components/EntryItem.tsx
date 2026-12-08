import { Show, createEffect, createSignal } from 'solid-js'

import type { EntrySummary } from '../shared/types'
import { READING_TIME_DISPLAY_MIN } from '../shared/prefs'
import { timeAgo } from '../shared/util'
import { trackCard } from '../lib/observers'
import { safeUrlProtocol } from '../lib/display/policy'
import { sinkEntryContent, transformEntryContent } from '../lib/display/render'
import { formatVideoDuration } from '../lib/display/youtube'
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
export const EntryItem = (props: {
  entry: EntrySummary
  onActions: (element: HTMLElement) => void
}) => {
  const r = useReader()
  const {
    canAutoRead,
    isKept,
    markRead,
    effectiveViewMode,
    toggleExpanded,
    toggleRead,
    toggleStar,
  } = r
  // The row is the display source: a mark action writes it as an optimistic
  // guess, and the server's answer re-produces the same value at the settle.
  const unread = () => props.entry.status === 'unread'
  /** Un-read by hand: the row is protected from bulk marks until released. A
   *  row the server later reports read is no longer a keep, so the accent can't
   *  outlive the unread state it marks. */
  const kept = () => unread() && isKept(props.entry.id)
  const starred = () => props.entry.starred
  const isExpandedView = () => effectiveViewMode() === 'expanded'
  const showContent = () => isExpandedView() || r.session.expandedIds.includes(props.entry.id)

  /**
   * The entry's own link. Feed-supplied like the body, so it becomes a link only
   * when it carries a scheme the display policy would keep: `javascript:` here
   * is script that runs in this origin when the reader clicks it.
   */
  const link = () => (props.entry.url && safeUrlProtocol(props.entry.url) ? props.entry.url : null)
  /** YouTube length; null/–1 means there is nothing to show. */
  const duration = () => {
    const seconds = props.entry.durationSeconds
    return seconds != null && seconds > 0 ? formatVideoDuration(seconds) : null
  }

  const [mounted, setMounted] = createSignal(false)
  let contentEl: HTMLDivElement | undefined
  let loaded = false
  let collapsing = false

  createEffect(
    () => showContent(),
    (show) => {
      if (show) {
        setMounted(true)
        return
      }
      // Collapse animates out, then unmounts (collapsed cards never keep bodies).
      if (!mounted() || collapsing) return
      if (isExpandedView() || !contentEl) {
        setMounted(false)
        return
      }
      collapsing = true
      animateHeight(contentEl, 'auto', 0, () => {
        collapsing = false
        setMounted(false)
      })
    },
  )

  /**
   * Sink the body, once.
   *
   * The body arrived with the row, so there is nothing to wait for: the element
   * appears with its text already in it. (It is still untrusted feed HTML, so it
   * goes through the display pipeline rather than being rendered as markup.)
   *
   * Called from the container's ref rather than an effect on `mounted()`: the
   * ref is the only moment the element is known to exist, and an effect keyed on
   * the signal can run before the <Show> that creates it has rendered. A ref's
   * reads are imperative (Solid 2.0.4): reading the row while its list's derive
   * is re-asked serves the committed value instead of throwing NotReadyError.
   */
  const sinkBody = (element: HTMLDivElement): void => {
    contentEl = element
    if (loaded) return
    loaded = true
    const entry = props.entry
    sinkEntryContent(
      element,
      transformEntryContent(
        entry.content,
        entry.feedBaseUrl ?? entry.url ?? 'https://invalid.invalid/',
        entry.url,
        entry.durationSeconds,
      ),
    )
    // List-view expansion animates as the body appears.
    if (!isExpandedView()) animateHeight(element, 0, 'auto', () => {})
  }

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
        // A ref runs once per element, untracked: the id is a one-shot argument
        // here, not a dependency of this element.
        return trackCard(element, props.entry.id)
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
          class={[
            'entry-btn',
            kept() ? 'text-accent' : unread() ? 'text-gray-700' : 'text-gray-500',
          ]}
          title={
            unread() ? (kept() ? 'Kept unread (m to release)' : 'Mark read (m)') : 'Mark unread (m)'
          }
          aria-label={unread() ? (kept() ? 'Kept unread' : 'Mark read') : 'Mark unread'}
          onClick={() => toggleRead(props.entry.id)}
        >
          <span aria-hidden="true">{unread() ? '●' : '○'}</span>
        </button>
        {/* The only per-row control beyond star/read. It opens a menu anchored to
            this card, so "above" and "below" always mean this card's position —
            no cursor to infer, no hover, no gesture. */}
        <button
          type="button"
          class="entry-btn ml-auto"
          data-testid="entry-actions"
          title="More actions"
          aria-label="More actions"
          aria-haspopup="dialog"
          onClick={(event) => props.onActions(event.currentTarget)}
        >
          <span aria-hidden="true">&#8943;</span>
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
          <Show when={duration()}>
            {' · '}Time: {duration()}
          </Show>
          <Show when={props.entry.readingTime > READING_TIME_DISPLAY_MIN}>
            {' · '}
            {props.entry.readingTime} min read
          </Show>
        </div>

        <Show when={mounted()}>
          <div
            ref={sinkBody}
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
