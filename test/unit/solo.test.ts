// Solo worktrees against real git: what may be cleared, and above all what may not.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import childProcess, { execFileSync, execSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { ipcMain } from '../support/electron-stub'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-solo-'))
process.env.FLEETBOARD_HOME = path.join(tmp, 'fb')
const { createSolo, forgottenByGit, mergeSolo, previewSolo, prSolo, register, sweepSolo } = await import('../../src/main/solo')
const { existingPr, notMerged } = await import('../../src/main/fleet')
const { RISKS_PARTIAL } = await import('../../src/shared/mergeReview')
const { read } = await import('../../src/main/journal')

const repo = path.join(tmp, 'repo')
const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...a], { cwd, encoding: 'utf8' }).trim()
const put = (f: string, text = 'x') => (fs.mkdirSync(path.dirname(f), { recursive: true }), fs.writeFileSync(f, text))
fs.mkdirSync(repo)
g(repo, 'init', '-q', '-b', 'main')
// the merges here are the app's own, made as whoever the repository says
g(repo, 'config', 'user.name', 't')
g(repo, 'config', 'user.email', 't@t.invalid')
put(path.join(repo, '.gitignore'), 'node_modules\n.env\n')
put(path.join(repo, 'app', 'a.txt'))
g(repo, 'add', '.')
g(repo, 'commit', '-qm', 'one')
put(path.join(repo, 'node_modules', 'dep', 'index.js'), 'installed')
const make = () => createSolo(repo, 'proj', 'Maya')
/** the commit the user's checkout is at */
const mine = () => g(repo, 'rev-parse', 'HEAD')
/** the folders main has consoles running in */
let folders: string[] = []
/** done as main is asked for them the nth time: the second is right before git removes the worktree */
let asked: (() => void)[] = []
register({ ipc: ipcMain, ptys: { folders: () => (asked.shift()?.(), folders) } } as any)
;(await import('../../src/main/roots')).declareProject(repo)
const sweep = (inUse: string[] = []) => sweepSolo(repo, 'proj', () => inUse)

test('an unused, untouched worktree goes with its branch; the user’s node_modules stays', async () => {
  const w = await make()
  assert.ok(fs.existsSync(path.join(w.cwd, 'node_modules', 'dep', 'index.js')), 'dependencies are linked in')
  assert.equal(await sweep([w.cwd]), 0, 'a console on the board uses it')
  assert.equal(await sweep(), 1)
  assert.equal(fs.existsSync(w.cwd), false)
  assert.equal(g(repo, 'branch', '--list', 'solo/*'), '')
  assert.equal(fs.readFileSync(path.join(repo, 'node_modules', 'dep', 'index.js'), 'utf8'), 'installed')
})

test('anything in it keeps it: an edit, a new file, an ignored file, a commit of its own', async () => {
  const [edit, added, ignored, commit] = [await make(), await make(), await make(), await make()]
  put(path.join(edit.cwd, 'app', 'a.txt'), 'changed')
  put(path.join(added.cwd, 'new.txt'))
  put(path.join(ignored.cwd, '.env'), 'KEY=1')
  put(path.join(commit.cwd, 'c.txt'))
  g(commit.cwd, 'add', 'c.txt')
  g(commit.cwd, 'commit', '-qm', 'work')
  assert.equal(await sweep(), 0)
  for (const w of [edit, added, ignored, commit]) assert.ok(fs.existsSync(path.join(w.cwd, 'node_modules')), 'left whole')
  g(repo, 'merge', '-q', commit.branch)
  assert.equal(await sweep(), 1, 'merged: nothing of its own is left')
  assert.equal(fs.existsSync(commit.cwd), false)
})

test('a file git was told not to look at keeps it: an edit there does not show in its status', async () => {
  for (const flag of ['--skip-worktree', '--assume-unchanged']) {
    const w = await make()
    g(w.cwd, 'update-index', flag, 'app/a.txt')
    put(path.join(w.cwd, 'app', 'a.txt'), 'mine, unseen')
    assert.equal(g(w.cwd, 'status', '--porcelain', '--', 'app'), '', 'git says nothing of it')
    assert.equal(await sweep(), 0, flag)
    assert.equal(fs.readFileSync(path.join(w.cwd, 'app', 'a.txt'), 'utf8'), 'mine, unseen')
  }
})

