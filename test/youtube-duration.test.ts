import { expect, test } from 'bun:test'

import { isYouTubeFeedUrl } from '../src/lib/display/youtube'
import { parsePlayerDuration } from '../src/server/fetch/youtube-duration'

test('only YouTube feed URLs are treated as YouTube feeds', () => {
  expect(isYouTubeFeedUrl('https://www.youtube.com/feeds/videos.xml?channel_id=UC1')).toBe(true)
  expect(isYouTubeFeedUrl('https://youtube.com/feeds/videos.xml?user=x')).toBe(true)
  expect(isYouTubeFeedUrl('https://m.youtube.com/feeds/videos.xml?user=x')).toBe(true)
  expect(isYouTubeFeedUrl('https://example.com/youtube.com/feeds/videos.xml')).toBe(false)
  expect(isYouTubeFeedUrl('https://youtube.com.evil.example/feed')).toBe(false)
  expect(isYouTubeFeedUrl('not a url')).toBe(false)
})

test('the player response yields a length', () => {
  expect(parsePlayerDuration({ videoDetails: { lengthSeconds: '942' } })).toEqual({
    kind: 'length',
    seconds: 942,
  })
  // An ended live stream has a real length.
  expect(
    parsePlayerDuration({ videoDetails: { lengthSeconds: '6620', isLiveContent: true } }),
  ).toEqual({ kind: 'length', seconds: 6620 })
})

test('live and upcoming streams are pending, not a wrong length', () => {
  expect(
    parsePlayerDuration({
      videoDetails: { lengthSeconds: '600', isLiveContent: true },
      microformat: { playerMicroformatRenderer: { liveBroadcastDetails: { isLiveNow: true } } },
    }),
  ).toEqual({ kind: 'pending' })
  expect(
    parsePlayerDuration({
      playabilityStatus: { status: 'LIVE_STREAM_OFFLINE' },
      videoDetails: { lengthSeconds: '0', isLiveContent: true },
    }),
  ).toEqual({ kind: 'pending' })
})

test('a running live counter and an unavailable video have no length', () => {
  expect(
    parsePlayerDuration({ videoDetails: { lengthSeconds: '121601512', isLiveContent: true } }),
  ).toEqual({ kind: 'none' })
  expect(parsePlayerDuration({ videoDetails: { lengthSeconds: '0' } })).toEqual({ kind: 'none' })
  expect(parsePlayerDuration({ videoDetails: { lengthSeconds: 'nope' } })).toEqual({
    kind: 'none',
  })
  expect(parsePlayerDuration({})).toEqual({ kind: 'none' })
})
