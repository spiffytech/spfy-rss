/**
 * YouTube embed detection → `<lite-youtube>` (pure; the DOM walk in render.ts
 * is the only consumer). Accepts the URL shapes feeds actually ship:
 * watch?v=, youtu.be/, /embed/, /shorts/, /v/.
 */
export type YouTubeEmbed = {
  videoId: string
  /** lite-youtube `params` (player query string: start, list, t… minus v). */
  params: string
}

/** Is this a YouTube feed URL (the only feeds whose entries get a duration)? */
export function isYouTubeFeedUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '')
    return host === 'youtube.com' || host.endsWith('.youtube.com')
  } catch {
    return false
  }
}

const YOUTUBE_CHANNEL_FEED = 'https://www.youtube.com/feeds/videos.xml?channel_id='

function youTubeHost(url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/^(www|m|music)\./, '')
  return host === 'youtube.com'
}

function channelIdFromUploadsPlaylist(list: string | null): string | null {
  if (list === null || !list.startsWith('UU') || list.length <= 2) return null
  return `UC${list.slice(2)}`
}

/**
 * Canonical YouTube uploads feed URL. BazQux/Miniflux wrote the same channel
 * subscription three ways: the canonical `channel_id=UC…` feed, the
 * `playlist_id=UU…` feed, and a `playlist?list=UU…&bq_guid_format=…` page URL.
 * All three name the same uploads playlist, so fold them into the channel form.
 * Anything else is returned untouched.
 */
export function canonicalYouTubeFeedUrl(rawUrl: string): string {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return rawUrl
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !youTubeHost(url)) return rawUrl

  let channelId: string | null = null
  if (url.pathname === '/feeds/videos.xml') {
    const channel = url.searchParams.get('channel_id')
    if (channel !== null && channel !== '') channelId = channel
    else channelId = channelIdFromUploadsPlaylist(url.searchParams.get('playlist_id'))
  } else if (url.pathname === '/playlist') {
    channelId = channelIdFromUploadsPlaylist(url.searchParams.get('list'))
  }

  return channelId === null ? rawUrl : `${YOUTUBE_CHANNEL_FEED}${channelId}`
}

/**
 * `M:SS`, or `H:MM:SS` past an hour — the shape BazQux wrote into its
 * `<figcaption>Time: …</figcaption>` and the shape the reader shows.
 */
export function formatVideoDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds))
  const hours = Math.floor(s / 3600)
  const minutes = Math.floor((s % 3600) / 60)
  const seconds = s % 60
  const ss = String(seconds).padStart(2, '0')
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}:${ss}`
  return `${minutes}:${ss}`
}

/**
 * Parse a `Time: M:SS` / `Time: H:MM:SS` caption back to seconds. Returns null
 * for anything else, so a prose "Time: well spent" is not a duration.
 */
export function parseVideoTimeLabel(text: string): number | null {
  const match = /^(?:Time:\s*)?(?:(\d+):)?(\d{1,2}):(\d{2})$/i.exec(text.trim())
  if (!match) return null
  const hours = match[1] === undefined ? 0 : Number(match[1])
  const minutes = Number(match[2])
  const seconds = Number(match[3])
  if (minutes > 59 || seconds > 59) return null
  return hours * 3600 + minutes * 60 + seconds
}

/**
 * The duration BazQux embedded at the head of a YouTube entry's body:
 * `<iframe …></iframe><figcaption>Time: 1:11:48</figcaption>`. Returns null
 * when the body carries no such caption.
 */
export function youTubeTimeFromContent(html: string): number | null {
  const caption = /<figcaption[^>]*>\s*(Time:\s*\d+:\d{2}(?::\d{2})?)\s*<\/figcaption>/i.exec(html)
  return caption ? parseVideoTimeLabel(caption[1]!) : null
}

const VIDEO_ID = /^[A-Za-z0-9_-]{6,15}$/

export function parseYouTubeUrl(rawUrl: string): YouTubeEmbed | null {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return null
  }
  const host = url.hostname.replace(/^(www|m|music)\./, '')
  if (host !== 'youtube.com' && host !== 'youtube-nocookie.com' && host !== 'youtu.be') return null

  let videoId = ''
  if (host === 'youtu.be') {
    videoId = url.pathname.split('/').filter(Boolean)[0] ?? ''
  } else {
    const path = url.pathname.split('/').filter(Boolean)
    if (path[0] === 'watch') videoId = url.searchParams.get('v') ?? ''
    else if (path[0] === 'embed' || path[0] === 'shorts' || path[0] === 'v' || path[0] === 'live')
      videoId = path[1] ?? ''
  }
  if (!VIDEO_ID.test(videoId)) return null

  // Keep playback-shaping params only.
  const params = new URLSearchParams()
  for (const key of ['start', 't', 'list', 'index']) {
    const value = url.searchParams.get(key)
    if (value !== null) params.set(key, value)
  }
  return { videoId, params: params.toString() }
}
