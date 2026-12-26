// Lets `node --test` import the app's TypeScript sources as they are: path aliases (@shared, @),
// extensionless relative imports, TS/TSX (compiled with the same oxc transform Vite uses) and
// asset imports (CSS, ?worker, ?url) that only mean something to the bundler.
// Usage: node --import ./test/support/register.mjs --test ...
import { randomUUID } from 'node:crypto'
import { register } from 'node:module'
import os from 'node:os'
import path from 'node:path'

// Loading src/main/paths.ts makes the app's folders at once, so a test file that names no folder for them
// made them, and wrote, in the user's real ~/.fleetboard. It gets one of its own here, before it loads anything;
// what it starts inherits it. Only the name: the app makes the folder, so a file without the app leaves none.
// (The process that starts the files does not load this module, or they would all inherit one from it.)
process.env.FLEETBOARD_HOME ||= path.join(os.tmpdir(), `fb-home-${randomUUID()}`)

register('./hooks.mjs', import.meta.url)
