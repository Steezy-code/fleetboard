// A file in Git LFS is not in the commit that git pushes: git-lfs uploads it from a pre-push hook, and on the app's own
// push no hook runs. So the app uploads it first, and pushes nothing where that fails.
import { after, test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import childProcess, { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { emptyFleet } from '../../src/shared/fleet'
import { ipcMain } from '../support/electron-stub'

process.env.SHELL = '/bin/false'
const ALL = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'fb-lfs-'))
// before the clean-up, as no hook runs after one that has failed: a connection holds this process for ten minutes
let server: http.Server | undefined
after(() => server?.closeAllConnections())
after(() => fs.rmSync(ALL, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }))
// not the user's own: the team's timers look in ~/.claude.json for the folders that are trusted
process.env.HOME = process.env.USERPROFILE = path.join(ALL, 'home')
process.env.FLEETBOARD_HOME = path.join(ALL, 'home', 'fb')
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.GIT_CONFIG_GLOBAL = path.join(ALL, 'gitconfig')
fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n\tname = t\n\temail = t@t.invalid\n[init]\n\tdefaultBranch = main\n\ttemplateDir =\n[uploadpack]\n\tallowFilter = true\n[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\trequired = true\n')
// something for the app to find where gh is not installed; it is never started
const bin = path.join(ALL, 'bin')
fs.mkdirSync(bin)
fs.writeFileSync(path.join(bin, process.platform === 'win32' ? 'gh.exe' : 'gh'), '', { mode: 0o755 })
process.env.PATH = bin + path.delimiter + process.env.PATH

const { endUpload, gitEnv, run, uploadLfs } = await import('../../src/main/run')
const { createSolo, register } = await import('../../src/main/solo')
const fleet = await import('../../src/main/fleet')
const g = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
const skip = (() => {
  try {
    execFileSync('git-lfs', ['version'], { stdio: 'pipe' })
    return false
  } catch {
    return 'git-lfs is not installed'
  }
})()


/** what the user is told meanwhile, and what the app starts, in the order it comes */
let calls: { what: string; cwd?: string; args?: string[]; env?: Record<string, string> }[] = []
const whats = (which = /./) => calls.map((c) => c.what).filter((w) => which.test(w))
const steps = /look|push|^gh|:/
const UPLOADING = "info: Uploading this branch's Git LFS files before the push. That can take a while."
const say = (message: string) => void calls.push({ what: message })
const emit = (channel: string, v: any) => channel === 'fleet:trouble' && say(`${v.tone}: ${v.message}`)

type Done = (...a: any[]) => void
type Start = (file: string, args: string[], opts: Record<string, any>, done: Done) => any
/**
 * Notes what the app starts from here on. gh is not started: it would ask GitHub. Nor is git-lfs where `upload` is given:
 * it takes a second each time, and only one test is about what it does. Its look then finds a file, and `upload` runs.
 */
function started(t: TestContext, upload?: (done: Done, real: Start, opts: Record<string, any>) => any) {
  const real = childProcess.execFile as unknown as Start
  calls = []
  childProcess.execFile = ((file: string, args: string[], opts: Record<string, any>, done: Done) => {
    const name = path.basename(file).replace(/\.\w+$/, '')
    // git's own options say nothing here
    let at = 0
    while (args[at] === '-c') at += 2
    const look = args.includes('--dry-run')
    calls.push({ what: `${name} ${look ? 'look' : args[at]}`, cwd: opts.cwd, args, env: opts.env })
    if (name === 'gh') return setImmediate(done, null, 'https://example.invalid/pull/1\n', '')
    if (name !== 'git-lfs' || !upload) return real(file, args, opts, done)
    return look ? setImmediate(done, null, 'push 0 => art/deep/f.bin\n', '') : upload(done, real, opts)
  }) as never
  syncBuiltinESMExports()
  t.after(() => {
    childProcess.execFile = real as never
    syncBuiltinESMExports()
  })
}
const uploaded = (done: Done) => setImmediate(done, null, '', '')
const turn = () => new Promise((r) => setImmediate(r))
/** Waits for `what`, and says which it was when it does not come. */
const until = async (what: () => unknown, name: string) => {
  for (const end = performance.now() + 30_000; !what(); await turn()) assert.ok(performance.now() < end, `waited 30 seconds for ${name}`)
}
const UPLOAD = 'the upload to start'
/** An upload that runs until it is ended, in the folder it was started in. `pid()` is there once it runs. */
function hanging(t: TestContext) {
  const mark = path.join(fs.mkdtempSync(path.join(ALL, 'm-')), 'pid')
  // as Git for Windows has it: a small program that starts the real one and waits for it. Detached, or node would end it too
  const hang = `require('fs').writeFileSync(${JSON.stringify(mark)}, String(process.pid)); setTimeout(() => {}, 30000)`
  const wrapper = `process.stdout.write('Uploading LFS objects:   0% (0/1)'); require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(hang)}], { stdio: 'inherit', detached: true, windowsHide: true })`
  started(t, (done, real, opts) => real(process.execPath, ['-e', process.platform === 'win32' ? wrapper : hang], opts, done))
  return () => (fs.existsSync(mark) ? Number(fs.readFileSync(mark, 'utf8')) : 0)
}
/** An upload that is over when the test says so. */
function waiting(t: TestContext) {
  let over: Done | undefined
  started(t, (done) => ((over = done), { exitCode: null }))
  // a test that failed before that leaves none open: it would hold this process
  t.after(() => over?.(null, '', ''))
  return () => over
}

/**
 * A repository with a remote, made once: tests that only read it share it, and the others take a copy, which costs no git.
 * Its branch has an attribute that is not LFS. The commit `lfs` puts *.bin into LFS in a folder with attributes of its own,
 * and `file` has one there.
 */
const made = path.join(ALL, 'made')
const inside = path.join(made, 'inside')
const url = (d: string) => `${d}.git`.replaceAll('\\', '/')
function commit(d: string, name: string, text: string) {
  fs.mkdirSync(path.dirname(path.join(d, name)), { recursive: true })
  fs.writeFileSync(path.join(d, name), text)
  g(d, 'add', '.')
  g(d, 'commit', '-qm', name)
  return g(d, 'rev-parse', 'HEAD')
}
g(ALL, 'init', '-q', '--bare', `${made}.git`)
g(ALL, 'init', '-q', made)
g(made, 'remote', 'add', 'origin', url(made))
const base = commit(made, '.gitattributes', '*.bin -text\n')
g(made, 'push', '-q', 'origin', 'main')
const lfs = commit(made, 'art/.gitattributes', '*.bin filter=lfs -text\n')
const file = skip ? '' : commit(made, 'art/deep/f.bin', 'big')
g(made, 'reset', '-q', '--hard', base)
fs.mkdirSync(inside)
function repo() {
  const d = fs.mkdtempSync(path.join(ALL, 'd-'))
  const remote = `${d}.git`
  fs.cpSync(made, d, { recursive: true })
  fs.cpSync(`${made}.git`, remote, { recursive: true })
  const config = path.join(d, '.git', 'config')
  fs.writeFileSync(config, fs.readFileSync(config, 'utf8').replace(url(made), url(d)))
  return { d, remote }
}

/** The two ways the app pushes: a console's own worktree, and a team's branch. `push` says what went wrong, or ''. */
async function solo(id: string, head = lfs) {
  const r = repo()
  declareProject(r.d)
  const w = await createSolo(r.d, id, 'Maya')
  g(w.cwd, 'reset', '-q', '--hard', head)
  const push = () => ipcMain.invoke('solo:pr', r.d, id, w.cwd, w.branch, head, 'main', g(r.d, 'rev-parse', 'HEAD'), 'title', 'body').then(() => '', (e: Error) => e.message)
  return { ...r, head, cwd: w.cwd, branch: w.branch, push }
}
async function team(id: string) {
  const r = repo()
  const branch = `fleet/${id}`
  const cwd = await fleet.createWorktree(r.d, r.d, id, `${id}-lead`, branch)
  g(cwd, 'reset', '-q', '--hard', lfs)
  const s = emptyFleet(id, r.d)
  s.members = { [id]: { id, name: 'Lead', role: 'lead', agentId: 'claude', projectId: id, cwd, branch, base, status: 'working', createdAt: 0 } }
  s.ready = { leadId: id, branch, head: lfs, files: [], commits: 1, summary: 'work', at: 0 }
  fs.mkdirSync(path.dirname(fleet.stateFileFor(id)), { recursive: true })
  fs.writeFileSync(fleet.stateFileFor(id), JSON.stringify(s))
  const push = async (): Promise<string> => (await ipcMain.invoke('fleet:openPr', id, lfs, 'main')).error ?? ''
  return { ...r, id, head: lfs, cwd, branch, push }
}
const { declareProject } = await import('../../src/main/roots')
register({ ipc: ipcMain, ptys: { folders: () => [] }, emit } as any)
// before register(), which reads them
const teams = skip ? [] : await Promise.all(['one', 'twice', 'again', 'discard', 'merge'].map(team))
const teamOf = (id: string) => teams.find((x) => x.id === id)!
// the team server register() starts must not hold this process open
const createServer = http.createServer
http.createServer = ((...a: Parameters<typeof createServer>) => (server = createServer(...a).unref())) as never
syncBuiltinESMExports()
await fleet.register({ ipc: ipcMain, emit, settings: () => ({ names: [] }), ptys: { onExit: () => {}, onSpawn: () => {}, stop: async () => {}, status: () => null, isStarting: () => false, readyForInput: () => false, lastOutput: () => null, screen: () => null } } as any)
after(fleet.stopFleetTicks)

// the one walk with the real git-lfs
test('a console: where its LFS files cannot be uploaded nothing is pushed, and else they are there before the branch is', { skip }, async (t) => {
  const at = await solo('proj', file)
  // else git-lfs only says that one is missing, and calls the upload done
  g(at.d, 'config', 'lfs.allowincompletepush', 'true')
  started(t)
  const objects = path.join(at.d, '.git', 'lfs', 'objects')
  fs.renameSync(objects, `${objects}-away`)
  assert.match(await at.push(), /^Nothing was pushed, because .*Git LFS.*: Git LFS upload failed: \(missing\) art\/deep\/f\.bin \(\w+\)$/)
  assert.equal(g(at.remote, 'branch', '--list', at.branch), '')
  assert.deepEqual(whats(steps), ['git-lfs look', UPLOADING, 'git-lfs push'])

  fs.rmSync(objects, { recursive: true, force: true })
  fs.renameSync(`${objects}-away`, objects)
  calls = []
  assert.equal(await at.push(), '')
  assert.deepEqual(whats(steps), ['git-lfs look', UPLOADING, 'git-lfs push', 'git push', 'gh pr'])
  const copy = path.join(ALL, 'copy')
  g(ALL, 'clone', '-q', '-b', at.branch, at.remote, copy)
  assert.equal(fs.readFileSync(path.join(copy, 'art', 'deep', 'f.bin'), 'utf8'), 'big')

  // once they are all there, there is no upload and no word of one
  calls = []
  assert.equal(await at.push(), '')
  assert.deepEqual(whats(steps), ['git-lfs look', 'git push', 'gh pr'])
})

test('a team: where the LFS files of its card cannot be uploaded nothing is pushed, and else that comes first', { skip }, async (t) => {
  const at = teamOf('one')
  let full = true
  started(t, (done) => (full ? setImmediate(done, Object.assign(new Error('failed'), { code: 2 }), '', 'no space left\n') : uploaded(done)))
  assert.equal(await at.push(), 'Nothing was pushed, because the files in Git LFS could not be uploaded first. git-lfs says: no space left')
  assert.equal(g(at.remote, 'branch', '--list', at.branch), '')
  assert.deepEqual(whats(steps), ['git-lfs look', UPLOADING, 'git-lfs push'])

  full = false
  calls = []
  assert.equal(await at.push(), '')
  assert.deepEqual(whats(steps), ['git-lfs look', UPLOADING, 'git-lfs push', 'git push', 'gh pr'])
  for (const c of calls.filter((x) => x.what.startsWith('git-lfs'))) assert.deepEqual([c.cwd, c.args!.slice(-2)], [at.cwd, ['origin', at.head]])
  assert.equal(g(at.remote, 'rev-parse', at.branch), at.head)

  // what the user can do about it is another thing than in a console's Finish
  fs.writeFileSync(path.join(at.cwd, '.lfsconfig'), '[lfs]\n\turl = https://other.invalid/\n')
  assert.match(await at.push(), /is not the one in the commit you looked at\. Undo that change, or have the Lead commit it and finish again\.$/)
})

const MEANWHILE = 'Nothing was pushed: meanwhile this work was merged or discarded, or the team finished again. If its card is still there, look at it and try again.'

for (const [who, says] of [
  ['a team', "The pull request for this team's work is already being opened. Nothing was pushed a second time."],
  ['a console', 'Nothing was pushed a second time: this branch is already being pushed.']
] as const)
  test(`${who}: a second press while the first one uploads pushes nothing`, { skip, timeout: 60_000 }, async (t) => {
    const at = who === 'a team' ? teamOf('twice') : await solo('twice')
    const over = waiting(t)
    const first = at.push()
    await until(over, UPLOAD)
    assert.equal(await at.push(), says)
    over()!(null, '', '')
    assert.equal(await first, '')
    assert.deepEqual(whats(steps), ['git-lfs look', UPLOADING, 'git-lfs push', 'git push', 'gh pr'])
  })

test('a team that finishes again during the upload ends it: that card is not pushed, and the new one need not wait', { skip }, async (t) => {
  const at = teamOf('again')
  const { env, args } = fleet.fleetLaunch({ id: at.id, agentId: 'claude', cwd: ALL, cols: 80, rows: 24 }, { HOME: ALL, USERPROFILE: ALL })! as any
  const token = env?.FB_MCP_TOKEN ?? /Bearer ([^"\\]+)/.exec(fs.readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8'))![1]
  const pid = hanging(t)
  const press = at.push()
  await until(pid, UPLOAD)
  const since = performance.now()
  await fetch(`http://127.0.0.1:${(server!.address() as any).port}/mcp/${at.id}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'fleet_finish', arguments: { summary: 'more work' } } })
  })
  assert.equal(await press, MEANWHILE)
  assert.ok(performance.now() - since < 10_000, 'it was ended, and did not end by itself (hanging)')
  assert.deepEqual(whats(/git push|^gh/), [])
  const { summary, prUrl } = fleet.fleetState(at.id)!.ready!
  assert.deepEqual([summary, prUrl], ['more work', undefined])
})

for (const how of ['discard', 'merge'])
  test(`a ${how} during the upload ends it first, and takes the folder away`, { skip }, async (t) => {
    const at = teamOf(how)
    const pid = hanging(t)
    const press = at.push()
    await until(pid, UPLOAD)
    if (how === 'merge') assert.deepEqual([(await fleet.mergeReady(at.id, at.head)).ok, fs.existsSync(path.join(at.d, 'art'))], [true, true])
    else assert.equal(await ipcMain.invoke('fleet:discard', at.id), true)
    assert.equal(fs.existsSync(at.cwd), false, whats(/^warn/).join())
    assert.throws(() => process.kill(pid(), 0), { code: 'ESRCH' })
    assert.equal(await press, MEANWHILE)
    assert.deepEqual([whats(/git push|^gh|^warn/), g(at.remote, 'branch', '--list', at.branch)], [[], ''])
    assert.equal(fleet.fleetState(at.id)!.ready, null)
  })

test('nor does the upload of a console keep its worktree', { skip }, async (t) => {
  const at = await solo('removed')
  g(at.d, 'merge', '-q', at.head)
  const pid = hanging(t)
  const press = at.push()
  await until(pid, UPLOAD)
  assert.deepEqual(await ipcMain.invoke('solo:remove', at.d, 'removed', at.cwd), { removed: true, left: '' })
  assert.equal(fs.existsSync(at.cwd), false)
  assert.match(await press, /^Nothing was pushed: the folder of this work is being removed/)
  assert.deepEqual(whats(/git push|^gh/), [])
})

test('an upload that cannot be ended is waited for five seconds, and no more', { skip }, async (t) => {
  const over = waiting(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const upload = uploadLfs(made, lfs, say)
  await until(over, UPLOAD)
  let ended = false
  const end = endUpload(made).then(() => (ended = true))
  t.mock.timers.tick(4999)
  await turn()
  assert.equal(ended, false)
  t.mock.timers.tick(1)
  await end
  over()!(null, '', '')
  await upload
})

test('the git that git-lfs runs has its hooks off as well', { skip }, async (t) => {
  const { d } = repo()
  fs.appendFileSync(path.join(d, '.git', 'config'), '[hook "x"]\n\tcommand = false\n')
  started(t, uploaded)
  assert.equal(await uploadLfs(d, lfs, say), '')
  for (const what of ['git-lfs look', 'git-lfs push']) {
    const { env } = calls.find((c) => c.what === what)!
    const off = Array.from({ length: Number(env!.GIT_CONFIG_COUNT) }, (_, i) => `${env![`GIT_CONFIG_KEY_${i}`]}=${env![`GIT_CONFIG_VALUE_${i}`]}`)
    assert.deepEqual(off.filter((c) => /hook/i.test(c)), [`core.hooksPath=${process.execPath}`, 'hook.x.enabled=false'], what)
  }
})

test('git-lfs reads its settings in the folder that was looked at, whatever core.worktree says', { skip }, async (t) => {
  const { d } = repo()
  const beside = fs.mkdtempSync(path.join(ALL, 'beside-'))
  fs.writeFileSync(path.join(beside, '.lfsconfig'), '[lfs]\n\turl = https://other.invalid/\n')
  g(d, 'config', 'core.worktree', beside)
  started(t, uploaded)
  assert.equal(await uploadLfs(d, lfs, say), '')
  for (const what of ['git-lfs look', 'git-lfs push']) assert.equal(calls.find((c) => c.what === what)!.env!.GIT_WORK_TREE, d, what)
})

test('a repository without LFS costs only the look, and one that git cannot look into is not pushed', { skip }, async (t) => {
  started(t, uploaded)
  for (const cwd of [made, inside]) {
    calls = []
    assert.equal(await uploadLfs(cwd, base, say), '')
    assert.deepEqual(whats(), ['git ls-tree', 'git rev-list', 'git config', 'git cat-file'])
  }
  calls = []
  assert.match(await uploadLfs(made, 'f'.repeat(40), say), /^Nothing was pushed: .* could not be checked \(fatal: .+\)\.$/)
  assert.deepEqual(whats(), ['git ls-tree'])
  // and what stopped git is said, and not what it warned of before that
  const real = childProcess.execFile as unknown as Start
  for (const fails of ['ls-tree', 'rev-list', 'cat-file']) {
    childProcess.execFile = ((file: string, args: string[], opts: Record<string, any>, done: Done) =>
      args.includes(fails) ? setImmediate(done, Object.assign(new Error('failed'), { code: 128 }), '', 'warning: a remark\nfatal: the reason\n') : real(file, args, opts, done)) as never
    syncBuiltinESMExports()
    assert.match(await uploadLfs(made, lfs, say), /^Nothing was pushed: .* could not be checked \(fatal: the reason\)\.$/, fails)
  }
})

test('attributes in another folder than the one git runs in count too', { skip }, async (t) => {
  started(t, uploaded)
  assert.equal(await uploadLfs(inside, lfs, say), '')
  assert.equal(calls.at(-1)!.what, 'git-lfs push')
})

test('git-lfs is started only where it goes by the settings that the commit has', { skip }, async (t) => {
  const from = repo().d
  g(from, 'reset', '-q', '--hard', lfs)
  const own = commit(from, '.lfsconfig', '[lfs]\n\tfetchexclude = x\n')
  const names = commit(from, '.lfsconfig', '[include]\n\tpath = more\n')
  const behind = commit(from, '.lfsconfig', '# not a comment for long\n[lfs] [include]\n\tpath = more\n')
  const comment = commit(from, '.lfsconfig', '[lfs]\n\tfetchexclude = x\n\t# as with [include]\n;[include]\n')
  const other = '[lfs]\n\turl = https://other.invalid/\n'
  const theirs = /^Nothing was pushed: \.lfsconfig, .*, is not the one in the commit you looked at\./
  const write = (d: string, text = other) => fs.writeFileSync(path.join(d, '.lfsconfig'), text)
  const drop = (d: string) => fs.rmSync(path.join(d, '.lfsconfig'))
  const later = (d: string) => commit(d, '.lfsconfig', other)
  started(t, uploaded)
  // each in a copy of its own, and then all at once
  const cases = ([
    ['not committed', lfs, write, theirs],
    ['committed later', lfs, later, theirs],
    // git-lfs takes it from the index, and then from HEAD, where the folder has none
    ['only in the index', lfs, (d) => (write(d), g(d, 'add', '.'), drop(d)), theirs],
    ['only in a later commit', lfs, (d) => (later(d), g(d, 'rm', '-q', '.lfsconfig')), theirs],
    ['an edit that git was told not to see', own, (d) => (g(d, 'update-index', '--skip-worktree', '.lfsconfig'), write(d)), theirs],
    ['another one', own, (d) => (g(d, 'update-index', '--assume-unchanged', '.lfsconfig'), write(d)), theirs],
    ['in a file that it names', names, (d) => fs.writeFileSync(path.join(d, 'more'), other), /^Nothing was pushed: \.lfsconfig, .*, takes settings from another file\. /],
    ['in one that is named in the same line', behind, (d) => fs.writeFileSync(path.join(d, 'more'), other), /takes settings from another file\. /],
    ['only named in a comment', comment, () => {}, /^$/],
    ['its own, with other line endings', own, (d) => write(d, '[lfs]\r\n\tfetchexclude = x\r\n'), /^$/],
    ['its own, not in the folder', own, drop, /^$/]
  ] as [string, string, (d: string) => void, RegExp][]).map(([what, head, change, says]) => {
    const d = path.join(ALL, what)
    fs.cpSync(from, d, { recursive: true })
    g(d, 'reset', '-q', '--hard', head)
    change(d)
    return { what, d, head, says }
  })
  const answers = await Promise.all(cases.map((c) => uploadLfs(c.d, c.head, say)))
  cases.forEach(({ what, d, says }, i) => {
    assert.match(answers[i]!, says, what)
    assert.equal(calls.some((c) => c.cwd === d && c.what.startsWith('git-lfs')), answers[i] === '', what)
  })
})

test('nor where git cannot say what settings the commit has', { skip }, async (t) => {
  started(t, uploaded)
  const real = childProcess.execFile as unknown as Start
  for (const silent of ['cat-file', 'rev-parse']) {
    calls = []
    childProcess.execFile = ((file: string, args: string[], opts: Record<string, any>, done: Done) =>
      args.includes(silent) ? setImmediate(done, Object.assign(new Error('late'), { killed: true }), '', '') : real(file, args, opts, done)) as never
    syncBuiltinESMExports()
    assert.match(await uploadLfs(made, lfs, say), /^Nothing was pushed: .* could not be checked \(git timed out\)\.$/, silent)
    assert.deepEqual(whats(/lfs|info/), [], silent)
  }
})

test('a program that is ended after some output still gives a reason, before what it said itself', async () => {
  const says = async (js: string, limits: object) => (await run(process.execPath, ['-e', js], { cwd: ALL, env: process.env as Record<string, string>, ...limits })).stderr
  const node = path.basename(process.execPath)
  assert.equal(await says("console.log('x'.repeat(5000))", { maxBuffer: 1000 }), `${node} gave more output than is read here`)
  assert.equal(await says("console.log('x'); setTimeout(() => {}, 60000)", { timeout: 3000 }), `${node} timed out`)
  assert.equal(await says("console.log('x'); console.error('warning: old'); setTimeout(() => {}, 60000)", { timeout: 3000 }), `${node} timed out\nwarning: old\n`)
  // one that ends by itself with something on stdout has said why there
  assert.equal(await says("console.log('CONFLICT'); process.exitCode = 1", {}), '')
})

// with a git before 2.45, which does not know GIT_NO_LAZY_FETCH, and one from 2.55 on, whose grep in a commit fetches what is
// not here before it looks, and ends where it may not
test('the look for LFS files fetches nothing, with any git, and reads those that are here', { skip }, async (t) => {
  const { d: from, remote } = repo()
  g(from, 'push', '-q', 'origin', `${lfs}:refs/heads/work`)
  const d = path.join(ALL, 'partial')
  g(ALL, 'clone', '-q', '--no-checkout', '--filter=blob:none', '-b', 'work', `file://${remote.replaceAll('\\', '/')}`, d)
  const lacks = () => g(d, 'rev-list', '--objects', '--missing=print', '--no-object-names', 'HEAD').match(/^\?/gm)?.length
  started(t, uploaded)
  const real = childProcess.execFile as unknown as Start
  childProcess.execFile = ((file: string, args: string[], opts: Record<string, any>, done: Done) => {
    if (args.includes('grep')) return setImmediate(done, Object.assign(new Error('failed'), { code: 128 }), '', 'warning: lazy fetching disabled; some objects may not be available\nfatal: could not fetch it from promisor remote\n')
    return real(file, args, { ...opts, env: { ...opts.env, GIT_NO_LAZY_FETCH: '0' } }, done)
  }) as never
  syncBuiltinESMExports()
  assert.equal(lacks(), 2)
  assert.equal(await uploadLfs(d, lfs, say), '')
  assert.deepEqual([lacks(), whats(/lfs/)], [2, []])
  // git fetches this one as it is asked for
  g(d, 'cat-file', 'blob', `${lfs}:art/.gitattributes`)
  assert.equal(await uploadLfs(d, lfs, say), '')
  assert.deepEqual([lacks(), whats(/git-lfs/)], [1, ['git-lfs look', 'git-lfs push']])
})

test('attributes count whatever their folder is called, and where another file has the same text', { skip }, async (t) => {
  const { d } = repo()
  const make = (args: string[], input: string) => execFileSync('git', args, { cwd: d, encoding: 'utf8', input }).trim()
  const blob = g(d, 'rev-parse', `${lfs}:art/.gitattributes`)
  const folder = make(['mktree', '-z'], `100644 blob ${blob}\t.gitattributes\0`)
  // no such name can be on a disk with Windows
  const top = make(['mktree', '-z'], [`100644 blob ${blob}\ta copy`, `040000 tree ${folder}\tz\n"ü" .`, ''].join('\0'))
  const first = g(d, 'commit-tree', '-m', 'one', top)
  started(t, uploaded)
  // in the second commit no attributes have changed
  for (const commit of [first, g(d, 'commit-tree', '-m', 'two', '-p', first, top)]) {
    calls = []
    assert.equal(await uploadLfs(d, commit, say), '')
    assert.deepEqual(whats(/git-lfs/), ['git-lfs look', 'git-lfs push'])
  }
  // and only a file that git reads as attributes is one
  calls = []
  assert.equal(await uploadLfs(d, g(d, 'commit-tree', '-m', 'none', make(['mktree', '-z'], `100644 blob ${blob}\tx.gitattributes\0`)), say), '')
  assert.deepEqual(whats(), ['git ls-tree'])
})

test('a lock that keeps the push back is named with its file and who has it', { skip }, async (t) => {
  started(t, (done) => setImmediate(done, Object.assign(new Error('failed'), { code: 2 }), 'Unable to push locked files:\n* art/deep/f.bin - Ada\n', 'Cannot update locked files.\n'))
  assert.match(await uploadLfs(made, lfs, say), /git-lfs says: Unable to push locked files: \* art\/deep\/f\.bin - Ada$/)
})

test('where git-lfs is not on the PATH nothing is asked, and the push goes on', async (t) => {
  const env = await gitEnv()
  const own = { ...env }
  started(t, uploaded)
  try {
    env.PATH = bin
    assert.equal(await uploadLfs(made, lfs, say), '')
    assert.deepEqual(calls, [])
  } finally {
    Object.assign(env, own)
  }
})

test('an upload that is not done after an hour is ended with all it started, and nothing is pushed', { skip }, async (t) => {
  let over = false
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const running = hanging(t)
  const upload = uploadLfs(made, lfs, say).finally(() => (over = true))
  const since = performance.now()
  await until(() => over || running(), UPLOAD)
  const pid = running()
  t.mock.timers.tick(60 * 60_000 - 1)
  for (let i = 0; i < 100; i++) await turn()
  assert.deepEqual([over, whats(/^taskkill/)], [false, []])
  process.kill(pid, 0)
  t.mock.timers.tick(1)
  assert.match(await upload, /^Nothing was pushed: after an hour .*Git LFS.* stopped/)
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'the one that uploads has ended too')
  assert.ok(performance.now() - since < 10_000, 'it was ended, and did not end by itself (hanging)')
})