for (const cone of ['--cone', '--no-cone'])
  test(`a sparse checkout (${cone}): files that are not there keep nothing, one that is there does`, async () => {
    const at = path.join(tmp, `sparse${cone}`)
    fs.mkdirSync(at)
    g(at, 'init', '-q', '-b', 'main')
    for (const f of ['in/a.txt', 'out/b.txt', 'out/deep/c.txt', 'top.txt']) put(path.join(at, f), 'committed')
    g(at, 'add', '.')
    g(at, 'commit', '-qm', 'one')
    g(at, 'sparse-checkout', 'set', cone, ...(cone === '--cone' ? ['in'] : ['/in/']))
    const id = `sparse${cone}`
    const one = () => createSolo(at, id, 'Maya')
    const clear = () => sweepSolo(at, id, () => [])
    const w = await one()
    assert.equal(fs.existsSync(path.join(w.cwd, 'out')), false, 'the worktree is sparse as well')
    assert.match(g(w.cwd, 'ls-files', '-v'), /^S out\/b\.txt$/m)
    assert.equal(await clear(), 1)
    assert.equal(fs.existsSync(w.cwd), false)
    // an edit git was told not to look at, and a file put back where the patterns leave it out
    const hidden = await one()
    g(hidden.cwd, 'update-index', '--assume-unchanged', 'in/a.txt')
    put(path.join(hidden.cwd, 'in', 'a.txt'), 'mine, unseen')
    const back = await one()
    put(path.join(back.cwd, 'out', 'b.txt'), 'mine, outside')
    assert.equal(await clear(), 0)
    assert.equal(fs.readFileSync(path.join(hidden.cwd, 'in', 'a.txt'), 'utf8'), 'mine, unseen')
    assert.equal(fs.readFileSync(path.join(back.cwd, 'out', 'b.txt'), 'utf8'), 'mine, outside')
  })

test('a team’s worktree is not one of these, whatever its goal was called', async () => {
  const { createWorktree } = await import('../../src/main/fleet')
  // what startLead makes for the goal "Solo queue matchmaking", clean, with no tile on the board
  const lead = await createWorktree(repo, repo, 'proj', 'solo-queue-matchmaking-ab12-lead', 'fleet/solo-queue-matchmaking-ab12')
  assert.equal(await sweep(), 0)
  assert.ok(fs.existsSync(path.join(lead, 'app', 'a.txt')), 'the sweep left it')
  const head = g(lead, 'rev-parse', 'HEAD')
  await assert.rejects(previewSolo(repo, 'proj', lead), /no worktree of its own/)
  await assert.rejects(mergeSolo(repo, 'proj', lead, 'fleet/x', head, 'main', mine()), /no worktree of its own/)
  await assert.rejects(prSolo(repo, 'proj', lead, 'fleet/x', head, 'main', mine(), 'title', '', () => {}), /no worktree of its own/)
  // one whose agent went to a branch of its own is kept too: nothing says any more whose it is
  const w = await make()
  g(w.cwd, 'switch', '-qc', 'feature')
  assert.equal(await sweep(), 0)
  assert.ok(fs.existsSync(w.cwd))
  assert.equal((await previewSolo(repo, 'proj', w.cwd)).branch, 'feature', 'and can still be finished')
  // its console is closed by then: the message is the only place that says where it is
  const { left } = await ipcMain.invoke('solo:remove', repo, 'proj', w.cwd)
  assert.match(left, /is on feature now/)
  assert.ok(left.includes(path.resolve(w.cwd)), left)
})

test('a project inside its repository works in the same folder of the copy', async () => {
  const w = await createSolo(path.join(repo, 'app'), 'sub', 'x')
  assert.ok(fs.existsSync(path.join(w.cwd, 'a.txt')))
  assert.equal(await sweepSolo(path.join(repo, 'app'), 'sub', () => [w.cwd]), 0)
})

test('no repository, or no commit yet: said plainly', async () => {
  const bare = path.join(tmp, 'plain')
  fs.mkdirSync(bare)
  await assert.rejects(createSolo(bare, 'p', 'x'), /needs a git repository/)
  g(bare, 'init', '-q')
  await assert.rejects(createSolo(bare, 'p', 'x'), /at least one commit/)
})

test('finishing: what was looked at is merged, not a commit made since; then it can go', async () => {
  const w = await make()
  put(path.join(w.cwd, 'zażółć.txt'), 'hello')
  g(w.cwd, 'add', 'zażółć.txt')
  g(w.cwd, 'commit', '-qm', 'say hello')
  const p = await previewSolo(repo, 'proj', w.cwd)
  assert.deepEqual([p.branch, p.into, p.commits], [w.branch, 'main', ['say hello']])
  assert.match(p.diff, /\+\+\+ b\/zażółć\.txt[\s\S]*\+hello/)
  put(path.join(w.cwd, 'late.txt'))
  g(w.cwd, 'add', 'late.txt')
  g(w.cwd, 'commit', '-qm', 'later')
  assert.deepEqual(await mergeSolo(repo, 'proj', w.cwd, w.branch, p.head, 'main', mine()), { into: 'main' })
  assert.ok(fs.existsSync(path.join(repo, 'zażółć.txt')))
  assert.equal(fs.existsSync(path.join(repo, 'late.txt')), false)
  assert.equal(await sweep(), 0, 'the later commit keeps it')
  await mergeSolo(repo, 'proj', w.cwd, w.branch, (await previewSolo(repo, 'proj', w.cwd)).head, 'main', mine())
  assert.equal(await sweep(), 1)
})

