// The morning sweep runs git in repos the user never opened. Before it does, it reads the repo's own
// config — which runs nothing — for keys that name a program git would run, and leaves such a repo
// alone. The first tests write config values and read them back. The last ones run the real sweep, as a list
// of keys is only as good as what git does with them: there the program leaves a mark, and does nothing else.
import { after, test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import childProcess, { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'

process.env.SHELL = '/bin/false'
// everything made here is in one folder, which goes at the end: a git that was stopped may hold on to it for a moment
const ALL = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-cfg-'))
after(() => fs.rmSync(ALL, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }))
process.env.FLEETBOARD_HOME = path.join(ALL, 'home')
fs.mkdirSync(process.env.FLEETBOARD_HOME)
const { programsInRepoConfig } = await import('../../src/main/run')
const plain = () => fs.mkdtempSync(path.join(ALL, 'd-'))

function repo(config: [string, string][]) {
  const d = plain()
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

test('git-lfs and git-crypt may do what the key is for, and nothing else', async () => {
  const named = (key: string, value: string) => programsInRepoConfig(repo([[key, value]]))
  for (const [key, value] of [
    ['filter.lfs.clean', 'git-lfs clean -- %f'],
    ['filter.lfs.smudge', 'git-lfs smudge --skip -- %f'],
    ['filter.lfs.process', 'git-lfs filter-process --skip'],
    ['filter.git-crypt-k.clean', '"git-crypt" clean --key-name=k'],
    ['filter.git-crypt-k.smudge', '"git-crypt" smudge --key-name=k']
  ] as const) assert.deepEqual(await named(key, value), [], value)
  for (const [key, value] of [
    // runs what it is told to
    ['filter.x.clean', 'git-lfs merge-driver --ancestor=f --current=f --other=f --output=f --program=./p.sh'],
    // sends a request to lfs.url. The second does when the file holds what git would say to it
    ['filter.x.clean', 'git-lfs smudge'],
    ['filter.x.clean', 'git-lfs filter-process'],
    // writes to the repository
    ['filter.x.clean', 'git-lfs track x'],
    ['filter.x.clean', 'git-lfs uninstall --local'],
    // runs git status, and so itself, without an end: never to be run here
    ['filter.x.clean', 'git-lfs migrate import'],
    ['filter.x.process', 'git-lfs clean'],
    ['filter.x.process', 'git-crypt filter-process'],
    ['filter.x.smudge', 'git-lfs clean'],
    ['filter.x.clean', 'git-lfs']
  ] as const) assert.deepEqual(await named(key, value), [key], value)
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

test('an empty config was read, and a bare repository is one: neither is taken for a folder without any', async () => {
  const d = repo([])
  fs.writeFileSync(path.join(d, '.git', 'config'), '')
  await assert.rejects(programsInRepoConfig(d), { message: 'its git config is empty or missing, so it was left alone' })
  const bare = plain()
  execFileSync('git', ['init', '-q', '--bare'], { cwd: bare })
  fs.appendFileSync(path.join(bare, 'config'), '[broken')
  await assert.rejects(programsInRepoConfig(bare), UNREAD)
})

test('git’s own "error:" or "warning:" is not part of the sentence', async (t) => {
  const d = repo([])
  for (const word of ['fatal', 'error', 'warning']) {
    await t.test(word, async (t) => {
      gitStartedBy(t, (_real, _file, _args, _opts, done) => done(Object.assign(new Error('failed'), { code: 1 }), '', `${word}: something is wrong\nfatal: and more`))
      await assert.rejects(programsInRepoConfig(d), { message: 'its git config could not be read (something is wrong), so it was left alone' })
    })
  }
})

test('a folder that cannot be looked at may be a repository', async (t) => {
  gitStartedBy(t, (_real, _file, _args, _opts, done) => done(Object.assign(new Error('failed'), { code: 128 }), '', 'fatal: no'))
  const d = plain()
  t.mock.method(fs, 'lstatSync', () => {
    throw Object.assign(new Error('not allowed'), { code: 'EACCES' })
  })
  await assert.rejects(programsInRepoConfig(d), UNREAD)
})

/** git, for setting a repository up */
const run = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' }).toString().trim()
/** A repository with a file that git has to read again, through the filter `name` where there is one. */
function dirty(d: string, name?: string) {
  fs.mkdirSync(d, { recursive: true })
  run(d, 'init', '-q')
  fs.writeFileSync(path.join(d, 'f'), 'text')
  run(d, 'add', '.')
  run(d, 'commit', '-qm', 'one')
  if (name !== undefined) fs.writeFileSync(path.join(d, '.git', 'info', 'attributes'), `* filter=${name}\n`)
  // the same size at another time: only the content can tell
  fs.utimesSync(path.join(d, 'f'), 1, 1)
}
/** the program: all it does is leave a file beside the repository */
const MARK = 'git config --file ../mark it.ran yes'
/** What the real sweep makes of the one repository that `make` sets up, and whether MARK ran. */
async function sweepOf(make: (d: string) => void, fetch = false) {
  const root = plain()
  const d = path.join(root, 'repo')
  make(d)
  fs.writeFileSync(path.join(process.env.FLEETBOARD_HOME!, 'app.json'), JSON.stringify({ global: { sweepRoots: [root] } }))
  const { runSweep } = await import('../../src/main/sweep')
  const { repos } = await runSweep({ fetch })
  assert.equal(repos.length, 1)
  return { d, ran: fs.existsSync(path.join(root, 'mark')), repo: repos[0]! }
}
/** another repository to fetch from, a folder on this disk */
function origin(d: string, url?: string) {
  if (!url) dirty((url = plain()))
  run(d, 'config', 'remote.origin.url', url)
  run(d, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*')
}

// each of these ran in the sweep: the alias where git-crypt is not installed, the merge driver and the extension where
// git-lfs is, and the hook with git 2.54 and later
for (const [what, key, make, fetch] of [
  ['behind the name of a tool that is let through', 'filter.lfs.process', (d) => {
    dirty(d, 'lfs')
    run(d, 'config', 'filter.lfs.process', `git-lfs version; ${MARK}`)
  }],
  ['that such a tool is told to run', 'filter.x.clean', (d) => {
    dirty(d, 'x')
    fs.writeFileSync(path.join(d, 'p.sh'), `#!/bin/sh\n${MARK}\n`, { mode: 0o755 })
    run(d, 'config', 'filter.x.clean', 'git-lfs merge-driver --ancestor=f --current=f --other=f --output=f --program=./p.sh')
  }],
  ['in an alias with the name of such a tool', 'filter.x.clean', (d) => {
    dirty(d, 'x')
    run(d, 'config', 'filter.x.clean', 'git crypt clean')
    run(d, 'config', 'alias.crypt', `!${MARK}`)
  }],
  ['in a filter without a name', 'filter..clean', (d) => {
    dirty(d, '')
    run(d, 'config', 'filter..clean', MARK)
  }],
  ['in a filter with a line separator in its name', 'filter.a\u2028b.clean', (d) => {
    dirty(d, 'a\u2028b')
    run(d, 'config', 'filter.a\u2028b.clean', MARK)
  }],
  ['in an extension of git-lfs', 'lfs.extension.x.clean', (d) => {
    dirty(d, 'lfs')
    run(d, 'config', 'filter.lfs.clean', 'git-lfs clean -- %f')
    run(d, 'config', 'filter.lfs.process', 'git-lfs filter-process')
    run(d, 'config', 'lfs.extension.x.clean', MARK)
    run(d, 'config', 'lfs.extension.x.smudge', MARK)
    run(d, 'config', 'lfs.extension.x.priority', '0')
  }],
  ['in a hook that the config names', 'hook.x.command', (d) => {
    dirty(d)
    origin(d)
    run(d, 'config', 'hook.x.event', 'reference-transaction')
    run(d, 'config', 'hook.x.command', MARK)
  }, true],
  ['in an address, with every protocol allowed', 'protocol.allow', (d) => {
    dirty(d)
    origin(d, `ext::${MARK}`)
    run(d, 'config', 'protocol.allow', 'always')
  }, true]
] as [string, string, (d: string) => void, boolean?][])
  test(`the sweep does not run a program ${what}`, async () => {
    const { ran, repo } = await sweepOf(make, fetch)
    assert.equal(ran, false, 'it ran')
    assert.match(repo.error!, /^its git config names programs for git to run/)
    assert.ok(repo.error!.includes(key), repo.error!)
  })

// git looks for a program git-remote-foo for these, and takes an alias of that name where there is none
for (const [what, make] of [
  ['foo::x', (d) => origin(d, 'foo::x')],
  ['foo://x/y', (d) => origin(d, 'foo://x/y')],
  ['one that is rewritten to it', (d) => {
    origin(d, 'x:y')
    run(d, 'config', 'url.foo::.insteadOf', 'x:')
  }],
  ['one in a file of its own', (d) => {
    run(d, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*')
    fs.mkdirSync(path.join(d, '.git', 'remotes'))
    fs.writeFileSync(path.join(d, '.git', 'remotes', 'origin'), 'URL: foo::x\n')
  }]
] as [string, (d: string) => void][])
  test(`a fetch runs no alias for an address of an unknown kind: ${what}`, async () => {
    const { ran, repo } = await sweepOf((d) => {
      dirty(d)
      make(d)
      // git adds words of its own behind it
      run(d, 'config', 'alias.remote-foo', `!${MARK}; :`)
    }, true)
    assert.equal(ran, false, 'it ran')
    assert.deepEqual([repo.error, repo.fetched, !!repo.fetchError], [undefined, false, true])
  })

test('a list of the user’s own is not widened: what it leaves out stays refused, and an empty one allows nothing', async (t) => {
  // what the login shell said, which every git call of the app is started with
  const { loginEnv } = await import('../../src/main/env')
  const env = await loginEnv()
  const before = env.GIT_ALLOW_PROTOCOL
  t.after(() => {
    if (before === undefined) delete env.GIT_ALLOW_PROTOCOL
    else env.GIT_ALLOW_PROTOCOL = before
  })
  for (const list of ['https', '']) {
    env.GIT_ALLOW_PROTOCOL = list
    const { repo } = await sweepOf((d) => {
      dirty(d)
      origin(d)
    }, true)
    assert.deepEqual([repo.error, repo.fetched, repo.fetchError], [undefined, false, "transport 'file' not allowed"], `"${list}"`)
  }
})

test('nor one that a submodule names, whose own config nobody has read', async () => {
  const sub = (d: string) => {
    dirty(d)
    dirty(path.join(d, 'sub'), 'x')
    run(d, 'add', 'sub')
    run(d, 'commit', '-qm', 'two')
    run(path.join(d, 'sub'), 'config', 'filter.x.clean', MARK.replace('..', '../..'))
  }
  const { ran, repo } = await sweepOf(sub)
  assert.equal(ran, false, 'it ran')
  assert.deepEqual([repo.error, repo.uncommitted], [undefined, 0])
  // that it is at another commit is seen without going into it
  const moved = await sweepOf((d) => {
    sub(d)
    run(path.join(d, 'sub'), '-c', 'filter.x.clean=', 'commit', '-qm', 'more', '--allow-empty')
  })
  assert.deepEqual([moved.ran, moved.repo.error, moved.repo.files], [false, undefined, [{ code: 'M', path: 'sub' }]])
})

test('nor does a fetch go on into a submodule', async () => {
  const { ran, repo } = await sweepOf((d) => {
    dirty(d)
    dirty(path.join(d, 'sub'))
    run(d, 'add', 'sub')
    run(d, 'commit', '-qm', 'two')
    origin(d)
    run(d, 'config', 'fetch.recurseSubmodules', 'true')
    origin(path.join(d, 'sub'))
    run(path.join(d, 'sub'), 'config', 'remote.origin.uploadpack', `${MARK.replace('..', path.dirname(d).replaceAll('\\', '/'))}; git-upload-pack`)
  }, true)
  assert.equal(ran, false, 'it ran')
  assert.deepEqual([repo.error, repo.fetchError, repo.fetched], [undefined, undefined, true])
})

test('a sweep without a fetch fetches nothing: not what a partial clone lacks either', async () => {
  let tree = ''
  const { d } = await sweepOf((d) => {
    dirty(d)
    const full = plain()
    fs.cpSync(d, full, { recursive: true })
    origin(d, full)
    run(d, 'config', 'remote.origin.promisor', 'true')
    tree = run(d, 'rev-parse', 'HEAD^{tree}')
    fs.rmSync(path.join(d, '.git', 'objects', tree.slice(0, 2), tree.slice(2)), { force: true })
  })
  assert.throws(() => execFileSync('git', ['cat-file', '-e', tree], { cwd: d, stdio: 'pipe', env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } }), 'it was fetched')
})

test('the hooks path the app’s own git calls use is an empty folder', async () => {
  const { NO_HOOKS } = await import('../../src/main/run')
  assert.equal(NO_HOOKS[0], '-c')
  const dir = NO_HOOKS[1]!.replace(/^core\.hooksPath=/, '')
  assert.ok(fs.statSync(dir).isDirectory())
  assert.deepEqual(fs.readdirSync(dir), [])
})
