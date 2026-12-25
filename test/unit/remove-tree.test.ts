// Fleetboard puts links to the user's own folders into folders it deletes later. Node's recursive delete goes
// through such a link, a junction on Windows, in the Electron the app runs in, and not in plain Node, so no
// test in plain Node can tell. What is here therefore runs twice: as it is, and in Electron's runtime,
// which the last test starts.
import { after, beforeEach, test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { ipcMain } from '../support/electron-stub'

const WIN = process.platform === 'win32'
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-remove-'))
const home = path.join(tmp, 'home')
const root = path.join(tmp, 'fb')
const claude = path.join(home, '.claude')
// before any of the app is loaded: these decide which folders it links and deletes
Object.assign(process.env, { HOME: home, USERPROFILE: home, GEMINI_CLI_HOME: home, CLAUDE_CONFIG_DIR: claude, FLEETBOARD_HOME: root })
assert.equal(os.homedir(), home)
const { dirs } = await import('../../src/main/paths')
assert.equal(dirs.root, root)

const { linkPath, removeTree, systemProgram } = await import('../../src/main/platform')
const { geminiTeamHome, removeGeminiTeamHome } = await import('../../src/main/gemini-home')
const { agentProfile, removeAgentProfile } = await import('../../src/main/agent-profile')
const { register, stateFileFor, stopFleetTicks, unlinkHeavyDirs } = await import('../../src/main/fleet')
for (const m of [await import('../../src/main/skills'), await import('../../src/main/profiles')])
  m.register({ ipc: ipcMain as never, win: () => null, ptys: null as never, settings: (() => ({})) as never, emit: () => {} })
after(() => removeTree(tmp))

const put = (...at: string[]) => {
  const file = path.join(...at)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, file.endsWith('.json') ? '{}' : 'the user’s')
  return file
}
const there = (p: string) => !!fs.lstatSync(p, { throwIfNoEntry: false })
const isLink = (p: string) => fs.lstatSync(p).isSymbolicLink()
/** Every file under a folder. */
const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]))

const gemini = path.join(home, '.gemini')
const notes = path.join(home, 'notes')
const theirs = () => [...files(gemini), ...files(notes)]
let before: string[]
beforeEach(() => {
  put(gemini, 'settings.json')
  put(gemini, 'oauth_creds.json')
  put(gemini, 'history', 'project', 'log')
  put(gemini, 'tmp', 'project', 'chats', 'session.json')
  put(gemini, 'config', 'mcp_config.json')
  put(gemini, 'config', 'skills', 'mine', 'SKILL.md')
  put(gemini, 'antigravity-cli', 'settings.json')
  put(gemini, 'antigravity-cli', 'conversations', 'one.pb')
  put(gemini, 'antigravity-cli', 'cache', 'onboarding.json')
  put(gemini, 'antigravity-cli', 'cache', 'models', 'list')
  put(notes, 'SKILL.md')
  put(notes, 'deep', 'er', 'note.md')
  before = theirs()
})
const homeIsWhole = () => assert.deepEqual(theirs(), before, 'every file of the user is still there')

test("a Gemini member's home goes, and the user's .gemini stays whole", () => {
  const made = geminiTeamHome('con_g', { url: 'u', token: 't' }, process.env)
  assert.ok(made.startsWith(root) && isLink(path.join(made, '.gemini', 'history')))
  removeGeminiTeamHome('con_g')
  assert.equal(there(made), false)
  homeIsWhole()
})

