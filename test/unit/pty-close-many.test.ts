// Consoles closed together on Windows are ended one after another. node-pty 1.1.0 forgets each on a thread
// of its own, from one list without a lock, and two at the same moment can take the whole app down.
import { test, after, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { endReaders } from '../support/pty-readers'

const windows = { skip: process.platform !== 'win32' && 'Windows only: elsewhere every console is hung up at once' }
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-close-'))
process.env.FLEETBOARD_HOME = path.join(dir, 'fb')
if (!windows.skip) {
  // no console here can find an agent CLI: this folder and Windows' own programs are all there is
  for (const k of Object.keys(process.env)) if (k.toUpperCase() === 'PATH') delete process.env[k]
  process.env.PATH = [dir, path.join(process.env.SystemRoot!, 'System32'), process.env.SystemRoot].join(path.delimiter)
}
const { PtyManager, programEnded } = await import('../../src/main/pty')
const { DEFAULT_SETTINGS } = await import('../../src/shared/types')

function manager() {
  const customAgents = [{ id: 'fb-parent', name: 'fb-parent', bin: 'fb-parent', custom: true }] as never[]
  const ptys = new PtyManager(() => null, () => ({ ...DEFAULT_SETTINGS, customAgents }))
  clearInterval((ptys as any).tick)
  return ptys
}
after(() => {
  endReaders()
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})
afterEach(() => {
  mock.restoreAll()
  syncBuiltinESMExports()
})

/** Consoles that are only an id and a number, and a taskkill that ends nothing: whom it was started for, and how each is let finish. */
function pretend(...ids: string[]) {
  const ptys = manager()
  const sessions = (ptys as any).sessions as Map<string, unknown>
  ids.forEach((id, i) => sessions.set(id, { id, proc: { pid: 1_000_000_001 + i }, tree: { root: 0, held: [] } }))
  const asked: string[] = []
  const finish: ((failed?: Error) => void)[] = []
  const who = (args: string[]) => ids[Number(args[1]) - 1_000_000_001]!
  mock.method(childProcess, 'execFile', (_file: string, args: string[], _o: unknown, done: (failed?: Error) => void) => void (asked.push(who(args)), finish.push(done)))
  mock.method(childProcess, 'execFileSync', (_file: string, args: string[]) => void asked.push(`${who(args)} at quit`))
  syncBuiltinESMExports()
  return { ptys, sessions, asked, finish }
}
const settle = () => new Promise((r) => setTimeout(r, 5))

test('closed together, each is ended once the one before it has been', windows, async () => {
  const { ptys, sessions, asked, finish } = pretend('a', 'b', 'c', 'd')
  for (const id of ['a', 'b', 'c', 'd']) ptys.kill(id)
  await settle()
  assert.deepEqual(asked, ['a'])
  // b ends by itself while it waits, and c is started again under its id: neither is anyone's to end now
  sessions.delete('b')
  sessions.set('c', { id: 'c', proc: { pid: 1_000_000_003 } })
  finish[0]!()
  await settle()
  assert.deepEqual(asked, ['a', 'd'])
  finish[1]!()
  await settle()
  ptys.kill('c')
  await settle()
  assert.deepEqual(asked, ['a', 'd', 'c'], 'one closed later does not wait')
})

test('one that takes long to end holds the others up for a moment only', windows, async () => {
  const { ptys, asked } = pretend('stuck', 'next')
  ptys.kill('stuck')
  ptys.kill('next')
  await new Promise((r) => setTimeout(r, 1500))
  assert.deepEqual(asked, ['stuck', 'next'])
})

test('one that is closed twice is ended once', windows, async () => {
  const { ptys, asked, finish } = pretend('a', 'b')
  for (const id of ['a', 'b', 'a', 'b']) ptys.kill(id)
  for (const i of [0, 1]) {
    await settle()
    finish[i]!()
  }
  await settle()
  assert.deepEqual(asked, ['a', 'b'])
})

test('one that has ended is left alone before its exit is told, for its number may be another\'s by then', windows, async () => {
  const { ptys, sessions, asked, finish } = pretend('a', 'b', 'c')
  for (const id of ['a', 'b']) ptys.kill(id)
  await settle()
  // node-pty knows at once, and tells a second later
  ;(sessions.get('b') as any).proc._agent = { exitCode: 0 }
  finish[0]!()
  await settle()
  assert.deepEqual(asked, ['a'])
  await ptys.dispose()
  assert.deepEqual(asked, ['a', 'a at quit', 'c at quit'])
})

test('one that cannot be ended does not keep the others from it', windows, async () => {
  const { ptys, sessions, asked } = pretend('broken', 'next')
  Object.defineProperty((sessions.get('broken') as any).proc, 'pid', { get() { throw new Error('no number') } })
  ptys.kill('broken')
  ptys.kill('next')
  await settle()
  assert.deepEqual(asked, ['next'])
  assert.equal(ptys.open, 1, 'and it is still open')
})

test('one that could not be ended can be closed again, and until then a quit asks about it', windows, async () => {
  const { ptys, sessions, asked, finish } = pretend('a')
  const denied = new Error('Access is denied')
  ptys.kill('a')
  await settle()
  assert.equal(ptys.open, 0)
  finish[0]!(denied)
  assert.equal(ptys.open, 1)
  // said late, when the next one has long had its turn, it counts as much
  ptys.kill('a')
  await new Promise((r) => setTimeout(r, 600))
  assert.equal(ptys.open, 0)
  finish[1]!(denied)
  assert.equal(ptys.open, 1)
  ptys.kill('a')
  await settle()
  assert.deepEqual(asked, ['a', 'a', 'a'])
  // taskkill also fails when there is nothing left to end, and that one is as good as gone
  ;(sessions.get('a') as any).proc._agent = { exitCode: 0 }
  finish[2]!(new Error('not found'))
  assert.equal(ptys.open, 0)
})

test('what was closed is not among the consoles a quit asks about', windows, () => {
  const { ptys } = pretend('a', 'b', 'c')
  ptys.kill('a')
  assert.equal(ptys.open, 2)
  assert.equal(ptys.size, 3, 'it still runs')
})

test('quitting ends the ones that still wait, each once', windows, async () => {
  const { ptys, asked, finish } = pretend('a', 'b', 'c')
  for (const id of ['a', 'b', 'c']) ptys.kill(id)
  await settle()
  await ptys.dispose()
  finish[0]!()
  await settle()
  assert.deepEqual(asked, ['a', 'a at quit', 'b at quit', 'c at quit'])
})

test('whoever waits for a console to end is not told so while it still waits for its turn', windows, async (t) => {
  const { ptys, asked } = pretend('a', 'b')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const turns = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }
  let gone = false
  ptys.kill('a')
  void ptys.stop('b').then(() => (gone = true))
  await turns()
  assert.deepEqual(asked, ['a'])
  // the one before takes its whole time, and so does this one
  for (const ms of [500, 500]) {
    t.mock.timers.tick(ms)
    await turns()
  }
  assert.deepEqual(asked, ['a', 'b'])
  t.mock.timers.tick(3900)
  await turns()
  assert.equal(gone, false, 'it is 4.9 s since it was asked for, and 3.9 since it was ended')
  t.mock.timers.tick(100)
  await turns()
  assert.equal(gone, true, 'but not for ever')
})

