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
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ideasFrom, parseTodo, testsIn } from '../../src/main/starter'
import { AGENTS, agentById } from '../../src/shared/agents'

const { agentTrouble, foundLine, lineFor, readinessOf } = await import('@/chrome/readiness')
const { EmptyBoard, openTerminal, whatCanThisDo } = await import('@/chrome/EmptyBoard')
const { useApp } = await import('@/state/store')
const { useHelm } = await import('@/voice/helm/helm')
const { barConsole, runSlash, tellClaude } = await import('@/voice/bar')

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

test('the guide to a first team is not on an empty board, where a notice beside it would cover the first goals', async () => {
  const { TeamGuide } = await import('@/chrome/TeamGuide')
  const { useFleet } = await import('@/engine/fleet')
  // server rendering reads the stores' initial state
  Object.assign(useFleet.getInitialState(), { state: { members: { l: { role: 'lead', status: 'working' } } } })
  const drawn = (nodes: object[]) => {
    board(nodes)
    Object.assign(useApp.getInitialState(), { project: useApp.getState().project })
    return renderToStaticMarkup(createElement(TeamGuide))
  }
  assert.match(drawn([{ id: 'l', type: 'console', data: {} }]), /Your first team/)
  assert.equal(drawn([]), '', 'a workspace with nothing in it, while the team is at work in another one')
  Object.assign(useFleet.getInitialState(), { state: null })
  Object.assign(useApp.getInitialState(), { project: null })
})

// ---------------------------------------------------------------- the empty board, with no agent that works

const absent = (id: string) => ({ id, path: null })
const works = (id: string) => ({ id, path: `/bin/${id}`, version: '1.0' })
const broken = (id: string) => ({ id, path: `/bin/${id}`, version: null, problem: 'Error: no such module' })
const says = (t: ReturnType<typeof agentTrouble>) => t && [t.kind, t.agent.id, ...(t.kind === 'other' ? [t.instead.id] : [])]
const board = (nodes: object[]) =>
  useApp.setState({ selection: [], project: { schema: 1, id: 'p', name: 'p', path: '/p', activeWorkspaceId: 'w', workspaces: [{ id: 'w', name: 'w', nodes, groups: [], wires: [], ink: [], camera: { x: 0, y: 0, zoom: 1 } }], lastOpened: 0, extras: {} } as never })
const tiles = () => useApp.getState().project!.workspaces[0]!.nodes

test('empty board: nothing is said while the app still looks, or when the agent the bar starts works', () => {
  assert.equal(agentTrouble([], 'claude'), null)
  assert.equal(agentTrouble([works('claude'), absent('codex')], 'claude'), null)
  assert.equal(agentTrouble([works('claude'), broken('codex')], 'claude'), null, 'a second one is the home screen’s to name')
  assert.equal(agentTrouble([{ id: 'claude', path: '/bin/claude', version: null }], 'claude'), null, 'no version in time is not broken')
  assert.equal(agentTrouble([absent('claude'), works('aider')], 'aider'), null, 'the one the user chose')
  assert.equal(agentTrouble([absent('claude'), works('codex')], 'my-own'), null, 'nobody looked for an agent of the user’s own')
})

test('empty board: the agent the bar starts is missing, does not run, or is missing where another one works', () => {
  assert.deepEqual(says(agentTrouble([absent('claude'), absent('codex')], 'claude')), ['missing', 'claude'])
  assert.deepEqual(says(agentTrouble([absent('claude'), absent('codex')], 'codex')), ['missing', 'codex'], 'with its own install line')
  assert.deepEqual(says(agentTrouble([absent('claude'), works('aider')], 'claude')), ['missing', 'claude'], 'one that no team is built for is not offered in its place')
  assert.deepEqual(says(agentTrouble([absent('claude'), broken('codex')], 'claude')), ['missing', 'claude'])
  assert.deepEqual(says(agentTrouble([broken('claude'), works('codex')], 'claude')), ['broken', 'claude'])
  assert.deepEqual(says(agentTrouble([broken('gemini'), broken('claude')], 'gemini')), ['broken', 'gemini'])
  assert.deepEqual(says(agentTrouble([absent('claude'), broken('gemini'), works('codex')], 'claude')), ['other', 'claude', 'codex'])
})

