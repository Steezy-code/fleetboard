import { test } from 'node:test'
import assert from 'node:assert/strict'
import { verificationOf } from '../../src/shared/mergeReview'
import type { FleetReady } from '../../src/shared/fleet'
import { reasonOf, verdictOf, type CheckRun } from '../../src/shared/live'

const ready: FleetReady = { leadId: 'l', branch: 'b', summary: 'done', commits: 1, files: [], at: 1, head: 'abc', verified: 'all tests pass' }
test('agent prose is never observed verification', () => assert.equal(verificationOf(ready), 'unobserved'))
test('only a stable successful check of the offered commit passes', () => {
  const evidence = { command: 'npm test', run: { at: 2, code: 0, head: 'abc', stable: true } }
  assert.equal(verificationOf({ ...ready, evidence }), 'passed')
  for (const run of [{ ...evidence.run, stable: false }, { ...evidence.run, stable: undefined }, { ...evidence.run, head: 'old' }]) assert.equal(verificationOf({ ...ready, evidence: { ...evidence, run } }), 'stale')
  for (const run of [{ ...evidence.run, code: 1 }, { ...evidence.run, code: null }, { ...evidence.run, timedOut: true }, { ...evidence.run, failing: 2 }, { ...evidence.run, error: 'stopped' }]) assert.equal(verificationOf({ ...ready, evidence: { ...evidence, run } }), 'failed')
})

const clean: CheckRun = { at: 1, code: 0, head: 'abc', stable: true }
const rows: [what: string, run: Partial<CheckRun>, tree: { dirty?: boolean; moved?: boolean }, verdict: string, reason: string | undefined][] = [
  ['exit 0 on the commit', {}, {}, 'passed', undefined],
  ['a plain non-zero exit', { code: 2 }, {}, 'failed', undefined],
  ['exit 0, but its output counts failures', { failing: 2 }, {}, 'failed', undefined],
  ['timed out', { code: null, timedOut: true }, {}, 'failed', 'timed out'],
  ['spawn error', { code: null, error: 'spawn ENOENT /secret/path' }, {}, 'failed', 'could not start'],
  ['stopped', { code: null, error: 'stopped' }, {}, 'unverified', 'stopped'],
  ['dirty tree', { stable: false }, { dirty: true }, 'unverified', 'uncommitted changes'],
  ['the branch moved', { stable: false }, { moved: true }, 'unverified', 'different commit'],
  ['no head', { head: undefined, stable: false }, {}, 'unverified', undefined],
  ['stopped, in a dirty tree', { code: null, error: 'stopped', stable: false }, { dirty: true }, 'unverified', 'stopped'],
  ['timed out, in a dirty tree', { code: null, timedOut: true, stable: false }, { dirty: true }, 'unverified', 'timed out']
]
for (const [what, run, tree, verdict, reason] of rows)
  test(`verdict and reason: ${what}`, () => {
    const r = { ...clean, ...run }
    assert.equal(verdictOf(r), verdict)
    assert.equal(reasonOf(r, tree), reason)
  })
