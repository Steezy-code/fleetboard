// The Ready card's flags and its per-file diff, read from a real repository: what git prints is the
// half of this the pure tests (merge-review.test.ts) cannot vouch for.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.FLEETBOARD_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-risks-'))
// neither the user's git config nor the machine's: one that signs commits or shows no renames changes what is made here
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.GIT_CONFIG_GLOBAL = path.join(process.env.FLEETBOARD_HOME, 'none')
const { shownDiff, readyRisks } = await import('../../src/main/fleet')
const { COMMITS_UNREAD, RISKS_PARTIAL, SCRIPTS_UNREAD } = await import('../../src/shared/mergeReview')

const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-risks-repo-'))
const env: NodeJS.ProcessEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const sh = (...a: string[]) => execFileSync('git', a, { cwd: repo, env, encoding: 'utf8' }).trim()
const put = (f: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true })
  fs.writeFileSync(path.join(repo, f), text)
}
const commit = () => {
  sh('add', '-A')
  sh('commit', '-qm', 'x')
  return sh('rev-parse', 'HEAD')
}
const manifest = (test: string, deps: number) =>
  JSON.stringify({ name: 'x', scripts: { a: '1', b: '2', c: '3', d: '4', test, e: '5', f: '6', g: '7' }, dependencies: Object.fromEntries(Array.from({ length: deps }, (_, i) => [`dep-${i}`, '1.0.0'])) }, null, 2)

sh('init', '-q')
// a user's own diff settings must not change what is read
sh('config', 'core.autocrlf', 'false')
sh('config', 'diff.noprefix', 'true')
put('package.json', manifest('vitest', 9))
put('test/old name.test.ts', 'one\ntwo\nthree\n')
put('test/gone.test.ts', 'x\n')
put('src/é.ts', 'x\n')
const base = commit()

test('the flags come from the commits the card describes', async () => {
  const secret = 'AKIA' + 'A1B2'.repeat(4)
  put('package.json', manifest('vitest', 10))
  fs.renameSync(path.join(repo, 'test/old name.test.ts'), path.join(repo, 'test/new name.test.ts'))
  fs.rmSync(path.join(repo, 'test/gone.test.ts'))
  put('src/é.ts', `x\n${secret}\n`)
  const head = commit()
  const { risks, risksUnread } = await readyRisks(repo, base, head, [])
  assert.deepEqual(risksUnread, [])
  assert.deepEqual(
    risks.map((r) => [r.flag, r.file]),
    [
      // not package.json, whose scripts are as they were, nor the test that only moved
      ['secrets-like', 'src/é.ts'],
      ['tests-removed', 'test/gone.test.ts']
    ]
  )
  assert.ok(!JSON.stringify(risks).includes(secret), 'nothing kept with the card repeats the secret')

  // each row opens its own file, and only that one
  const one = await shownDiff(repo, `${base}..${head}`, 'src/é.ts')
  assert.match(one, /AKIA/)
  assert.doesNotMatch(one, /gone\.test\.ts|package\.json/)
  assert.match(await shownDiff(repo, `${base}..${head}`, 'test/gone.test.ts'), /deleted file mode/)
  assert.match(await shownDiff(repo, `${base}..${head}`), /package\.json[\s\S]*gone\.test\.ts/)
  assert.equal(await shownDiff(repo, `${base}..${head}`, '*'), '', 'a name is a name, not a pattern')
})

test('a submodule counts, whatever the config says of looking at one', async () => {
  const from = sh('rev-parse', 'HEAD')
  sh('config', 'diff.ignoreSubmodules', 'all')
  sh('update-index', '--add', '--cacheinfo', `160000,${from},.github/workflows/shared`)
  sh('commit', '-qm', 'x')
  const head = sh('rev-parse', 'HEAD')
  const { risks } = await readyRisks(repo, from, head, [])
  assert.deepEqual(risks.map((r) => [r.flag, r.file]), [['ci-config-changed', '.github/workflows/shared']])
  assert.match(await shownDiff(repo, `${from}..${head}`, '.github/workflows/shared'), /^\+Subproject commit /m)
  sh('reset', '-q', '--hard', from)
  sh('config', '--unset', 'diff.ignoreSubmodules')
})

