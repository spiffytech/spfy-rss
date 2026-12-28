/**
 * Smoke test for the compiled single-file executable.
 *
 *   bun run build:binary && bun run test:binary
 *   bun run scripts/smoke-binary.ts /path/to/spfy-rss
 *
 * Boots the binary against an empty temp database (proving migrations are
 * embedded), checks the HTML shell, CSS and hashed client asset are served, and
 * exercises the healthcheck and set-password subcommands.
 */
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const binary = resolve(process.argv[2] ?? process.env.READER_BINARY ?? 'spfy-rss')
const scratch = mkdtempSync(join(tmpdir(), 'spfy-rss-binary-'))
const dbPath = join(scratch, 'data', 'reader.sqlite')
const secret = 'binary-smoke'
const portProbe = Bun.serve({ port: 0, fetch: () => new Response(null, { status: 204 }) })
const port = portProbe.port
portProbe.stop(true)
const base = `http://127.0.0.1:${port}`
const env = {
  ...process.env,
  READER_DB_PATH: dbPath,
  PORT: String(port),
  SESSION_SECRET: secret,
  NODE_ENV: 'production',
  SCHEDULER_ENABLED: '0',
}

const fail = (message: string): never => {
  throw new Error(`binary smoke: ${message}`)
}

const waitForHealth = async (): Promise<void> => {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/health`)
      if (response.ok) return
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  fail('server did not become healthy')
}

const runBinary = async (
  args: string[],
  stdin?: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
  const proc = Bun.spawn([binary, ...args], {
    cwd: scratch,
    env,
    stdin: stdin === undefined ? 'ignore' : 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (stdin !== undefined) {
    proc.stdin.write(stdin)
    await proc.stdin.end()
  }
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { exitCode, stdout, stderr }
}

const server = Bun.spawn([binary], { cwd: scratch, env, stdout: 'ignore', stderr: 'inherit' })

try {
  await waitForHealth()

  const root = await fetch(`${base}/`, { redirect: 'manual' })
  if (root.status !== 302 || root.headers.get('location') !== '/login') {
    fail(`unauthenticated / returned ${root.status} ${root.headers.get('location')}`)
  }

  const login = await fetch(`${base}/login`)
  if (login.status !== 200) fail(`/login returned ${login.status}`)
  const html = await login.text()
  if (!html.includes('/style.css')) fail('HTML shell does not link /style.css')
  const asset = html.match(/\/assets\/[^"' ]+\.js/)?.[0]
  if (!asset) fail('HTML shell has no hashed client asset')

  const style = await fetch(`${base}/style.css`)
  const styleText = await style.text()
  if (style.status !== 200 || !styleText.trim()) fail('/style.css is missing')

  const clientAsset = await fetch(`${base}${asset}`)
  if (clientAsset.status !== 200) fail(`${asset} returned ${clientAsset.status}`)
  if (!clientAsset.headers.get('cache-control')?.includes('immutable')) {
    fail(`${asset} is not immutable-cached`)
  }
  await clientAsset.arrayBuffer()

  const fontAsset = styleText.match(/\/assets\/fonts\/[^'")]+\.woff2/)?.[0]
  if (!fontAsset) fail('/style.css has no hashed font asset')
  const font = await fetch(`${base}${fontAsset}`)
  if (font.status !== 200) fail(`${fontAsset} returned ${font.status}`)
  if (font.headers.get('content-type') !== 'font/woff2') {
    fail(`${fontAsset} has content-type ${font.headers.get('content-type')}`)
  }
  if (!font.headers.get('cache-control')?.includes('immutable')) {
    fail(`${fontAsset} is not immutable-cached`)
  }
  await font.arrayBuffer()

  const migrated = new Database(dbPath)
  try {
    const tables = migrated
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row.name)
    for (const table of ['users', 'feeds', 'entries', '__drizzle_migrations']) {
      if (!tables.includes(table)) fail(`migrations did not create ${table}`)
    }
    migrated.run(
      'INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)',
      ['smoke-user', 'smoke', '', 1],
    )
  } finally {
    migrated.close()
  }

  const health = await runBinary(['healthcheck'])
  if (health.exitCode !== 0) fail(`healthcheck failed: ${health.exitCode} ${health.stderr}`)

  const setPassword = await runBinary(['set-password', 'smoke'], 'correct horse')
  if (setPassword.exitCode !== 0) {
    fail(`set-password failed: ${setPassword.exitCode} ${setPassword.stderr}`)
  }
  const check = new Database(dbPath)
  try {
    const row = check
      .query<{ password_hash: string }, []>(
        "SELECT password_hash FROM users WHERE username = 'smoke'",
      )
      .get()!
    if (!Bun.password.verifySync('correct horse', row.password_hash)) {
      fail('set-password did not store a matching hash')
    }
  } finally {
    check.close()
  }

  server.kill()
  await server.exited
  const stopped = await runBinary(['healthcheck'])
  if (stopped.exitCode === 0) fail('healthcheck passed with the server stopped')

  console.log('binary smoke: ok')
} finally {
  server.kill()
  await server.exited
  rmSync(scratch, { recursive: true, force: true })
}
