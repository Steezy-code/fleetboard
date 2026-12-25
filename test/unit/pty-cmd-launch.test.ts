// A console whose CLI is a .cmd that is not an npm shim, started by the real PtyManager on the real node-pty.
// node-pty escapes a double quote as \", which cmd.exe does not honour: given the arguments one by one it
// undid the quoting, and text after an & ran as a command.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-ptycmd-'))
const seen = path.join(dir, 'seen.json')
const skip = process.platform !== 'win32' && 'cmd.exe'
let ptys: import('../../src/main/pty').PtyManager
let n = 0
// this one prints its own path and reads it back, in a folder whose name the console's codepage turns into a command
const odd = path.join(dir, 'a\u201F & ver\u203APWNED.txt & rem x', 'fb-odd-agent.cmd')

before(async () => {
  if (skip) return
  // the wrapper only writes down the arguments its program was given; a full path, so it is not taken for npm's
  const script = path.join(dir, 'args.cjs')
  fs.writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.argv.slice(2)))\n`)
  fs.writeFileSync(path.join(dir, 'fb-echo-agent.cmd'), `@"${process.execPath}" "${script}" %*\r\n`)
  const key = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH')!
  process.env[key] = dir + path.delimiter + process.env[key]
  process.env.FLEETBOARD_HOME = path.join(dir, 'fb')
  const { PtyManager } = await import('../../src/main/pty')
  const { DEFAULT_SETTINGS } = await import('../../src/shared/types')
  fs.mkdirSync(path.dirname(odd))
  fs.writeFileSync(odd, `@echo off\r\nfor /f "delims=" %%a in ('echo "%~f0"') do cmd /d /c echo %%a\r\n`)
  const custom = [
    { id: 'fb-echo', name: 'Echo', bin: 'fb-echo-agent', custom: true },
    { id: 'fb-odd', name: 'Odd', bin: odd, custom: true }
  ]
  ptys = new PtyManager(() => null, () => ({ ...DEFAULT_SETTINGS, customAgents: custom as never[] }))
})
after(async () => {
  await ptys?.dispose()
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

/** The arguments the program saw when a console was started with these. */
async function reached(...extraArgs: string[]): Promise<string[]> {
  fs.rmSync(seen, { force: true })
  const id = `c${n++}`
  const ended = new Promise<void>((resolve) => ptys.onExit((x) => x === id && resolve()))
  await ptys.spawn({ id, agentId: 'fb-echo', cwd: dir, cols: 80, rows: 24, extraArgs })
  const { _agent } = (ptys as any).sessions.get(id).proc
  await ended
  // node-pty keeps its output worker and pipes after a console ends by itself: this process would never exit
  _agent._conoutSocketWorker.dispose()
  _agent.inSocket.destroy()
  _agent.outSocket.destroy()
  assert.ok(!fs.existsSync(path.join(dir, 'PWNED.txt')), 'no argument ran as a command')
  return fs.existsSync(seen) ? JSON.parse(fs.readFileSync(seen, 'utf8')) : ['(never started)']
}

for (const [what, args] of Object.entries({
  'plain arguments': ['--x', 'two words'],
  'text with a command after an &': ['a & echo PWNED>PWNED.txt & rem '],
  'the same after a quote': ['a" & echo PWNED>PWNED.txt & rem '],
  'a system prompt with one in its first line': ['--append-system-prompt', 'You are w & echo PWNED>PWNED.txt & rem , a worker on a team led by x.', '--permission-mode', 'acceptEdits'],
  'every character cmd.exe reads as syntax': ['say "hi" ^ (a) | b < c > d, e;f=g', 'C:\\dir with space\\', '']
}))
  test(`a console gets them as written: ${what}`, { skip }, async () => assert.deepEqual(await reached(...args), args))

test('text Windows would change is refused, and no console starts', { skip }, async () => {
  fs.rmSync(seen, { force: true })
  await assert.rejects(ptys.spawn({ id: 'no', agentId: 'fb-echo', cwd: dir, cols: 80, rows: 24, extraArgs: ['one\ntwo', '--disallowedTools', 'Edit'] }), /fb-echo-agent starts through a \.cmd file/)
  assert.equal(ptys.status('no'), null)
  assert.ok(!fs.existsSync(seen))
})

test('a .cmd whose folder name Windows would change is refused, and no console starts', { skip }, async () => {
  await assert.rejects(ptys.spawn({ id: 'odd', agentId: 'fb-odd', cwd: dir, cols: 80, rows: 24, extraArgs: ['--version'] }), /fb-odd-agent starts through a \.cmd file whose path has a character Windows could change on the way/)
  assert.equal(ptys.status('odd'), null)
  assert.ok(!fs.existsSync(path.join(dir, 'PWNED.txt')), 'the folder name ran as a command')
})
