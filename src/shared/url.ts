/**
 * URL schemes a feed-supplied link may carry. One rule, used in two places: the
 * links inside entry bodies (the display policy) and an entry's own link (the
 * card title and the "open original" shortcut). Both come from the feed, and a
 * `javascript:` or `data:` URL in either is script that runs in this origin when
 * the reader clicks it.
 */
export function safeUrlProtocol(url: string): boolean {
  const value = url.trim().toLowerCase()
  return (
    value === '' ||
    value.startsWith('https://') ||
    value.startsWith('http://') ||
    value.startsWith('mailto:') ||
    value.startsWith('#')
  )
}