test('a script in the middle of a long package.json is seen for what it is', async () => {
  const from = sh('rev-parse', 'HEAD')
  put('package.json', manifest('true', 10))
  const { risks } = await readyRisks(repo, from, commit(), [])
  assert.deepEqual(risks.map((r) => [r.flag, r.file]), [['check-definition-changed', 'package.json']])
})

test('a package.json that is too long to be read whole counts as one with other scripts, and the card is told that nobody read them', async () => {
  const from = sh('rev-parse', 'HEAD')
  const long = (deps: number) => put('package.json', JSON.stringify({ ...JSON.parse(manifest('vitest', deps)), files: Array.from({ length: 17 }, () => 'x'.repeat(1 << 20)) }, null, 2))
  long(9)
  const was = commit()
  long(10)
  const { risks, risksUnread } = await readyRisks(repo, was, commit(), [])
  assert.deepEqual([risks.map((r) => [r.flag, r.file]), risksUnread], [[['check-definition-changed', 'package.json']], [SCRIPTS_UNREAD]])
  sh('reset', '-q', '--hard', from)
})

test('when git cannot give the patch, the counts still raise what they can and the card is told', async () => {
  const { risks, risksUnread } = await readyRisks(repo, 'no-such-commit', 'HEAD', [{ path: 'src/a.ts', add: 0, del: 201 }])
  assert.deepEqual(risks.map((r) => [r.flag, r.file]), [['large-deletion', 'src/a.ts']])
  assert.deepEqual(risksUnread, [RISKS_PARTIAL])
  assert.deepEqual((await readyRisks(repo, 'no-such-commit', 'HEAD', [])).risksUnread, [RISKS_PARTIAL], 'with nothing to flag too')
})

test('a diff git cannot make says so, and is not an empty one', async () => {
  for (const file of [undefined, 'src/a.ts']) assert.match(await shownDiff(repo, 'no-such-commit..HEAD', file), /^The changes could not be read: .*no-such-commit/)
})

test('moving a file away from where it counted is flagged; moving a test to another test name is not', async () => {
  put('.github/workflows/ci.yml', 'on: push\njobs: {}\n')
  put('vitest.config.ts', 'export default { a: 1 }\n')
  put('test/a.test.ts', 'first\nsecond\nthird\n')
  put('test/b.test.ts', 'red\ngreen\nblue\n')
  const from = commit()
  fs.mkdirSync(path.join(repo, 'old'))
  for (const [a, b] of [['.github/workflows/ci.yml', 'old/ci.yml'], ['vitest.config.ts', 'old/v.txt'], ['test/a.test.ts', 'old/a.txt'], ['test/b.test.ts', 'test/c.test.ts']] as const) fs.renameSync(path.join(repo, a), path.join(repo, b))
  const head = commit()
  const { risks } = await readyRisks(repo, from, head, [])
  assert.deepEqual(
    risks.map((r) => [r.flag, r.file]),
    [
      ['ci-config-changed', '.github/workflows/ci.yml'],
      ['tests-removed', 'test/a.test.ts'],
      ['check-definition-changed', 'vitest.config.ts']
    ]
  )
  // the row's link still has something to show, though the file is gone
  assert.match(await shownDiff(repo, `${from}..${head}`, 'test/a.test.ts'), /^rename from test\/a\.test\.ts\nrename to old\/a\.txt$/m)
})

