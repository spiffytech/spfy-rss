import { Show, createEffect, createSignal } from 'solid-js'

import type { EntrySummary } from '../shared/types'
import { READING_TIME_DISPLAY_MIN } from '../shared/prefs'
import { friendlyDate } from '../shared/util'
import { friendlyDateRef, timeAgoNow } from '../lib/clock'
import { hapticOff, hapticOn } from '../lib/haptics'
import { safeUrlProtocol } from '../lib/display/policy'
import { sinkEntryContent, transformEntryContent } from '../lib/display/render'
import { formatVideoDuration } from '../lib/display/youtube'
import { useReader } from '../lib/reader-context'

/**
 * Tags shown on the byline before the rest collapse into a count. Feeds that use
 * a category as a post kind ship one; tag-heavy blogs can ship a dozen, and a
 * row is a scanning surface, not a tag cloud.
 */
const TAG_LIMIT = 4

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

  const [rendered, setRendered] = createSignal(false)
  const [open, setOpen] = createSignal(false)
  const [animateFold, setAnimateFold] = createSignal(false)
  let wasExpandedView: boolean | undefined
  let isOpen = false
  let openRaf: number | null = null

  createEffect(
    () => [showContent(), isExpandedView()] as const,
    ([show, expandedView]) => {
      const initial = wasExpandedView === undefined
      const viewSwitched = !initial && wasExpandedView !== expandedView
      wasExpandedView = expandedView

      if (openRaf != null) {
        cancelAnimationFrame(openRaf)
        openRaf = null
      }

      const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches
      const animate = !initial && !viewSwitched && !expandedView && !reduceMotion
      setAnimateFold(animate)

      if (show) {
        setRendered(true)
        if (animate) {
          openRaf = requestAnimationFrame(() => {
            openRaf = null
            isOpen = true
            setOpen(true)
          })
        } else {
          isOpen = true
          setOpen(true)
        }
      } else {
        const wasOpen = isOpen
        isOpen = false
        setOpen(false)
        if (!animate || !wasOpen) setRendered(false)
      }

      return () => {
        if (openRaf != null) {
          cancelAnimationFrame(openRaf)
          openRaf = null
        }
      }
    },
  )

  /**
   * Sink the body whenever its container mounts.
   *
   * The body arrived with the row, so there is nothing to wait for: the element
   * appears with its text already in it. (It is still untrusted feed HTML, so it
   * goes through the display pipeline rather than being rendered as markup.)
   *
   * Called from the container's ref rather than an effect on `rendered()`: the
   * ref is the only moment the element is known to exist, and an effect keyed on
   * the signal can run before the <Show> that creates it has rendered. A ref's
   * reads are imperative (Solid 2.0.4): reading the row while its list's derive
   * is re-asked serves the committed value instead of throwing NotReadyError.
   */
  const sinkBody = (element: HTMLDivElement): void => {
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
  }

  const onCardClick = (event: MouseEvent) => {
    const target = event.target as HTMLElement
    // Star / keep-unread buttons have their own semantics — don't double-fire.
    if (target.closest('button')) return
    // Links open normally; clicks inside an expanded body don't fold it.
    if (!target.closest('a') && !target.closest('.reading')) {
      if (r.session.expandedIds.includes(props.entry.id)) hapticOff()
      else hapticOn()
      toggleExpanded(props.entry.id)
      return
    }
    // Clicking an entry is explicit: mark read even when mark-read-on-scroll is
    // disabled for the feed, and even in list view (canAutoRead owns the
    // keep-unread/search guards).
    if (canAutoRead(props.entry.id, false, { ignoreFeedSetting: true, explicit: true })) {
      markRead([props.entry.id])
      // A link press already ticks through the global button/link feedback.
      if (!target.closest('a')) hapticOff()
    }
  }

  return (
    <article
      id={`entry-${props.entry.id}`}
      data-entry-id={props.entry.id}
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
          title={friendlyDate(props.entry.publishedAt)}
          ref={friendlyDateRef(props.entry.publishedAt)}
        >
          {/* Keep hit-testing off the text node: Android's long-press link menu
              reads `title` from the hit element, not a child text node. */}
          <span class="pointer-events-none">{timeAgoNow(props.entry.publishedAt)}</span>
        </a>
        <button
          type="button"
          data-haptic-skip
          class="entry-btn"
          title="Star (s)"
          aria-label={starred() ? 'Unstar' : 'Star'}
          onClick={() => {
            if (starred()) hapticOff()
            else hapticOn()
            void toggleStar(props.entry.id)
          }}
        >
          <span aria-hidden="true" class={starred() ? 'text-yellow-500' : ''}>
            {starred() ? '★' : '☆'}
          </span>
        </button>
        <button
          type="button"
          data-haptic-skip
          class={[
            'entry-btn',
            kept() ? 'text-accent' : unread() ? 'text-gray-700' : 'text-gray-500',
          ]}
          title={
            unread() ? (kept() ? 'Kept unread (m to release)' : 'Mark read (m)') : 'Mark unread (m)'
          }
          aria-label={unread() ? (kept() ? 'Kept unread' : 'Mark read') : 'Mark unread'}
          onClick={() => {
            if (unread()) hapticOff()
            else hapticOn()
            toggleRead(props.entry.id)
          }}
        >
          <span aria-hidden="true">{unread() ? '●' : '○'}</span>
        </button>
        {/* The only per-row control beyond star/read. It opens a menu anchored to
            this card, so "above" and "below" always mean this card's position —
            no cursor to infer, no hover, no gesture. */}
        <button
          type="button"
          data-haptic-skip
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
          {/* The feed's own labels (RSS `<category>`, Atom `term`), on the
              byline because they classify the entry the way the feed and author
              do. Untrusted strings: text that leads nowhere, never a link into
              a filtered view. */}
          <Show when={props.entry.tags.length > 0}>
            {' · '}
            <span
              data-testid="entry-tags"
              class="text-gray-600"
              title={props.entry.tags.join(', ')}
            >
              {props.entry.tags.slice(0, TAG_LIMIT).join(', ')}
              <Show when={props.entry.tags.length > TAG_LIMIT}>
                {` +${props.entry.tags.length - TAG_LIMIT}`}
              </Show>
            </span>
          </Show>
          <Show when={duration()}>
            {' · '}Time: {duration()}
          </Show>
          <Show when={props.entry.readingTime > READING_TIME_DISPLAY_MIN}>
            {' · '}
            {props.entry.readingTime} min read
          </Show>
        </div>

        <div
          class={['entry-fold', { 'entry-fold-animate': animateFold() }]}
          data-open={open() ? 'true' : 'false'}
          onTransitionEnd={(event) => {
            if (
              event.target === event.currentTarget &&
              event.propertyName === 'grid-template-rows' &&
              !showContent()
            ) {
              setRendered(false)
            }
          }}
        >
          <div class="min-h-0 overflow-hidden">
            <Show when={rendered()}>
              <div
                ref={sinkBody}
                class={[
                  'reading text-base mt-4 [&_blockquote]:my-4 [&_blockquote]:border-l-4 [&_blockquote]:border-gray-200 [&_blockquote]:pl-4 [&_blockquote]:text-gray-500 [&_blockquote]:italic [&_ul]:list-disc [&_ul]:pl-5 [&_ul]:my-4 [&_ul]:space-y-1 [&_ol]:list-decimal [&_ol]:pl-5 [&_ol]:my-4 [&_ol]:space-y-1 [&_h1]:text-2xl [&_h2]:text-xl [&_h3]:text-lg [&_h4]:text-base [&_h5]:text-sm [&_h6]:text-xs [&_h1]:font-bold [&_h2]:font-bold [&_h3]:font-semibold [&_h4]:font-semibold [&_h5]:font-semibold [&_h6]:font-semibold [&_h1]:mt-6 [&_h1]:mb-3 [&_h2]:mt-5 [&_h2]:mb-2 [&_h3]:mt-4 [&_h3]:mb-1 [&_h4]:mt-3 [&_h4]:mb-1 [&_h5]:mt-3 [&_h5]:mb-1 [&_h6]:mt-3 [&_h6]:mb-1 [&_code]:bg-black/5 [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:rounded [&_code]:text-[0.9em] [&_table]:w-full [&_table]:border-collapse [&_table]:my-4 [&_table]:text-sm [&_th]:border [&_th]:border-gray-200 [&_th]:px-2 [&_th]:py-1 [&_th]:bg-black/5 [&_td]:border [&_td]:border-gray-200 [&_td]:px-2 [&_td]:py-1 [&_figure]:my-4 [&_figcaption]:text-sm [&_figcaption]:text-gray-500 [&_figcaption]:mt-1',
                  !unread() && 'reading-read',
                ]}
              />
            </Show>
          </div>
        </div>
      </div>
    </article>
  )
}

export default EntryItem
