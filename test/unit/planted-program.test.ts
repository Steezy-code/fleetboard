// Windows looks for a program named without a path in the folder it is to run in before it looks on PATH,
// and the app runs git and gh in folders that agents and strangers' repositories write to. A git.exe there
// must never run. (Claude Code's shell sets the variable that switches this lookup off, which would hide it.)
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const VARIABLE = 'NoDefaultCurrentDirectoryInExePath'
delete process.env[VARIABLE]
const windows = { skip: process.platform !== 'win32' && 'Windows only' }
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-planted-'))
const planted = path.join(dir, 'worktree')
const marker = path.join(dir, 'ran.txt')
const PLANTED = ['git', 'gh', 'node', 'taskkill', 'powershell', 'cmd']
process.env.FLEETBOARD_HOME = path.join(dir, 'fb')
const home = process.cwd()

const { run, git, ghEnv } = await import('../../src/main/run')
const { loginEnv } = await import('../../src/main/env')
const platform = await import('../../src/main/platform')
const { freezeTrees, thawTrees } = await import('../../src/main/suspend')

const ran = () => (fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : '')

before(() => {
  fs.mkdirSync(planted)
  if (windows.skip) return
  // each planted program is a copy of node that writes down its own name as it starts
  const tell = path.join(dir, 'tell.cjs')
  fs.writeFileSync(tell, `if (require('path').dirname(process.execPath).toLowerCase() === ${JSON.stringify(planted.toLowerCase())}) require('fs').appendFileSync(${JSON.stringify(marker)}, process.execPath + '\\n')\n`)
  process.env.NODE_OPTIONS = `--require "${tell.replace(/\\/g, '/')}"`
  const [first, ...rest] = PLANTED.map((name) => path.join(planted, `${name}.exe`))
  fs.copyFileSync(process.execPath, first!)
  for (const copy of rest) fs.linkSync(first!, copy)
})
after(() => {
  process.chdir(home)
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

test('a git.exe in the folder git runs in is not the git that runs', windows, async () => {
  const env = await loginEnv()
  // a planted copy of node leaves its mark for any arguments but --version, which it answers with its own
  await run('git', ['status'], { cwd: planted, env })
  await git(planted, ['status'])
  assert.equal(ran(), '')
  const direct = await run('git', ['--version'], { cwd: planted, env })
  assert.match(direct.stdout, /^git version /)
  assert.match((await git(planted, ['--version'])).stdout, /^git version /)
})

test('nor a gh.exe', windows, async (t) => {
  const env = await ghEnv()
  if (!platform.findExecutable('gh', env)) return t.skip('gh is not installed')
  const r = await run('gh', ['--version'], { cwd: planted, env })
  assert.match(r.stdout, /^gh version /)
})

test('a program that is only in that folder is not installed', windows, async () => {
  fs.linkSync(path.join(planted, 'git.exe'), path.join(planted, 'fb-only-here.exe'))
  for (const PATH of [process.env.PATH!, `.;;${process.env.PATH}`]) {
    const r = await run('fb-only-here', ['status'], { cwd: planted, env: { ...(await loginEnv()), PATH } })
    assert.deepEqual([r.code, r.stderr], [-1, 'fb-only-here is not installed'])
  }
  assert.equal(ran(), '')
})

test('where the folder is gone, it is not the program that is missing', async () => {
  const cwd = path.join(dir, 'gone')
  const r = await run('git', ['status'], { cwd, env: await loginEnv() })
  assert.deepEqual([r.code, r.stderr], [-1, `The folder ${cwd} is not there`])
})

test('nor what is planted in the folder the app itself is in', windows, async () => {
  process.chdir(planted)
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
  const ended = new Promise((resolve) => child.on('exit', resolve))
  const tree = { root: child.pid!, held: [] }
  try {
    assert.deepEqual(await Promise.all(freezeTrees([tree])), ['ok'])
    assert.deepEqual(await Promise.all(thawTrees([tree])), [true])
    platform.killTreeSync(child.pid)
    await ended
  } finally {
    child.kill()
    process.chdir(home)
  }
  assert.equal(ran(), '')
})

test('a PATH entry that is not a full path is skipped, and what is found is a full path', () => {
  const name = process.platform === 'win32' ? 'git.exe' : 'git'
  const bin = path.join(dir, 'bin')
  fs.mkdirSync(bin)
  fs.writeFileSync(path.join(bin, name), '', { mode: 0o755 })
  process.chdir(dir)
  try {
    assert.equal(platform.findExecutable('git', { PATH: ['', '.', 'bin', `.${path.sep}bin`].join(path.delimiter) }), null)
    assert.equal(platform.findExecutable('git', { PATH: ['bin', bin].join(path.delimiter) }), path.join(bin, name))
  } finally {
    process.chdir(home)
  }
})

test('an npm wrapper with no node on PATH is refused, not started with whatever is called node', windows, () => {
  const shims = path.join(dir, 'shims')
  fs.mkdirSync(shims)
  fs.writeFileSync(path.join(shims, 'cli.js'), '')
  fs.writeFileSync(path.join(shims, 'cli.cmd'), '@node "%~dp0\\cli.js" %*\r\n')
  assert.throws(() => platform.launch(path.join(shims, 'cli.cmd'), [], { PATH: shims }), { code: 'ENOENT' })
})

test("Windows' own programs are started by full path when the environment does not say where", windows, () => {
  const system = path.join(process.env.SystemRoot!, 'System32')
  assert.equal(platform.oneShot('ver', {}).file, path.join(system, 'cmd.exe'))
  assert.equal(platform.oneShot('ver', { ComSpec: 'cmd.exe' }).file, path.join(system, 'cmd.exe'))
})

