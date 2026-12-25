// The day as one document: exact Markdown from a fixed input, and what of the Night log goes into it. The
// words in it are the agents' and other people's, and the app renders them, so they have to stay words.
import { ipc } from '../support/renderer-env'
import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Marked } from 'marked'
import { digestMarkdown, loggedOn, type Digest } from '@shared/digest'
import { dayKey } from '@shared/time'
import type { JournalEntry } from '@shared/types'

// a zone where the clocks change, whatever the machine's own is
process.env.TZ = 'America/Chicago'
process.env.FLEETBOARD_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-digest-'))
const journal = await import('../../src/main/journal')

const NOTHING: Digest = { date: '2026-12-25', merged: [], waiting: [], checks: { passed: 0, failed: 0, unverified: 0 }, spend: [], notices: 0 }

test('a full day is a heading for each part, in this order', () => {
  const day: Digest = {
    date: '2026-12-25',
    merged: [
      { title: 'Add CSV export', files: 4, added: 120, removed: 30 },
      { title: 'Fix the date filter', files: 1, added: 0, removed: 7 }
    ],
    waiting: ['Lead asks: Which format first?', 'CI checks failed: PR #9 Totals'],
    checks: { passed: 3, failed: 1, unverified: 2 },
    spend: [
      { agent: 'Claude', tokens: 1_240_000 },
      { agent: 'Codex', tokens: 86_000 }
    ],
    notices: 3
  }
  assert.equal(
    digestMarkdown(day),
    `# Digest 2026-12-25

Oracle pointed something out 3 times.

## Merged

- Add CSV export: 4 files, +120 −30
- Fix the date filter: 1 file, +0 −7

## Waiting on you

- Lead asks\\: Which format first\\?
- CI checks failed\\: PR \\#9 Totals

## Checks

3 passed, 1 failed, 2 unverified

## Spend

In all projects on this computer, not only this one. Cache reads are not counted.

- Claude: 1.2M tokens
- Codex: 86K tokens
`
  )
})

test('a part with nothing in it is left out, and a day with nothing at all is one line', () => {
  assert.equal(digestMarkdown(NOTHING), 'Nothing to report today.')
  assert.equal(digestMarkdown({ ...NOTHING, spend: [{ agent: 'Claude', tokens: 0 }] }), 'Nothing to report today.')
  assert.equal(digestMarkdown({ ...NOTHING, checks: { passed: 0, failed: 1, unverified: 0 } }), '# Digest 2026-12-25\n\n## Checks\n\n1 failed\n')
  assert.equal(digestMarkdown({ ...NOTHING, notices: 1 }), '# Digest 2026-12-25\n\nOracle pointed something out once.\n')
})

test('a size the Night log does not have is left out, not given as 0', () => {
  const merged = [
    { title: 'a', files: 2, added: null, removed: null },
    { title: 'b', files: null, added: null, removed: null }
  ]
  assert.equal(digestMarkdown({ ...NOTHING, merged }), '# Digest 2026-12-25\n\n## Merged\n\n- a: 2 files\n- b\n')
})

const HOSTILE = [
  '# Heading',
  'x\n# Heading',
  'x\r\n\r\n## Heading\u2028# Heading',
  'x\n===',
  '[click](https://evil.example/x)',
  '![](https://evil.example/pixel.png)',
  '<img src="https://evil.example/pixel.png">',
  '<b onclick="x()">bold</b> <!-- gone -->',
  'https://evil.example www.evil.example me@evil.example <https://evil.example>',
  '[[Secret note]]',
  '[ref]: https://evil.example',
  '**bold** _it_ ~~no~~ `code` \\# &lt;b&gt; | a | b |',
  '- [x] done',
  '1. one',
  '\\'
]

