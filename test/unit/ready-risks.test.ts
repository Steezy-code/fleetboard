// The Ready card's flags and its per-file diff, read from a real repository: what git prints is the
// half of this the pure tests (merge-review.test.ts) cannot vouch for.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.FLEETBOARD_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-risks-'))
const { readyDiff, readyRisks } = await import('../../src/main/fleet')

const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-risks-repo-'))
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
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
  const { risks, risksPartial } = await readyRisks(repo, base, head, [])
  assert.equal(risksPartial, false)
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
  const one = await readyDiff(repo, base, head, 'src/é.ts')
  assert.match(one, /AKIA/)
  assert.doesNotMatch(one, /gone\.test\.ts|package\.json/)
  assert.match(await readyDiff(repo, base, head, 'test/gone.test.ts'), /deleted file mode/)
  assert.match(await readyDiff(repo, base, head), /package\.json[\s\S]*gone\.test\.ts/)
  assert.equal(await readyDiff(repo, base, head, '*'), '', 'a name is a name, not a pattern')
})

test('a script in the middle of a long package.json is seen for what it is', async () => {
  const from = sh('rev-parse', 'HEAD')
  put('package.json', manifest('true', 10))
  const { risks } = await readyRisks(repo, from, commit(), [])
  assert.deepEqual(risks.map((r) => [r.flag, r.file]), [['check-definition-changed', 'package.json']])
})

test('when git cannot give the patch, the counts still raise what they can and the card is told', async () => {
  const { risks, risksPartial } = await readyRisks(repo, 'no-such-commit', 'HEAD', [{ path: 'src/a.ts', add: 0, del: 201 }])
  assert.deepEqual(risks.map((r) => [r.flag, r.file]), [['large-deletion', 'src/a.ts']])
  assert.equal(risksPartial, true)
  assert.equal((await readyRisks(repo, 'no-such-commit', 'HEAD', [])).risksPartial, true, 'with nothing to flag too')
})

test('a diff git cannot make is an error, not an empty one', async () => {
  await assert.rejects(readyDiff(repo, 'no-such-commit', 'HEAD'), /no-such-commit/)
  await assert.rejects(readyDiff(repo, 'no-such-commit', 'HEAD', 'src/a.ts'), /no-such-commit/)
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
  assert.match(await readyDiff(repo, from, head, 'test/a.test.ts'), /-first/)
})

test('a source file git is told not to diff makes the review partial; a picture does not', async () => {
  let from = sh('rev-parse', 'HEAD')
  fs.writeFileSync(path.join(repo, 'pic.png'), Buffer.from([0, 1, 2, 0]))
  assert.equal((await readyRisks(repo, from, commit(), [])).risksPartial, false, 'a picture is no text anybody missed')

  from = sh('rev-parse', 'HEAD')
  put('.gitattributes', '*.ts -diff\npackage.json -diff\n')
  put('src/key.ts', `const k = "${'AKIA' + 'A1B2'.repeat(4)}"\n`)
  const hidden = await readyRisks(repo, from, commit(), [])
  assert.deepEqual(hidden, { risks: [], risksPartial: true })

  from = sh('rev-parse', 'HEAD')
  put('package.json', manifest('false', 10))
  const scripts = await readyRisks(repo, from, commit(), [])
  assert.deepEqual(scripts.risks.map((r) => r.flag), ['check-definition-changed'], 'scripts nobody could read may have changed')

  from = sh('rev-parse', 'HEAD')
  fs.rmSync(path.join(repo, 'src/key.ts'))
  assert.equal((await readyRisks(repo, from, commit(), [])).risksPartial, false, 'a deletion adds nothing to look for')
})

test('a patch too big to read is said to be, and View diff still shows how it starts', async () => {
  const from = sh('rev-parse', 'HEAD')
  put('data/big.txt', `${'x'.repeat(99)}\n`.repeat(170_000))
  const head = commit()
  assert.equal((await readyRisks(repo, from, head, [])).risksPartial, true)
  assert.match(await readyDiff(repo, from, head), /big\.txt/)
})
