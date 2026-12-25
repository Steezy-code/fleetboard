// Which consoles the Night log calls closed, and so which ones "While you were away" counts as ended with an
// error. On Windows a console that is closed has exit code 1, like one that crashed.
//
// One at a time: node-pty 1.1.0 can crash the process when two end at the same moment on Windows.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { endReaders } from '../support/pty-readers'

const WIN = process.platform === 'win32'
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-closed-'))
process.env.FLEETBOARD_HOME = path.join(dir, 'fb')
if (WIN) {
  // no console here can find an agent CLI: this folder and Windows' own programs are all there is
  for (const k of Object.keys(process.env)) if (k.toUpperCase() === 'PATH') delete process.env[k]
  process.env.PATH = [dir, path.join(process.env.SystemRoot!, 'System32'), process.env.SystemRoot].join(path.delimiter)
} else process.env.PATH = [dir, process.env.PATH].join(path.delimiter)
const { PtyManager, programEnded } = await import('../../src/main/pty')
const journal = await import('../../src/main/journal')
const { DEFAULT_SETTINGS } = await import('../../src/shared/types')
const { awaySummary } = await import('../../src/renderer/src/fleet/awaySummary')

/** A program of this test's own, as an agent the app can start: it runs for some seconds, then ends with a code. */
const program = (id: string, seconds: number, code: number) => {
  if (WIN) fs.writeFileSync(path.join(dir, `${id}.cmd`), `@ping -n ${seconds + 1} 127.0.0.1 >nul\r\n@exit /b ${code}\r\n`)
  else fs.writeFileSync(path.join(dir, id), `#!/bin/sh\nsleep ${seconds}\nexit ${code}\n`, { mode: 0o755 })
  return { id, name: id, bin: id, custom: true }
}
const customAgents = [program('fb-crashes', 1, 3), program('fb-finishes', 1, 0), program('fb-stays', 60, 0)] as never[]
const ptys = new PtyManager(() => null, () => ({ ...DEFAULT_SETTINGS, customAgents }))
after(async () => {
  await ptys.dispose()
  endReaders()
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

test('a console is closed when the app ended it, and only one that ended by itself can have ended with an error', async () => {
  journal.register({ ipc: { handle() {} }, ptys } as never)
  const run = async (id: string, agentId: string, then: () => unknown = () => {}) => {
    const ended = new Promise<void>((resolve) => ptys.onExit((x) => x === id && resolve()))
    assert.ok(await ptys.spawn({ id, agentId, cwd: dir, cols: 80, rows: 24 }))
    await then()
    await Promise.race([ended, new Promise((_, no) => setTimeout(no, 30_000, new Error(`${id} has not ended after 30 s`)).unref())])
  }
  await run('finished', 'fb-finishes')
  await run('crashed', 'fb-crashes')
  // Close could not end it, so it ran on, and then crashed (PtyManager.notEnded)
  await run('crashed later', 'fb-crashes', () => ((ptys as any).sessions.get('crashed later').ending = false))
  await run('closed by the user', 'fb-stays', () => ptys.kill('closed by the user'))
  await run('closed by a merge', 'fb-stays', () => ptys.stop('closed by a merge'))
  // a panic stop ends nothing itself: this is one that was closed while it was held
  await run('closed while paused', 'fb-stays', async () => {
    assert.deepEqual(await ptys.pauseMany(['closed while paused']), ['ok'])
    ptys.kill('closed while paused')
  })
  // Windows knows of an end about a second before node-pty tells it, and it can be closed in that second
  if (WIN)
    await run('crashed, then closed', 'fb-crashes', async () => {
      const { proc } = (ptys as any).sessions.get('crashed, then closed')
      while (!programEnded(proc)) await new Promise((r) => setTimeout(r, 10))
      ptys.kill('crashed, then closed')
    })

  const exits = journal.read({ kind: 'console.exit' }).reverse()
  assert.deepEqual(exits.map((e) => [e.detail!.id, e.detail!.closed]), [
    ['finished', false],
    ['crashed', false],
    ['crashed later', false],
    ['closed by the user', true],
    ['closed by a merge', true],
    ['closed while paused', true],
    ...(WIN ? [['crashed, then closed', false]] : [])
  ])
  if (WIN) assert.deepEqual(exits.map((e) => e.detail!.code), [0, 3, 3, 1, 1, 1, 3], 'the code alone does not tell')
  assert.deepEqual(awaySummary({ since: 0, entries: journal.read(), fleet: null }), [`${WIN ? 3 : 2} consoles ended with an error`])
})
