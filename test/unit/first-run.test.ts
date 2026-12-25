// The first five minutes: whether the home screen and the empty board tell the truth about which agents
// can take work, and whether an empty board's first goals are about this repo and never nonsense. A wrong
// "ready" sends a first team into a sign-in prompt nobody sees; a goal made of "TODO" alone teaches the
// user the suggestions are noise.
import { ipc } from '../support/renderer-env'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ideasFrom, parseTodo, testsIn } from '../../src/main/starter'
import { agentById } from '../../src/shared/agents'

const { agentTrouble, foundLine, readinessOf } = await import('@/chrome/readiness')
const { whatCanThisDo } = await import('@/chrome/EmptyBoard')
const { useApp } = await import('@/state/store')
const { useHelm } = await import('@/voice/helm/helm')

// ---------------------------------------------------------------- readiness

const claude = agentById('claude')!

test('readiness: looking, missing with its install line, installed but signed out, ready', () => {
  assert.equal(readinessOf(claude, undefined, undefined).state, 'scanning')
  assert.deepEqual(readinessOf(claude, { id: 'claude', path: null }, undefined), { state: 'missing', detail: 'Not installed', command: claude.install, homepage: claude.homepage })
  assert.deepEqual(readinessOf(claude, { id: 'claude', path: '/bin/claude' }, { signedIn: false }), { state: 'signin', detail: 'Installed, no sign-in found', command: 'claude' })
  assert.deepEqual(readinessOf(claude, { id: 'claude', path: '/bin/claude', version: '2.1.3 (Claude Code)' }, { signedIn: true, account: 'me@x.com' }), { state: 'ready', detail: 'me@x.com · 2.1.3 (Claude Code)' })
})

test('readiness: a CLI whose sign-in Fleetboard cannot read is taken at its word, not flagged', () => {
  const aider = agentById('aider')!
  assert.deepEqual(readinessOf(aider, { id: 'aider', path: '/bin/aider' }, undefined), { state: 'ready', detail: 'Installed' })
})

test('readiness: a CLI that is there and does not run is not ready, and says why; one that was only slow is', () => {
  assert.deepEqual(readinessOf(claude, { id: 'claude', path: '/bin/claude', version: null, problem: 'Error: no such module' }, { signedIn: true }), {
    state: 'broken',
    detail: 'Installed, but it does not run: Error: no such module'
  })
  assert.equal(readinessOf(claude, { id: 'claude', path: '/bin/claude', version: null }, { signedIn: true }).state, 'ready')
})

// ---------------------------------------------------------------- the empty board, with no agent that works

const absent = (id: string) => ({ id, path: null })
const works = (id: string) => ({ id, path: `/bin/${id}`, version: '1.0' })
const broken = (id: string) => ({ id, path: `/bin/${id}`, version: null, problem: 'Error: no such module' })
const says = (t: ReturnType<typeof agentTrouble>) => t && [t.kind, t.agent.id, ...(t.kind === 'other' ? [t.instead.id] : [])]

test('empty board: nothing is said while the app still looks, or when the agent the bar starts works', () => {
  assert.equal(agentTrouble([], 'claude'), null)
  assert.equal(agentTrouble([works('claude'), absent('codex')], 'claude'), null)
  assert.equal(agentTrouble([{ id: 'claude', path: '/bin/claude', version: null }], 'claude'), null, 'no version in time is not broken')
  assert.equal(agentTrouble([absent('claude'), works('aider')], 'aider'), null, 'the one the user chose')
  assert.equal(agentTrouble([absent('claude'), works('codex')], 'my-own'), null, 'nobody looked for an agent of the user’s own')
})

test('empty board: none installed, one that does not run, and another one installed are told apart', () => {
  assert.deepEqual(says(agentTrouble([absent('claude'), absent('codex')], 'claude')), ['missing', 'claude'])
  assert.deepEqual(says(agentTrouble([absent('claude'), works('aider')], 'claude')), ['missing', 'claude'], 'one that no team is built for does not count')
  assert.deepEqual(says(agentTrouble([absent('claude'), absent('codex')], 'codex')), ['missing', 'claude'], 'the install line is Claude Code’s')
  assert.deepEqual(says(agentTrouble([broken('claude'), works('codex')], 'claude')), ['broken', 'claude'])
  assert.deepEqual(says(agentTrouble([works('claude'), broken('gemini')], 'claude')), ['broken', 'gemini'])
  assert.deepEqual(says(agentTrouble([broken('gemini'), broken('claude')], 'gemini')), ['broken', 'gemini'], 'the one the bar starts comes first')
  assert.deepEqual(says(agentTrouble([absent('claude'), broken('codex')], 'claude')), ['broken', 'codex'])
  assert.deepEqual(says(agentTrouble([absent('claude'), broken('gemini'), works('codex')], 'claude')), ['other', 'claude', 'codex'])
})

test('Check again says what it found', () => {
  assert.equal(foundLine([works('claude'), absent('codex'), works('gemini'), works('aider')], 'claude'), 'Found Claude Code and Gemini CLI.')
  assert.equal(foundLine([absent('claude'), works('aider')], 'aider'), 'Found Aider.')
  assert.equal(foundLine([broken('claude'), works('codex')], 'claude'), 'Found Claude Code, but it does not run.')
  assert.equal(foundLine([absent('claude')], 'claude'), 'Still none found. If you have just installed one, restart Fleetboard: it reads your PATH only when it starts.')
})

