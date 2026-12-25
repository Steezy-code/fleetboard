// The app switches off Windows' lookup of programs in the current folder for what it starts itself. The
// user's consoles and checks keep it: a tool in the current folder runs there by its name, as it does in
// any terminal.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const VARIABLE = 'NoDefaultCurrentDirectoryInExePath'
const windows = { skip: process.platform !== 'win32' && 'Windows only' }
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-guard-'))
process.env.FLEETBOARD_HOME = path.join(dir, 'fb')
delete process.env[VARIABLE]
await import('../../src/main/startup')
const { loginEnv } = await import('../../src/main/env')
const { gitEnv, ghEnv } = await import('../../src/main/run')
const { runGoalCheck } = await import('../../src/main/goal')
const { PtyManager } = await import('../../src/main/pty')
const { DEFAULT_SETTINGS } = await import('../../src/shared/types')

const tool = path.join(dir, 'fb-guard-agent.cmd')
const seen = path.join(dir, 'seen.txt')
const ptys = new PtyManager(() => null, () => ({ ...DEFAULT_SETTINGS, customAgents: [{ id: 'fb-guard', name: 'Guard', bin: tool, custom: true }] as never[] }))
after(async () => {
  await ptys.dispose()
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

test('the main process sets it before it loads anything else', () => {
  const first = /^import .*$/m.exec(fs.readFileSync(new URL('../../src/main/index.ts', import.meta.url), 'utf8'))?.[0]
  assert.match(first ?? '', /^import '\.\/startup'/)
  assert.equal(process.env[VARIABLE], process.platform === 'win32' ? '1' : undefined)
})

test('git and gh get it, and what the user runs does not', windows, async () => {
  assert.equal((await gitEnv())[VARIABLE], '1')
  assert.equal((await ghEnv())[VARIABLE], '1')
  assert.ok(!(VARIABLE in (await loginEnv())), 'headless runs get this environment')
})

test('a check does not get it', windows, async () => {
  fs.writeFileSync(path.join(dir, 'local-tool.cmd'), `@if defined ${VARIABLE} (echo guarded) else (echo as usual)\r\n`)
  const r = await runGoalCheck(dir, 'local-tool')
  assert.deepEqual([r.code, r.tail.trim()], [0, 'as usual'])
})

test('a console does not get it', windows, async () => {
  fs.writeFileSync(tool, `@set > "${seen}"\r\n`)
  const ended = new Promise<void>((resolve) => ptys.onExit(() => resolve()))
  await ptys.spawn({ id: 'c', agentId: 'fb-guard', cwd: dir, cols: 80, rows: 24 })
  const { _agent } = (ptys as any).sessions.get('c').proc
  await ended
  // node-pty keeps its output worker and pipes after a console ends by itself: this process would never exit
  _agent._conoutSocketWorker.dispose()
  _agent.inSocket.destroy()
  _agent.outSocket.destroy()
  const env = fs.readFileSync(seen, 'utf8')
  assert.match(env, /^FB_CONSOLE_ID=c\r?$/m)
  assert.doesNotMatch(env, new RegExp(VARIABLE, 'i'))
})