test('no words of others can be a heading, a link, a picture or HTML', () => {
  const marked = new Marked({ gfm: true })
  const decode = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
  for (const words of HOSTILE) {
    const md = digestMarkdown({ ...NOTHING, merged: [{ title: words, files: null, added: null, removed: null }], waiting: [words] })
    // the vault's own link, which the app's renderer knows and plain Markdown does not
    assert.ok(!md.includes('[['), words)
    const html = marked.parse(md, { async: false })
    assert.deepEqual([...html.matchAll(/<(\w+)/g)].map((m) => m[1]), ['h1', 'h2', 'ul', 'li', 'h2', 'ul', 'li'], `${words}\n${html}`)
    for (const [, li = ''] of html.matchAll(/<li>([\s\S]*?)<\/li>/g)) assert.equal(decode(li).trim(), words.replace(/\s+/g, ' ').trim(), 'and they read as they were written')
  }
})

test('words of others are one line of 140 characters at most, and no character is cut in two', () => {
  const line = (title: string) => digestMarkdown({ ...NOTHING, merged: [{ title, files: null, added: null, removed: null }] }).split('\n')[4]!
  assert.equal(line('a'.repeat(140)), `- ${'a'.repeat(140)}`)
  assert.equal(line('a'.repeat(141)), `- ${'a'.repeat(139)}…`)
  assert.equal(line('😀'.repeat(200)), `- ${'😀'.repeat(139)}…`)
  // it turns round what comes after it, and a control character is nothing to read
  assert.equal(line('safe\u202egnp.exe\u0007\u001b[2J'), '- safe gnp\\.exe \\[2J')
})

// ---- what of the Night log goes into it

const HERE = 'C:/code/app'
const at = (day: number, h: number, m = 0) => new Date(2026, 10, day, h, m).getTime()
const entry = (e: Partial<JournalEntry>): JournalEntry => ({ at: at(1, 12), kind: 'check', text: '', project: HERE, ...e })
const merge = (commit: string, more: object = {}, when = at(1, 12)) => entry({ at: when, kind: 'fleet.merge', detail: { branch: 'fleet/x', into: 'main', commit, files: 2, title: commit, added: 5, removed: 1, ...more } })
const check = (verdict: unknown, when = at(1, 12)) => entry({ at: when, detail: { verdict } })

test('merges are listed as they came, and one that was undone is not merged', () => {
  const got = loggedOn([merge('c3', {}, at(1, 15)), entry({ kind: 'fleet.undo', at: at(1, 14), detail: { commit: 'c2' } }), merge('c2', {}, at(1, 13)), merge('c1')], HERE, '2026-11-01')
  assert.deepEqual(got.merged, [
    { title: 'c1', files: 2, added: 5, removed: 1 },
    { title: 'c3', files: 2, added: 5, removed: 1 }
  ])
  // "already in main": there was no merge
  assert.deepEqual(loggedOn([merge('')], HERE, '2026-11-01').merged, [])
})

test('only this project’s entries count: not another’s, nor one that names no project', () => {
  const elsewhere = [merge('a'), check('passed'), entry({ kind: 'notice.shown' })].flatMap((e) => [{ ...e, project: 'C:/code/other' }, { ...e, project: undefined }])
  assert.deepEqual(loggedOn([...elsewhere, check('failed'), entry({ kind: 'notice.shown' })], HERE, '2026-11-01'), { merged: [], checks: { passed: 0, failed: 1, unverified: 0 }, notices: 1 })
})

test('the day is from midnight to midnight on the user’s clock, also when that is 25 hours', () => {
  const day = [check('failed', at(1, 0) - 1), check('passed', at(1, 0)), check('passed', at(1, 23, 59)), check('failed', at(2, 0))]
  assert.equal(at(2, 0) - at(1, 0), 25 * 3_600_000, 'the clocks go back that night')
  assert.deepEqual(loggedOn(day, HERE, '2026-11-01').checks, { passed: 2, failed: 0, unverified: 0 })
})