test('a Gemini home or an MCP config that stays held does not stop the dismissal of its member or of the rest of the team', async (t) => {
  const ids = ['con_held', 'con_next', 'con_lead']
  const members = ids.map((id) => ({ id, name: id, role: id === 'con_lead' ? 'lead' : 'worker', leadId: id === 'con_lead' ? undefined : 'con_lead', agentId: 'gemini', projectId: 'p', cwd: tmp, status: 'working', createdAt: 1 }))
  fs.writeFileSync(stateFileFor('p'), JSON.stringify({ projectId: 'p', projectPath: tmp, members: Object.fromEntries(members.map((m) => [m.id, m])), tasks: [], messages: [], asks: [] }))
  const [held, next] = ids.map((id) => geminiTeamHome(id, { url: 'u', token: 't' }, process.env)) as [string, string]
  const [config, heldConfig] = [put(dirs.hooks, 'mcp-con_held.json'), put(dirs.hooks, 'mcp-con_next.json')]
  fs.writeFileSync(heldConfig, 'SECRET')
  const { rmdirSync, rmSync } = fs
  const busy = (p: string) => Object.assign(new Error(`EBUSY: resource busy or locked, '${p}'`), { code: 'EBUSY' })
  t.mock.method(fs, 'rmdirSync', (p: string) => {
    if (p === held) throw busy(p)
    rmdirSync(p)
  })
  t.mock.method(fs, 'rmSync', (p: string, options: fs.RmOptions) => {
    if (p === heldConfig) throw busy(p)
    rmSync(p, options)
  })
  const created = t.mock.method(http, 'createServer')
  t.after(() => {
    for (const c of created.mock.calls) c.result?.close()
  })
  const gone: string[] = []
  const emit = (channel: string, v: string[]) => channel === 'fleet:removeConsoles' && gone.push(...v)
  await register({ ipc: ipcMain, ptys: { onExit() {}, onSpawn() {}, stop: async () => {} }, emit } as any)
  stopFleetTicks()

  assert.equal(await ipcMain.invoke('fleet:discard', 'p'), true)
  assert.deepEqual(gone, ids)
  assert.deepEqual([held, heldConfig, next, config].map(there), [true, true, false, false], 'only what is held is left')
  const log = fs.readFileSync(path.join(root, 'logs', 'main.log'), 'utf8')
  assert.ok(log.includes(held) && log.includes(heldConfig) && !log.includes('SECRET'), log)
  // saved a moment later
  const saved = () => Object.values(JSON.parse(fs.readFileSync(stateFileFor('p'), 'utf8')).members as Record<string, { status: string }>).map((m) => m.status)
  for (let i = 0; i < 100 && saved().includes('working'); i++) await sleep(50)
  assert.deepEqual(saved(), ['closed', 'closed', 'closed'])
  homeIsWhole()
})

test("an Antigravity member's profile goes, and the user's conversations stay", () => {
  const made = agentProfile('antigravity', 'con_a', process.env, { server: { url: 'u', token: 't' } }).HOME!
  assert.ok(made.startsWith(root))
  for (const l of ['history', 'config/skills', 'antigravity-cli/conversations', 'antigravity-cli/cache/models']) assert.ok(isLink(path.join(made, '.gemini', l)), l)
  removeAgentProfile('antigravity', 'con_a')
  assert.equal(there(made), false)
  homeIsWhole()
})

test('a deleted skill that is a link, or holds one, leaves alone what it leads to', async () => {
  const [linked, holds] = [path.join(claude, 'skills', 'linked'), path.join(claude, 'skills', 'holds')]
  put(holds, 'SKILL.md')
  linkPath(notes, linked)
  linkPath(notes, path.join(holds, 'notes'))
  // with a separator at the end, a link's path means the folder behind it
  for (const dir of [linked + path.sep, holds]) {
    await ipcMain.invoke('skills:delete', dir)
    assert.equal(there(path.resolve(dir)), false)
    homeIsWhole()
  }
})

test('a deleted profile that holds a link leaves alone what it leads to', async () => {
  const { id, dir } = await ipcMain.invoke('profiles:create', 'claude', 'Work')
  linkPath(notes, path.join(dir, 'skills'))
  await ipcMain.invoke('profiles:delete', id)
  assert.equal(there(dir), false)
  homeIsWhole()
})

test("a worktree's link to node_modules is taken out, and the packages stay", () => {
  const wt = path.join(tmp, 'wt')
  fs.mkdirSync(wt)
  linkPath(notes, path.join(wt, 'node_modules'))
  assert.equal(unlinkHeavyDirs(wt), true)
  assert.deepEqual(fs.readdirSync(wt), [])
  homeIsWhole()
})

test('removeTree: a link itself is taken out, nothing there is no error, a read-only file goes', () => {
  const link = path.join(tmp, 'link')
  for (const at of [link, link + path.sep]) {
    linkPath(notes, link)
    removeTree(at)
    assert.equal(there(link), false)
    homeIsWhole()
  }
  removeTree(link)
  const dir = path.join(tmp, 'Plain')
  fs.chmodSync(put(dir, 'a', 'b', 'locked'), 0o444)
  linkPath(notes, path.join(dir, 'a', 'b', 'link'))
  // Windows finds a folder by its name in any case
  removeTree(WIN ? dir.toLowerCase() : dir)
  assert.equal(there(dir), false)
  homeIsWhole()
})

test('removeTree: a link by volume id, as a mounted volume is one, is not entered', { skip: !WIN && 'Windows only' }, () => {
  const { root: drive } = path.parse(notes)
  const volume = execFileSync(systemProgram('mountvol.exe'), [drive, '/L'], { encoding: 'utf8', windowsHide: true }).trim()
  const link = path.join(tmp, 'Mounted')
  fs.symlinkSync(volume + path.relative(drive, notes), link, 'junction')
  assert.ok(fs.lstatSync(link).isDirectory(), 'lstat does not tell it from a folder')
  for (const at of [link, link.toLowerCase()]) {
    assert.throws(() => removeTree(at), { code: 'EPERM' })
    homeIsWhole()
  }
  // takes out the link alone; removeTree(tmp) at the end could not
  fs.rmdirSync(link)
  homeIsWhole()
})

