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
const { createSolo, prSolo } = await import('../../src/main/solo')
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

type Done = (...a: any[]) => void
type Start = (file: string, args: string[], opts: Record<string, any>, done: Done) => any
/** What the app starts from here on, by name and arguments, and with what environment. gh is not started: it would ask GitHub. */
function started(t: TestContext, instead?: (real: Start, ...call: Parameters<Start>) => any) {
  const real = childProcess.execFile as unknown as Start
  const calls: { what: string; env: Record<string, string> }[] = []
  childProcess.execFile = ((file: string, args: string[], opts: Record<string, any>, done: Done) => {
    const name = path.basename(file).replace(/\.\w+$/, '')
    // git's own options say nothing here
    let at = 0
    while (args[at] === '-c') at += 2
    if (name !== 'taskkill') calls.push({ what: `${name} ${args[at]}`, env: opts.env })
    if (name === 'gh') return setImmediate(done, null, 'https://example.invalid/pull/1\n', '')
    return name === 'git-lfs' && instead ? instead(real, file, args, opts, done) : real(file, args, opts, done)
  }) as never
  syncBuiltinESMExports()
  t.after(() => {
    childProcess.execFile = real as never
    syncBuiltinESMExports()
  })
  return calls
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

/** The two ways the app pushes: a console's own worktree, and a team's branch. Each says what went wrong, or ''. */
const solo = { ...repo(), branch: '', push: async () => '' }
{
  const w = await createSolo(solo.d, 'proj', 'Maya')
  const head = solo.work(w.cwd)
  solo.branch = w.branch
  solo.push = () => prSolo(solo.d, 'proj', w.cwd, head, 'main', 'title', 'body').then(() => '', (e: Error) => e.message)
}
const team = { ...repo(), branch: 'fleet/x', push: async () => '' }
g(team.d, 'switch', '-qc', 'fleet/x')
{
  const s = emptyFleet('p', team.d)
  s.members = { lead: { id: 'lead', name: 'lead', role: 'lead', agentId: 'claude', projectId: 'p', cwd: team.d, branch: 'fleet/x', status: 'working', createdAt: 0 } }
  s.ready = { leadId: 'lead', head: team.work(team.d), files: [], commits: 1, summary: 'work' } as any
  fs.mkdirSync(path.dirname(fleet.stateFileFor('p')), { recursive: true })
  fs.writeFileSync(fleet.stateFileFor('p'), JSON.stringify(s))
  // the team server register() starts must not hold this process open
  const createServer = http.createServer
  http.createServer = ((...a: Parameters<typeof createServer>) => createServer(...a).unref()) as never
  syncBuiltinESMExports()
  const handlers = new Map<string, (...a: any[]) => any>()
  await fleet.register({ ipc: { handle: (ch: string, fn: any) => handlers.set(ch, fn) }, emit: () => {}, settings: () => ({ names: [] }), ptys: { onExit: () => {}, onSpawn: () => {}, status: () => null, isStarting: () => false, readyForInput: () => false, lastOutput: () => null, screen: () => null } } as any)
  after(fleet.stopFleetTicks)
  team.push = async () => (await handlers.get('fleet:openPr')!({}, 'p')).error ?? ''
}

for (const [who, at] of [['a console', solo], ['a team', team]] as const) {
  test(`${who}: where its LFS files cannot be uploaded nothing is pushed, and else they are there before the branch is`, { skip }, async (t) => {
    const calls = started(t)
    const objects = path.join(at.d, '.git', 'lfs', 'objects')
    fs.renameSync(objects, `${objects}-away`)
    assert.match(await at.push(), /^Nothing was pushed, because .*Git LFS.*: Git LFS upload failed: \(missing\) art\/deep\/f\.bin \(\w+\)$/)
    assert.equal(g(at.remote, 'branch', '--list', at.branch), '')
    assert.deepEqual(calls.map((c) => c.what).filter((w) => /push|^gh/.test(w)), ['git-lfs push'])

    fs.rmSync(objects, { recursive: true, force: true })
    fs.renameSync(`${objects}-away`, objects)
    calls.length = 0
    assert.equal(await at.push(), '')
    assert.deepEqual(calls.map((c) => c.what).filter((w) => /push|^gh/.test(w)), ['git-lfs push', 'git push', 'gh pr'])
    const copy = path.join(ALL, `copy of ${who}`)
    g(ALL, 'clone', '-q', '-b', at.branch, at.remote, copy)
    assert.equal(fs.readFileSync(path.join(copy, 'art', 'deep', 'f.bin'), 'utf8'), 'big')
  })
}

test('the git that git-lfs runs has its hooks off as well', { skip }, async (t) => {
  const { d, work } = repo()
  const head = work(d)
  g(d, 'config', 'hook.x.command', 'false')
  const calls = started(t)
  assert.equal(await uploadLfs(d, head), '')
  const { env } = calls.at(-1)!
  const off = Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => `${env[`GIT_CONFIG_KEY_${i}`]}=${env[`GIT_CONFIG_VALUE_${i}`]}`)
  assert.deepEqual(off.filter((c) => /hook/i.test(c)), [`core.hooksPath=${process.execPath}`, 'hook.x.enabled=false'])
})