test('an entry that is torn or made up costs its own figures, and nothing else', () => {
  const odd = [
    ...['__proto__', 'constructor', '', 7, null, undefined].map((v) => check(v)),
    ...[undefined, null, 'x', 7, []].map((detail) => entry({ kind: 'fleet.merge', detail: detail as never })),
    entry({ kind: 'check', detail: undefined }),
    entry({ kind: 'fleet.undo', detail: undefined }),
    entry({ at: Infinity })
  ]
  assert.deepEqual(loggedOn(odd, HERE, '2026-11-01'), { merged: [], checks: { passed: 0, failed: 0, unverified: 7 }, notices: 0 })
  const merged = (more: object) => loggedOn([merge('c', more)], HERE, '2026-11-01').merged
  assert.deepEqual(merged({ files: '9', added: -1, removed: null, title: ' ' }), [{ title: 'fleet/x', files: null, added: null, removed: null }])
  // an entry from before the title and the lines were written
  assert.deepEqual(merged({ title: undefined, added: undefined, removed: undefined }), [{ title: 'fleet/x', files: 2, added: null, removed: null }])
  assert.deepEqual(merged({ title: { toString: 1 }, branch: {} }), [{ title: 'a branch', files: 2, added: 5, removed: 1 }])
})

test('a project in a very deep folder is found, though an entry keeps only the start of its path', () => {
  const deep = `${HERE}/${'d'.repeat(250)}`
  journal.append({ kind: 'check', text: 'x', project: deep, detail: { verdict: 'passed' } })
  assert.equal(loggedOn(journal.read(), deep, dayKey(Date.now())).checks.passed, 1)
})

// ---- the tile

const { useApp } = await import('@/state/store')
const { useInbox } = await import('@/fleet/inboxModel')
const { writeDigest } = await import('@/fleet/digest')

const ws = (id: string) => ({ id, name: id, nodes: [], groups: [], wires: [], ink: [], camera: { x: 0, y: 0, zoom: 1 }, extras: {} })
const board = (id: string) => ({ schema: 1, id, name: id, path: HERE, activeWorkspaceId: 'w1', lastOpened: 0, extras: {}, workspaces: [ws('w1'), ws('w2')] })
const tiles = () => useApp.getState().project!.workspaces.flatMap((w) => w.nodes.map((n) => ({ ...n, on: w.id })))
let log: JournalEntry[] = []
let said: string[] = []
const today = () => dayKey(Date.now())

beforeEach(() => {
  ipc.reset()
  log = []
  said = []
  useApp.setState({ project: board('p') as never, toast: (t: string) => void said.push(t) } as never)
  useInbox.setState({ items: [], front: null })
  ipc.handle('journal:read', (q: { kind: string }) => log.filter((e) => e.kind === q.kind))
  ipc.handle('usage:tokens', () => ({ days: [] }))
})

test('the digest is one tile for each day: asked for again, it is brought up to date where it is', async () => {
  assert.equal(await writeDigest(), true)
  const [first] = tiles()
  assert.equal(first?.type, 'doc')
  assert.equal(first?.title, `Digest ${today()}`)
  assert.equal(first?.data.markdown, 'Nothing to report today.')
  await new Promise((r) => setTimeout(r, 100))
  assert.deepEqual(useApp.getState().selection, [first!.id], 'and it is shown')

  log = [check('passed', Date.now())]
  useApp.getState().switchWorkspace('w2')
  const other = useApp.getState().addNode({ type: 'note' })
  useApp.getState().enterFocus(other)
  assert.equal(await writeDigest(), true)
  assert.deepEqual(tiles().map((n) => [n.id, n.on]), [[first!.id, 'w1'], [other, 'w2']], 'the same tile')
  assert.match(tiles()[0]!.data.markdown, /1 passed/)
  assert.equal(useApp.getState().project!.activeWorkspaceId, 'w1')
  // and from a tile that fills the screen in the same workspace
  useApp.getState().enterFocus(useApp.getState().addNode({ type: 'note' }))
  assert.equal(await writeDigest(), true)
  await new Promise((r) => setTimeout(r, 100))
  assert.deepEqual([useApp.getState().focusedNode, useApp.getState().selection], [null, [first!.id]])

  useApp.getState().updateNodeData(first!.id, { digest: '2026-01-01' })
  assert.equal(await writeDigest(), true)
  assert.equal(tiles().filter((n) => n.type === 'doc').length, 2, 'yesterday’s is left as it was')
})

