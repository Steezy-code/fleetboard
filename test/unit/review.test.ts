import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ipc } from '../support/renderer-env'
import { diffLines, reviewMessage, sameSpot } from '../../src/renderer/src/workbench/review'
const { DiffLines, sendReview, useReview } = await import('@/workbench/DiffView')
const { useApp } = await import('@/state/store')

const diff = ['diff --git a/x.sql b/x.sql', '--- a/x.sql', '+++ b/x.sql', '@@ -3,3 +3,3 @@ fn', ' keep', '--- old note', '+++ new', ' end', '\\ No newline at end of file', '@@ -20 +20,2 @@', ' a', '+b', ''].join('\n')

test('each line has the number it has in its file, even one that looks like a header', () => {
  assert.deepEqual(diffLines(diff).map((l) => [l.cls, l.line]), [
    ['meta', undefined], ['meta', undefined], ['meta', undefined],
    ['hunk', undefined], ['', 3], ['del', 4], ['add', 4], ['', 5], ['meta', undefined],
    ['hunk', undefined], ['', 20], ['add', 21], ['', undefined]
  ])
})
test('the message is one line and says where each comment is', () => {
  const m = reviewMessage([{ path: 'a.ts', line: 4, removed: false, code: '  let x', text: 'use\nconst' }, { path: 'b.ts', line: 9, removed: true, code: 'y()', text: 'why?' }])
  assert.ok(!m.includes('\n'))
  assert.match(m, /\(1\) a\.ts:4 `let x`: use const \(2\) b\.ts:9 \(removed line\) `y\(\)`: why\?$/)
})

test('a line knows its file, from the headers of a diff of several or as given for one', () => {
  const two = [diff, 'diff --git "a/o\u017c d.ts" "b/o\u017c d.ts"', '--- "a/o\u017c d.ts"', '+++ /dev/null', '@@ -1 +0,0 @@', '-gone'].join('\n')
  const at = diffLines(two).filter((l) => l.line).map((l) => l.path)
  assert.deepEqual([...new Set(at)], ['x.sql', 'o\u017c d.ts'])
  assert.deepEqual([...new Set(diffLines('@@ -1 +1 @@\n-a\n+b', 'only.ts').map((l) => l.path))], [undefined, 'only.ts'])
})
test('a name in git’s own lines is shown as it is elsewhere, and what people wrote as they wrote it', () => {
  const turned = 'src/\u202ests.a b.ts'
  const family = '\u{1f469}\u200d\u{1f467}'
  const text = [
    'commit abc', `    ${family} | 2 of us`, '',
    ` ${turned} | 2 +-`,
    `diff --git a/${turned} b/${turned}`, `rename from ${turned}`, `rename to ${turned}`, `--- a/${turned}\t`, `+++ b/${turned}\t`,
    '@@ -1 +1 @@', `-${family}`, `+${family}\u202e`,
    `diff --git a/${turned}.bin b/${turned}.bin`, `Binary files a/${turned}.bin and b/${turned}.bin differ`
  ].join('\n')
  const shown = renderToStaticMarkup(createElement(DiffLines, { text, review: 'names' })).replace(/<[^>]*>/g, '\n').split('\n').filter((l) => l.trim() && l !== '+').join('\n')
  const written = 'src/\\u{202e}sts.a b.ts'
  assert.equal(shown, text.replaceAll(turned, written).replaceAll('\t', '').replace('\n\n', '\n'))
  // a comment for the agent still goes to the file by its real name
  assert.equal(diffLines(text).find((l) => l.cls === 'add')?.path, turned)
})

test('a comment on a commit names it, and shows under that commit only', () => {
  const c = { path: 'a.ts', line: 1, removed: false, code: 'b', text: 'no', commit: 'abc1234' }
  assert.match(reviewMessage([c]), /a\.ts:1 in commit abc1234 `b`: no$/)
  const l = { text: '+b', cls: 'add' as const, line: 1, path: 'a.ts' }
  assert.deepEqual([sameSpot(c, l, 'abc1234'), sameSpot(c, l)], [true, false])
})

test('comments are cleared and said to be sent only once the console took them', async () => {
  const c = (text: string) => ({ path: 'a.ts', line: 1, removed: false, code: 'b', text })
  const toasts = () => (useApp.getState() as any).toasts.map((t: any) => t.text)
  const left = () => (useReview.getState().of.r ?? []).map((x) => x.text)
  const maya = { id: 'maya', name: 'Maya' }
  useReview.setState({ of: { r: [c('one'), c('two')] } })
  useApp.setState({ toasts: [] } as any)
  // paused, or asking something: main says no
  ipc.handle('pty:say', () => false)
  await sendReview('r', maya)
  assert.deepEqual(left(), ['one', 'two'])
  assert.match(toasts().join(), /Maya cannot take your comments now: it is still starting, paused, asking something or no longer running\. They are still here/)
  // on its way: pressed again it is not sent twice, and one written meanwhile is not lost
  let took!: (ok: boolean) => void
  ipc.calls.length = 0
  ipc.handle('pty:say', () => new Promise((r) => (took = r)))
  useApp.setState({ toasts: [] } as any)
  const sending = sendReview('r', maya)
  await sendReview('r', maya)
  useReview.setState((s) => ({ of: { r: [...s.of.r!, c('three')] } }))
  assert.deepEqual([left(), toasts()], [['one', 'two', 'three'], []])
  took(true)
  await sending
  assert.equal(ipc.callsTo('pty:say').length, 1)
  assert.match(String(ipc.callsTo('pty:say')[0]![1]), /one.*two/)
  assert.deepEqual([left(), toasts()], [['three'], ['Sent 2 comments to Maya']])
  // a Lead gets them as a message to its team
  await sendReview('r', maya, async () => false)
  assert.deepEqual(left(), ['three'])
  await sendReview('r', maya, async () => true)
  assert.deepEqual(left(), [])
})