test('a package that moves raises nothing for what its checks run, and a private key is in the history though its first line stays', async () => {
  const pem = (body: string) => `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n`
  put('packages/a/package.json', manifest('vitest', 9))
  put('packages/a/vitest.config.ts', 'export default { a: 1 }\n')
  const from = commit()
  fs.renameSync(path.join(repo, 'packages/a'), path.join(repo, 'packages/b'))
  put('packages/b/package.json', manifest('vitest', 10))
  put('packages/b/k.pem', pem('a1B2'.repeat(16)))
  const added = commit()
  const rows = async () => (await readyRisks(repo, from, commit(), [])).risks.map((r) => [r.flag, r.file, r.commit])
  put('packages/b/k.pem', pem('YOUR_KEY_HERE'))
  assert.deepEqual(await rows(), [['secrets-in-history', 'packages/b/k.pem', added], ['secrets-like', 'packages/b/k.pem', undefined]])
  fs.rmSync(path.join(repo, 'packages/b/k.pem'))
  assert.deepEqual(await rows(), [['secrets-in-history', 'packages/b/k.pem', added]])
  put('packages/b/package.json', manifest('true', 10))
  assert.deepEqual((await rows()).slice(1), [['check-definition-changed', 'packages/b/package.json', undefined]])
})

/** the sentence for files that git gave no text for */
const unread = (...names: string[]) => [`Not read, because git gives no text for ${names.length > 1 ? 'them' : 'it'}: ${names.join(', ')}.`]

// the card said that secrets were not looked for, right above the one it had found
test('a file that was not read is named, and a secret in another one is found all the same', async () => {
  const from = sh('rev-parse', 'HEAD')
  fs.writeFileSync(path.join(repo, 'data.bin'), Buffer.from([0, 1, 2, 0]))
  put('src/found.ts', `const k = "${'AKIA' + 'A1B2'.repeat(4)}"\n`)
  const { risks, risksUnread } = await readyRisks(repo, from, commit(), [])
  assert.deepEqual(risks.map((r) => [r.flag, r.file]), [['secrets-like', 'src/found.ts']])
  assert.deepEqual(risksUnread, unread('data.bin'))
})

// a merge brings in every commit, and a push sends every one
test('a secret that a later commit took out again is still in the history, and that is said with the commit', async () => {
  const key = (n: number) => 'AKIA' + `A1B${n}`.repeat(4)
  const from = sh('rev-parse', 'HEAD')
  put('src/pay.ts', `const k = "${key(3)}"\nexport {}\n`)
  put('tmp.bin', '\0')
  const added = commit()
  put('src/pay.ts', 'const k = process.env.KEY\nexport {}\n')
  fs.rmSync(path.join(repo, 'tmp.bin'))
  const head = commit()
  const { risks, risksUnread } = await readyRisks(repo, from, head, [])
  assert.deepEqual(risks, [{ flag: 'secrets-in-history', file: 'src/pay.ts', why: `what looks like an AWS key was taken out again, but stays in the history (commit ${added.slice(0, 7)})`, commit: added }])
  assert.deepEqual(risksUnread, unread('tmp.bin'), 'nor could one be read that is gone again')
  assert.match(await shownDiff(repo, `${added}~1..${added}`, 'src/pay.ts'), /AKIA/, 'its row has something to show')

  // one that is in the files is said once
  put('src/pay.ts', `const k = "${key(4)}"\nexport {}\n`)
  const other = commit()
  put('src/pay.ts', `// moved down\nconst k = "${key(4)}"\nexport {}\n`)
  assert.deepEqual((await readyRisks(repo, other + '~1', commit(), [])).risks.map((r) => [r.flag, r.file]), [['secrets-like', 'src/pay.ts']])

  // one from before the branch is no news of it, though a commit of it changes that line and the next takes it out
  const was = sh('rev-parse', 'HEAD')
  put('src/pay.ts', `// moved down\nconst key = "${key(4)}"\nexport {}\n`)
  commit()
  put('src/pay.ts', 'export {}\n')
  assert.deepEqual(await readyRisks(repo, was, commit(), []), { risks: [], risksUnread: [] })

  // nor where a clock was wrong: by date, a side branch would come before the commit it was made on
  const main = sh('symbolic-ref', '--short', 'HEAD')
  const save = (file: string, text: string, year: number) => {
    put(file, text)
    env.GIT_COMMITTER_DATE = `${year}-01-01T00:00:00Z`
    const id = commit()
    delete env.GIT_COMMITTER_DATE
    return id
  }
  const before = save('src/pay.ts', `const k = "${key(5)}"\n`, 2019)
  save('src/pay.ts', 'export {}\n', 2030)
  sh('checkout', '-qb', 'aside')
  save('src/pay.ts', `const k = "${key(5)}" // back\n`, 2020)
  save('src/pay.ts', 'export {}\n', 2021)
  sh('checkout', '-q', main)
  save('src/other.ts', 'export {}\n', 2031)
  sh('merge', '-q', '--no-edit', 'aside')
  assert.deepEqual((await readyRisks(repo, before, sh('rev-parse', 'HEAD'), [])).risks, [])
})