// ---------------------------------------------------------------- What can this do?

const ask = async (agents: object[], answer: () => object, helm = true) => {
  ipc.reset()
  ipc.handle('cli:run', answer)
  useHelm.setState({ card: null, thinking: false })
  useApp.setState((s) => ({
    settings: { ...s.settings, helm, speakReplies: false },
    agents: agents as never,
    panel: null,
    toasts: [],
    project: { schema: 1, id: 'p', name: 'p', path: '/p', activeWorkspaceId: 'w', workspaces: [{ id: 'w', name: 'w', nodes: [], groups: [], wires: [], ink: [], camera: { x: 0, y: 0, zoom: 1 } }], lastOpened: 0, extras: {} } as never
  }))
  await whatCanThisDo()
  return { asked: ipc.callsTo('cli:run').length, card: useHelm.getState().card, panel: useApp.getState().panel?.name, toasts: useApp.getState().toasts.map((t) => t.text) }
}

test('What can this do? is Oracle’s to answer, and the answer opens nothing by itself', async () => {
  const r = await ask([works('claude')], () => ({ code: 0, text: '{"reply":"It runs agents.","options":[{"kind":"panel","label":"See presets","detail":"","panel":"presets"}],"auto":0}' }))
  assert.deepEqual([r.asked, r.card?.request, r.card?.reply, r.card?.options.length, r.card?.ran, r.panel], [1, 'What can this do?', 'It runs agents.', 1, null, undefined])
})

test('What can this do? opens the help where there is no CLI to ask, or Oracle is off, and starts nothing', async () => {
  const never = () => assert.fail('nothing is run')
  for (const r of [await ask([absent('claude')], never), await ask([broken('claude')], never), await ask([works('claude')], never, false)])
    assert.deepEqual([r.asked, r.card, r.panel, r.toasts], [0, null, 'help', []])
})

test('What can this do? opens the help when the CLI cannot answer, and the question never becomes a goal for a team', async () => {
  const r = await ask([works('claude')], () => ({ code: 1, text: 'Not logged in' }))
  assert.deepEqual([r.asked, r.card, r.panel, r.toasts], [1, null, 'help', ['Oracle could not answer (Not logged in), so here is the help.']])
  assert.deepEqual(ipc.calls.filter((c) => c.channel.startsWith('fleet:start')), [])
})

// ---------------------------------------------------------------- first goals

const none = { plan: null, todo: null, hasTests: null, hasReadme: true }

test('ideas: the plan first, then a TODO, then the gaps; never more than three, never none', () => {
  const all = ideasFrom({ plan: { file: 'PLAN.md', item: 'Export to CSV' }, todo: { file: 'src/a.ts', line: 4, text: 'handle empty input' }, hasTests: false, hasReadme: false })
  assert.deepEqual(
    all.map((i) => i.text),
    ['Export to CSV', 'Resolve the TODO in src/a.ts (line 4): handle empty input', 'Set up a test runner and add a first test for the core logic']
  )
  assert.equal(all[0]!.why, 'next in PLAN.md')
  assert.equal(ideasFrom(none).length, 1, 'something to start from even when the repo says nothing')
  assert.match(ideasFrom({ ...none, hasTests: true })[0]!.text, /^Add tests/)
  assert.ok(!ideasFrom({ ...none, hasTests: null }).some((i) => /test runner/.test(i.text)), 'unsure is not "no tests"')
})

test('parseTodo: the first TODO with something to say, from git grep -n', () => {
  const out = ['src/a.ts:3:// TODO', 'src/b.ts:9:  // TODO: x', 'src/c.ts:12:  // TODO(luke): retry when the socket drops mid-write', 'src/d.ts:1:// FIXME later'].join('\n')
  assert.deepEqual(parseTodo(out), { file: 'src/c.ts', line: 12, text: 'retry when the socket drops mid-write' })
  assert.deepEqual(parseTodo('lib/x.py:40:    # FIXME: the cache is never invalidated on rename'), { file: 'lib/x.py', line: 40, text: 'the cache is never invalidated on rename' })
  assert.equal(parseTodo('a.css:1:/* TODO: tidy */'), null, 'too short to be a goal')
  assert.equal(parseTodo(''), null)
  assert.equal(parseTodo('x.ts:2:const TODOS = loadTodoList(file)'), null, 'a word that merely starts with TODO')
})

test('testsIn: a test folder or a real test script yes; npm init\'s placeholder no; a bare repo unknown', () => {
  const dir = (files: Record<string, string>) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-first-'))
    for (const [f, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true })
      fs.writeFileSync(path.join(d, f), body)
    }
    return d
  }
  assert.equal(testsIn(dir({ 'test/a.test.ts': '' })), true)
  assert.equal(testsIn(dir({ 'package.json': JSON.stringify({ scripts: { test: 'vitest run' } }) })), true)
  assert.equal(testsIn(dir({ 'package.json': JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) })), false)
  assert.equal(testsIn(dir({ 'package.json': JSON.stringify({ name: 'x' }) })), false)
  assert.equal(testsIn(dir({ 'Cargo.toml': '[package]' })), null)
})
