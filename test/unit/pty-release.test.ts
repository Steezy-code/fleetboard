// A console that has ended gives its memory back on Windows. node-pty reads each one's output on a thread
// of its own, 30 to 40 MB, and kept the thread after the console had ended, for as long as the app ran.
//
// No two consoles end at the same moment here: node-pty 1.1.0 can crash the process when they do (it
// forgets each on its own thread, from one list without a lock).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { stripAnsi } from '../../src/shared/ansi'
import { endReaders, readers } from '../support/pty-readers'

const windows = { skip: process.platform !== 'win32' && 'Windows only' }
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-release-'))
process.env.FLEETBOARD_HOME = path.join(dir, 'fb')
if (!windows.skip) {
  // no console here can find an agent CLI: this folder and Windows' own programs are all there is
  for (const k of Object.keys(process.env)) if (k.toUpperCase() === 'PATH') delete process.env[k]
  process.env.PATH = [dir, path.join(process.env.SystemRoot!, 'System32'), process.env.SystemRoot].join(path.delimiter)
}
const { PtyManager, folderGone, releaseReader } = await import('../../src/main/pty')
const { DEFAULT_SETTINGS } = await import('../../src/shared/types')

const agents: { id: string; name: string; bin: string; custom: true }[] = []
/** A program of this test's own, as an agent the app can start. */
function agent(id: string, ...lines: string[]) {
  fs.writeFileSync(path.join(dir, `${id}.cmd`), lines.map((l) => `@${l}\r\n`).join(''))
  agents.push({ id, name: id, bin: id, custom: true })
}
const script = (name: string, code: string) => {
  fs.writeFileSync(path.join(dir, name), code)
  return `"${process.execPath}" "${path.join(dir, name)}"`
}

const printed: Record<string, string> = {}
const exits: [string, number][] = []
const send = (channel: string, id: string, what: never) => {
  if (channel === 'pty:data') printed[id] = (printed[id] ?? '') + what
  if (channel === 'pty:exit') exits.push([id, what])
}
const ptys = new PtyManager(() => ({ isDestroyed: () => false, send }) as never, () => ({ ...DEFAULT_SETTINGS, customAgents: agents as never[] }))
async function until(ok: () => boolean, what: () => string) {
  const end = Date.now() + 30_000
  while (!ok()) {
    if (Date.now() > end) assert.fail(`still not so after 30 s: ${what()}`)
    await new Promise((r) => setTimeout(r, 25))
  }
}
/** Start a console, and wait until it has shown this. */
async function start(id: string, agentId: string, text = '') {
  delete printed[id]
  await ptys.spawn({ id, agentId, cwd: dir, cols: 120, rows: 30 })
  await shows(id, text)
}
const shows = (id: string, text: string) => until(() => !text || !!printed[id]?.includes(text), () => `${id} shows ${text}`)
const ended = (n: number) => until(() => exits.length === n, () => `${n} consoles have ended, not ${exits.length}`)
const threads = (n: number) => until(() => readers.size === n, () => `there are ${n} threads, not ${readers.size} (was node-pty upgraded? see releaseReader in pty.ts)`)

