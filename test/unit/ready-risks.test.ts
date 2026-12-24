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
  const risks = await readyRisks(repo, base, head, [])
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
  const risks = await readyRisks(repo, from, commit(), [])
  assert.deepEqual(risks.map((r) => [r.flag, r.file]), [['check-definition-changed', 'package.json']])
})

test('when git cannot give the patch, the counts still raise what they can', async () => {
  const risks = await readyRisks(repo, 'no-such-commit', 'HEAD', [{ path: 'src/a.ts', add: 0, del: 201 }])
  assert.deepEqual(risks.map((r) => [r.flag, r.file]), [['large-deletion', 'src/a.ts']])
})
