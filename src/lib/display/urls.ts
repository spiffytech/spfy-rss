/**
 * URL-bearing attribute resolution for the display pipeline. Both single-URL
 * attributes (`src`, `href`) and candidate lists (`srcset`) share the same
 * trust boundary: resolve against the feed base, then gate the protocol.
 */
import { safeUrlProtocol } from './policy'

const ASCII_WHITESPACE = /[\t\n\f\r ]/

/** Resolve a raw URL against the feed base; an unparseable value stays as written. */
export function resolveUrl(raw: string, feedBaseUrl: string): string {
  if (raw.startsWith('#')) return raw
  try {
    return new URL(raw, feedBaseUrl).toString()
  } catch {
    return raw
  }
}

/** Resolve one URL attribute value and gate its protocol; `null` means drop it. */
export function resolveSafeUrl(raw: string, feedBaseUrl: string): string | null {
  const resolved = resolveUrl(raw, feedBaseUrl)
  return safeUrlProtocol(resolved) ? resolved : null
}

/**
 * Resolve and filter an HTML `srcset` value, returning the normalized
 * survivor list, or `null` when no candidate survives.
 *
 * `srcset` is a list of `URL [descriptor]` candidates, not a comma-separated
 * string: commas are legal inside URLs (Substack image-fetch URLs, data URLs).
 * This follows the HTML spec's splitting rule — a URL runs until whitespace,
 * trailing commas end a descriptor-less candidate — so a comma inside a URL
 * never truncates it. Descriptor syntax is left for the browser to ignore.
 */
export function resolveSrcset(value: string, feedBaseUrl: string): string | null {
  const survivors: string[] = []
  const add = (rawUrl: string, descriptors: string[]): void => {
    const resolved = resolveSafeUrl(rawUrl, feedBaseUrl)
    if (resolved === null) return
    survivors.push(descriptors.length === 0 ? resolved : `${resolved} ${descriptors.join(' ')}`)
  }

  let i = 0
  const n = value.length
  while (i < n) {
    // Leading ASCII whitespace and separator commas between candidates.
    while (i < n && (ASCII_WHITESPACE.test(value.charAt(i)) || value[i] === ',')) i++
    if (i >= n) break

    // A URL runs until ASCII whitespace, so its internal commas stay intact.
    const urlStart = i
    while (i < n && !ASCII_WHITESPACE.test(value.charAt(i))) i++
    let url = value.slice(urlStart, i)
    if (url.endsWith(',')) {
      url = url.replace(/,+$/, '')
      add(url, [])
      continue
    }

    const descriptors: string[] = []
    while (i < n) {
      while (i < n && ASCII_WHITESPACE.test(value.charAt(i))) i++
      if (i >= n) break
      if (value[i] === ',') {
        i++
        break
      }
      const descriptorStart = i
      while (i < n && !ASCII_WHITESPACE.test(value.charAt(i)) && value[i] !== ',') i++
      descriptors.push(value.slice(descriptorStart, i))
    }
    add(url, descriptors)
  }
  return survivors.length === 0 ? null : survivors.join(', ')
}
