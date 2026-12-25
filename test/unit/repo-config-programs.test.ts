// The morning sweep runs git in repos the user never opened. Before it does, it reads the repo's own
// config — which runs nothing — for keys that name a program git would run, and leaves such a repo
// alone. This only writes config values and reads them back; no git command that would use them runs.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import childProcess, { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'

process.env.SHELL = '/bin/false'
process.env.FLEETBOARD_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-cfg-home-'))
const { programsInRepoConfig } = await import('../../src/main/run')

function repo(config: [string, string][]) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-cfg-'))
  execFileSync('git', ['init', '-q'], { cwd: d })
  for (const [k, v] of config) execFileSync('git', ['config', '--local', k, v], { cwd: d })
  return d
}

test('a plain repo, or one with the usual tools, names nothing to refuse', async () => {
  assert.deepEqual(await programsInRepoConfig(repo([])), [])
  const usual = repo([
    ['filter.lfs.clean', 'git-lfs clean -- %f'],
    ['filter.lfs.process', 'git-lfs filter-process'],
    ['filter.git-crypt.smudge', '"git-crypt" smudge'],
    // husky's: the sweep points hooks at an empty folder, so this is not a reason to skip
    ['core.hooksPath', '.husky/_'],
    ['user.name', 'someone']
  ])
  assert.deepEqual(await programsInRepoConfig(usual), [])
})

test('a filter, credential helper, ssh command or protocol override of the repo’s own is reported', async () => {
  const d = repo([
    ['filter.x.clean', 'some-program'],
    ['credential.helper', 'some-helper'],
    ['core.sshCommand', 'some-ssh'],
    ['protocol.ext.allow', 'always'],
    ['remote.origin.uploadpack', 'some-upload-pack']
  ])
  assert.deepEqual((await programsInRepoConfig(d)).sort(), ['core.sshcommand', 'credential.helper', 'filter.x.clean', 'protocol.ext.allow', 'remote.origin.uploadpack'])
})

test('a key in a file the repo config includes counts too', async () => {
  const d = repo([])
  const extra = path.join(d, 'extra.gitconfig')
  fs.writeFileSync(extra, '[filter "y"]\n\tsmudge = some-program\n')
  execFileSync('git', ['config', '--local', 'include.path', extra], { cwd: d })
  assert.deepEqual(await programsInRepoConfig(d), ['filter.y.smudge'])
})

test('a key in .git/config.worktree counts too, which --local leaves out', async () => {
  // git reads config.worktree once extensions.worktreeConfig is set: a filter there runs on git status
  const d = repo([['extensions.worktreeConfig', 'true']])
  execFileSync('git', ['config', '--worktree', 'filter.z.clean', 'some-program'], { cwd: d })
  assert.deepEqual(await programsInRepoConfig(d), ['filter.z.clean'])
})

type Start = (file: string, args: string[], opts: Record<string, any>, done: (...a: any[]) => void) => unknown
/** For this test, the app's git is started by `how`, which is given the real way to start one. */
function gitStartedBy(t: TestContext, how: (real: Start, ...call: Parameters<Start>) => unknown) {
  const real = childProcess.execFile as unknown as Start
  childProcess.execFile = ((...call: Parameters<Start>) => how(real, ...call)) as never
  syncBuiltinESMExports()
  t.after(() => {
    childProcess.execFile = real as never
    syncBuiltinESMExports()
  })
}
const plain = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fb-cfg-plain-'))
const UNREAD = /^Error: its git config could not be read/

test('a folder that is no repository names nothing, also when git does not answer', async (t) => {
  assert.deepEqual(await programsInRepoConfig(plain()), [])
  gitStartedBy(t, (_real, _file, _args, _opts, done) => done(Object.assign(new Error('failed'), { code: 128 }), '', 'fatal'))
  assert.deepEqual(await programsInRepoConfig(plain()), [])
})

test('a git that fails has not said that a repository names no program', async () => {
  const d = repo([['filter.x.clean', 'some-program']])
  fs.appendFileSync(path.join(d, '.git', 'config'), '[broken')
  await assert.rejects(programsInRepoConfig(d), UNREAD)
  // nor has one in a folder of it
  fs.mkdirSync(path.join(d, 'src'))
  await assert.rejects(programsInRepoConfig(path.join(d, 'src')), UNREAD)
})

test('nor has a git that did not answer in time', async (t) => {
  const d = repo([['filter.x.clean', 'some-program']])
  gitStartedBy(t, (real, _file, _args, opts, done) => real(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { ...opts, timeout: 100 }, done))
  await assert.rejects(programsInRepoConfig(d), /could not be read \(git timed out\)/)
})

test('nor has one that lists nothing of a repository, as it may belong to another user', async (t) => {
  const d = repo([['filter.x.clean', 'some-program']])
  gitStartedBy(t, (real, file, args, opts, done) => real(file, args, { ...opts, env: { ...opts.env, GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' } }, done))
  await assert.rejects(programsInRepoConfig(d), UNREAD)
})

test('a git before --show-scope: .git/config.worktree has to be read too where the repository uses it', async (t) => {
  const d = repo([['filter.x.clean', 'some-program']])
  let fails = /show-scope/
  gitStartedBy(t, (real, file, args, opts, done) => (fails.test(args.join(' ')) ? done(Object.assign(new Error('failed'), { code: 129 }), '', 'usage') : real(file, args, opts, done)))
  assert.deepEqual(await programsInRepoConfig(d), ['filter.x.clean'])
  // git reads it only with the extension on
  fails = /show-scope|--worktree/
  assert.deepEqual(await programsInRepoConfig(repo([])), [])
  await assert.rejects(programsInRepoConfig(repo([['extensions.worktreeConfig', 'true']])), UNREAD)
})

test('the sweep runs nothing in a repository whose settings it could not read, and says so', async (t) => {
  const root = plain()
  for (const name of ['broken', 'fine']) execFileSync('git', ['init', '-q', path.join(root, name)])
  fs.appendFileSync(path.join(root, 'broken', '.git', 'config'), '[broken')
  fs.writeFileSync(path.join(process.env.FLEETBOARD_HOME!, 'app.json'), JSON.stringify({ global: { sweepRoots: [root] } }))
  const ran = new Set<string>()
  gitStartedBy(t, (real, file, args, opts, done) => {
    if (path.basename(opts.cwd) === 'broken') ran.add(args.find((a, i) => !a.startsWith('-') && args[i - 1] !== '-c')!)
    return real(file, args, opts, done)
  })
  const { runSweep } = await import('../../src/main/sweep')
  const { repos } = await runSweep()
  const error = (name: string) => repos.find((r) => r.name === name)!.error
  assert.match(error('broken')!, /^its git config could not be read \(.+\), so it was left alone$/)
  assert.equal(error('fine'), undefined)
  assert.deepEqual([...ran].filter((c) => c !== 'config' && c !== 'rev-parse'), [])
})

test('the hooks path the app’s own git calls use is an empty folder', async () => {
  const { NO_HOOKS } = await import('../../src/main/run')
  assert.equal(NO_HOOKS[0], '-c')
  const dir = NO_HOOKS[1]!.replace(/^core\.hooksPath=/, '')
  assert.ok(fs.statSync(dir).isDirectory())
  assert.deepEqual(fs.readdirSync(dir), [])
})
