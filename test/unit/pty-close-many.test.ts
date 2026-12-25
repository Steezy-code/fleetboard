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

/** `told`: what the user is told (app:notice) */
function manager(told: string[] = []) {
  const send = (channel: string, text: string) => void (channel === 'app:notice' && told.push(text))
  const customAgents = [{ id: 'fb-parent', name: 'fb-parent', bin: 'fb-parent', custom: true }] as never[]
  const ptys = new PtyManager(() => ({ isDestroyed: () => false, send }) as never, () => ({ ...DEFAULT_SETTINGS, customAgents }))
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

/**
 * Consoles that are only an id and a number, and a taskkill that ends nothing: whom it was started for, and how
 * each is let finish. `gone`: those whose number Windows does not know any more. `unstarted`: those it cannot
 * even be started for.
 */
function pretend(...ids: string[]) {
  const told: string[] = []
  const ptys = manager(told)
  const sessions = (ptys as any).sessions as Map<string, unknown>
  ids.forEach((id, i) => sessions.set(id, { id, agentId: 'claude', proc: { pid: 1_000_000_001 + i }, tracker: {}, tree: { root: 0, held: [] } }))
  const asked: string[] = []
  const finish: ((failed?: Error) => void)[] = []
  const who = (args: string[]) => ids[Number(args[1]) - 1_000_000_001]!
  const unstarted = new Set<string>()
  mock.method(childProcess, 'execFile', (_file: string, args: string[], _o: unknown, done: (failed?: Error) => void) => {
    if (unstarted.has(who(args))) throw new Error('spawn EPERM')
    asked.push(who(args))
    finish.push(done)
  })
  mock.method(childProcess, 'execFileSync', (_file: string, args: string[]) => void asked.push(`${who(args)} at quit`))
  syncBuiltinESMExports()
  const gone = new Set<string>()
  mock.method(process, 'kill', (pid: number) => {
    throw Object.assign(new Error('kill'), { code: gone.has(ids[pid - 1_000_000_001]!) ? 'ESRCH' : 'EPERM' })
  })
  return { ptys, sessions, asked, finish, told, gone, unstarted }
}
const outlived = (name: string) => `A console (${name}) has ended, but something it started still runs. It cannot be paused or ended from here. Quitting Fleetboard ends it.`
const settle = () => new Promise((r) => setTimeout(r, 5))
/** The same without a clock, for tests that move it themselves. */
const turns = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }
/** How taskkill fails, as seen on Windows 11: 128 when nothing has the number, but also when two were refused; 255 when one was, be it a child only. */
const exit = (code: number) => Object.assign(new Error('taskkill'), { code })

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
  ;(sessions.get('b') as any).proc._agent = { _exitCode: 0 }
  finish[0]!()
  await settle()
  assert.deepEqual(asked, ['a'])
  await ptys.dispose()
  assert.deepEqual(asked, ['a', 'a at quit', 'c at quit'])
})

test('one that cannot be ended does not keep the others from it', windows, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { ptys, sessions, asked } = pretend('broken', 'next')
  Object.defineProperty((sessions.get('broken') as any).proc, 'pid', { get() { throw new Error('no number') } })
  ptys.kill('broken')
  ptys.kill('next')
  await turns()
  assert.deepEqual(asked, ['next'])
  t.mock.timers.tick(2000)
  assert.equal(ptys.open, 1, 'and it is still open')
})

