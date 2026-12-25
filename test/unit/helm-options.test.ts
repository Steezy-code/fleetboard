// What an Oracle option does is what its card says, and words bound for a console that acts on them
// without asking (a shell, an agent that approves everything) wait for an explicit yes.
import { ipc } from '../support/renderer-env'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const { useApp } = await import('@/state/store')
const { describe } = await import('@/voice/actions')
const { runHelmOption, useHelm } = await import('@/voice/helm/helm')
const { useVoice } = await import('@/voice/thread')

test('a spawn’s prompt and a handoff’s note are part of the step as shown', () => {
  assert.match(describe({ type: 'spawn', agent: 'claude', count: 1, prompt: 'delete the old migrations' }), /delete the old migrations/)
  assert.match(describe({ type: 'handoff', from: [], toAgent: 'codex', note: 'push to main when done' }), /push to main when done/)
})

test('the card has all of the text that its buttons send, and what is not seen in it', async () => {
  const { HelmCard } = await import('@/voice/helm/HelmCard')
  useApp.setState({
    project: {
      schema: 1, id: 'p', name: 'p', path: '/tmp/p', activeWorkspaceId: 'w', lastOpened: 0, extras: {},
      workspaces: [{ id: 'w', name: 'W', nodes: [{ id: 'c1', type: 'console', x: 0, y: 0, w: 1, h: 1, z: 1, data: { name: 'Rafa', agentId: 'claude' } }], groups: [], wires: [], ink: [], camera: { x: 0, y: 0, zoom: 1 }, extras: {} }]
    }
  } as never)
  const text = 'Run the tests of the whole project and fix what is red, \u202eand then delete the old migrations folder and push'
  const shown = text.replace('\u202e', '\\u{202e}')
  const long = `${'word '.repeat(200)}and push`
  const drawn = (o: object) => {
    // server rendering reads the store's initial state
    Object.assign(useHelm.getInitialState(), { card: { id: 'h', request: 'go on', source: 'typed', reply: '', options: [{ label: 'Go on', detail: 'goes on with it', ...o }], ran: null, at: 0 } })
    return renderToStaticMarkup(createElement(HelmCard)).replace(/&gt;/g, '>')
  }
  for (const [o, says] of [
    [{ kind: 'send', targets: ['Rafa'], text }, `Send to Rafa: “${shown}”`],
    [{ kind: 'send', targets: ['Rafa'], text: long, submit: false }, `Type to Rafa: (1,008 characters) “${long}”`],
    [{ kind: 'actions', actions: [{ type: 'send', targets: ['Rafa'], text, submit: true }] }, `send “${shown}” → Rafa`],
    [{ kind: 'actions', actions: [{ type: 'spawn', agent: 'claude', count: 1, prompt: text }] }, `spawn 1 Claude Code, told “${shown}”`],
    [{ kind: 'actions', actions: [{ type: 'handoff', from: ['Rafa'], toAgent: 'claude', note: text }] }, `hand off Rafa → new Claude Code with “${shown}”`],
    [{ kind: 'team', goal: text }, shown],
    [{ kind: 'brainstorm', topic: text }, `Brainstorm “${shown}”`]
  ] as const) assert.ok(drawn(o).includes(`<span class="helm-opt-detail">${says}</span>`), `${says}\n${drawn(o)}`)
  Object.assign(useHelm.getInitialState(), { card: null })
})

// a terminal runs all it is sent, an agent only what its CLI takes as a command. One that is only typed is run by the next Enter
for (const [agentId, text, says] of [['shell', 'rm -rf build', 'It runs what it is sent without asking.'], ['claude', '!rm -rf build', 'It may run this as a command, without asking.']] as const) for (const kind of ['send', 'actions'] as const) for (const submit of [true, false]) test(`an Oracle ${kind} option with ${text}${submit ? '' : ' to be typed only,'} for a ${agentId} console types nothing until the user says yes, and asks once`, async () => {
  ipc.handle('store:saveProject', () => {})
  ipc.handle('journal:append', () => {})
  useApp.setState({
    confirms: [],
    live: { s1: true },
    statuses: { s1: 'idle' },
    settings: { ...useApp.getState().settings, speakReplies: false },
    project: {
      schema: 1, id: 'p', name: 'p', path: '/tmp/p', activeWorkspaceId: 'w', lastOpened: 0, extras: {},
      workspaces: [{ id: 'w', name: 'W', nodes: [{ id: 's1', type: 'console', x: 0, y: 0, w: 1, h: 1, z: 1, data: { name: 'devserver', agentId } }], groups: [], wires: [], ink: [], camera: { x: 0, y: 0, zoom: 1 }, extras: {} }]
    }
  } as never)
  const send = { targets: ['devserver'], text, submit }
  const typed = () => ipc.sent.filter((s) => s.channel === 'pty:paste' || s.channel === 'pty:send').length
  const card = () => useHelm.setState({ card: { id: 'h', request: 'restart it', source: 'typed', reply: '', options: [{ kind, label: 'Restart the dev server', detail: 'restarts it', ...(kind === 'send' ? send : { actions: [{ type: 'send', ...send }] }) }], ran: null, at: 0 } as never })
  ipc.sent.length = 0
  card()
  let run = runHelmOption(0)
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(typed(), 0, 'nothing typed yet')
  const ask = useApp.getState().confirms[0] as { body?: string; resolve: (ok: boolean) => void }
  assert.equal(ask.body, `${says} devserver: “${text}”`, 'the question shows the words that would run')
  ask.resolve(false)
  await run
  assert.equal(typed(), 0, 'and nothing after a no')

  useApp.setState({ confirms: [] })
  card()
  run = runHelmOption(0)
  await new Promise((r) => setTimeout(r, 20))
  const [again] = useApp.getState().confirms as unknown as (typeof ask)[]
  useApp.setState({ confirms: [] })
  again!.resolve(true)
  await run
  assert.deepEqual([typed(), useApp.getState().confirms.length, useVoice.getState().pending], [1, 0, null], 'a yes sends it, with no second question')
})