/** A program whose current folder this is: Windows deletes neither the folder nor what is above it. It leaves when `flag` is gone. */
async function hold(t: TestContext, dir: string, flag: string) {
  const leave = `setInterval(() => fs.existsSync(${JSON.stringify(flag)}) || process.exit(), 10); setTimeout(process.exit, 30000); console.log('in')`
  const child = spawn(process.execPath, ['-e', leave], { cwd: dir, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true })
  t.after(() => child.kill())
  await once(child.stdout, 'data')
  return child
}

test('removeTree: what is held for a moment goes too; what stays held is an error, and the rest goes', { skip: !WIN && 'only Windows holds a folder in use' }, async (t) => {
  const dir = path.join(tmp, 'busy')
  const held = path.join(dir, 'held')
  put(held, 'file')
  // removed on the first try, which is what lets the program go
  await hold(t, held, put(dir, 'first'))
  removeTree(dir)
  assert.equal(there(dir), false)

  put(held, 'file')
  put(dir, 'z', 'last')
  const child = await hold(t, held, put(tmp, 'stay'))
  assert.throws(() => removeTree(dir), { code: 'EBUSY', path: held })
  assert.deepEqual(fs.readdirSync(dir, { recursive: true }), ['held'])
  child.kill()
  await once(child, 'exit')
  removeTree(dir)
  assert.equal(there(dir), false)
})

/** What a source deletes with Node's own functions in any other way than one file: rm(file), or that with { force: true }. */
function deletes(source: string): string[] {
  const code = source.replace(/^\s*(\/\/|\/?\*).*$/gm, '')
  return [...code.matchAll(/\b(rm|rmdir)(Sync)?\s*\(/g)].flatMap((m) => {
    // the arguments, up to the bracket that closes the call; a comma inside brackets separates none of them
    let depth = 0
    const args = ['']
    for (const c of code.slice(m.index + m[0].length)) {
      if (')]}'.includes(c) && depth-- === 0) break
      if ('([{'.includes(c)) depth++
      if (c === ',' && depth === 0) args.push('')
      else args[args.length - 1] += c
    }
    const [, options, ...more] = args.map((a) => a.trim()).filter(Boolean)
    return !more.length && (options === undefined || options === '{ force: true }') ? [] : [`${m[0]}${args.join(',')})`]
  })
}

test('nothing in the app deletes a folder with what is in it but removeTree', () => {
  const src = path.join(import.meta.dirname, '../../src')
  const sources = files(src).filter((f) => /\.tsx?$/.test(f))
  assert.ok(sources.includes(path.join(src, 'main', 'platform.ts')))
  assert.deepEqual(sources.flatMap((f) => deletes(fs.readFileSync(f, 'utf8')).map((call) => `${path.relative(src, f)}: ${call}`)), [], 'use removeTree (src/main/platform.ts)')

  for (const call of ['fs.rmSync(p, { recursive: true, force: true })', 'await rm(path.join(a, b), {\n  recursive: true\n})', 'fs.promises.rm(p, opts)', 'fs.rmdirSync(p, { recursive })', 'fs.rm(p, { force: true }, done)'])
    assert.equal(deletes(call).length, 1, call)
  for (const call of ['fs.rmSync(path.join(a, b), { force: true })', 'fs.rmSync(p)', 'fs.rmdirSync(dir)', '// fs.rmSync(p, { recursive: true })', 'confirm(a, b)']) assert.deepEqual(deletes(call), [], call)
})

if (!process.versions.electron) {
  const electron = path.join(import.meta.dirname, '../../node_modules/electron/dist', WIN ? 'electron.exe' : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron')
  const run = (...args: string[]) => {
    const { NODE_TEST_CONTEXT: _, ...env } = process.env
    return spawnSync(electron, args, { env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 120_000, windowsHide: true })
  }
  // not downloaded, or a Linux without the libraries it needs. On Windows, where it matters, CI never skips this
  const skip = !(WIN && process.env.CI) && run('-e', '0').status !== 0 && 'Electron does not start here'
  test("all of this in Electron's runtime", { skip }, () => {
    const r = run('--import', new URL('../support/register.mjs', import.meta.url).href, '--test-reporter=tap', fileURLToPath(import.meta.url))
    assert.equal(r.status, 0, `${r.error ?? ''}\n${r.stdout}\n${r.stderr}`)
    assert.match(r.stdout, /^# pass [1-9]/m)
  })
}
