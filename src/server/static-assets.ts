/**
 * Static client asset lookup shared by the source server (files in dist/client)
 * and the compiled binary (the generated URL -> embedded-file map).
 */
import { join } from 'node:path'

export type StaticAssets = (pathname: string) => Promise<Response | null> | Response | null

const clientPath = (pathname: string): string | null => {
  if (pathname === '/') return null
  // A malformed escape never becomes a 500 for the whole request: it simply is
  // not a file we serve, so the app answers it.
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return null
  }
  if (decoded.split('/').includes('..')) return null
  return decoded
}

const responseFor = (
  file: ReturnType<typeof Bun.file>,
  decoded: string,
  lastModified: string | undefined,
): Response => {
  // Hashed asset names are immutable; everything else revalidates.
  const immutable = decoded.startsWith('/assets/')
  const headers: Record<string, string> = {
    'cache-control': immutable
      ? 'public, max-age=31536000, immutable'
      : 'public, max-age=0, must-revalidate',
  }
  if (lastModified !== undefined) headers['last-modified'] = lastModified
  return new Response(file, { headers })
}

/** Serve client files from a directory on disk (source/dev runs). */
export const diskStaticAssets =
  (clientDir: string): StaticAssets =>
  async (pathname) => {
    const decoded = clientPath(pathname)
    if (decoded === null) return null
    const file = Bun.file(join(clientDir, '.' + decoded))
    if (!(await file.exists())) return null
    return responseFor(file, decoded, new Date(file.lastModified).toUTCString())
  }

/**
 * Serve client files embedded by `with { type: "file" }` imports. Embedded
 * files have no meaningful mtime, so they omit Last-Modified.
 */
export const embeddedStaticAssets =
  (files: ReadonlyMap<string, string>): StaticAssets =>
  async (pathname) => {
    const decoded = clientPath(pathname)
    if (decoded === null) return null
    const embeddedPath = files.get(decoded)
    if (embeddedPath === undefined) return null
    const file = Bun.file(embeddedPath)
    if (!(await file.exists())) return null
    return responseFor(file, decoded, undefined)
  }