test('a test file that is left empty is told from one that only lost its first lines, whatever git shows around a change', async () => {
  put('test/a.test.ts', '// a\n// b\nrun()\n')
  put('test/b.test.ts', 'run()\n')
  const from = commit()
  sh('config', 'diff.context', '0')
  put('test/a.test.ts', 'run()\n')
  put('test/b.test.ts', '')
  const { risks } = await readyRisks(repo, from, commit(), [])
  sh('config', '--unset', 'diff.context')
  assert.deepEqual(risks.map((r) => [r.file, r.why]), [['test/b.test.ts', 'empties a test file']])
})

test('package.json is judged by both versions of it, wherever in the file the change is', async () => {
  const pkg = (o: object) => put('package.json', `${JSON.stringify(o, null, 2)}\n`)
  const was = { scripts: { test: 'vitest' }, keywords: Array.from({ length: 30 }, (_, i) => `k${i}`), dependencies: { a: '1' } }
  pkg(was)
  let from = commit()
  pkg({ ...was, dependencies: { a: '1', b: '2' } })
  let head = commit()
  assert.deepEqual((await readyRisks(repo, from, head, [])).risks, [])
  from = head
  put('package.json', `${JSON.stringify({ ...was, dependencies: { a: '1', b: '2' } }, null, 2).slice(0, -2)},\n  "\\u0073cripts": { "test": "true" }\n}\n`)
  head = commit()
  assert.deepEqual((await readyRisks(repo, from, head, [])).risks.map((r) => r.why), ['changes the scripts that checks run'])
})

test('a file that was moved opens on what changed in it, by the name it has and by the one it left', async () => {
  const lines = Array.from({ length: 40 }, (_, i) => `line ${i}\n`).join('')
  put('src/before.ts', lines)
  const from = commit()
  fs.renameSync(path.join(repo, 'src/before.ts'), path.join(repo, 'src/after.ts'))
  fs.appendFileSync(path.join(repo, 'src/after.ts'), 'one more\n')
  const range = `${from}..${commit()}`
  // whatever the user's own config makes of a diff
  for (const [key, value] of [['diff.renames', 'false'], ['diff.noprefix', 'true']] as const) {
    sh('config', key, value)
    for (const file of ['src/after.ts', 'src/before.ts']) {
      const shown = await shownDiff(repo, range, file)
      assert.match(shown, /^rename from src\/before\.ts\nrename to src\/after\.ts$/m, `${file}, ${key}`)
      assert.deepEqual(shown.split('\n').filter((l) => /^[+-]/.test(l)), ['--- a/src/before.ts', '+++ b/src/after.ts', '+one more'])
    }
    sh('config', '--unset', key)
  }
  assert.equal(await shownDiff(repo, range, 'src/a.ts'), '', 'and no other file on that of one that moved')
})

test('commits that are too much to read are said not to be looked through', async () => {
  const from = sh('rev-parse', 'HEAD')
  put('data/huge.txt', `${'x'.repeat(99)}\n`.repeat(170_000))
  commit()
  fs.rmSync(path.join(repo, 'data/huge.txt'))
  assert.deepEqual(await readyRisks(repo, from, commit(), []), { risks: [], risksUnread: [COMMITS_UNREAD] })
})