test('a repository without LFS costs only the look, and one that git cannot look into is not pushed', { skip }, async (t) => {
  const { d, work } = repo('*.bin -text\n')
  const head = work(d)
  const calls = started(t)
  // the same from a folder inside it
  for (const cwd of [d, path.join(d, 'art', 'deep')]) {
    calls.length = 0
    assert.equal(await uploadLfs(cwd, head), '')
    assert.deepEqual(calls.map((c) => c.what), ['git config', 'git grep'])
  }
  calls.length = 0
  assert.match(await uploadLfs(d, 'f'.repeat(40)), /^Nothing was pushed: .* could not be checked \(fatal: .+\)\.$/)
  assert.deepEqual(calls.map((c) => c.what), ['git config', 'git grep'])
})

test('attributes in another folder than the one git runs in count too', { skip }, async (t) => {
  const { d, work } = repo()
  const head = work(d)
  fs.mkdirSync(path.join(d, 'other'))
  const calls = started(t)
  assert.equal(await uploadLfs(path.join(d, 'other'), head), '')
  assert.equal(calls.at(-1)!.what, 'git-lfs push')
})

test('where git-lfs is not on the PATH nothing is asked, and the push goes on', async (t) => {
  const { d } = repo()
  const env = await gitEnv()
  const own = { ...env }
  const calls = started(t)
  try {
    env.PATH = bin
    assert.equal(await uploadLfs(d, 'HEAD'), '')
    assert.deepEqual(calls, [])
  } finally {
    Object.assign(env, own)
  }
})

test('an upload that is not done after an hour is ended with all it started, and nothing is pushed', { skip }, async (t) => {
  const { d, work } = repo()
  const head = work(d)
  const mark = path.join(ALL, 'pid')
  // as Git for Windows has it: a small program that starts the real one and waits for it. Detached, or node would end it too
  const hang = `require('fs').writeFileSync(${JSON.stringify(mark)}, String(process.pid)); setTimeout(() => {}, 30000)`
  const wrapper = `process.stdout.write('Uploading LFS objects:   0% (0/1)'); require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(hang)}], { stdio: 'inherit', detached: true, windowsHide: true })`
  let over = false
  t.mock.timers.enable({ apis: ['setTimeout'] })
  started(t, (real, _file, _args, opts, done) => real(process.execPath, ['-e', process.platform === 'win32' ? wrapper : hang], opts, done))
  const upload = uploadLfs(d, head).finally(() => (over = true))
  const turn = () => new Promise((r) => setImmediate(r))
  while (!fs.existsSync(mark) || !fs.readFileSync(mark, 'utf8')) await turn()
  const pid = Number(fs.readFileSync(mark, 'utf8'))
  t.mock.timers.tick(60 * 60_000 - 1)
  for (let i = 0; i < 100; i++) await turn()
  assert.equal(over, false)
  process.kill(pid, 0)
  t.mock.timers.tick(1)
  assert.match(await upload, /^Nothing was pushed: after an hour .*Git LFS.* stopped/)
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'the one that uploads has ended too')
})
