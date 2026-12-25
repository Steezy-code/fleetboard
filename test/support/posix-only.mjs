import path from 'node:path'

/**
 * Unit tests that drive POSIX processes directly: /bin/sh fakes, process groups, /proc. On Windows
 * their fake CLI is not a program, so the app finds the real one the user has installed and starts it
 * with their sign-in. `npm test` leaves them out there, and the loader (hooks.mjs) refuses them, so
 * naming one by hand does not run it either.
 */
export const POSIX_ONLY = new Set(['orphans', 'pty-enter-race', 'pty-dispose', 'cli-run', 'pty-send', 'write-text', 'stray-children'])

/** In lower case, because Windows opens a file by its name in any case. */
export const refusedHere = (file) => process.platform === 'win32' && POSIX_ONLY.has(path.basename(file).toLowerCase().replace(/\.test\.ts$/, ''))
