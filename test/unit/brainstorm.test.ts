// Oracle's brainstorm: which requests start one, turning the panel's replies into ideas, and the files
// those ideas cite.
import { ipc } from '../support/renderer-env'
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const { brainstormTopic, coerceIdeas, coerceEvidence, evidenceShown, rankTies, startBrainstorm } = await import('@/voice/helm/brainstorm')
const { default: BrainstormNode } = await import('@/nodes/BrainstormNode')
const { lineRange } = await import('@/workbench/CodeEditor')
const { newWorkspace, useApp } = await import('@/state/store')

beforeEach(() => {
  ipc.reset()
  useApp.setState({ project: null })
})
test('"brainstorm …" requests give their topic; other requests do not', () => {
  assert.equal(brainstormTopic('brainstorm onboarding for new users'), 'onboarding for new users')
  assert.equal(brainstormTopic("let's brainstorm about the pricing page?"), 'the pricing page')
  assert.equal(brainstormTopic('Brainstorm ideas for faster imports'), 'faster imports')
  assert.equal(brainstormTopic('brainstorm: offline mode'), 'offline mode')
  assert.equal(brainstormTopic('can we brainstorm ways to cut build time'), 'cut build time')
  assert.equal(brainstormTopic('brainstorm'), null)
  assert.equal(brainstormTopic('what did the brainstorm say'), null)
  assert.equal(brainstormTopic('spawn two agents'), null)
})

test("the panel's JSON becomes ideas: clipped, effort and impact checked, unknown panelists dropped", () => {
  const ideas = coerceIdeas(
    [
      { title: 'Stream big exports', pitch: 'Write rows as they are read.', why: 'Large tables time out today.', effort: 'small', impact: 4, from: ['pragmatist', 'Critic', 'someone'] },
      { title: 'No pitch here' },
      { title: 'Export to Sheets', description: 'One click to a Google Sheet.', effort: 'XL', impact: 9 }
    ],
    'wildcard'
  )
  assert.equal(ideas.length, 2)
  assert.deepEqual([ideas[0].effort, ideas[0].impact, ideas[0].from], ['S', 4, ['pragmatist', 'critic']])
  assert.equal(ideas[1].pitch, 'One click to a Google Sheet.')
  assert.equal(ideas[1].effort, undefined, 'XL is not an effort size')
  assert.equal(ideas[1].impact, undefined, 'impact is 1-5')
  assert.deepEqual(ideas[1].from, ['wildcard'], 'the panelist who sent it')
  assert.deepEqual(coerceIdeas({ ideas: [{ title: 'A', pitch: 'b' }] }).length, 1, 'an {ideas: [...]} wrapper works too')
})

// ---------------------------------------------------------------- evidence

/** Files the fake project has; everything else is not there. */
const REPO = ['src/a.ts', 'src/b.ts', 'README.md']

/**
 * A whole brainstorm against a fake CLI: what each panelist replies (by the words that name it in the
 * prompt) and what Oracle's merge replies. Resolves to the finished card's ideas.
 */
async function brainstorm(panel: Partial<Record<'pragmatist' | 'wild card' | 'critic', unknown[]>>, merge: (prompt: string) => unknown, stat?: (p: string) => unknown) {
  const ws = newWorkspace('w')
  useApp.setState({ project: { schema: 1, id: 'p', name: 'p', path: '/tmp/p', activeWorkspaceId: ws.id, lastOpened: 0, extras: {}, workspaces: [ws] } as any })
  const prompts: string[] = []
  ipc.handle('cli:run', ({ prompt }: any) => {
    prompts.push(prompt)
    const who = /^You are the (pragmatist|wild card|critic)/.exec(prompt)?.[1] as keyof typeof panel | undefined
    const reply = who ? (panel[who] ?? []) : merge(prompt)
    return { code: 0, text: typeof reply === 'string' ? reply : JSON.stringify(reply) }
  })
  ipc.handle('fs:stat', stat ?? ((p: string) => (REPO.some((f) => p === `/tmp/p/${f}`) ? { size: 1, mtime: 1, dir: false } : p === '/tmp/p/src' ? { size: 0, mtime: 1, dir: true } : null)))
  const id = startBrainstorm('faster imports')
  assert.ok(id)
  const data = () => (useApp.getState().project as any).workspaces[0].nodes.find((n: any) => n.id === id).data
  for (let i = 0; i < 400 && !['done', 'failed'].includes(data().status); i++) await new Promise((r) => setTimeout(r, 5))
  assert.equal(data().status, 'done')
  return { ideas: data().ideas as any[], prompts, stats: ipc.callsTo('fs:stat').map(([p]) => p as string) }
}

