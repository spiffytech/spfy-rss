/**
 * Source production entry (`bun server.ts`): used for local previews and the
 * webview suite, which run against a built `dist/`. The compiled single-file
 * executable uses `compile-entry.ts` instead.
 */
import { runCli } from './src/server/cli'
import { startServer } from './src/server/server-app'
import { diskStaticAssets } from './src/server/static-assets'

const cliCode = await runCli(process.argv.slice(2))
if (cliCode !== null) process.exit(cliCode)

type Fetchable = { fetch: (request: Request) => Response | Promise<Response> }

// Loaded at runtime so this file typechecks without a build present.
const handlerPath = new URL('./dist/server/server.js', import.meta.url).pathname
const app = (await import(handlerPath)) as Fetchable & { default?: Fetchable }
const fetch = app.fetch ?? app.default!.fetch

startServer({
  fetch,
  staticAssets: diskStaticAssets(new URL('./dist/client/', import.meta.url).pathname),
})
