/**
 * The repository root, resolved once from this file's own location.
 *
 * Anything that needs `data/`, `drizzle/` or the import dump starts here instead
 * of counting `../` from wherever the caller happens to live — that arithmetic
 * silently points outside the repo as soon as a file changes depth.
 *
 * In a compiled executable the virtual source path resolves below `/$bunfs`,
 * which holds only built-in assets, so runtime files default beside the
 * process's working directory instead.
 */
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** src/server/repo-root.ts → the directory holding package.json. */
export const repoRoot = Bun.isStandaloneExecutable
  ? process.cwd()
  : resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