test('what waits is the Inbox in its own words and order, without what a console asks, and today’s tokens leave out cache reads', async () => {
  const base = { since: 0, actions: [] }
  useInbox.setState({
    items: [
      { ...base, kind: 'notice', tone: 'info', key: 'away:1', who: 'While you were away', sub: '47 min', head: '', lines: [] },
      { ...base, kind: 'notice', tone: 'info', key: 'merged:c1', who: 'Fleetboard', sub: 'c1', head: 'merged the team\'s work into main', lines: [] },
      { ...base, kind: 'approval', key: 'a', who: 'Maya', sub: 'Claude Code', approval: { title: 'Run `curl -H "Authorization: Bearer sk-live-123" https://api.example`? [y/N]', options: [] }, context: [], why: null, note: null, team: null, rules: [] },
      { ...base, kind: 'approval', key: 'b', who: 'Rafa', sub: 'Codex', approval: null, context: [], why: null, note: null, team: null, rules: [] },
      { ...base, kind: 'ask', key: 'c', who: 'Lead', sub: 'Lead', progress: '', ask: { id: 'q', from: 'l', question: 'Which format first', options: [], at: 0 } },
      { ...base, kind: 'notice', tone: 'danger', key: 'ci', who: 'CI', sub: 'PR 9 Totals', head: 'checks failed', lines: [] }
    ] as never
  })
  const tot = (input: number, cacheRead: number) => ({ input, output: 100, cacheCreate: 100, cacheRead, total: input + 200 + cacheRead })
  const none = { input: 0, output: 0, cacheCreate: 0, cacheRead: 0, total: 0 }
  ipc.handle('usage:tokens', () => ({ days: [{ date: '2026-01-01', claude: tot(9_000_000, 0), codex: none, gemini: none }, { date: today(), claude: tot(4800, 900_000), codex: none, gemini: none }] }))
  await writeDigest()
  const md: string = tiles()[0]!.data.markdown
  assert.deepEqual(md.split('\n').filter((l) => l.startsWith('- ')), [
    '- Maya asks',
    '- Rafa is waiting for you',
    '- Lead asks\\: Which format first',
    '- CI checks failed\\: PR 9 Totals',
    '- Claude: 5.0K tokens'
  ])
})

test('a Night log that cannot be read is not an empty one: that is said, and the digest there is stays as it was', async () => {
  ipc.handle('journal:read', journal.read)
  journal.append({ kind: 'check', text: 'x', project: HERE, detail: { verdict: 'passed' } })
  assert.equal(await writeDigest(), true)
  const right = tiles()[0]!.data.markdown
  assert.match(right, /1 passed/)

  // a folder in the place of the day's file: it is there, and it cannot be read
  const file = path.join(process.env.FLEETBOARD_HOME!, 'journal', `${today()}.jsonl`)
  fs.renameSync(file, `${file}.aside`)
  fs.mkdirSync(file)
  assert.equal(await writeDigest(), false)
  assert.match(said.join(), /^The digest could not be written: /)
  assert.deepEqual(tiles().map((n) => n.data.markdown), [right])

  fs.rmdirSync(file)

  // nor is one that is too large to read
  said = []
  fs.writeFileSync(file, '')
  fs.truncateSync(file, 17 * 1024 * 1024)
  assert.equal(await writeDigest(), false)
  assert.deepEqual(said, [`The digest could not be written: The Night log of ${today()} is too large to read in full.`])
  assert.deepEqual(tiles().map((n) => n.data.markdown), [right])

  fs.rmSync(file)
  assert.equal(await writeDigest(), true)
  assert.equal(tiles()[0]!.data.markdown, 'Nothing to report today.', 'no file is a day on which nothing was logged')
})

test('when something cannot be read, or another board is open by then, no digest is made', async () => {
  ipc.handle('usage:tokens', () => Promise.reject(new Error('no logs')))
  assert.equal(await writeDigest(), false)
  assert.deepEqual(said, ['The digest could not be written: no logs'])
  ipc.handle('usage:tokens', () => {
    useApp.setState({ project: board('other') as never })
    return { days: [] }
  })
  assert.equal(await writeDigest(), false)
  assert.equal(tiles().length, 0)
})
