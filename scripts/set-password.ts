/**
 * Source-script form of `spfy-rss set-password <username>`: reads the password
 * from STDIN (never argv) and sets the argon2id hash.
 *
 *   echo -n 'correct horse' | bun run scripts/set-password.ts spiffy
 */
import { runSetPassword } from '../src/server/ops/set-password'

process.exit(await runSetPassword(process.argv.slice(2)))