const drawn = (agents: object[], bar: string) => {
  // server rendering reads the store's initial state
  const s = useApp.getInitialState()
  Object.assign(s, { agents, settings: { ...s.settings, defaultAgent: bar } })
  return renderToStaticMarkup(createElement(EmptyBoard))
}

test('empty board: a terminal takes the place of Start while the agent the bar starts does not run, and is the main button where it has a line to type', () => {
  const button = (agents: object[], bar: string) => /class="(btn[^"]*)"[^>]*>(Open a terminal|Start [^<]+)</.exec(drawn(agents, bar))?.slice(1).join(': ')
  assert.equal(button([], 'claude'), 'btn primary: Start Claude Code', 'the app still looks')
  assert.equal(button([works('claude'), broken('codex')], 'claude'), 'btn primary: Start Claude Code')
  assert.equal(button([absent('claude'), broken('codex')], 'claude'), 'btn primary: Open a terminal')
  assert.equal(button([broken('claude'), works('codex')], 'claude'), 'btn primary: Open a terminal')
  assert.equal(button([absent('claude'), works('codex')], 'claude'), 'btn: Open a terminal', 'the card offers the other one, and no line')
  assert.equal(button([absent('aider')], 'aider'), 'btn: Open a terminal', 'Fleetboard knows no install line for it')
  // these tests run as on a computer that is not Windows
  assert.equal(button([absent('antigravity')], 'antigravity'), 'btn: Open a terminal', 'its line is for another shell')
})

test('empty board: the card gives the install line and then the command that starts the agent, and speaks of no line that is for another shell', () => {
  const card = (agents: object[], bar: string) =>
    /<div class="eb-ideas">.*?Check again/.exec(drawn(agents, bar))![0].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  assert.equal(card([absent('claude')], 'claude'), `Claude Code is not installed. “Open a terminal” types this for you: ${claude.install} Press Enter there to install it, then start it once with claude and sign in if it asks. Check again`)
  assert.match(card([absent('opencode')], 'opencode'), /install \| bash Press Enter there to install it, then start it once with opencode and/)
  assert.equal(card([broken('claude')], 'claude'), `Claude Code is installed, but it does not run: Error: no such module. Installing it again often helps. “Open a terminal” types this for you: ${claude.install} Press Enter there to run it. Check again`)
  assert.equal(card([absent('antigravity')], 'antigravity'), 'Antigravity CLI is not installed. Check again')
  assert.equal(card([broken('antigravity')], 'antigravity'), 'Antigravity CLI is installed, but it does not run: Error: no such module. Check again')

  const left = (win: boolean) => AGENTS.filter((a) => a.install && !lineFor(a, win)).map((a) => a.id)
  assert.deepEqual([left(true), left(false)], [['opencode'], ['antigravity']], 'a bash line on Windows, a PowerShell line anywhere else')
})

test('the install line is typed in the new terminal once it waits, never behind the user’s own text, and nothing waits for a closed one', async (t) => {
  // the camera and the keyboard go to the new tile a moment later, and there is no page here
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const install = 'npm i -g a-cli'
  const open = async (typed: boolean, close = false) => {
    ipc.reset()
    ipc.handle('pty:info', () => ({ typed }))
    board([])
    openTerminal(install)
    const { id } = tiles()[0]!
    const now = (status: string) => useApp.setState((s) => ({ statuses: { ...s.statuses, [id]: status as never } }))
    now('starting')
    if (close) board([])
    now('idle')
    now('working')
    now('idle')
    await new Promise((r) => setImmediate(r))
    return { asked: ipc.callsTo('pty:info').length, typed: ipc.sent.filter((c) => c.channel === 'pty:paste').map((c) => c.args.slice(1)) }
  }
  assert.deepEqual(await open(false), { asked: 1, typed: [[install, false]] }, 'once, and without Enter')
  assert.deepEqual(await open(true), { asked: 1, typed: [] })
  assert.deepEqual(await open(false, true), { asked: 0, typed: [] })
})

