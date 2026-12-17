/**
 * Sets a user's password (argon2id). Shared by `scripts/set-password.ts` and
 * the compiled binary's `set-password` subcommand. The password is read from
 * STDIN, never argv (argv leaks to process listings and shell history).
 */
import { readFileSync } from 'node:fs'

import { openDatabase } from '../db'
import { appDbPath } from '../db-app'

const readStdin = (): string => {
  if (process.stdin.isTTY) console.error('reading password from stdin (Ctrl-D to finish)…')
  return readFileSync(0, 'utf8')
}

export const runSetPassword = async (
  args: string[],
  readPassword: () => string = readStdin,
): Promise<number> => {
  const username = args[0]
  if (!username) {
    console.error('usage: set-password <username>   (password on stdin)')
    return 2
  }

  const password = readPassword().replace(/\r?\n$/, '')
  if (password.length < 8) {
    console.error('refusing: password must be at least 8 characters')
    return 1
  }

  const passwordHash = await Bun.password.hash(password, { algorithm: 'argon2id' })
  const handle = openDatabase(appDbPath())
  try {
    const result = handle.sqlite
      .prepare('UPDATE users SET password_hash = ? WHERE username = ?')
      .run(passwordHash, username.toLowerCase())
    if (result.changes === 0) {
      console.error(`no user '${username}' — run the import first`)
      return 1
    }
    console.log(`password set for ${username}`)
    return 0
  } finally {
    handle.sqlite.close()
  }
}
