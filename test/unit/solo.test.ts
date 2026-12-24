// Solo worktrees against real git: what may be cleared, and above all what may not.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ipcMain } from '../support/electron-stub'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-solo-'))
process.env.FLEETBOARD_HOME = path.join(tmp, 'fb')
const { createSolo, existingPr, mergeSolo, previewSolo, prSolo, register, sweepSolo } = await import('../../src/main/solo')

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
const sweep = (inUse: string[] = []) => sweepSolo(repo, 'proj', inUse)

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

test('a team’s worktree is not one of these, whatever its goal was called', async () => {
  const { createWorktree } = await import('../../src/main/fleet')
  // what startLead makes for the goal "Solo queue matchmaking", clean, with no tile on the board
  const lead = await createWorktree(repo, repo, 'proj', 'solo-queue-matchmaking-ab12-lead', 'fleet/solo-queue-matchmaking-ab12')
  assert.equal(await sweep(), 0)
  assert.ok(fs.existsSync(path.join(lead, 'app', 'a.txt')), 'the sweep left it')
  const head = g(lead, 'rev-parse', 'HEAD')
  await assert.rejects(previewSolo(repo, 'proj', lead), /no worktree of its own/)
  await assert.rejects(mergeSolo(repo, 'proj', lead, head, 'main'), /no worktree of its own/)
  await assert.rejects(prSolo(repo, 'proj', lead, head, 'main', 'title', ''), /no worktree of its own/)
  // one whose agent went to a branch of its own is kept too: nothing says any more whose it is
  const w = await make()
  g(w.cwd, 'switch', '-qc', 'feature')
  assert.equal(await sweep(), 0)
  assert.ok(fs.existsSync(w.cwd))
  assert.equal((await previewSolo(repo, 'proj', w.cwd)).branch, 'feature', 'and can still be finished')
})

test('a project inside its repository works in the same folder of the copy', async () => {
  const w = await createSolo(path.join(repo, 'app'), 'sub', 'x')
  assert.ok(fs.existsSync(path.join(w.cwd, 'a.txt')))
  assert.equal(await sweepSolo(path.join(repo, 'app'), 'sub', [w.cwd]), 0)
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
  assert.deepEqual(await mergeSolo(repo, 'proj', w.cwd, p.head, 'main'), { into: 'main' })
  assert.ok(fs.existsSync(path.join(repo, 'zażółć.txt')))
  assert.equal(fs.existsSync(path.join(repo, 'late.txt')), false)
  assert.equal(await sweep(), 0, 'the later commit keeps it')
  await mergeSolo(repo, 'proj', w.cwd, (await previewSolo(repo, 'proj', w.cwd)).head, 'main')
  assert.equal(await sweep(), 1)
})

test('a merge that cannot be made leaves the checkout as it was', async () => {
  const w = await make()
  const commit = (cwd: string, f: string, text: string) => (put(path.join(cwd, f), text), g(cwd, 'add', '-f', f), g(cwd, 'commit', '-qm', f))
  commit(w.cwd, 'app/a.txt', 'theirs')
  commit(w.cwd, '.env', 'KEY=theirs')
  const { head } = await previewSolo(repo, 'proj', w.cwd)
  put(path.join(repo, '.env'), 'KEY=mine')
  await assert.rejects(mergeSolo(repo, 'proj', w.cwd, head, 'main'), /would overwrite \.env/)
  assert.equal(fs.readFileSync(path.join(repo, '.env'), 'utf8'), 'KEY=mine')
  fs.rmSync(path.join(repo, '.env'))
  commit(repo, 'app/a.txt', 'mine')
  await assert.rejects(mergeSolo(repo, 'proj', w.cwd, head, 'main'), /your checkout is as it was/)
  assert.equal(fs.readFileSync(path.join(repo, 'app', 'a.txt'), 'utf8'), 'mine')
  assert.equal(g(repo, 'status', '--porcelain'), '')
})

test('only this project’s own worktrees, and only a commit they have', async () => {
  const w = await make()
  const { head } = await previewSolo(repo, 'proj', w.cwd)
  await assert.rejects(previewSolo(repo, 'proj', repo), /no worktree of its own/)
  await assert.rejects(previewSolo(repo, 'proj', path.join(w.cwd, '..', '..', 'proj')), /no worktree of its own/)
  await assert.rejects(mergeSolo(repo, 'proj', w.cwd, 'main', 'main'), /changed since you looked/)
  await assert.rejects(mergeSolo(repo, 'proj', w.cwd, head.replace(/./g, 'a'), 'main'), /changed since you looked/)
})

test('it goes into the branch that was shown, or nowhere', async () => {
  const w = await make()
  const { head } = await previewSolo(repo, 'proj', w.cwd)
  await assert.rejects(mergeSolo(repo, 'proj', w.cwd, head, 'other'), /on main now, not other/)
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
  await sweepSolo(repo, 'linked', [])
  assert.ok(fs.existsSync(path.join(other, 'solo-mine', 'app', 'a.txt')))
  await assert.rejects(previewSolo(repo, 'linked', path.join(trees, 'linked', 'solo-mine')), /no worktree of its own/)
})

test('the handlers take the project and the worktree only as folders Fleetboard may use', async () => {
  const roots = await import('../../src/main/roots')
  const { validateIpc } = await import('../../src/shared/ipc')
  register({ ipc: ipcMain } as any)
  roots.declareProject(repo)
  const w = await ipcMain.invoke('solo:create', repo, 'proj', 'Maya')
  const { head } = await ipcMain.invoke('solo:preview', repo, 'proj', w.cwd)
  const outside = path.join(tmp, 'outside')
  fs.mkdirSync(outside)
  g(outside, 'init', '-q')
  const secret = path.join(process.env.FLEETBOARD_HOME!, 'profiles', 'claude-1')
  const calls = (project: string, cwd: string): [string, ...unknown[]][] => [
    ['solo:preview', project, 'proj', cwd],
    ['solo:merge', project, 'proj', cwd, head, 'main'],
    ['solo:pr', project, 'proj', cwd, head, 'main', 'title', ''],
    ['solo:remove', project, 'proj', cwd]
  ]
  for (const [ch, ...args] of [['solo:create', outside, 'proj', 'x'] as [string, ...unknown[]], ['solo:sweep', outside, 'proj', []] as [string, ...unknown[]], ...calls(outside, w.cwd), ...[outside, secret, path.relative(process.cwd(), w.cwd)].flatMap((cwd) => calls(repo, cwd))])
    await assert.rejects(ipcMain.invoke(ch, ...args), /Outside the folders Fleetboard may use/, `${ch} ${args[2]}`)
  // a project id is a folder name here: one that climbs out never reaches a handler
  for (const id of ['..', '../proj', 'a/b', 'a\\b', '', 'proj\n']) assert.throws(() => validateIpc('solo:sweep', [repo, id, []]), Error, JSON.stringify(id))
  assert.ok(fs.existsSync(w.cwd))
  assert.equal(await ipcMain.invoke('solo:remove', repo, 'proj', w.cwd), true)
  assert.equal(fs.existsSync(w.cwd), false)
})
