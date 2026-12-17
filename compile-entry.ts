/**
 * Entry point for `bun build --compile` (not part of the repo typecheck graph:
 * it imports generated modules under dist/, which only exist after
 * `bun run build:binary` has run the build and asset-embedding steps).
 *
 * `dist/client-assets.gen.ts` turns every built client file into a
 * `with { type: "file" }` import, so Bun embeds them without `--asset` or a
 * `$bunfs` directory-layout assumption.
 */
import { CLIENT_ASSETS } from './dist/client-assets.gen.ts'
import app from './dist/server/server.js'
import { runCli } from './src/server/cli'
import { startServer } from './src/server/server-app'
import { embeddedStaticAssets } from './src/server/static-assets'

const cliCode = await runCli(process.argv.slice(2))
if (cliCode !== null) process.exit(cliCode)

startServer({
  fetch: app.fetch,
  staticAssets: embeddedStaticAssets(CLIENT_ASSETS),
})
