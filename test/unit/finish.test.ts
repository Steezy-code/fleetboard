// A console's Finish commits what is not committed yet, and then merges or pushes. Only what was on screen, with just that commit.
import '../support/renderer-env'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { headerOf, movedOn, noInto, noPull, waits } from '@/panels/FinishPanel'
import { goesAlong } from '@/orchestration/fleet'

const seen = { branch: 'solo/x', head: 'one', parents: ['zero'], into: 'main', onto: 'mine', commits: ['a'], diff: '', risks: [], risksUnread: [], to: [], own: 0 }
const now = { ...seen, head: 'two', parents: ['one'], commits: ['b', 'a'] }

test('after the panel’s own commit, only that commit on the one that was shown goes on', () => {
  assert.equal(movedOn(seen, now, 'Maya'), '')
  const other = 'Your files were committed, but Maya committed something else meanwhile. Look at the changes again, then retry.'
  // the last commit was amended first: as many commits as expected, and one of them was never shown
  assert.equal(movedOn(seen, { ...now, parents: ['amended'] }, 'Maya'), other)
  assert.equal(movedOn(seen, { ...now, parents: ['one', 'merged'] }, 'Maya'), other)
  assert.equal(movedOn(seen, { ...now, branch: 'production' }, 'Maya'), 'Your files were committed, but the worktree is now on production, not solo/x. Look again, then retry.')
  assert.equal(movedOn(seen, { ...now, into: 'dev' }, 'Maya'), 'Your files were committed, but your checkout is now on dev, not main. Look again, then retry.')
  assert.equal(movedOn(seen, { ...now, onto: 'other' }, 'Maya'), 'Your files were committed, but your checkout has moved to another commit meanwhile. Look at the changes again, then retry.')
})

test('what the panel’s own commit brought is said before it is merged, once, with the way on', () => {
  const risk = (file: string) => ({ flag: 'secrets-like' as const, file, why: 'adds what looks like an AWS key' })
  assert.equal(waits(seen, now, 'merge'), '')
  const found = { ...now, risks: [risk('pay.ts')] }
  assert.equal(waits(seen, found, 'merge'), 'Your files are committed, but nothing is merged yet. New under “Worth a look”: pay.ts. Click Merge to go on.')
  assert.equal(waits(seen, found, 'pr'), 'Your files are committed, but nothing is pushed yet. New under “Worth a look”: pay.ts. Click Open draft PR to go on.')
  assert.equal(waits(found, found, 'merge'), '', 'the second click')
  assert.equal(waits(found, { ...found, risks: [risk('b\u202e.ts'), risk('pay.ts')], risksUnread: ['x'] }, 'merge'), 'Your files are committed, but nothing is merged yet. New under “Worth a look”: b\\u{202e}.ts, something that was not read. Click Merge to go on.')
  // the pull request cannot be opened after all, and the panel says why below: what is new is said all the same
  assert.equal(waits(seen, { ...found, unread: 'No.' }, 'pr'), 'Your files are committed, but nothing is pushed yet. New under “Worth a look”: pay.ts.')
  assert.match(waits(seen, { ...now, risks: 'abcdefgh'.split('').map(risk) }, 'merge'), /: a, b, c, d, e, f and 2 more\. Click/)
})

test('what stops a pull request is not said to leave the merge open where there is no branch to merge into', () => {
  assert.equal(noPull(seen), '')
  assert.equal(noPull({ ...seen, unread: 'No.' }), 'You can merge this, but not open a pull request. No.')
  assert.equal(noPull({ ...seen, unread: 'No.', into: '' }), 'No.')
})

test('where your checkout is at no branch, or at one without a commit, nothing can go into it, and that is said', () => {
  assert.equal(noInto(seen), '')
  assert.equal(noInto({ ...seen, into: '' }), 'no branch: your checkout has a detached HEAD')
  assert.equal(noInto({ ...seen, onto: '' }), 'main, which has no commit yet')
})

test('a row finds its file among those shown, by either name of one that moved', () => {
  const diff = [
    ' a.ts | 1 +', '',
    'diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -0,0 +1 @@', '+diff --git a/x b/x',
    'diff --git a/test/b.test.ts b/old/b.ts', 'similarity index 100%', 'rename from test/b.test.ts', 'rename to old/b.ts',
    'diff --git a/ö c.ts b/ö c.ts', '--- a/ö c.ts\t', '+++ b/ö c.ts\t', '@@ -0,0 +1 @@', '+y'
  ].join('\n')
  assert.deepEqual(['a.ts', 'test/b.test.ts', 'old/b.ts', 'ö c.ts', 'x', 'not-shown.ts'].map((f) => headerOf(diff, f)), [0, 1, 1, 2, -1, -1])
})

test('commits of the user’s own that a push takes along are counted in words', () => {
  assert.equal(goesAlong(0), '')
  assert.equal(goesAlong(1), ' 1 commit of your own that is not on origin goes up with it.')
  assert.equal(goesAlong(12), ' 12 commits of your own that are not on origin go up with it.')
})