test('what is worth a look in it is found as on a team’s card, in what it did itself', async () => {
  const w = await make()
  const save = (name: string, text: string, message: string) => {
    put(path.join(w.cwd, name), text)
    g(w.cwd, 'add', '-A', name)
    g(w.cwd, 'commit', '-qm', message)
  }
  save('pay.test.ts', "it.only('pays', () => {})\n", 'one')
  save('pay.ts', `const k = "${'AKIA' + 'A1B2'.repeat(4)}"\n`, 'two')
  const added = g(w.cwd, 'rev-parse', 'HEAD')
  save('pay.ts', 'const k = process.env.KEY\n', 'three')
  // what the user did meanwhile is not its work
  put(path.join(repo, 'Makefile'), 'all:\n')
  g(repo, 'add', 'Makefile')
  g(repo, 'commit', '-qm', 'mine')
  const p = await previewSolo(repo, 'proj', w.cwd)
  assert.deepEqual(p.risks.map((r) => [r.flag, r.file, r.commit]), [['secrets-in-history', 'pay.ts', added], ['tests-skipped', 'pay.test.ts', undefined]])
  assert.deepEqual(p.risksUnread, [])
})

test('a branch that has nothing in common with yours is said not to have been looked through', async () => {
  const w = await make()
  g(w.cwd, 'checkout', '-q', '--orphan', 'anew')
  g(w.cwd, 'commit', '-qm', 'from nothing')
  const p = await previewSolo(repo, 'proj', w.cwd)
  assert.deepEqual([p.risks, p.risksUnread], [[], [RISKS_PARTIAL]])
})

test('a merge is in the Night log with its commit, title and size; nothing to merge, or a merge that failed, is not', async () => {
  const w = await make()
  put(path.join(w.cwd, 'log', 'one.txt'), 'a\nb\n')
  put(path.join(w.cwd, 'app', 'a.txt'), 'other')
  g(w.cwd, 'add', '.')
  g(w.cwd, 'commit', '-qm', 'Keep a log\n\nand why')
  const { head } = await previewSolo(repo, 'proj', w.cwd)
  const before = read({ kind: 'fleet.merge' }).length
  put(path.join(repo, 'log', 'one.txt'), 'mine')
  await assert.rejects(mergeSolo(repo, 'proj', w.cwd, w.branch, head, 'main', mine()), /your checkout is as it was/)
  fs.rmSync(path.join(repo, 'log'), { recursive: true })
  assert.equal(read({ kind: 'fleet.merge' }).length, before, 'it failed')

  // the folder as the board names it, on Windows mostly with forward slashes: what reads the log compares the two
  const board = repo.replaceAll('\\', '/')
  await ipcMain.invoke('solo:merge', board, 'proj', w.cwd, w.branch, head, 'main', mine())
  const [e] = read({ kind: 'fleet.merge' })
  assert.deepEqual(e?.detail, { branch: w.branch, into: 'main', commit: g(repo, 'rev-parse', 'HEAD'), files: 2, title: 'Keep a log', added: 3, removed: 1 })
  assert.deepEqual([e?.text, e?.project], [`the branch ${w.branch} was merged into main`, board])

  await mergeSolo(repo, 'proj', w.cwd, w.branch, head, 'main', mine())
  assert.equal(read({ kind: 'fleet.merge' }).length, before + 1, 'it was in already')
  assert.deepEqual(read({ kind: 'team' }), [], 'one agent is no team, for the estimate of the next plan')
  assert.equal(await sweep(), 1)
})

test('a merge that cannot be made leaves the checkout as it was', async () => {
  const w = await make()
  const commit = (cwd: string, f: string, text: string) => (put(path.join(cwd, f), text), g(cwd, 'add', '-f', f), g(cwd, 'commit', '-qm', f))
  commit(w.cwd, 'app/a.txt', 'theirs')
  commit(w.cwd, '.env', 'KEY=theirs')
  const { head } = await previewSolo(repo, 'proj', w.cwd)
  put(path.join(repo, '.env'), 'KEY=mine')
  await assert.rejects(mergeSolo(repo, 'proj', w.cwd, w.branch, head, 'main', mine()), /would overwrite \.env/)
  assert.equal(fs.readFileSync(path.join(repo, '.env'), 'utf8'), 'KEY=mine')
  fs.rmSync(path.join(repo, '.env'))
  // nor a folder that has only such a file in it, where the branch has a file of its name
  commit(w.cwd, 'keep', 'theirs')
  put(path.join(repo, 'keep', '.env'), 'KEY=mine')
  await assert.rejects(mergeSolo(repo, 'proj', w.cwd, w.branch, (await previewSolo(repo, 'proj', w.cwd)).head, 'main', mine()), /^Error: Not merged: it would overwrite keep\/\.env, which git does not track here\./)
  assert.equal(fs.readFileSync(path.join(repo, 'keep', '.env'), 'utf8'), 'KEY=mine')
  fs.rmSync(path.join(repo, 'keep'), { recursive: true })
  commit(repo, 'app/a.txt', 'mine')
  await assert.rejects(mergeSolo(repo, 'proj', w.cwd, w.branch, head, 'main', mine()), /^Error: Not merged: it would end in a conflict in app\/a\.txt\. Your checkout is as it was\. /)
  assert.equal(fs.readFileSync(path.join(repo, 'app', 'a.txt'), 'utf8'), 'mine')
  assert.equal(g(repo, 'status', '--porcelain'), '')
})

