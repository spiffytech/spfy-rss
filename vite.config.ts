import { readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { defineConfig, type Plugin } from 'vite'
import solid from '@solidjs/vite-plugin'
import honeybadgerRollupPlugin from '@honeybadger-io/rollup-plugin'

/**
 * A nonce, not a description: one `vite build` is the unit of client/server
 * compatibility, so all this has to do is differ from the last one.
 *
 * It lives in the process environment rather than a module constant because Vite
 * configures each build environment (client, then SSR) separately and re-runs
 * this file for each — a module-scope random gives the two bundles *different*
 * ids, which would make every client look permanently stale. `??=` mints once
 * per `vite build` (or dev-server start) and both bundles read that one value.
 * See src/shared/build.ts.
 */
const buildId = (process.env.READER_BUILD_ID ??= crypto.randomUUID().slice(0, 8))

/**
 * The commit being built, for Honeybadger traceability. Read straight from
 * `.git` (the Docker build context keeps the ref files) so the build needs no
 * git binary; `READER_REVISION` overrides it, and a checkout-less build falls
 * back to the build nonce rather than claiming a false revision.
 */
const gitRevision = (): string | null => {
  try {
    const gitDir = join(process.cwd(), '.git')
    const head = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim()
    if (!head.startsWith('ref: ')) return /^[0-9a-f]{40}$/i.test(head) ? head : null
    const ref = head.slice('ref: '.length).trim()
    try {
      return readFileSync(join(gitDir, ref), 'utf8').trim() || null
    } catch {
      const packed = readFileSync(join(gitDir, 'packed-refs'), 'utf8')
      for (const line of packed.split('\n')) {
        const [sha, name] = line.trim().split(' ')
        if (name === ref && sha) return sha
      }
      return null
    }
  } catch {
    return null
  }
}

const revision = process.env.READER_REVISION?.trim() || gitRevision() || buildId

const honeybadgerApiKey = process.env.HONEYBADGER_API_KEY
const uploadSourceMaps =
  process.env.HONEYBADGER_UPLOAD_SOURCE_MAPS === '1' && Boolean(honeybadgerApiKey)

const deleteMaps = (dir: string): void => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) deleteMaps(path)
    else if (entry.name.endsWith('.map')) rmSync(path)
  }
}

const deleteHiddenSourceMaps = (): Plugin => ({
  name: 'delete-hidden-source-maps',
  apply: 'build',
  closeBundle() {
    deleteMaps(join(process.cwd(), 'dist/client'))
  },
})

const honeybadgerSourceMaps = (): Plugin =>
  ({
    ...honeybadgerRollupPlugin({
      apiKey: honeybadgerApiKey ?? '',
      assetsUrl: process.env.HONEYBADGER_ASSETS_URL ?? 'https://spfy-rss.spiffy.tech',
      revision,
      deploy:
        process.env.HONEYBADGER_DEPLOY === '1'
          ? { environment: 'production', repository: 'https://github.com/spiffytech/spfy-rss' }
          : false,
    }),
    apply: 'build',
  }) as unknown as Plugin

export default defineConfig({
  define: {
    __BUILD_ID__: JSON.stringify(buildId),
    __REVISION__: JSON.stringify(revision),
  },
  plugins: [
    solid({
      ssr: true,
      serverFunctions: true,
      start: {
        middleware: './src/middleware.ts',
        serverSetup: './src/server/server-setup.ts',
        clientSetup: './src/client-setup.ts',
      },
    }),
  ],
  environments: uploadSourceMaps
    ? {
        client: {
          build: {
            sourcemap: 'hidden',
            rolldownOptions: {
              plugins: [honeybadgerSourceMaps(), deleteHiddenSourceMaps()],
            },
          },
        },
      }
    : undefined,
  server: {
    port: 5173,
  },
  build: {
    // Bun builtins are not node: builtins, so Vite will not externalize them on
    // its own. Without this the SSR build tries to resolve `bun:sqlite`.
    rolldownOptions: {
      external: [/^bun(:|$)/],
    },
  },
  ssr: {
    external: ['bun', 'bun:sqlite'],
  },
})