test('the bar talks to agents only: with a terminal selected, what is typed there goes to a new one and never into the shell', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  ipc.reset()
  board([])
  openTerminal('npm i -g a-cli')
  const shell = tiles()[0]!.id
  const console_ = (id: string, data: object) => ({ id, type: 'console', x: 0, y: 0, w: 1, h: 1, data: { name: id, cwd: `/p/${id}`, ...data } })
  board([...tiles(), console_('server', { agentId: 'claude', command: 'npm run dev' }), console_('gone', { agentId: 'removed-by-the-user' }), console_('maya', { agentId: 'claude' })])
  const all = [shell, 'server', 'gone', 'maya']
  useApp.setState({ live: Object.fromEntries(all.map((id) => [id, true])), statuses: Object.fromEntries(all.map((id) => [id, 'idle' as const])), toasts: [], drawer: null })
  const to = (id: string, how: object) => (useApp.setState({ selection: [], focusedNode: null, ...how }), barConsole())
  assert.deepEqual(all.map((id) => to(id, { selection: [id] })), [null, null, null, 'maya'], 'a shell, a command and an agent that is gone are all a shell to main')
  assert.deepEqual(all.map((id) => to(id, { focusedNode: id })), [null, null, null, 'maya'])

  useApp.setState({ selection: [shell], focusedNode: null })
  await tellClaude('Write a README; npm publish')
  const added = tiles().at(-1)!
  assert.deepEqual([tiles().length, added.data.agentId, added.data.pendingPrompt], [5, useApp.getState().settings.defaultAgent, 'Write a README; npm publish'])
  for (const line of ['/compact', '/my-skill && npm publish']) assert.equal(runSlash(line), true)
  assert.deepEqual(useApp.getState().toasts.map((t) => t.text), ['Select the agent to run /compact in.', 'Select the agent to run /my-skill in.'])
  assert.deepEqual(ipc.sent.filter((c) => c.channel === 'pty:paste'), [])
  // looking is not talking: /diff still shows the folder of the one that is selected
  useApp.setState({ selection: ['server'] })
  runSlash('/diff')
  assert.deepEqual(useApp.getState().drawer, { name: 'git', props: { path: '/p/server' } })
})

test('Check again says what it found', () => {
  assert.equal(foundLine([works('claude'), absent('codex'), works('gemini'), works('aider')], 'claude'), 'Found Claude Code.')
  assert.equal(foundLine([absent('claude'), works('aider')], 'aider'), 'Found Aider.')
  assert.equal(foundLine([broken('claude'), works('codex')], 'claude'), 'Found Claude Code, but it does not run.')
  assert.equal(foundLine([absent('claude'), works('codex')], 'claude'), 'Found Codex.', 'which the card then offers')
  assert.equal(foundLine([absent('codex')], 'codex'), 'Codex is still not found. If you have just installed it, restart Fleetboard: it reads your PATH only when it starts.')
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

test('What can this do? says why it has no answer, and leaves the help closed over a board that is in use by then', async () => {
  const r = await ask([works('claude')], () => (useApp.getState().addNode({ type: 'note', data: { text: 'started' } }), { code: 1, text: 'Not logged in' }))
  assert.deepEqual([r.asked, r.card, r.panel, r.toasts], [1, null, undefined, ['Oracle could not answer (Not logged in).']])
  const p = await ask([works('claude')], () => (useApp.getState().openPanel('code'), { code: 1, text: 'Not logged in' }))
  assert.deepEqual([p.panel, p.toasts], ['code', ['Oracle could not answer (Not logged in).']], 'nor in the place of a panel you opened')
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