test('where git cannot say which files it ignores, nothing is merged over them', async (t) => {
  const w = await make()
  put(path.join(w.cwd, '.env'), 'KEY=theirs')
  g(w.cwd, 'add', '-f', '.env')
  g(w.cwd, 'commit', '-qm', '.env')
  const { head } = await previewSolo(repo, 'proj', w.cwd)
  put(path.join(repo, '.env'), 'KEY=mine')
  const real = childProcess.execFile as any
  let how: (done: (e: unknown, out: string, err: string) => void) => void
  t.mock.method(childProcess, 'execFile', (file: string, args: string[], opts: object, cb: any) => {
    if (!args.includes('check-ignore')) return real(file, args, opts, cb)
    how(cb)
    return { stdin: { write() {}, end() {} } }
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    fs.rmSync(path.join(repo, '.env'), { force: true })
  })
  const failed = (e: object) => Object.assign(new Error('Command failed'), e)
  for (const [what, says] of [
    [(done) => done(failed({ code: 128 }), '', "fatal: Pathspec 'sub/x' is in submodule 'sub'\n"), /^Not merged: .* could not be checked \(fatal: Pathspec 'sub\/x' is in submodule 'sub'\)/],
    // ended by the time limit: such a program has no exit code
    [(done) => done(failed({ code: null, killed: true, signal: 'SIGTERM' }), '', ''), /could not be checked \(git timed out\)/],
    [(done) => done(failed({ code: 'ENOENT' }), '', ''), /could not be checked \(git is not installed\)/]
  ] as [typeof how, RegExp][]) {
    how = what
    await assert.rejects(mergeSolo(repo, 'proj', w.cwd, w.branch, head, 'main', mine()), (e: Error) => says.test(e.message) || assert.fail(e.message))
    assert.equal(fs.readFileSync(path.join(repo, '.env'), 'utf8'), 'KEY=mine')
    assert.notEqual(g(repo, 'rev-parse', 'HEAD'), head)
  }
})

test('a merge over uncommitted work is refused, also where git is set to stash that work first', async () => {
  const w = await make()
  put(path.join(w.cwd, 'app', 'a.txt'), 'theirs')
  g(w.cwd, 'commit', '-qam', 'theirs')
  const { head } = await previewSolo(repo, 'proj', w.cwd)
  g(repo, 'config', 'merge.autoStash', 'true')
  put(path.join(repo, 'app', 'a.txt'), 'being written')
  try {
    await assert.rejects(mergeSolo(repo, 'proj', w.cwd, w.branch, head, 'main', mine()), /your checkout is as it was: you have work in app\/a\.txt that is not committed/)
    assert.equal(fs.readFileSync(path.join(repo, 'app', 'a.txt'), 'utf8'), 'being written')
    assert.equal(g(repo, 'stash', 'list'), '')
  } finally {
    g(repo, 'config', '--unset', 'merge.autoStash')
    g(repo, 'reset', '-q', '--hard')
  }
})

test('a merge that could not be undone is not said to be: the checkout is in the middle of it', async () => {
  const at = path.join(tmp, 'half')
  fs.mkdirSync(at)
  g(at, 'init', '-q', '-b', 'main')
  const commit = (text: string) => (put(path.join(at, 'a.txt'), text), g(at, 'add', '.'), g(at, 'commit', '-qm', text))
  commit('one')
  g(at, 'switch', '-qc', 'other')
  commit('theirs')
  g(at, 'switch', '-q', 'main')
  commit('mine')
  assert.throws(() => g(at, 'merge', 'other'))
  // as when another git is at work in the checkout
  put(path.join(at, '.git', 'index.lock'), '')
  const half = await notMerged(at, 'CONFLICT in a.txt')
  assert.match(half, /in the middle of the merge[\s\S]*git merge --abort/)
  assert.match(half, /CONFLICT in a\.txt/)
  assert.doesNotMatch(half, /as it was/)
  assert.ok(fs.existsSync(path.join(at, '.git', 'MERGE_HEAD')))
  fs.rmSync(path.join(at, '.git', 'index.lock'))
  assert.match(await notMerged(at, 'CONFLICT in a.txt'), /your checkout is as it was: CONFLICT/)
  assert.equal(g(at, 'status', '--porcelain'), '')
})

test('only this project’s own worktrees, and only a commit they have', async () => {
  const w = await make()
  const { head } = await previewSolo(repo, 'proj', w.cwd)
  await assert.rejects(previewSolo(repo, 'proj', repo), /no worktree of its own/)
  await assert.rejects(previewSolo(repo, 'proj', path.join(w.cwd, '..', '..', 'proj')), /no worktree of its own/)
  await assert.rejects(mergeSolo(repo, 'proj', w.cwd, w.branch, 'main', 'main', mine()), /changed since you looked/)
  await assert.rejects(mergeSolo(repo, 'proj', w.cwd, w.branch, head.replace(/./g, 'a'), 'main', mine()), /changed since you looked/)
})