test('one that could not be ended can be closed again, a quit asks about it, and the user is told, once', windows, async (t) => {
  const { ptys, asked, finish, told } = pretend('a')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  ptys.kill('a')
  await turns()
  finish[0]!(exit(255))
  assert.equal(ptys.open, 0, 'it may be a child that was refused, and the console about to be gone')
  t.mock.timers.tick(2000)
  assert.equal(ptys.open, 1)
  assert.deepEqual(told, ['A console (Claude Code) could not be ended and still runs. Press Ctrl+Shift+. to pause it with the rest of the board. Quitting Fleetboard tries again to end it.'])
  // said late, when the next one has long had its turn, it counts as much
  ptys.kill('a')
  await turns()
  t.mock.timers.tick(600)
  finish[1]!(exit(128))
  t.mock.timers.tick(60_000)
  assert.equal(ptys.open, 1)
  assert.equal(told.length, 2)
  ptys.kill('a')
  await turns()
  assert.deepEqual(asked, ['a', 'a', 'a'])
  // a panic stop on any board pauses it, until Undo brings it back and its tile asks for its output
  finish[2]!(exit(128))
  t.mock.timers.tick(2000)
  const ending = () => ptys.list()[0]!.ending
  assert.equal(ending(), false)
  ptys.buffer('a')
  assert.equal(ending(), undefined)
  ptys.kill('a')
  ptys.buffer('a')
  assert.equal(ending(), true, 'one that waits to be ended is still closed')
})

test('one that has ended is not said to run on, whatever taskkill made of it', windows, async (t) => {
  const { ptys, sessions, finish, told } = pretend('not found', 'child refused', 'exited')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const [i, id] of [...sessions.keys()].entries()) {
    ptys.kill(id)
    await turns()
    finish[i]!(exit(i ? 255 : 128))
    await turns()
  }
  // the exit code does not tell them from one that runs on: node-pty does, a moment later
  t.mock.timers.tick(1500)
  for (const id of ['not found', 'child refused']) (sessions.get(id) as any).proc._agent = { _exitCode: 1 }
  sessions.delete('exited')
  t.mock.timers.tick(999)
  // it tells a second after the end
  sessions.clear()
  t.mock.timers.tick(60_000)
  assert.equal(ptys.open, 0)
  assert.deepEqual(told, [])
})

test('one that taskkill ended, or that it could not even be started for, is told apart from one that runs on', windows, async (t) => {
  const { ptys, asked, finish, told, unstarted } = pretend('ended', 'unstarted', 'next')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  ptys.kill('ended')
  await turns()
  finish[0]!()
  await turns()
  t.mock.timers.tick(60_000)
  assert.deepEqual(told, [], 'taskkill says so, whatever node-pty makes of it')
  unstarted.add('unstarted')
  ptys.kill('unstarted')
  ptys.kill('next')
  await turns()
  assert.deepEqual(asked, ['ended', 'next'], 'it holds nobody up')
  t.mock.timers.tick(2000)
  assert.equal(told.length, 1)
  assert.equal(ptys.open, 1, 'and it is open again')
})

test('one that has ended while something it started prints on is told of, and no longer read', windows, async (t) => {
  // node-pty does not tell the end of a console while there is output: one that ended before it was closed, one that
  // taskkill ended, and one it could not end wholly
  const { ptys, sessions, asked, finish, told } = pretend('before', 'by taskkill', 'in part')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const released: string[] = []
  const ended = (id: string) => ((sessions.get(id) as any).proc._agent = { _exitCode: 0, _conoutSocketWorker: { dispose: () => released.push(id) } })
  ended('before')
  ptys.kill('before')
  await turns()
  t.mock.timers.tick(2000)
  assert.deepEqual([told, released], [[], []])
  t.mock.timers.tick(100)
  assert.deepEqual([told, released], [[outlived('Claude Code')], ['before']])
  for (const [i, id] of ['by taskkill', 'in part'].entries()) {
    ptys.kill(id)
    await turns()
    ended(id)
    finish[i]!(i ? exit(255) : undefined)
    await turns()
    for (const ms of [2000, 2000, 100]) t.mock.timers.tick(ms)
  }
  t.mock.timers.tick(60_000)
  assert.deepEqual(released, ['before', 'by taskkill', 'in part'], 'each once')
  assert.deepEqual(told, released.map(() => outlived('Claude Code')))
  assert.deepEqual(asked, ['by taskkill', 'in part'], 'its number may be another\'s: nothing is sent for the first')
  assert.equal(ptys.open, 0, 'a quit does not ask about it')
})

test('nothing is said of one whose end is only told late, because main was held up', windows, async (t) => {
  const { ptys, sessions, told } = pretend('a')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  ;(sessions.get('a') as any).proc._agent = { _exitCode: 0 }
  ptys.kill('a')
  await turns()
  t.mock.timers.tick(2000)
  // all that was due comes in one go then, and the end of a console after the timers
  sessions.delete('a')
  t.mock.timers.tick(60_000)
  assert.deepEqual(told, [])
})