after(async () => {
  await ptys.dispose()
  endReaders()
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

test('however a console ends, its thread goes and its exit code comes once; one started again in its place runs on', windows, async () => {
  agent('fb-echo', script('echo.cjs', `process.stdout.write('ready\\n'); process.stdin.on('data', (d) => process.stdout.write('got ' + d))`))
  agent('fb-brief', script('brief.cjs', `process.stdout.write('ready\\n'); setTimeout(() => process.exit(7), 200)`), 'exit /b %errorlevel%')
  agent('fb-gone', 'exit /b 3')
  await start('closed', 'fb-echo', 'ready')
  await start('paused', 'fb-echo', 'ready')
  await threads(2)
  await start('by itself', 'fb-brief')
  await ended(1)
  await start('at once', 'fb-gone')
  await ended(2)
  await start('starting', 'fb-echo')
  await ptys.stop('starting')
  await ptys.pause('paused')
  await ptys.stop('paused')
  await ptys.stop('closed')
  // its old thread is still being ended when the new one starts
  await start('closed', 'fb-echo', 'ready')
  await threads(1)
  ptys.write('closed', 'ping\r')
  await shows('closed', 'got ping')
  await ptys.stop('closed')
  await threads(0)
  assert.deepEqual(exits, [['by itself', 7], ['at once', 3], ['starting', 1], ['paused', 1], ['closed', 1], ['closed', 1]])
})

test('all that a console printed arrives, also when it printed a lot and ended at once', windows, async () => {
  agent('fb-loud', script('loud.cjs', `const { createHash } = require('node:crypto')
    process.stdout.write(Array.from({ length: 20000 }, (_, i) => i + ' ' + createHash('sha1').update('' + i).digest('hex')).join('\\n') + '\\n')
    process.exit(4)`), 'exit /b %errorlevel%')
  const all = Array.from({ length: 20000 }, (_, i) => `${i} ${createHash('sha1').update(`${i}`).digest('hex')}\n`).join('')
  exits.length = 0
  await start('loud', 'fb-loud')
  await ended(1)
  await threads(0)
  assert.deepEqual(exits, [['loud', 4]])
  const got = stripAnsi(printed.loud!)
  assert.ok(got === all, `${got.length} of ${all.length} characters`)
})

test('what a console leaves running in its terminal is not ended with it, and is not held up when it prints', windows, async () => {
  const beat = path.join(dir, 'beat')
  const stop = path.join(dir, 'stop')
  // quick at first, so that it prints between the end of its console's own program and the end of the console
  const child = script('child.cjs', `const fs = require('node:fs'); let n = 0
    const say = () => { process.stdout.write('child ' + ++n + ' ' + 'x'.repeat(100000) + '\\n'); fs.writeFileSync(${JSON.stringify(beat)}, '' + n); setTimeout(say, n < 8 ? 200 : 1500) }
    say(); setInterval(() => (fs.existsSync(${JSON.stringify(stop)}) || process.uptime() > 90) && process.exit(), 100)`)
  // the console's own program ends once the child has printed, however long that took to start
  const wait = script('wait.cjs', `setInterval(() => require('node:fs').existsSync(${JSON.stringify(beat)}) && process.exit(), 20)`)
  agent('fb-parent', 'cd /d "%SystemRoot%"', `start "" /b ${child}`, wait, 'exit /b 5')
  const beats = () => Number(fs.readFileSync(beat, 'utf8'))
  exits.length = 0
  try {
    await start('parent', 'fb-parent')
    await ended(1)
    await threads(0)
    assert.deepEqual(exits, [['parent', 5]])
    for (let n = 1; n <= 8; n++) assert.ok(printed.parent!.includes(`child ${n} `), `line ${n} of the child arrived`)
    const then = beats()
    await until(() => beats() >= then + 3, () => 'the child prints on')
  } finally {
    fs.writeFileSync(stop, '')
  }
})

test('a console whose folder is gone does not start, says so in plain words, and leaves no thread', async () => {
  const gone = path.join(dir, 'gone')
  await assert.rejects(ptys.spawn({ id: 'nowhere', agentId: 'shell', cwd: gone, cols: 80, rows: 24 }), (e: Error) => {
    assert.equal(e.message, `The folder ${gone} could not be found. It may have been moved, renamed or deleted, or its drive may not be connected. Once it is back, start this console again.`)
    return true
  })
  assert.equal(ptys.status('nowhere'), null)
  assert.equal(ptys.isStarting('nowhere'), false)
  // a thread that was started is heard of a moment later
  await new Promise((r) => setTimeout(r, 200))
  await threads(0)
})

test('a folder is gone only when nothing is there: not when it is slow, behind a link, or cannot be looked at', async (t) => {
  const file = path.join(dir, 'file')
  const link = path.join(dir, 'link')
  const dead = path.join(dir, 'dead link')
  fs.writeFileSync(file, '')
  fs.symlinkSync(dir, link, 'junction')
  fs.symlinkSync(path.join(dir, 'gone'), dead, 'junction')
  assert.deepEqual(await Promise.all([dir, link, path.join(dir, 'gone'), dead, file, path.join(file, 'x')].map(folderGone)), [false, false, true, true, true, true])
  const real = fs.promises.stat
  t.mock.method(fs.promises, 'stat', async (p: string) => (await new Promise((r) => setTimeout(r, 500)), real(p)))
  assert.equal(await folderGone(dir), false, 'slow')
  // UNKNOWN is what Windows gives for a share that does not answer
  for (const code of ['EACCES', 'EPERM', 'EBUSY', 'ETIMEDOUT', 'UNKNOWN']) {
    t.mock.method(fs.promises, 'stat', async () => Promise.reject(Object.assign(new Error(code), { code })))
    assert.equal(await folderGone(dir), false, code)
  }
})

test('a console starts in a folder reached through a link', windows, async () => {
  agent('fb-where', 'cd')
  const link = path.join(dir, 'linked')
  fs.symlinkSync(dir, link, 'junction')
  exits.length = 0
  delete printed.where
  await ptys.spawn({ id: 'where', agentId: 'fb-where', cwd: link, cols: 200, rows: 30 })
  await ended(1)
  await threads(0)
  assert.ok(printed.where!.includes(link), printed.where)
})

test('a node-pty that is made differently is left alone', () => {
  for (const proc of [{}, { _agent: null }, { _agent: {} }, { _agent: { _conoutSocketWorker: {} } }]) releaseReader(proc as never)
})