test('it goes into the branch that was shown, or nowhere', async () => {
  const w = await make()
  const { head } = await previewSolo(repo, 'proj', w.cwd)
  await assert.rejects(mergeSolo(repo, 'proj', w.cwd, w.branch, head, 'other', mine()), /on main now, not other/)
})

test('nothing is merged or pushed for a branch of yours that has no commit yet', async () => {
  const w = await make()
  g(repo, 'checkout', '-q', '--orphan', 'fresh')
  try {
    const p = await previewSolo(repo, 'proj', w.cwd)
    assert.deepEqual([p.into, p.onto], ['fresh', ''])
    const none = /^Error: Your checkout is on fresh, which has no commit yet\. Check out the branch this is for first\.$/
    // git says HEAD where it finds no commit there
    for (const onto of [p.onto, 'HEAD']) {
      await assert.rejects(mergeSolo(repo, 'proj', w.cwd, w.branch, p.head, p.into, onto), none)
      await assert.rejects(prSolo(repo, 'proj', w.cwd, w.branch, p.head, p.into, onto, 'title', '', () => {}), none)
    }
  } finally {
    g(repo, 'checkout', '-q', '-f', 'main')
  }
})

test('and onto the commit that it was shown against: work of yours that is not committed is none, and who does not say which is refused', async () => {
  const { validateIpc } = await import('../../src/shared/ipc')
  const w = await make()
  const was = mine()
  for (const f of ['first.txt', 'second.txt']) {
    put(path.join(w.cwd, f))
    g(w.cwd, 'add', f)
    g(w.cwd, 'commit', '-qm', f)
  }
  // you have the first one already, so only the second is shown. Then you take yours back
  g(repo, 'merge', '-q', '--no-ff', '-m', 'the first', `${w.branch}~1`)
  const p = await previewSolo(repo, 'proj', w.cwd)
  assert.deepEqual([p.commits, p.onto], [['second.txt'], mine()])
  g(repo, 'reset', '-q', '--hard', was)
  const moved = /^Error: Your checkout has moved to another commit since you looked\. Look again, then retry\.$/
  await assert.rejects(mergeSolo(repo, 'proj', w.cwd, w.branch, p.head, p.into, p.onto), moved)
  await assert.rejects(prSolo(repo, 'proj', w.cwd, w.branch, p.head, p.into, p.onto, 'title', '', () => {}), moved)
  assert.deepEqual([mine(), fs.existsSync(path.join(repo, 'first.txt'))], [was, false])

  const now = await previewSolo(repo, 'proj', w.cwd)
  assert.deepEqual([now.commits, now.onto], [['second.txt', 'first.txt'], was])
  put(path.join(repo, 'app', 'a.txt'), 'being written')
  put(path.join(repo, 'own.txt'))
  const args = [repo, 'proj', w.cwd, w.branch, now.head, now.into]
  assert.throws(() => validateIpc('solo:merge', args), /Invalid/)
  assert.throws(() => validateIpc('solo:pr', [...args, 'title', 'body']), /Invalid/)
  assert.doesNotThrow(() => (validateIpc('solo:merge', [...args, now.onto]), validateIpc('solo:pr', [...args, now.onto, 'title', 'body'])))
  assert.deepEqual(await mergeSolo(repo, 'proj', w.cwd, w.branch, now.head, now.into, now.onto), { into: 'main' })
  assert.equal(fs.readFileSync(path.join(repo, 'app', 'a.txt'), 'utf8'), 'being written')
  g(repo, 'reset', '-q', '--hard')
  fs.rmSync(path.join(repo, 'own.txt'))
})

test('a branch that has a pull request already is not a failure', () => {
  const url = 'https://github.com/o/r/pull/7'
  assert.equal(existingPr(`a pull request for branch "solo/x" into branch "main" already exists:\n${url}`), url)
  assert.equal(existingPr(`GraphQL: No commits between main and solo/x (see ${url})`), undefined)
})

test('a link in the worktrees folder is not a worktree of this app: what it leads to stays', async () => {
  // the user's own worktree of the same repository, clean and merged: everything that lets one go
  const own = path.join(tmp, 'own')
  g(repo, 'worktree', 'add', '-q', '-b', 'own', own, 'HEAD')
  const trees = path.join(process.env.FLEETBOARD_HOME!, 'worktrees')
  fs.symlinkSync(own, path.join(trees, 'proj', 'solo-link'), 'junction')
  await sweep()
  assert.ok(fs.existsSync(path.join(own, 'app', 'a.txt')), 'the sweep left it')
  await assert.rejects(previewSolo(repo, 'proj', path.join(trees, 'proj', 'solo-link')), /no worktree of its own/)
  // the same through the folder above: a project's folder that is itself a link
  const other = path.join(tmp, 'other')
  fs.mkdirSync(other)
  g(repo, 'worktree', 'add', '-q', '-b', 'own2', path.join(other, 'solo-mine'), 'HEAD')
  fs.symlinkSync(other, path.join(trees, 'linked'), 'junction')
  await sweepSolo(repo, 'linked', () => [])
  assert.ok(fs.existsSync(path.join(other, 'solo-mine', 'app', 'a.txt')))
  await assert.rejects(previewSolo(repo, 'linked', path.join(trees, 'linked', 'solo-mine')), /no worktree of its own/)
})