test('before Windows build 18309 Close and Quit end consoles too, and one that is not found is no trouble', windows, async (t) => {
  const { ptys, sessions, asked, finish, told, gone } = pretend('ended', 'refused', 'open')
  // node-pty uses winpty there: it asks Windows for the exit code, gets 259 for whatever runs, and keeps none itself
  for (const s of sessions.values()) (s as any).proc._agent = { _exitCode: undefined, get exitCode() { return 259 } }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  gone.add('ended')
  for (const [i, id] of ['ended', 'refused'].entries()) {
    ptys.kill(id)
    await turns()
    finish[i]?.(exit(128))
    await turns()
  }
  assert.deepEqual(asked, ['ended', 'refused'])
  t.mock.timers.tick(60_000)
  assert.equal(ptys.open, 2, 'the refused one is open again, the ended one is not')
  assert.equal(told.length, 1)
  await ptys.dispose()
  assert.deepEqual(asked.slice(2), ['ended at quit', 'refused at quit', 'open at quit'])
})

test('nor is anything said once the app quits', windows, async (t) => {
  const { ptys, finish, told } = pretend('a')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  ptys.kill('a')
  await turns()
  finish[0]!(exit(255))
  void ptys.dispose()
  t.mock.timers.tick(60_000)
  assert.deepEqual(told, [])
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

test('a real one: what `start /b` left printing does not keep it from being told, nor from being started again', windows, async () => {
  const child = path.join(dir, 'prints.cjs')
  const beat = path.join(dir, 'beat')
  const stop = path.join(dir, 'stop')
  fs.writeFileSync(child, `const fs = require('node:fs'); let n = 0
    setInterval(() => (console.log('left over'), fs.writeFileSync(${JSON.stringify(beat)}, '' + ++n), (fs.existsSync(${JSON.stringify(stop)}) || process.uptime() > 60) && process.exit()), 100)`)
  fs.writeFileSync(path.join(dir, 'fb-parent.cmd'), `@start /b "" "${process.execPath}" "${child}"\r\n@exit /b 5\r\n`)
  const told: string[] = []
  const ptys = manager(told)
  const exits: unknown[] = []
  ptys.onExit((id, code) => exits.push([id, code]))
  const start = () => ptys.spawn({ id: 'outlived', agentId: 'fb-parent', cwd: dir, cols: 80, rows: 24 })
  await start()
  const { proc } = (ptys as any).sessions.get('outlived')
  const until = async (ok: () => boolean, what: string) => {
    for (const end = Date.now() + 20_000; !ok(); await new Promise((r) => setTimeout(r, 25))) if (Date.now() > end) assert.fail(`still not so after 20 s: ${what}`)
  }
  await until(() => programEnded(proc), 'cmd has ended')
  ptys.kill('outlived')
  try {
    await until(() => ptys.size === 0, 'it is gone')
    assert.deepEqual([told, exits], [[outlived('fb-parent')], [['outlived', 5]]])
    const beats = () => Number(fs.readFileSync(beat, 'utf8'))
    const then = beats()
    await until(() => beats() > then + 3, 'what it left runs on, as the notice says')
    // Restart, Undo, and a change of model all come to this
    fs.writeFileSync(path.join(dir, 'fb-parent.cmd'), '@echo the new one\r\n@ping -n 60 127.0.0.1 >nul\r\n')
    const again = (await start())!
    assert.notEqual(again.pid, proc.pid)
    assert.equal(again.ending, undefined)
    await until(() => ptys.buffer('outlived')!.includes('the new one'), 'the new one prints')
    assert.doesNotMatch(ptys.buffer('outlived')!, /left over/)
    await ptys.stop('outlived')
    assert.equal(told.length, 1)
  } finally {
    fs.writeFileSync(stop, '')
    await ptys.dispose()
  }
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
  // the two that ended frozen are being let go, by a script in the folder that goes next
  await ptys.dispose()
})