test('node-pty knows that a console has ended before it tells', windows, async () => {
  fs.writeFileSync(path.join(dir, 'fb-parent.cmd'), '@ping -n 2 127.0.0.1 >nul\r\n@exit /b 0\r\n')
  const ptys = manager()
  let told = false
  ptys.onExit(() => (told = true))
  await ptys.spawn({ id: 'brief', agentId: 'fb-parent', cwd: dir, cols: 80, rows: 24 })
  const { proc } = (ptys as any).sessions.get('brief')
  assert.equal(programEnded(proc), false)
  while (!programEnded(proc) && !told) await new Promise((r) => setTimeout(r, 10))
  assert.equal(told, false, 'was node-pty upgraded? see programEnded in pty.ts')
  while (!told) await new Promise((r) => setTimeout(r, 25))
  for (const other of [{}, { _agent: null }, { _agent: {} }]) assert.equal(programEnded(other as never), false, 'made differently: as if it runs')
})

test('real consoles closed together have all ended, and what they ran with them, also when a panic stop froze them while they waited', windows, async () => {
  const ids = ['one', 'two', 'three']
  const child = path.join(dir, 'child.cjs')
  fs.writeFileSync(child, `require('node:fs').writeFileSync(require('node:path').join(__dirname, 'pid ' + process.env.FB_CONSOLE_ID), '' + process.pid); setTimeout(() => {}, 60000)`)
  fs.writeFileSync(path.join(dir, 'fb-parent.cmd'), `@"${process.execPath}" "${child}"\r\n`)
  const ptys = manager()
  const exits: string[] = []
  ptys.onExit((id) => exits.push(id))
  const until = async (ok: () => boolean, what: string) => {
    for (const end = Date.now() + 30_000; !ok(); await new Promise((r) => setTimeout(r, 25))) if (Date.now() > end) assert.fail(`still not so after 30 s: ${what}`)
  }
  const pids: number[] = []
  for (const id of ids) pids.push((await ptys.spawn({ id, agentId: 'fb-parent', cwd: dir, cols: 80, rows: 24 }))!.pid)
  const pidOf = (id: string) => Number(fs.existsSync(path.join(dir, `pid ${id}`)) && fs.readFileSync(path.join(dir, `pid ${id}`), 'utf8'))
  await until(() => ids.every(pidOf), 'each runs its child')
  pids.push(...ids.map(pidOf))
  assert.deepEqual(ptys.list().filter((i) => i.ending), [])
  let turn = () => {}
  ;(ptys as any).ending = new Promise<void>((r) => (turn = r))
  for (const id of ids) ptys.kill(id)
  // what a panic stop goes by (main/stop.ts): no tile shows them any more
  assert.deepEqual(ptys.list().filter((i) => i.ending).map((i) => i.id), ids)
  assert.deepEqual(await ptys.pauseMany(['one', 'two']), ['ok', 'ok'])
  turn()
  await until(() => exits.length === ids.length, 'all have ended')
  assert.deepEqual(exits.sort(), [...ids].sort())
  for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `${pid} has ended`)
})