test('a console the board does not know of keeps its worktree, by whatever path it was started in', async () => {
  const w = await make()
  // the home folder reached through a link, as when ~/.fleetboard is one
  const linked = path.join(tmp, 'fb-link')
  fs.symlinkSync(process.env.FLEETBOARD_HOME!, linked, 'junction')
  const there = path.join(linked, path.relative(process.env.FLEETBOARD_HOME!, path.resolve(w.cwd)), 'app')
  assert.ok(fs.existsSync(there))
  assert.equal(await sweep([there]), 0, 'the same folder under another name')
  assert.ok(fs.existsSync(path.join(w.cwd, 'app', 'a.txt')))
  // main's own list counts, not only what the window says
  folders = [there]
  assert.equal(await ipcMain.invoke('solo:sweep', repo, 'proj', []), 0)
  const kept = await ipcMain.invoke('solo:remove', repo, 'proj', w.cwd)
  assert.equal(kept.removed, false)
  assert.match(kept.left, /A console is running in the worktree/)
  assert.ok(fs.existsSync(path.join(w.cwd, 'app', 'a.txt')))
  // one that was just closed takes a moment to end
  setTimeout(() => (folders = []), 300)
  assert.deepEqual(await ipcMain.invoke('solo:remove', repo, 'proj', w.cwd), { removed: true, left: '' })
  assert.equal(fs.existsSync(w.cwd), false)
})

