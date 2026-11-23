import { expect, test } from 'bun:test'

import { readCappedBytes } from '../src/server/http-body'

const streamOf = (...chunks: Uint8Array[]): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  })

test('a body under the cap comes back whole', async () => {
  const bytes = await readCappedBytes(streamOf(new Uint8Array([1, 2]), new Uint8Array([3])), 10)
  expect(bytes).toEqual(new Uint8Array([1, 2, 3]))
})

test('exactly the cap is still a body', async () => {
  const bytes = await readCappedBytes(streamOf(new Uint8Array([1, 2, 3])), 3)
  expect(bytes).toEqual(new Uint8Array([1, 2, 3]))
})

test('over the cap is refused and not buffered', async () => {
  const bytes = await readCappedBytes(streamOf(new Uint8Array([1, 2, 3, 4])), 3)
  expect(bytes).toBeNull()
})

test('no body at all is an empty body', async () => {
  expect(await readCappedBytes(null, 3)).toEqual(new Uint8Array(0))
})
