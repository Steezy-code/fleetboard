// Undoing a merge takes a commit id from the renderer and hands it to git. Anything that is not a
// plain sha has to stop here: `--no-commit` would leave the revert staged and unexplained, a `a..b`
// range would revert a span nobody asked about, and a path would make git read a file as a commit.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.FLEETBOARD_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-revert-'))
const { revertMerge } = await import('../../src/main/fleet')

const NOT_A_SHA = [
  '--no-commit',
  '-n',
  '--no-edit --strategy=ours',
  'HEAD~3',
  'abc123..def456',
  'main',
  '../../etc/passwd',
  'deadbee; rm -rf /',
  'DEADBEEF', // git takes lowercase; uppercase is not what rev-parse handed us
  'deadbe', // six, below the shortest unambiguous prefix git prints
  'g'.repeat(40),
  '',
  'a'.repeat(65) // longer than a SHA-256 id
]

test('only a plain hex sha reaches git', async () => {
  for (const bad of NOT_A_SHA) {
    const r = await revertMerge('no-such-project', bad)
    assert.equal(r.ok, false, `accepted ${JSON.stringify(bad)}`)
    assert.equal(r.error, 'That is not a commit id.', `wrong refusal for ${JSON.stringify(bad)}`)
  }
})

test('a well-formed sha gets past the shape check and is refused on the project instead', async () => {
  // proves the shape check is not what rejects a real sha — the next guard is
  for (const ok of ['0123456', 'a'.repeat(40), '9f8e7d6c5b4a', 'b'.repeat(64)]) {
    const r = await revertMerge('no-such-project', ok)
    assert.equal(r.ok, false)
    assert.equal(r.error, 'That project is not open.', `shape check rejected ${ok}`)
  }
})

test('a merge finds the ignored files of the user’s it would overwrite (a real .env under a template), and those in a folder or in the place of one', async () => {
  const { execFileSync } = await import('node:child_process')
  const { ignoredInTheWay } = await import('../../src/main/fleet')
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-ignored-'))
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
  const sh = (...a: string[]) => execFileSync('git', a, { cwd: repo, env, encoding: 'utf8' }).trim()
  /** what the merge makes: a file of each name, or a submodule */
  const tree = (names: string[], mode = '100644') => {
    const own = { cwd: repo, env: { ...env, GIT_INDEX_FILE: path.join(repo, '.git', 'other') }, encoding: 'utf8' } as const
    const id = mode === '100644' ? sh('hash-object', '-w', 'readme.md') : sh('rev-parse', 'HEAD')
    execFileSync('git', ['read-tree', '--empty'], own)
    execFileSync('git', ['-c', 'core.protectNTFS=false', 'update-index', '--add', '--index-info'], { ...own, input: names.map((n) => `${mode} ${id}\t${n}\n`).join('') })
    return execFileSync('git', ['write-tree'], own).trim()
  }
  sh('init', '-q')
  fs.writeFileSync(path.join(repo, '.gitignore'), '.env\nlocal/\n')
  fs.writeFileSync(path.join(repo, 'readme.md'), 'x\n')
  sh('add', '-A')
  sh('commit', '-qm', 'init')
  fs.writeFileSync(path.join(repo, '.env'), 'SECRET=real\n')
  fs.mkdirSync(path.join(repo, 'local'))
  fs.writeFileSync(path.join(repo, 'local', 'notes.txt'), 'mine\n')
  const incoming = ['.env', 'local/notes.txt', 'readme.md', 'src/new.ts']
  /** the files that come, and those that the work has only taken out */
  const finds = async (files: string[], gone: string[] = [], mode?: string) => (await ignoredInTheWay(repo, [...files, ...gone], tree(files, mode))).sort()
  assert.deepEqual(await finds(incoming), ['.env', 'local/notes.txt'], 'tracked, and not here yet, are not in the way')
  assert.deepEqual(await finds(['readme.md', 'src/new.ts']), [])
  assert.deepEqual(await finds(['src/new.ts'], ['.env', 'local', 'local/notes.txt']), [], 'nor is one that both have taken out of the repository')
  // git takes away a folder with nothing in it but what it ignores, for a file of that name, and such a file for a folder
  for (const f of ['src/a.ts', 'src/.env', 'src/in/.env', 'cache/.env', 'mine/note.txt']) {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true })
    fs.writeFileSync(path.join(repo, f), 'x\n')
  }
  fs.mkdirSync(path.join(repo, 'empty', 'in'), { recursive: true })
  sh('add', 'src/a.ts')
  assert.deepEqual(await finds(['cache', 'empty', 'mine']), ['cache/.env'])
  // with core.protectNTFS off git writes the last of these too
  if (process.platform === 'win32') for (const same of ['CACHE', 'cache.']) assert.deepEqual(await finds([same]), ['cache/.env'], same)
  assert.deepEqual(await finds(['src'], ['src/a.ts']), ['src/.env', 'src/in/.env'])
  assert.deepEqual(await finds(['local']), ['local/notes.txt'])
  assert.deepEqual(await finds(['.env/a/b.ts', 'cache/new.ts', 'src/a.ts/b.ts']), ['.env'])
  assert.deepEqual(await finds(['cache', 'local', '.env'], [], '160000'), ['.env'], 'a submodule takes a folder as it is')
  // more than fit on one command line
  const many = Array.from({ length: 1200 }, (_, i) => `many/a folder with a name of some length ${i}`)
  for (const f of many) {
    fs.mkdirSync(path.join(repo, f), { recursive: true })
    fs.writeFileSync(path.join(repo, f, '.env'), 'KEY=1\n')
  }
  assert.deepEqual(await finds(many), many.map((f) => `${f}/.env`).sort())
  await assert.rejects(ignoredInTheWay(path.join(repo, '.git'), incoming, 'HEAD'), /^Error: Not merged: whether .* could not be checked \(fatal: /, 'nor is it none where git does not say which folder it is')
  await assert.rejects(ignoredInTheWay(repo, ['.env'], '1'.repeat(40), 'Not undone'), /^Error: Not undone: whether .* could not be checked \(fatal: /, 'or what comes')
})
