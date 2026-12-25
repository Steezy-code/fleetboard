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
after(() => fs.rmSync(ALL, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }))
process.env.FLEETBOARD_HOME = path.join(ALL, 'home')
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.GIT_CONFIG_GLOBAL = path.join(ALL, 'gitconfig')
fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n\tname = t\n\temail = t@t.invalid\n[init]\n\tdefaultBranch = main\n[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\trequired = true\n')
// something for the app to find where gh is not installed; it is never started
const bin = path.join(ALL, 'bin')
fs.mkdirSync(bin)
fs.writeFileSync(path.join(bin, process.platform === 'win32' ? 'gh.exe' : 'gh'), '', { mode: 0o755 })
process.env.PATH = bin + path.delimiter + process.env.PATH

const { gitEnv, uploadLfs } = await import('../../src/main/run')
const { createSolo, mergeSolo, register } = await import('../../src/main/solo')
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

const [major, minor] = g(ALL, '--version').match(/\d+/g)!.map(Number) as [number, number]
const old = skip || (major < 2 || (major === 2 && minor < 45) ? 'this git cannot be told not to fetch' : false)

/** what the user is told meanwhile, and what the app starts, in the order it comes */
let calls: { what: string; env?: Record<string, string> }[] = []
const whats = (which = /./) => calls.map((c) => c.what).filter((w) => which.test(w))
const UPLOADING = "info: Uploading this branch's Git LFS files before the push. That can take a while."
const say = (message: string) => void calls.push({ what: message })
const emit = (channel: string, v: any) => channel === 'fleet:trouble' && say(`${v.tone}: ${v.message}`)

type Done = (...a: any[]) => void
type Start = (file: string, args: string[], opts: Record<string, any>, done: Done) => any
/** Notes what the app starts from here on. gh is not started: it would ask GitHub. `instead` is started for the upload. */
function started(t: TestContext, instead?: (real: Start, ...call: Parameters<Start>) => any) {
  const real = childProcess.execFile as unknown as Start
  calls = []
  childProcess.execFile = ((file: string, args: string[], opts: Record<string, any>, done: Done) => {
    const name = path.basename(file).replace(/\.\w+$/, '')
    // git's own options say nothing here
    let at = 0
    while (args[at] === '-c') at += 2
    const look = args.includes('--dry-run')
    calls.push({ what: `${name} ${look ? 'look' : args[at]}`, env: opts.env })
    if (name === 'gh') return setImmediate(done, null, 'https://example.invalid/pull/1\n', '')
    return name === 'git-lfs' && !look && instead ? instead(real, file, args, opts, done) : real(file, args, opts, done)
  }) as never
  syncBuiltinESMExports()
  t.after(() => {
    childProcess.execFile = real as never
    syncBuiltinESMExports()
  })
}
const turn = () => new Promise((r) => setImmediate(r))
const until = async (what: () => unknown) => {
  while (!what()) await turn()
}
/** An upload that runs until it is ended, in the folder it was started in. `pid()` is there once it runs. */
function hanging(t: TestContext) {
  const mark = path.join(fs.mkdtempSync(path.join(ALL, 'm-')), 'pid')
  // as Git for Windows has it: a small program that starts the real one and waits for it. Detached, or node would end it too
  const hang = `require('fs').writeFileSync(${JSON.stringify(mark)}, String(process.pid)); setTimeout(() => {}, 30000)`
  const wrapper = `process.stdout.write('Uploading LFS objects:   0% (0/1)'); require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(hang)}], { stdio: 'inherit', detached: true, windowsHide: true })`
  started(t, (real, _file, _args, opts, done) => real(process.execPath, ['-e', process.platform === 'win32' ? wrapper : hang], opts, done))
  return () => (fs.existsSync(mark) ? Number(fs.readFileSync(mark, 'utf8')) : 0)
}
/** An upload that is over when the test says so. */
function waiting(t: TestContext) {
  let over: Done | undefined
  started(t, (_real, _file, _args, _opts, done) => ((over = done), { exitCode: null }))
  return () => over
}

/** A repository with a remote, and in it a file for `attributes` to put into LFS: in a folder, which has its own attributes. */
function repo(attributes = '*.bin filter=lfs -text\n') {
  const d = fs.mkdtempSync(path.join(ALL, 'd-'))
  const remote = `${d}.git`
  g(ALL, 'init', '-q', '--bare', remote)
  g(d, 'init', '-q')
  g(d, 'remote', 'add', 'origin', remote)
  g(d, 'commit', '-q', '--allow-empty', '-m', 'one')
  g(d, 'push', '-q', 'origin', 'main')
  const work = (cwd: string) => {
    fs.mkdirSync(path.join(cwd, 'art', 'deep'), { recursive: true })
    fs.writeFileSync(path.join(cwd, 'art', '.gitattributes'), attributes)
    fs.writeFileSync(path.join(cwd, 'art', 'deep', 'f.bin'), 'big')
    g(cwd, 'add', '.')
    g(cwd, 'commit', '-qm', 'work')
    return g(cwd, 'rev-parse', 'HEAD')
  }
  return { d, remote, work }
}

/** The two ways the app pushes: a console's own worktree, and a team's branch. `push` says what went wrong, or ''. */
async function solo(id: string) {
  const r = repo()
  declareProject(r.d)
  const w = await createSolo(r.d, id, 'Maya')
  const head = r.work(w.cwd)
  const push = () => ipcMain.invoke('solo:pr', r.d, id, w.cwd, head, 'main', 'title', 'body').then(() => '', (e: Error) => e.message)
  return { ...r, head, cwd: w.cwd, branch: w.branch, push }
}
async function team(id: string) {
  const r = repo()
  const branch = `fleet/${id}`
  const cwd = await fleet.createWorktree(r.d, r.d, id, `${id}-lead`, branch)
  const s = emptyFleet(id, r.d)
  s.members = { [id]: { id, name: 'Lead', role: 'lead', agentId: 'claude', projectId: id, cwd, branch, base: g(r.d, 'rev-parse', 'HEAD'), status: 'working', createdAt: 0 } }
  const head = r.work(cwd)
  s.ready = { leadId: id, branch, head, files: [], commits: 1, summary: 'work', at: 0 }
  fs.mkdirSync(path.dirname(fleet.stateFileFor(id)), { recursive: true })
  fs.writeFileSync(fleet.stateFileFor(id), JSON.stringify(s))
  const push = async (): Promise<string> => (await ipcMain.invoke('fleet:openPr', id)).error ?? ''
  return { ...r, id, head, cwd, branch, push }
}
const { declareProject } = await import('../../src/main/roots')
register({ ipc: ipcMain, ptys: { folders: () => [] }, emit } as any)
const teams = skip ? [] : [await team('one'), await team('twice'), await team('again'), await team('discard'), await team('merge')]
const teamOf = (id: string) => teams.find((x) => x.id === id)!
// the team server register() starts must not hold this process open
const createServer = http.createServer
http.createServer = ((...a: Parameters<typeof createServer>) => createServer(...a).unref()) as never
syncBuiltinESMExports()
await fleet.register({ ipc: ipcMain, emit, settings: () => ({ names: [] }), ptys: { onExit: () => {}, onSpawn: () => {}, stop: async () => {}, status: () => null, isStarting: () => false, readyForInput: () => false, lastOutput: () => null, screen: () => null } } as any)
after(fleet.stopFleetTicks)

for (const who of ['a console', 'a team'])
  test(`${who}: where its LFS files cannot be uploaded nothing is pushed, and else they are there before the branch is`, { skip }, async (t) => {
    const at = who === 'a team' ? teamOf('one') : await solo('proj')
    started(t)
    const steps = /look|push|^gh|:/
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
    const copy = path.join(ALL, `copy of ${who}`)
    g(ALL, 'clone', '-q', '-b', at.branch, at.remote, copy)
    assert.equal(fs.readFileSync(path.join(copy, 'art', 'deep', 'f.bin'), 'utf8'), 'big')

    // once they are all there, there is no upload and no word of one
    calls = []
    assert.equal(await at.push(), '')
    assert.deepEqual(whats(steps), ['git-lfs look', 'git push', 'gh pr'])
  })

const MEANWHILE = 'Nothing was pushed: meanwhile this work was merged or discarded, or the team finished again. If its card is still there, look at it and try again.'

for (const [who, says] of [
  ['a team', "The pull request for this team's work is already being opened. Nothing was pushed a second time."],
  ['a console', 'Nothing was pushed a second time: the Git LFS files of this branch are already being uploaded.']
] as const)
  test(`${who}: a second press while the first one uploads pushes nothing`, { skip }, async (t) => {
    const at = who === 'a team' ? teamOf('twice') : await solo('twice')
    const over = waiting(t)
    const first = at.push()
    await until(over)
    assert.equal(await at.push(), says)
    over()!(null, '', '')
    assert.equal(await first, '')
    assert.deepEqual(whats(/push|^gh/), [UPLOADING, 'git-lfs push', 'git push', 'gh pr'])
  })

test('a card that was replaced during the upload is not the one that is pushed', { skip }, async (t) => {
  const at = teamOf('again')
  const over = waiting(t)
  const press = at.push()
  await until(over)
  const s = fleet.fleetState(at.id)!
  s.ready = { ...s.ready!, summary: 'more work' }
  over()!(null, '', '')
  assert.equal(await press, MEANWHILE)
  assert.deepEqual(whats(/push|^gh/), [UPLOADING, 'git-lfs push'])
  assert.equal(s.ready.prUrl, undefined)
})

for (const how of ['discard', 'merge'])
  test(`a ${how} during the upload ends it first, and takes the folder away`, { skip }, async (t) => {
    const at = teamOf(how)
    const pid = hanging(t)
    const press = at.push()
    await until(pid)
    if (how === 'merge') assert.deepEqual([(await fleet.mergeReady(at.id, at.head)).ok, fs.existsSync(path.join(at.d, 'art'))], [true, true])
    else assert.equal(await ipcMain.invoke('fleet:discard', at.id), true)
    assert.equal(fs.existsSync(at.cwd), false, whats(/^warn/).join())
    assert.throws(() => process.kill(pid(), 0), { code: 'ESRCH' })
    assert.equal(await press, how === 'merge' ? MEANWHILE : 'Nothing was pushed: the folder of this work is being removed, so the upload of its Git LFS files was stopped.')
    assert.deepEqual([whats(/git push|^gh|^warn/), g(at.remote, 'branch', '--list', at.branch)], [[], ''])
    assert.equal(fleet.fleetState(at.id)!.ready, null)
  })

test('nor does the upload of a console keep its worktree', { skip }, async (t) => {
  const at = await solo('removed')
  await mergeSolo(at.d, 'removed', at.cwd, at.head, 'main')
  const pid = hanging(t)
  const press = at.push()
  await until(pid)
  assert.deepEqual(await ipcMain.invoke('solo:remove', at.d, 'removed', at.cwd), { removed: true, left: '' })
  assert.equal(fs.existsSync(at.cwd), false)
  assert.match(await press, /^Nothing was pushed: the folder of this work is being removed/)
  assert.deepEqual(whats(/git push|^gh/), [])
})

test('the git that git-lfs runs has its hooks off as well', { skip }, async (t) => {
  const { d, work } = repo()
  const head = work(d)
  g(d, 'config', 'hook.x.command', 'false')
  started(t)
  assert.equal(await uploadLfs(d, head, say), '')
  const { env } = calls.at(-1)!
  const off = Array.from({ length: Number(env!.GIT_CONFIG_COUNT) }, (_, i) => `${env![`GIT_CONFIG_KEY_${i}`]}=${env![`GIT_CONFIG_VALUE_${i}`]}`)
  assert.deepEqual(off.filter((c) => /hook/i.test(c)), [`core.hooksPath=${process.execPath}`, 'hook.x.enabled=false'])
})

test('a repository without LFS costs only the look, and one that git cannot look into is not pushed', { skip }, async (t) => {
  const { d, work } = repo('*.bin -text\n')
  const head = work(d)
  started(t)
  // the same from a folder inside it
  for (const cwd of [d, path.join(d, 'art', 'deep')]) {
    calls = []
    assert.equal(await uploadLfs(cwd, head, say), '')
    assert.deepEqual(whats(), ['git config', 'git grep'])
  }
  calls = []
  assert.match(await uploadLfs(d, 'f'.repeat(40), say), /^Nothing was pushed: .* could not be checked \(fatal: .+\)\.$/)
  assert.deepEqual(whats(), ['git config', 'git grep'])
})

test('attributes in another folder than the one git runs in count too', { skip }, async (t) => {
  const { d, work } = repo()
  const head = work(d)
  fs.mkdirSync(path.join(d, 'other'))
  started(t)
  assert.equal(await uploadLfs(path.join(d, 'other'), head, say), '')
  assert.equal(calls.at(-1)!.what, 'git-lfs push')
})

test('nothing is uploaded with settings that the commit does not have', { skip }, async (t) => {
  const other = '[lfs]\n\turl = https://other.invalid/\n'
  const theirs = /^Nothing was pushed: \.lfsconfig, .*, is not the one in the commit you looked at\./
  const write = (d: string, text = other) => fs.writeFileSync(path.join(d, '.lfsconfig'), text)
  const drop = (d: string) => fs.rmSync(path.join(d, '.lfsconfig'))
  const commit = (d: string) => void g(d, 'commit', '-qam', 'later')
  started(t)
  const made = new Map(['', '[lfs]\n\tfetchexclude = x\n', '[include]\n\tpath = more\n'].map((own) => {
    const { d, work } = repo()
    if (own) write(d, own)
    return [own, { d, head: work(d) }]
  }))
  // what the commit has, and what is done after it
  for (const [what, own, change, says] of [
    ['not committed', '', write, theirs],
    ['committed later', '', (d) => (write(d), g(d, 'add', '.'), commit(d)), theirs],
    // git-lfs takes it from the index, and then from HEAD, where the folder has none
    ['only in the index', '', (d) => (write(d), g(d, 'add', '.'), drop(d)), theirs],
    ['only in a later commit', '', (d) => (write(d), g(d, 'add', '.'), commit(d), g(d, 'rm', '-q', '.lfsconfig')), theirs],
    ['an edit that git was told not to see', '[lfs]\n\tfetchexclude = x\n', (d) => (g(d, 'update-index', '--skip-worktree', '.lfsconfig'), write(d)), theirs],
    ['another one', '[lfs]\n\tfetchexclude = x\n', (d) => (g(d, 'update-index', '--assume-unchanged', '.lfsconfig'), write(d)), theirs],
    ['in a file that it names', '[include]\n\tpath = more\n', (d) => fs.writeFileSync(path.join(d, 'more'), other), /^Nothing was pushed: \.lfsconfig, .*, takes settings from another file\. /]
  ] as [string, string, (d: string) => void, RegExp][]) {
    const d = path.join(ALL, what)
    const { d: from, head } = made.get(own)!
    fs.cpSync(from, d, { recursive: true })
    change(d)
    calls = []
    assert.match(await uploadLfs(d, head, say), says, what)
    assert.deepEqual(whats(/lfs|info/), [], what)
  }
})

test('nor where git cannot say what settings the commit has', { skip }, async (t) => {
  const { d, work } = repo()
  const head = work(d)
  started(t)
  const real = childProcess.execFile as unknown as Start
  for (const silent of ['cat-file', 'rev-parse']) {
    calls = []
    childProcess.execFile = ((file: string, args: string[], opts: Record<string, any>, done: Done) =>
      args.includes(silent) ? setImmediate(done, Object.assign(new Error('late'), { killed: true }), '', '') : real(file, args, opts, done)) as never
    syncBuiltinESMExports()
    assert.match(await uploadLfs(d, head, say), /^Nothing was pushed: .* could not be checked \(git timed out\)\.$/, silent)
    assert.deepEqual(whats(/lfs|info/), [], silent)
  }
})

test('its own settings are no reason to refuse, with other line endings or not in the folder', { skip }, async (t) => {
  const { d, work } = repo()
  const file = path.join(d, '.lfsconfig')
  fs.writeFileSync(file, '[lfs]\n\tfetchexclude = x\n')
  const head = work(d)
  started(t)
  fs.writeFileSync(file, '[lfs]\r\n\tfetchexclude = x\r\n')
  assert.equal(await uploadLfs(d, head, say), '')
  fs.rmSync(file)
  assert.equal(await uploadLfs(d, head, say), '')
})

test('the look for LFS files fetches nothing', { skip: old }, async () => {
  const { d, remote, work } = repo('*.bin -text\n')
  work(d)
  g(d, 'push', '-q', 'origin', 'main')
  g(remote, 'config', 'uploadpack.allowFilter', 'true')
  const clone = path.join(ALL, 'partial')
  g(ALL, 'clone', '-q', '--no-checkout', '--filter=blob:none', `file://${remote}`, clone)
  fs.renameSync(remote, `${remote}-away`)
  assert.equal(await uploadLfs(clone, 'HEAD', say), '')
})

test('a lock that keeps the push back is named with its file and who has it', { skip }, async (t) => {
  const { d, work } = repo()
  const head = work(d)
  started(t, (_real, _file, _args, _opts, done) => setImmediate(done, Object.assign(new Error('failed'), { code: 2 }), 'Unable to push locked files:\n* art/deep/f.bin - Ada\n', 'Cannot update locked files.\n'))
  assert.match(await uploadLfs(d, head, say), /git-lfs says: Unable to push locked files: \* art\/deep\/f\.bin - Ada$/)
})

test('where git-lfs is not on the PATH nothing is asked, and the push goes on', async (t) => {
  const { d } = repo()
  const env = await gitEnv()
  const own = { ...env }
  started(t)
  try {
    env.PATH = bin
    assert.equal(await uploadLfs(d, 'HEAD', say), '')
    assert.deepEqual(calls, [])
  } finally {
    Object.assign(env, own)
  }
})

test('an upload that is not done after an hour is ended with all it started, and nothing is pushed', { skip }, async (t) => {
  const { d, work } = repo()
  const head = work(d)
  let over = false
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const running = hanging(t)
  const upload = uploadLfs(d, head, say).finally(() => (over = true))
  const since = performance.now()
  await until(() => over || running())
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
