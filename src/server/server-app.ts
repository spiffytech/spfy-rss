/**
 * The HTTP server and long-lived background work, shared by the source entry
 * (`server.ts`) and the compiled-binary entry (`compile-entry.ts`).
 *
 * The caller supplies the Solid handler and the static asset lookup, because
 * those differ between running from the repo (`dist/`) and running from the
 * compiled executable (embedded files).
 */
import { registerShutdownHook, startScheduler } from '../startup'
import { sessionSecret } from './auth'
import { rememberSocketIp } from './client-ip'
import { configureErrorReporting, installServerErrorReporting, reportError } from './observability'
import { withSecurityHeaders } from './security-headers'
import type { StaticAssets } from './static-assets'

type Fetchable = { fetch: (request: Request) => Response | Promise<Response> }

export interface StartServerOptions {
  fetch: Fetchable['fetch']
  staticAssets: StaticAssets
}

export const serverPort = (): number => Number(process.env.PORT ?? 5173)

/** Start the scheduler and serve requests until the process is stopped. */
export const startServer = ({ fetch, staticAssets }: StartServerOptions): void => {
  const port = serverPort()

  configureErrorReporting()
  installServerErrorReporting()

  // Every request signs or reads a session cookie, so a missing SESSION_SECRET
  // would otherwise 500 even /health. Read it now and fail at boot instead.
  sessionSecret()

  startScheduler()

  const httpServer = Bun.serve({
    port,
    fetch: async (request, server) => {
      rememberSocketIp(request, server.requestIP(request)?.address)
      const { pathname } = new URL(request.url)
      // Static files bypass middleware entirely, so the headers every response
      // carries are applied here as well.
      try {
        return withSecurityHeaders((await staticAssets(pathname)) ?? (await fetch(request)))
      } catch (error) {
        if (!(error instanceof Response)) {
          reportError(error, { task: 'http request', method: request.method, path: pathname })
        }
        throw error
      }
    },
  })
  registerShutdownHook(async () => {
    await httpServer.stop()
  })

  console.log(`spfy rss listening on http://localhost:${port}`)
}