// git deletes in the order of the names, and stops at the first it cannot: before .git, or after it
for (const sub of ['', 'src', '.claude'])
  test(`a worktree another program is in (${sub || 'its top folder'}): what became of it is said as it is`, async () => {
    if (!fs.existsSync(path.join(repo, 'src'))) {
      put(path.join(repo, 'src', 'b.ts'))
      put(path.join(repo, '.claude', 'c.md'))
      g(repo, 'add', '.')
      g(repo, 'commit', '-qm', 'folders on both sides of .git')
    }
    const w = await make()
    // not a console: an editor or a terminal of the user's. Windows does not delete the folder a program is in
    const other = spawn(process.execPath, ['-e', 'console.log(1); setInterval(() => {}, 1000)'], { cwd: path.join(w.cwd, sub), stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
    // the worktrees folder may itself be in a repository, as when the user keeps their home folder in one
    g(tmp, 'init', '-q')
    try {
      await new Promise((r) => other.stdout.once('data', r))
      const r = await ipcMain.invoke('solo:remove', repo, 'proj', w.cwd)
      assert.equal(r.removed, true, `git no longer has it: ${r.left}`)
      assert.equal(g(repo, 'branch', '--list', w.branch), '', 'so its branch goes too')
      assert.doesNotMatch(g(repo, 'worktree', 'list'), new RegExp(path.basename(w.cwd)))
      if (process.platform === 'win32') assert.ok(fs.existsSync(path.join(w.cwd, sub)), 'and the folder is still there')
      if (!fs.existsSync(w.cwd)) return void assert.equal(r.left, '')
      assert.match(r.left, /The worktree is removed, but its folder .* could not be deleted/)
      assert.ok(r.left.includes(path.resolve(w.cwd)), 'with its path')
      // what git left is left, and is not taken for a worktree on no branch
      if (sub === '.claude') assert.ok(fs.existsSync(path.join(w.cwd, 'src', 'b.ts')))
      await assert.rejects(previewSolo(repo, 'proj', w.cwd), /no worktree of its own/)
    } finally {
      fs.rmSync(path.join(tmp, '.git'), { recursive: true, force: true })
      await new Promise((r) => (other.once('exit', r), other.kill()))
    }
  })

test('one git will not remove stays whole, and is not said to have something in it', async () => {
  const w = await make()
  g(repo, 'worktree', 'lock', w.cwd)
  const r = await ipcMain.invoke('solo:remove', repo, 'proj', w.cwd)
  assert.equal(r.removed, false)
  assert.match(r.left, /could not remove the worktree/)
  assert.ok(fs.existsSync(path.join(w.cwd, 'app', 'a.txt')))
  assert.equal(g(repo, 'branch', '--list', w.branch).replace(/^\+ /, ''), w.branch)
  g(repo, 'worktree', 'unlock', w.cwd)
  put(path.join(w.cwd, 'new.txt'))
  assert.match((await ipcMain.invoke('solo:remove', repo, 'proj', w.cwd)).left, /has something else in it/)
})

test('git that cannot answer has not removed a worktree', async () => {
  const { gitEnv } = await import('../../src/main/run')
  const env = await gitEnv()
  assert.equal(env.LC_ALL, 'C', 'git speaks one language, whatever the user’s: some of what it says is read (git.ts)')
  const own = { ...env }
  for (const [why, broken] of [
    [/not installed/, { PATH: '' }],
    // not the user's settings, which may trust every folder
    [/dubious ownership/, { GIT_TEST_ASSUME_DIFFERENT_OWNER: '1', GIT_CONFIG_GLOBAL: path.join(tmp, 'none'), GIT_CONFIG_NOSYSTEM: '1' }]
  ] as const) {
    const w = await make()
    asked = [() => {}, () => Object.assign(env, broken)]
    try {
      const r = await ipcMain.invoke('solo:remove', repo, 'proj', w.cwd)
      assert.equal(r.removed, false, r.left)
      assert.match(r.left, /^Git could not remove the worktree, so it stays in /)
      assert.match(r.left, why)
      await assert.rejects(previewSolo(repo, 'proj', w.cwd), (e: Error) => /could not read the worktree/.test(e.message) && why.test(e.message))
    } finally {
      for (const k of Object.keys(broken)) delete env[k]
      Object.assign(env, own)
    }
    assert.ok(fs.existsSync(path.join(w.cwd, 'app', 'a.txt')))
    assert.equal(g(repo, 'branch', '--list', w.branch).replace(/^\+ /, ''), w.branch)
    assert.deepEqual(await ipcMain.invoke('solo:remove', repo, 'proj', w.cwd), { removed: true, left: '' }, 'and goes once git answers')
  }
})

// CI's git 2.56 has other words for this than 2.54 had, and the next one may have others again
test('whether git has forgotten a worktree does not depend on how git says so', async (t) => {
  const real = childProcess.execFile as any
  let words = ''
  t.mock.method(childProcess, 'execFile', (file: string, args: string[], opts: object, cb: (e: unknown, out: string, err: string) => void) =>
    real(file, args, opts, (e: unknown, out: string, err: string) => cb(e, out, err.replace(/^fatal: (not a git repository|gitfile does not point to).*/m, () => words)))
  )
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  for (const said of ['fatal: not a git repository: %s', 'fatal: gitfile does not point to a valid repository: %s', 'fatal: something no git has said yet']) {
    const w = await make()
    const admin = g(w.cwd, 'rev-parse', '--absolute-git-dir')
    words = said.replace('%s', admin)
    // as when a program in one of its folders stops git: its own record of the worktree is gone, the files are not
    asked = [() => {}, () => fs.rmSync(admin, { recursive: true })]
    const r = await ipcMain.invoke('solo:remove', repo, 'proj', w.cwd)
    assert.equal(r.removed, true, `${said}: ${r.left}`)
    assert.match(r.left, /^The worktree is removed, but its folder .* could not be deleted/)
    assert.equal(g(repo, 'branch', '--list', w.branch), '', 'its branch goes too')
    assert.ok(fs.existsSync(path.join(w.cwd, 'app', 'a.txt')), 'what git left is left')
    await assert.rejects(previewSolo(repo, 'proj', w.cwd), /no worktree of its own/, said)
  }
})

test('git has forgotten a worktree when the folder its .git file names, or the HEAD in it, is gone', (t) => {
  // an answer from the files alone: git is not asked, so no version of it can change this
  t.mock.method(childProcess, 'execFile', () => assert.fail('git was asked'))
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  const at = path.join(tmp, 'forms')
  const admin = path.join(at, 'a repo', '.git', 'worktrees', 'one')
  const dir = path.join(at, 'trees', 'one')
  const file = path.join(dir, '.git')
  put(path.join(admin, 'HEAD'), 'ref: refs/heads/solo/one\n')
  fs.mkdirSync(dir, { recursive: true })
  const rel = path.relative(dir, admin)
  const forms = [admin, admin.replaceAll('\\', '/'), rel, rel.replaceAll('\\', '/')]
  if (process.platform === 'win32') {
    const short = execSync(`for %I in ("${admin}") do @echo %~sI`, { encoding: 'utf8' }).trim()
    // a drive can be set to make none
    if (short !== admin) assert.match(short, /~\d/), forms.push(short, short.replaceAll('\\', '/'))
  }
  // ~/.fleetboard may be a link: a relative path is from where the worktree really is
  const linked = path.join(tmp, 'forms-link')
  fs.symlinkSync(path.join(at, 'trees'), linked, 'junction')
  const check = (gone: boolean, why: string) => {
    for (const form of forms)
      for (const end of ['\n', '', '\r\n']) {
        put(file, `gitdir: ${form}${end}`)
        for (const by of [dir, path.join(linked, 'one')]) assert.equal(forgottenByGit(by), gone, `${why}: ${JSON.stringify(form + end)} in ${by}`)
      }
  }
  check(false, 'both there')
  fs.rmSync(path.join(admin, 'HEAD'))
  check(true, 'no HEAD')
  fs.rmSync(admin, { recursive: true })
  check(true, 'no folder')
  // none of these says that git has forgotten it
  for (const text of ['', 'gitdir:', 'gitdir: ', 'gitdir: \n', `gitdir:${admin}`, `GITDIR: ${admin}`, ` gitdir: ${admin}`, admin, `gitdir: ${admin}\nmore`, `gitdir: ${admin}\0`, 'x'.repeat(2 << 20)]) {
    put(file, text)
    assert.equal(forgottenByGit(dir), false, JSON.stringify(text.slice(0, 80)))
  }
  // the .git file, then the HEAD, that may not be read: whether it is there is not known
  put(file, `gitdir: ${admin}`)
  for (const read of ['statSync', 'lstatSync'] as const) {
    assert.equal(forgottenByGit(dir), true)
    const refuses = t.mock.method(fs, read, () => {
      throw Object.assign(new Error('refused'), { code: 'EACCES' })
    })
    assert.equal(forgottenByGit(dir), false, read)
    refuses.mock.restore()
  }
  fs.rmSync(file)
  assert.equal(forgottenByGit(dir), true, 'no .git: git got to it')
  fs.mkdirSync(file)
  assert.equal(forgottenByGit(dir), false, 'a repository of its own')
})

test('a commit made at the last moment keeps the branch, and that is said', async () => {
  for (const held of [false, true]) {
    const w = await make()
    const other = held ? spawn(process.execPath, ['-e', 'console.log(1); setInterval(() => {}, 1000)'], { cwd: w.cwd, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }) : null
    try {
      if (other) await new Promise((r) => other.stdout!.once('data', r))
      asked = [() => {}, () => g(w.cwd, 'commit', '-q', '--allow-empty', '-m', 'late')]
      const r = await ipcMain.invoke('solo:remove', repo, 'proj', w.cwd)
      assert.equal(r.removed, true)
      assert.equal(g(repo, 'log', '-1', '--format=%s', w.branch), 'late', 'it is all there is of the commit')
      assert.ok(r.left.includes(`Its branch ${w.branch} is kept`), r.left)
      assert.doesNotMatch(r.left, /is merged/)
      assert.equal(/could not be deleted/.test(r.left), fs.existsSync(w.cwd))
    } finally {
      if (other) await new Promise((r) => (other.once('exit', r), other.kill()))
    }
  }
})

test('the handlers take the project and the worktree only as folders Fleetboard may use', async () => {
  const { validateIpc } = await import('../../src/shared/ipc')
  const w = await ipcMain.invoke('solo:create', repo, 'proj', 'Maya')
  const { head } = await ipcMain.invoke('solo:preview', repo, 'proj', w.cwd)
  const outside = path.join(tmp, 'outside')
  fs.mkdirSync(outside)
  g(outside, 'init', '-q')
  const secret = path.join(process.env.FLEETBOARD_HOME!, 'profiles', 'claude-1')
  const calls = (project: string, cwd: string): [string, ...unknown[]][] => [
    ['solo:preview', project, 'proj', cwd],
    ['solo:merge', project, 'proj', cwd, w.branch, head, 'main', mine()],
    ['solo:pr', project, 'proj', cwd, w.branch, head, 'main', mine(), 'title', ''],
    ['solo:remove', project, 'proj', cwd]
  ]
  for (const [ch, ...args] of [['solo:create', outside, 'proj', 'x'] as [string, ...unknown[]], ['solo:sweep', outside, 'proj', []] as [string, ...unknown[]], ...calls(outside, w.cwd), ...[outside, secret].flatMap((cwd) => calls(repo, cwd))])
    await assert.rejects(ipcMain.invoke(ch, ...args), /Outside the folders Fleetboard may use/, `${ch} ${args[2]}`)
  // a relative one, that from here does lead to the worktree. From the folder the app was started in it can be on
  // another drive, and then there is no relative path to it
  const rel = path.relative(tmp, path.resolve(w.cwd))
  const was = process.cwd()
  process.chdir(tmp)
  try {
    assert.ok(!path.isAbsolute(rel) && fs.existsSync(path.join(rel, 'app', 'a.txt')), rel)
    for (const [ch, ...args] of calls(repo, rel)) await assert.rejects(ipcMain.invoke(ch, ...args), /Outside the folders Fleetboard may use/, `${ch} ${rel}`)
  } finally {
    process.chdir(was)
  }
  // a project id is a folder name here: one that climbs out never reaches a handler
  for (const id of ['..', '../proj', 'a/b', 'a\\b', '', 'proj\n']) assert.throws(() => validateIpc('solo:sweep', [repo, id, []]), Error, JSON.stringify(id))
  assert.ok(fs.existsSync(w.cwd))
  assert.deepEqual(await ipcMain.invoke('solo:remove', repo, 'proj', w.cwd), { removed: true, left: '' })
  assert.equal(fs.existsSync(w.cwd), false)
})