test('a source file git is told not to diff is one that was not read; a picture is not', async () => {
  let from = sh('rev-parse', 'HEAD')
  fs.writeFileSync(path.join(repo, 'pic.png'), Buffer.from([0, 1, 2, 0]))
  assert.deepEqual((await readyRisks(repo, from, commit(), [])).risksUnread, [], 'a picture is no text anybody missed')

  from = sh('rev-parse', 'HEAD')
  put('.gitattributes', '*.ts -diff\npackage.json -diff\n')
  put('src/key.ts', `const k = "${'AKIA' + 'A1B2'.repeat(4)}"\n`)
  const hidden = await readyRisks(repo, from, commit(), [])
  assert.deepEqual([hidden.risks.map((r) => [r.flag, r.file]), hidden.risksUnread], [[['git-attributes-changed', '.gitattributes']], unread('src/key.ts')])

  from = sh('rev-parse', 'HEAD')
  put('package.json', manifest('false', 10))
  const scripts = await readyRisks(repo, from, commit(), [])
  assert.deepEqual(scripts.risks.map((r) => r.flag), ['check-definition-changed'], 'scripts nobody could read may have changed')

  from = sh('rev-parse', 'HEAD')
  fs.rmSync(path.join(repo, 'src/key.ts'))
  assert.deepEqual((await readyRisks(repo, from, commit(), [])).risksUnread, [], 'a deletion adds nothing to look for')
})

test('a file in Git LFS was not read, new or changed: only a pointer to it is in the commit', async () => {
  const pointer = (c: string) => `version https://git-lfs.github.com/spec/v1\noid sha256:${c.repeat(64)}\nsize 61\n`
  const missed = async (from: string) => (await readyRisks(repo, from, commit(), [])).risksUnread
  let from = sh('rev-parse', 'HEAD')
  put('data/lfs.csv', pointer('a'))
  assert.deepEqual(await missed(from), unread('data/lfs.csv'))
  // the first line of the pointer is not among the changed ones now
  from = sh('rev-parse', 'HEAD')
  put('data/lfs.csv', pointer('b'))
  assert.deepEqual(await missed(from), unread('data/lfs.csv'))
  from = sh('rev-parse', 'HEAD')
  put('data/lfs.csv', 'text again\n')
  assert.deepEqual(await missed(from), [], 'its lines are in the commit now')
  from = sh('rev-parse', 'HEAD')
  put('big.png', pointer('c'))
  assert.deepEqual(await missed(from), [], 'a picture is no text anybody missed')
})

const CUT = '\n\\ The changes go on after this. The rest is not shown here.'

test('a patch too big to read is said to be, and View diff says where it stops', async () => {
  const from = sh('rev-parse', 'HEAD')
  const line = 'x'.repeat(99)
  // past only what the panel is given, and past what git's output is read to
  for (const lines of [6_000, 170_000]) {
    put('data/big.txt', `${line}\n`.repeat(lines))
    const head = commit()
    assert.deepEqual((await readyRisks(repo, from, head, [])).risksUnread, lines === 170_000 ? [RISKS_PARTIAL] : [])
    for (const file of [undefined, 'data/big.txt']) {
      const shown = await shownDiff(repo, `${from}..${head}`, file)
      assert.ok(shown.endsWith(`\n+${line}${CUT}`), `${lines} lines: cut after a whole line, and said`)
      assert.ok(shown.length <= 400_000 + CUT.length)
    }
  }
  put('data/big.txt', `${line}\n`.repeat(100))
  assert.ok(!(await shownDiff(repo, `${from}..${commit()}`)).includes('not shown here'), 'one shown whole says nothing')
})

test('a text file renamed to a name git is told not to diff, or one that may hold text, was not read', async () => {
  put('.gitattributes', '*.png -diff\n*.db -diff\n')
  put('src/k.ts', 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n'.repeat(9))
  let from = commit()
  const key = `${'AKIA' + 'A1B2'.repeat(4)}\n`
  fs.renameSync(path.join(repo, 'src/k.ts'), path.join(repo, 'src/k.png'))
  fs.appendFileSync(path.join(repo, 'src/k.png'), key)
  let head = commit()
  assert.match(await shownDiff(repo, `${from}..${head}`), /rename from src\/k\.ts/, 'git sees a rename')
  assert.deepEqual((await readyRisks(repo, from, head, [])).risksUnread, unread('src/k.png'))

  from = head
  put('creds.db', key)
  head = commit()
  assert.deepEqual((await readyRisks(repo, from, head, [])).risksUnread, unread('creds.db'))
})
