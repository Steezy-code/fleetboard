import { Worker } from 'node:worker_threads'

/** The threads node-pty reads consoles on, while they live (the test loader's own is a subclass). Windows only. */
export const readers = new Set<Worker>()
process.on('worker', (w) => {
  if (w.constructor !== Worker) return
  readers.add(w)
  w.on('exit', () => readers.delete(w))
})

/**
 * For the end of a test file that starts consoles. A thread the app did not release (releaseReader in pty.ts)
 * keeps the process from ever ending, and with it `npm test` and the failure in pty-release.test.ts that says why.
 */
export const endReaders = () => {
  for (const w of readers) void w.terminate()
}