/** The ideas a merge prompt lists, as Oracle would read them. */
const listed = (prompt: string): any[] => JSON.parse(prompt.slice(prompt.indexOf('Ideas:\n') + 7))

test('every panelist is asked for the files each idea rests on', async () => {
  const { prompts } = await brainstorm({ pragmatist: [{ title: 'A', pitch: 'a' }] }, () => [])
  for (const who of ['pragmatist', 'wild card', 'critic']) {
    const p = prompts.find((x) => x.startsWith(`You are the ${who}`))
    assert.ok(p, who)
    assert.match(p, /"evidence":\[\{"file":"[^"]+","line":<[^>]+>\}\]/, who)
  }
})

test('evidence is data: only paths inside the project survive, and a line only when it is one', () => {
  for (const junk of [undefined, null, 'src/a.ts', 7, {}, [null, 4, [], {}, { file: 9 }, { file: '' }, { file: '  ' }, { file: '.' }]]) assert.deepEqual(coerceEvidence(junk), [])
  const outside = ['/etc/passwd', 'C:\\Windows\\win.ini', 'C:/x.ts', 'c:x.ts', '\\\\host\\share\\x', '//host/x', '../secret', 'src/../../secret', '..\\..\\secret', 'https://example.com/a.ts', 'https://example.com:80', 'file:///etc/passwd', '~/x']
  for (const file of [...outside, 'src/a.ts\u0000.png', 'src/a.ts\nb', 'x/'.repeat(200) + 'a.ts']) assert.deepEqual(coerceEvidence([{ file, line: 1 }]), [], file)
  assert.deepEqual(coerceEvidence([{ file: 'src\\main\\cli.ts', line: 12 }, { file: './src/lib/../b.ts' }]), [{ file: 'src/main/cli.ts', line: 12 }, { file: 'src/b.ts' }])
  for (const line of [0, -3, 1.5, NaN, Infinity, 1e12, '12; rm', true, [5], {}, null]) assert.deepEqual(coerceEvidence([{ file: 'src/a.ts', line }]), [{ file: 'src/a.ts' }], String(line))
  assert.deepEqual(coerceEvidence([{ file: 'src/a.ts', line: '12' }]), [{ file: 'src/a.ts', line: 12 }])
  assert.deepEqual(coerceEvidence([{ file: 'src/a.ts:42' }, { file: 'src/a.ts', line: 42 }]), [{ file: 'src/a.ts', line: 42 }], 'a line written into the path is the same place')
  assert.deepEqual(coerceEvidence([{ file: 'src/v2:7-20' }]), [{ file: 'src/v2', line: 7 }])
  assert.deepEqual(coerceEvidence([{ file: 'src/a.ts#L42' }, { file: 'src/b.ts#L42-L50' }, { file: 'c#/a.ts:3' }]), [{ file: 'src/a.ts', line: 42 }, { file: 'src/b.ts', line: 42 }, { file: 'c#/a.ts', line: 3 }])
  assert.equal(coerceEvidence(Array.from({ length: 50 }, (_, i) => ({ file: 'src/a.ts', line: i + 1 }))).length, 6)
})

test('merged duplicates keep the evidence of every idea that went into them', async () => {
  const { ideas } = await brainstorm(
    {
      pragmatist: [{ title: 'Stream imports', pitch: 'p', evidence: [{ file: 'src/a.ts', line: 3 }] }],
      critic: [{ title: 'Imports load it all', pitch: 'c', evidence: [{ file: 'src/a.ts', line: 3 }, { file: 'src/b.ts' }] }]
    },
    // Oracle naming a file of its own adds nothing: only what the panel cited counts
    (prompt) => [{ title: 'Stream the import', pitch: 'm', from: ['pragmatist', 'critic'], ids: [...listed(prompt).map((i) => i.id), 99, 'x', null], evidence: [{ file: 'README.md' }] }]
  )
  assert.equal(ideas.length, 1)
  assert.equal(ideas[0].title, 'Stream the import')
  assert.deepEqual(ideas[0].evidence, [{ file: 'src/a.ts', line: 3 }, { file: 'src/b.ts' }])
  assert.equal(ideas[0].unverified, undefined)
})

test('the evidence of merged duplicates is capped at six', async () => {
  const cite = (from: number) => Array.from({ length: 5 }, (_, i) => ({ file: 'src/a.ts', line: from + i }))
  const { ideas } = await brainstorm({ pragmatist: [{ title: 'A', pitch: 'a', evidence: cite(1) }], critic: [{ title: 'B', pitch: 'b', evidence: cite(20) }] }, () => [{ title: 'AB', pitch: 'm', ids: [1, 2] }])
  assert.deepEqual(ideas[0].evidence.map((e: any) => e.line), [1, 2, 3, 4, 5, 20])
})

test('a merge reply that names no ids still finds an idea by its title', async () => {
  const { ideas } = await brainstorm({ pragmatist: [{ title: 'Stream imports', pitch: 'p', evidence: [{ file: 'src/a.ts' }] }] }, () => [{ title: 'stream imports', pitch: 'm' }])
  assert.equal(ideas[0].pitch, 'm')
  assert.deepEqual(ideas[0].evidence, [{ file: 'src/a.ts' }])
})

test("a merged idea never takes the evidence of a panelist it is not from", async () => {
  const panel = {
    // a panelist does not get to say an idea is someone else's
    pragmatist: [{ title: 'Same title', pitch: 'p', from: ['critic'], evidence: [{ file: 'src/a.ts' }] }],
    critic: [{ title: 'Same title', pitch: 'c', evidence: [{ file: 'src/b.ts' }] }]
  }
  const merged = async (idea: object) => (await brainstorm(panel, () => [{ pitch: 'm', ...idea }])).ideas[0].evidence.map((e: any) => e.file)
  assert.deepEqual(await merged({ title: 'Reworded', from: ['critic'], ids: [1] }), [], 'the wrong id')
  assert.deepEqual(await merged({ title: 'Reworded', from: ['critic'], ids: [1, 2] }), ['src/b.ts'])
  assert.deepEqual(await merged({ title: 'Same title', from: ['critic'] }), ['src/b.ts'], 'by title, only from the one named')
  assert.deepEqual(await merged({ title: 'Reworded', ids: [1, 2] }), ['src/a.ts', 'src/b.ts'], 'no panelist named: the ids stand')
})

test('only a whole number is an id', async () => {
  const merged = async (ids: unknown[]) => (await brainstorm({ pragmatist: [{ title: 'A', pitch: 'a', evidence: [{ file: 'src/a.ts' }] }, { title: 'B', pitch: 'b', evidence: [{ file: 'src/b.ts' }] }] }, () => [{ title: 'Reworded', pitch: 'm', ids }])).ideas[0].evidence.map((e: any) => e.file)
  assert.deepEqual(await merged([true, [2], '', null, 1.5, '2x', {}]), [])
  assert.deepEqual(await merged(['2']), ['src/b.ts'])
})

test('an idea whose every cited file is missing is unverified; a missing file next to a real one is dropped', async () => {
  const { ideas, stats } = await brainstorm(
    {
      pragmatist: [
        { title: 'Made up', pitch: 'p', evidence: [{ file: 'src/nope.ts', line: 1 }, { file: 'src' }] },
        { title: 'Half right', pitch: 'p', evidence: [{ file: 'src/nope.ts' }, { file: 'src/a.ts' }] },
        { title: 'Cites nothing', pitch: 'p' },
        { title: 'Outside', pitch: 'p', evidence: [{ file: '../../etc/passwd' }, { file: '/etc/passwd' }] }
      ]
    },
    () => 'not json' // no merge: the panel's own ideas stand
  )
  const by = Object.fromEntries(ideas.map((i) => [i.title, i]))
  assert.deepEqual([by['Made up'].unverified, by['Made up'].evidence], [true, []])
  assert.deepEqual([by['Half right'].unverified, by['Half right'].evidence], [undefined, [{ file: 'src/a.ts' }]])
  assert.equal(by['Cites nothing'].unverified, true)
  assert.equal(by['Outside'].unverified, true)
  assert.deepEqual(stats.sort(), ['/tmp/p/src', '/tmp/p/src/a.ts', '/tmp/p/src/nope.ts'], 'each file asked about once, and never one outside the project')
})

test('a check that fails counts as not found', async () => {
  const { ideas } = await brainstorm({ critic: [{ title: 'A', pitch: 'a', evidence: [{ file: 'src/a.ts' }] }] }, () => 'not json', () => {
    throw new Error('EIO')
  })
  assert.equal(ideas[0].unverified, true)
})

test('at an equal score ideas with evidence come first; a better score still wins', async () => {
  const { ideas } = await brainstorm(
    {
      'wild card': [
        { title: 'plain 1', pitch: 'p', effort: 'S', impact: 3 },
        { title: 'cited 1', pitch: 'p', effort: 'S', impact: 3, evidence: [{ file: 'src/a.ts' }] },
        { title: 'plain 2', pitch: 'p', effort: 'S', impact: 3 },
        { title: 'cited 2', pitch: 'p', effort: 'S', impact: 3, evidence: [{ file: 'src/b.ts' }] },
        { title: 'best', pitch: 'p', effort: 'S', impact: 5 },
        { title: 'worst', pitch: 'p', effort: 'L', impact: 1, evidence: [{ file: 'src/a.ts' }] }
      ]
    },
    () => 'not json'
  )
  assert.deepEqual(ideas.map((i) => i.title), ['best', 'cited 1', 'cited 2', 'plain 1', 'plain 2', 'worst'])
})

test("Oracle's order stands except between neighbours with the same score", () => {
  const idea = (id: string, impact: number, cited: boolean) => ({ id, title: id, pitch: 'p', effort: 'S' as const, impact, from: [], evidence: cited ? [{ file: 'src/a.ts' }] : [], unverified: !cited || undefined })
  const order = rankTies([idea('a', 2, false), idea('b', 4, false), idea('c', 4, true), idea('d', 2, true)]).map((i) => i.id)
  assert.deepEqual(order, ['a', 'c', 'b', 'd'])
})

const card = (idea: Record<string, unknown>) =>
  renderToStaticMarkup(createElement(BrainstormNode as any, { node: { id: 'n', type: 'brainstorm', data: { topic: 'T', status: 'done', panel: [], startedAt: 0, ideas: [{ id: 'i', title: 'A', pitch: 'a', from: [], ...idea }] } } }))
const chips = (html: string) => [...html.matchAll(/<button class="bs-cite"[^>]*>([^<]*)</g)].map((m) => m[1])

test('the card shows up to three file:line chips, or says no file was cited', () => {
  const html = card({ evidence: [{ file: 'src/a.ts', line: 12 }, { file: 'src/b.ts' }, { file: 'README.md', line: 1 }, { file: 'src/a.ts', line: 90 }] })
  assert.deepEqual(chips(html), ['src/a.ts:12', 'src/b.ts', 'README.md:1'])
  assert.doesNotMatch(html, /No file cited/)
  assert.match(card({ evidence: [], unverified: true }), /<span title="It cites no file found in this project">No file cited<\/span>/)
})

test('a file name with characters that turn or hide it is written out, so it does not read as another file', () => {
  const html = card({ evidence: [{ file: 'src/\u202est.piks', line: 4 }, { file: 'src/a\u200b.ts' }] })
  assert.deepEqual(chips(html), ['src/\\u{202e}st.piks:4', 'src/a\\u{200b}.ts'])
  assert.doesNotMatch(html, /[\u202e\u200b]/, 'nor in what a chip says when pointed at')
})

test('a card saved before ideas carried evidence shows neither', () => {
  assert.doesNotMatch(card({}), /No file cited|bs-cite/)
  assert.equal(evidenceShown({ id: 'i', title: 'A', pitch: 'a', from: [] }), null)
})

test('a saved card is read as carefully as a reply', () => {
  assert.deepEqual(chips(card({ evidence: [{ file: '../../etc/passwd' }, { file: 'src/a.ts', line: 2 }, null] })), ['src/a.ts:2'])
  assert.match(card({ evidence: 'src/a.ts' }), /No file cited/)
})

test('the editor finds a cited line, and the last one when the file is shorter', () => {
  const text = 'one\ntwo\nthree'
  const at = (line: number) => {
    const r = lineRange(text, line)
    return [r.line, text.slice(r.start, r.end)]
  }
  assert.deepEqual(at(1), [1, 'one'])
  assert.deepEqual(at(2), [2, 'two'])
  assert.deepEqual(at(3), [3, 'three'])
  assert.deepEqual(at(500), [3, 'three'])
  assert.deepEqual(lineRange('', 4), { line: 1, start: 0, end: 0 })
})
