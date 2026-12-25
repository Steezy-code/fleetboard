// "Worth a look" as it is on screen, on a team's Ready card and in a console's Finish.
import '../support/renderer-env'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { WorthALook } from '@/fleet/WorthALook'
import { Body } from '@/fleet/InboxTray'
import { notLookedAt } from '@shared/mergeReview'

/** what is on the Ready card, as text */
const card = (ready: object) => text(createElement(Body, { item: { kind: 'ready', who: 'Ada', review: null, spend: {}, ready: { leadId: 'l', branch: 'fleet/x', summary: 'did it', commits: 1, files: ['a.ts'], at: 0, ...ready } } as any }))
const text = (e: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(e).replace(/<[^>]*>/g, '|').replace(/\|+/g, '|')

test('a card that says nothing was found has no such section, and one that nobody looked through for says that', () => {
  assert.doesNotMatch(card({ risks: [], risksUnread: [] }), /Worth a look/)
  // a card from before the diff was looked through: no rows would read as "nothing found"
  const old = 'This card is from an older version, which did not look through the changes.'
  assert.ok(card({}).includes(`|Worth a look|${old}|`), card({}))
  assert.ok(card({ risks: [] }).includes(old))
  // without a repository there are no changes to look through
  assert.doesNotMatch(card({ branch: '', commits: 0, files: [] }), /Worth a look/)
  assert.deepEqual(notLookedAt({ branch: 'b', risksUnread: ['x'] }), ['x'])
})

test('rows come in the order that was decided where they were made, as on the phone', () => {
  const at = (file: string) => ({ flag: 'large-deletion' as const, file, why: 'w' })
  const out = text(createElement(WorthALook, { risks: [at('z'), at('b'), at('c'), at('a'), at('d')], unread: [], open: () => null }))
  assert.equal(out, '|Worth a look|z|w|b|w|c|w|a|w|1 more|d|w|')
})

test('what was not read is said above the rows, with a name nobody can mistake', () => {
  const out = text(createElement(WorthALook, { risks: [{ flag: 'secrets-like', file: 'a\u202e.ts', why: 'adds what looks like an AWS key' }], unread: ['Not read, because git gives no text for it: b\u202e.bin.'], open: () => null }))
  assert.equal(out, '|Worth a look|Not read, because git gives no text for it: b\\u{202e}.bin.|a\\u{202e}.ts|adds what looks like an AWS key|')
  assert.equal(text(createElement(WorthALook, { risks: [], unread: [], open: () => null })), '')
})
