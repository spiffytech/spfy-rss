/**
 * Production entry. A boring Bun program: start the long-lived background work,
 * then hand every request to the built Solid start-mode handler, with the
 * hashed client assets served first.
 */
import { startScheduler } from './src/startup'
import { sessionSecret } from './src/server/auth'
import { rememberSocketIp } from './src/server/client-ip'
import { withSecurityHeaders } from './src/server/security-headers'

type Fetchable = { fetch: (request: Request) => Response | Promise<Response> }

const port = Number(process.env.PORT ?? 5173)
// Drizzle resolves migrations relative to a folder, and inside the server bundle
// import.meta.url points into dist/. Pin it to the app root once, before any
// handler or background job opens the database.
process.env.MIGRATIONS_DIR ??= new URL('./drizzle/', import.meta.url).pathname
const clientDir = new URL('./dist/client/', import.meta.url)

// Loaded at runtime so this file typechecks without a build present.
const handlerPath = new URL('./dist/server/server.js', import.meta.url).pathname
const app = (await import(handlerPath)) as Fetchable & { default?: Fetchable }
const fetch = app.fetch ?? app.default!.fetch

const serveStatic = async (pathname: string): Promise<Response | null> => {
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

  const file = Bun.file(new URL('.' + decoded, clientDir))
  if (!(await file.exists())) return null

  // Hashed asset names are immutable; everything else revalidates.
  const immutable = decoded.startsWith('/assets/')
  return new Response(file, {
    headers: {
      'cache-control': immutable
        ? 'public, max-age=31536000, immutable'
        : 'public, max-age=0, must-revalidate',
      'last-modified': new Date(file.lastModified).toUTCString(),
    },
  })
}

// Every request signs or reads a session cookie, so a missing SESSION_SECRET
// would otherwise 500 even /health. Read it now and fail at boot instead.
sessionSecret()

startScheduler()

Bun.serve({
  port,
  fetch: async (request, server) => {
    rememberSocketIp(request, server.requestIP(request)?.address)
    const { pathname } = new URL(request.url)
    // Static files bypass middleware entirely, so the headers every response
    // carries are applied here as well.
    return withSecurityHeaders((await serveStatic(pathname)) ?? (await fetch(request)))
  },
})

console.log(`spfy rss listening on http://localhost:${port}`)
