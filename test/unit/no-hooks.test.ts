// On the git calls the app makes by itself no hook runs, wherever it is named: in a hooks folder, in a config (git 2.54
// and later), or put by git-lfs where the app points git to. Every hook here only leaves a mark in this test's own folder.
import { after, beforeEach, test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import childProcess, { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { ipcMain } from '../support/electron-stub'

process.env.SHELL = '/bin/false'
const ALL = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'fb-nohooks-'))
after(() => fs.rmSync(ALL, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }))
const HOME = (process.env.FLEETBOARD_HOME = path.join(ALL, 'home'))
// the user's own settings, for these tests: never the real ones
const GLOBAL = (process.env.GIT_CONFIG_GLOBAL = path.join(ALL, 'gitconfig'))
process.env.GIT_CONFIG_NOSYSTEM = '1'
const USER = '[user]\n\tname = t\n\temail = t@t.invalid\n[init]\n\tdefaultBranch = main\n[protocol "file"]\n\tallow = always\n'
fs.writeFileSync(GLOBAL, USER)
// git-lfs has filled this folder on some machines, when the app still pointed git to it
fs.mkdirSync(path.join(HOME, 'no-hooks'), { recursive: true })
const MARK = path.join(ALL, 'mark').replaceAll('\\', '/')
const ran = () => (fs.existsSync(MARK) ? [...new Set(fs.readFileSync(MARK, 'utf8').trim().split('\n'))] : [])
const EVENTS = ['pre-commit', 'pre-merge-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'post-checkout', 'post-merge', 'pre-push', 'reference-transaction', 'pre-auto-gc', 'post-index-change']
const quoted = (name: string) => `"${name.replace(/[\\"]/g, '\\$&')}"`
/** a hook as a config names it */
const named = (name = 'x', events = EVENTS) => `[hook ${quoted(name)}]\n${events.map((e) => `\tevent = ${e}\n`).join('')}\tcommand = "echo config >> '${MARK}' #"\n`
/** and one in a folder */
const inFolder = (dir: string, says: string, ...events: string[]) => events.forEach((e) => fs.writeFileSync(path.join(dir, e), `#!/bin/sh\necho ${says} >> '${MARK}'\n`, { mode: 0o755 }))
inFolder(path.join(HOME, 'no-hooks'), 'left', ...EVENTS)

const { git } = await import('../../src/main/run')
const { createSolo, mergeSolo, notMerged, previewSolo, sweepSolo } = await import('../../src/main/solo')
const g = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
const put = (f: string, text: string) => (fs.mkdirSync(path.dirname(f), { recursive: true }), fs.appendFileSync(f, text))
const plain = () => fs.mkdtempSync(path.join(ALL, 'd-'))
function repo() {
  const d = plain()
  g(d, 'init', '-q')
  fs.writeFileSync(path.join(d, 'a'), 'a\n')
  g(d, 'add', '.')
  g(d, 'commit', '-qm', 'one')
  return d
}
const [major, minor] = g(ALL, '--version').match(/\d+/g)!.map(Number) as [number, number]
const old = major < 2 || (major === 2 && minor < 54) ? 'this git runs no hook that a config names' : false

beforeEach(() => {
  fs.rmSync(MARK, { force: true })
  fs.writeFileSync(GLOBAL, USER)
})

/** From a console's own worktree to its work merged and the worktree gone, as the app does it. */
async function wholeWay(d: string) {
  const w = await createSolo(d, 'proj', 'Maya')
  assert.deepEqual([fs.readFileSync(path.join(w.cwd, 'a'), 'utf8').trim(), ran()], ['a', []], 'making the worktree')
  put(path.join(w.cwd, 'b'), 'b')
  assert.equal((await git(w.cwd, ['add', '-A'])).code, 0)
  assert.equal((await git(w.cwd, ['commit', '-m', 'work'])).code, 0)
  assert.deepEqual(ran(), [], 'committing in it')
  const p = await previewSolo(d, 'proj', w.cwd)
  await mergeSolo(d, 'proj', w.cwd, p.head, p.into)
  assert.deepEqual([fs.existsSync(path.join(d, 'b')), ran()], [true, []], 'merging it')
  assert.equal(await sweepSolo(d, 'proj', () => []), 1)
  assert.deepEqual(ran(), [], 'clearing it away')
}

test('no hook left in the folder that git was pointed to before runs', async () => {
  await wholeWay(repo())
})

for (const [where, name] of [
  ['the repository’s config', (d) => fs.appendFileSync(path.join(d, '.git', 'config'), named())],
  ['the user’s own config', () => fs.appendFileSync(GLOBAL, named())],
  ['a file that the config includes', (d) => {
    fs.writeFileSync(path.join(d, '.git', 'more'), named())
    g(d, 'config', 'include.path', 'more')
  }],
  // git fills a new worktree in a process of its own, for which these hold while they do not for the project
  ['a file included only on the new branch', (d) => {
    fs.writeFileSync(path.join(d, '.git', 'more'), named())
    g(d, 'config', 'includeIf.onbranch:solo/**.path', 'more')
  }],
  ['a file included only in the new worktree', (d) => {
    fs.writeFileSync(path.join(d, '.git', 'more'), named())
    g(d, 'config', 'includeIf.gitdir:**/worktrees/**.path', 'more')
  }]
] as [string, (d: string) => void][])
  test(`no hook named in ${where} runs`, async () => {
    const d = repo()
    name(d)
    await wholeWay(d)
  })

let made = ''
/** A repository where each of the app's git calls has something to do. */
function busy() {
  const d = path.join(plain(), 'repo')
  fs.cpSync((made ||= makeBusy()), d, { recursive: true })
  // the same content at another time: git writes the index again when it looks
  fs.utimesSync(path.join(d, 'a'), 1, 1)
  return d
}
function makeBusy() {
  const d = repo()
  const bare = plain()
  g(bare, 'init', '-q', '--bare')
  g(d, 'remote', 'add', 'origin', bare)
  g(d, 'push', '-q', 'origin', 'main:elsewhere')
  g(d, 'branch', 'done')
  g(d, 'checkout', '-qb', 'side')
  put(path.join(d, 'b'), 'b')
  g(d, 'add', '.')
  g(d, 'commit', '-qm', 'side')
  g(d, 'checkout', '-qb', 'clash', 'main')
  fs.writeFileSync(path.join(d, 'a'), 'theirs\n')
  g(d, 'commit', '-qam', 'clash')
  g(d, 'checkout', '-q', 'main')
  fs.writeFileSync(path.join(d, 'a'), 'ours\n')
  g(d, 'commit', '-qam', 'ours')
  return d
}
/** what runs a hook, one that it runs, and what has to come before it */
const FIRES: [string[], string, string[]?][] = [
  [['diff', '--stat', 'HEAD'], 'post-index-change'],
  [['add', '-A', '--', '.'], 'post-index-change'],
  [['commit', '--allow-empty', '-m', 'more'], 'pre-commit'],
  [['worktree', 'add', '-b', 'more', '../more', 'HEAD'], 'post-checkout'],
  [['push', '-u', 'origin', 'HEAD:refs/heads/more'], 'pre-push'],
  [['fetch', '--quiet', 'origin'], 'reference-transaction'],
  [['merge', '--no-ff', '-m', 'M', 'side'], 'post-merge'],
  [['merge', '--abort'], 'post-index-change', ['merge', 'clash']],
  [['revert', '-m', '1', '--no-edit', 'HEAD'], 'post-commit', ['merge', '--no-ff', '-m', 'M', 'side']],
  [['branch', '-d', 'done'], 'reference-transaction'],
  [['reset', '--hard', '-q'], 'post-index-change'],
  // no caller has this one: what is added later is covered too
  [['checkout', '-q', 'side'], 'post-checkout']
]
for (const [args, event, first] of FIRES)
  test(`git ${args.slice(0, 2).join(' ')} runs no hook, unless it is the user’s own call`, async () => {
    for (const hooks of [false, true]) {
      const d = busy()
      if (first) await git(d, first)
      fs.appendFileSync(path.join(d, '.git', 'config'), named('x', [event]))
      inFolder(path.join(d, '.git', 'hooks'), 'file', event)
      const r = await git(d, args, hooks ? { hooks } : {})
      assert.equal(r.code, 0, r.stderr)
      // the second half shows that the first could have failed
      assert.deepEqual(ran().sort(), hooks ? (old ? ['file'] : ['config', 'file']) : [])
    }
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

test('a call that only looks costs no second one, and runs no hook either', async (t) => {
  const d = busy()
  fs.appendFileSync(path.join(d, '.git', 'config'), named())
  let started = 0
  gitStartedBy(t, (real, ...call) => (started++, real(...call)))
  const looks = [
    ['rev-parse', '--verify', 'HEAD'],
    ['rev-list', '--count', 'HEAD..side'],
    ['merge-base', 'side', 'HEAD'],
    ['ls-files', '-v', '-z'],
    ['log', '--format=%s', 'HEAD..side'],
    ['symbolic-ref', '-q', '--short', 'HEAD'],
    ['branch', '--show-current'],
    ['branch', '--format=%(refname:short)', '--merged', 'main'],
    ['remote'],
    ['remote', 'get-url', 'origin'],
    ['stash', 'list', '--format=%gd'],
    ['for-each-ref', '--format=%(refname:short)', 'refs/heads']
  ]
  for (const args of looks) {
    const r = await git(d, args)
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual([args, ran()], [args, []])
  }
  assert.equal(started, looks.length)
  // what writes in the same words is asked about
  await git(d, ['symbolic-ref', '-d', 'refs/heads/gone'])
  await git(d, ['remote', 'add', 'two', 'nowhere'])
  assert.equal(started, looks.length + 4)
})

test('nor when git would fetch what a partial clone lacks', { skip: old }, async () => {
  const from = repo()
  g(from, 'config', 'uploadpack.allowFilter', 'true')
  const d = path.join(plain(), 'partial')
  g(ALL, 'clone', '-q', '--no-checkout', '--filter=blob:none', `file://${from}`, d)
  fs.appendFileSync(path.join(d, '.git', 'config'), named())
  await git(d, ['log', '--stat', 'HEAD'])
  assert.deepEqual(ran(), [])
  // the user's own call shows that this fetches, with a hook
  await git(d, ['log', '--stat', 'HEAD'], { hooks: true })
  assert.deepEqual(ran(), ['config'])
})

test('nor does git when it cleans up after a merge, in a process of its own that reads the config again', { skip: old }, async () => {
  const d = repo()
  // the merge brings in the file that the project already includes; the other is a program too, and no hook by name
  g(d, 'config', 'include.path', '../.gitshared')
  g(d, 'config', 'gc.recentObjectsHook', `echo recent >> '${MARK}' #`)
  for (const [key, value] of [['gc.auto', '1'], ['maintenance.strategy', 'gc'], ['maintenance.autoDetach', 'false']]) g(d, 'config', key!, value!)
  const w = await createSolo(d, 'proj', 'Maya')
  fs.writeFileSync(path.join(w.cwd, '.gitshared'), named('late', ['pre-auto-gc']))
  assert.equal((await git(w.cwd, ['add', '-A'])).code, 0)
  assert.equal((await git(w.cwd, ['commit', '-m', 'work'])).code, 0)
  // enough to clean up: git counts one of its 256 folders. And old, or git keeps it without asking
  const loose = () => {
    for (const n of [263, 410, 523]) execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: d, input: `${n}\n` })
    const dir = path.join(d, '.git', 'objects', '17')
    for (const o of fs.readdirSync(dir)) fs.utimesSync(path.join(dir, o), 1, 1)
  }
  loose()
  const p = await previewSolo(d, 'proj', w.cwd)
  await mergeSolo(d, 'proj', w.cwd, p.head, p.into)
  assert.deepEqual([fs.existsSync(path.join(d, '.gitshared')), ran()], [true, []])
  // the same merge, made by the user
  g(d, 'reset', '-q', '--hard', 'HEAD~1')
  loose()
  g(d, 'merge', '-q', '--no-ff', '-m', 'M', p.head)
  assert.deepEqual(ran().sort(), ['config', 'recent'])
})

test('nor does showing the changes in a submodule run the diff program that it names', async () => {
  const [sub, d] = [repo(), repo()]
  g(d, 'submodule', '--quiet', 'add', sub, 'sub')
  g(d, 'commit', '-qm', 'sub')
  g(d, 'config', 'diff.submodule', 'diff')
  g(d, 'config', '-f', '.git/modules/sub/config', 'diff.external', `echo external >> '${MARK}' #`)
  const inside = path.join(d, 'sub')
  fs.writeFileSync(path.join(inside, 'a'), 'changed\n')
  g(inside, 'commit', '-qam', 'two')
  const w = await createSolo(d, 'proj', 'Maya')
  g(w.cwd, 'update-index', '--cacheinfo', `160000,${g(inside, 'rev-parse', 'HEAD')},sub`)
  g(w.cwd, 'commit', '-qm', 'newer sub')
  const p = await previewSolo(d, 'proj', w.cwd)
  assert.match(p.diff, /\+Subproject commit/)
  assert.deepEqual(ran(), [])
  g(d, 'diff', `HEAD...${p.head}`)
  assert.deepEqual(ran(), ['external'], 'and git does run it')
})

test('nor does undoing a merge run one that a submodule names', { skip: old }, async () => {
  const [sub, d] = [repo(), busy()]
  g(d, 'submodule', '--quiet', 'add', sub, 'sub')
  g(d, 'commit', '-qm', 'sub')
  g(d, 'config', 'submodule.recurse', 'true')
  assert.notEqual((await git(d, ['merge', 'clash'])).code, 0)
  fs.appendFileSync(path.join(d, '.git', 'modules', 'sub', 'config'), named())
  assert.match(await notMerged(d, 'a conflict'), /^Not merged, and your checkout is as it was/)
  assert.deepEqual(ran(), [])
})

test('whatever a hook is called, it is switched off', async () => {
  const d = repo()
  const names = ['a.b', 'a b', 'a=b', 'a=b.c=true', '', 'UPPER', 'quote"d', 'back\\slash', 'ünï', 'a\u2028b', ' lead', '[x]', '#;', '%PATH%', '$HOME', "it's", 'tab\there', '-c', 'enabled']
  // and one without any name, and one as git wrote them long ago
  const one = (name: string) => named(name, ['pre-commit'])
  const more = ['Hook', 'HOOK.Old'].map((s) => one('x').replace('hook "x"', s))
  for (const text of [...names.map(one), ...more]) fs.appendFileSync(path.join(d, '.git', 'config'), `${text}\tenabled = true\n`)
  const r = await git(d, ['commit', '--allow-empty', '-m', 'two'])
  assert.deepEqual([r.code, r.stderr, ran()], [0, '', []])
  if (!old) {
    // each of them does run; an empty name and none are one hook to git
    await git(d, ['commit', '--allow-empty', '-m', 'three'], { hooks: true })
    assert.equal(fs.readFileSync(MARK, 'utf8').trim().split('\n').length, names.length + more.length - 1)
  }
})

test('where git’s settings cannot be read, or name a hook that cannot be switched off, git is not run', async (t) => {
  const refused = async (d: string, why: RegExp) => {
    const before = fs.readFileSync(path.join(d, '.git', 'refs', 'heads', 'main'), 'utf8')
    const r = await git(d, ['commit', '--allow-empty', '-m', 'two'])
    assert.notEqual(r.code, 0)
    assert.match(r.stderr, why)
    assert.deepEqual([r.stdout, ran()], ['', []])
    assert.equal(fs.readFileSync(path.join(d, '.git', 'refs', 'heads', 'main'), 'utf8'), before)
  }
  await t.test('broken', async () => {
    const d = repo()
    fs.appendFileSync(path.join(d, '.git', 'config'), '[broken')
    await refused(d, /^git was not run: its settings could not be read, and they may name hooks \(fatal: bad config line \d+ in file .+\)$/)
  })
  await t.test('a name that is not UTF-8', async () => {
    const d = repo()
    fs.appendFileSync(path.join(d, '.git', 'config'), Buffer.from(named('a\u00ffb'), 'latin1'))
    await refused(d, /^git was not run: its settings name a hook that cannot be switched off \(hook\.a\ufffdb\)/)
  })
  await t.test('no answer in time', async (t) => {
    const d = repo()
    gitStartedBy(t, (real, file, args, opts, done) => (args.includes('config') ? real(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { ...opts, timeout: 100 }, done) : real(file, args, opts, done)))
    await refused(d, /could not be read, .+ \(git timed out\)$/)
  })
})

const lfs = (() => {
  try {
    execFileSync('git-lfs', ['version'], { stdio: 'pipe' })
    return false
  } catch {
    return 'git-lfs is not installed'
  }
})()
test('git-lfs has nowhere to put its hooks, and works without', { skip: lfs }, async () => {
  const filter = '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\trequired = true\n'
  for (const how of [filter, `${filter}\tprocess = git-lfs filter-process\n`]) {
    fs.writeFileSync(GLOBAL, USER + how)
    const d = plain()
    g(d, 'init', '-q')
    const own = path.join(d, '.git', 'hooks')
    fs.rmSync(own, { recursive: true, force: true })
    fs.writeFileSync(path.join(d, '.gitattributes'), '*.bin filter=lfs -text\n')
    fs.writeFileSync(path.join(d, 'f.bin'), 'big')
    for (const args of [['add', '.'], ['commit', '-m', 'one']]) {
      const r = await git(d, args)
      assert.deepEqual([r.code, r.stderr], [0, ''])
    }
    assert.match(g(d, 'cat-file', '-p', 'HEAD:f.bin'), /^version https:\/\/git-lfs/)
    // the file of a worktree is the real one, not what stands for it in git
    const w = await createSolo(d, 'lfs', 'Maya')
    assert.equal(fs.readFileSync(path.join(w.cwd, 'f.bin'), 'utf8'), 'big')
    assert.equal(fs.existsSync(own), false, 'not in the repository')
    assert.deepEqual(fs.readdirSync(HOME).filter((f) => /hook/.test(f)), ['hooks', 'no-hooks'], 'nor in a folder of the app')
    for (const e of EVENTS) assert.match(fs.readFileSync(path.join(HOME, 'no-hooks', e), 'utf8'), /echo left/, 'nor where it put them before')
  }
})

test('a worktree that git cannot fill is taken away again, and said not to be made', async (t) => {
  const d = repo()
  g(d, 'config', 'filter.no.smudge', 'false')
  g(d, 'config', 'filter.no.required', 'true')
  fs.writeFileSync(path.join(d, '.git', 'info', 'attributes'), 'a filter=no\n')
  await assert.rejects(createSolo(d, 'cannot', 'Maya'), /^Error: git worktree add failed: .*smudge filter no failed/s)
  assert.deepEqual(fs.readdirSync(path.join(HOME, 'worktrees', 'cannot')), [])
  assert.equal(g(d, 'worktree', 'list', '--porcelain').match(/^worktree /gm)!.length, 1)

  // where that fails too, the user reads what is left and where
  gitStartedBy(t, (real, file, args, opts, done) => (args.includes('remove') ? done(Object.assign(new Error('failed'), { code: 255 }), '', 'error: failed to delete it') : real(file, args, opts, done)))
  await assert.rejects(createSolo(d, 'cannot', 'Maya'), (e: Error) => {
    const [left] = fs.readdirSync(path.join(HOME, 'worktrees', 'cannot'))
    assert.match(e.message, /^git worktree add failed: .*smudge filter no failed/s)
    assert.ok(left && e.message.endsWith(`Its folder could not be removed (error: failed to delete it), so it is left at ${path.join(HOME, 'worktrees', 'cannot', left)}.`), e.message)
    return true
  })
})

/** What the Git card does, as it asks main for it. */
const { declareProject } = await import('../../src/main/roots')
;(await import('../../src/main/git')).register({ ipc: ipcMain as any, win: () => null, ptys: null as any, settings: () => ({}) as any, emit: () => {} })
async function card(channel: string, d: string, ...args: unknown[]) {
  const r = await ipcMain.invoke(channel, d, ...args)
  assert.equal(r.ok, true, `${channel}: ${JSON.stringify(r)}`)
  return r
}

test('what the user does in the Git card still runs their hooks', async () => {
  const d = busy()
  declareProject(d)
  put(path.join(d, 'c'), 'c')
  inFolder(path.join(d, '.git', 'hooks'), 'file', 'pre-commit', 'pre-push', 'post-checkout')
  for (const act of [['git:commit', 'mine', [{ path: 'c' }]], ['git:push'], ['git:checkout', 'side']] as [string, ...unknown[]][]) {
    fs.rmSync(MARK, { force: true })
    await card(act[0], d, ...act.slice(1))
    assert.deepEqual([act[0], ran()], [act[0], ['file']])
  }
})

test('what the Git card only shows runs none, also where git has to fetch it first', { skip: old }, async () => {
  const from = repo()
  g(from, 'config', 'uploadpack.allowFilter', 'true')
  fs.writeFileSync(path.join(from, 'long'), 'a line\n'.repeat(50))
  g(from, 'add', '.')
  g(from, 'commit', '-qm', 'two')
  for (const [channel, ...args] of [['git:status'], ['git:diff', 'other', { staged: true }], ['git:show', 'HEAD'], ['git:log']] as [string, ...unknown[]][]) {
    const d = path.join(plain(), 'partial')
    g(ALL, 'clone', '-q', '--no-checkout', '--filter=blob:none', `file://${from}`, d)
    declareProject(d)
    // nothing here has what was in the files yet; a file that may be one of them under a new name makes git look
    g(d, 'read-tree', 'HEAD')
    fs.writeFileSync(path.join(d, 'other'), `${'a line\n'.repeat(49)}another\n`)
    g(d, 'rm', '-q', '--cached', 'long')
    g(d, 'add', 'other')
    fs.appendFileSync(path.join(d, '.git', 'config'), named())
    const r = await card(channel, d, ...args)
    if (channel === 'git:status') assert.equal(r.status.files.find((f: { path: string }) => f.path === 'other').from, 'long', 'the contents were compared')
    assert.deepEqual([channel, ran()], [channel, []])
  }
})
