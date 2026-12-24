// Panic stop: one key, phrase or phone button freezes every running console of the open board, and one
// button thaws exactly those. It never ends a console and never asks first: a question on the way to
// stopping everything is the thing it exists to skip.
import { ipc } from '../support/renderer-env'
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

const { useApp } = await import('@/state/store')
const { pauseAll, resumeAll } = await import('@/engine/consoles')
const { usePanic, panicStop, resumeAfterPanic, panicLabel, isPanicKey, wirePanic } = await import('@/engine/panic')
const { parseLocal, runCommand } = await import('@/voice/planner')
const { confirmReasons } = await import('@/voice/actions')
const { useVoice } = await import('@/voice/thread')

const consoleNode = (id: string, groupId?: string) => ({ id, type: 'console', x: 0, y: 0, w: 1, h: 1, z: 1, groupId, data: { name: id, agentId: 'claude' } })
const ws = (id: string, nodes: unknown[]) => ({ id, name: id, nodes, groups: [], wires: [], ink: [], camera: { x: 0, y: 0, zoom: 1 }, extras: {} })

wirePanic()
useApp.setState((s) => ({ settings: { ...s.settings, speakReplies: false } }))

/** main's side of the two channels: what it was asked, and the status it reports back */
let refuses: string[] = []
const setStatus = (id: string, s: string) => useApp.getState().setStatus(id, s as any)
beforeEach(() => {
  refuses = []
  ipc.calls.length = 0
  ipc.handle('pty:pause', (id: string) => {
    if (refuses.includes(id)) throw new Error('no')
    setStatus(id, 'paused')
  })
  ipc.handle('pty:resume', (id: string) => setStatus(id, 'idle'))
  usePanic.setState({ ids: [], failed: [] })
  useVoice.setState({ pending: null } as any)
  useApp.setState({
    project: {
      schema: 1, id: 'p', name: 'p', path: '/tmp/p', activeWorkspaceId: 'w1', lastOpened: 0, extras: {},
      // a team member, one the user paused, one that ended; and a second workspace out of sight
      workspaces: [ws('w1', [consoleNode('a'), consoleNode('member', 'team'), consoleNode('mine'), consoleNode('ended')]), ws('w2', [consoleNode('b')])]
    } as any,
    live: { a: true, member: true, mine: true, b: true, elsewhere: true },
    statuses: { a: 'working', member: 'needs-you', mine: 'paused', ended: 'exited', b: 'idle', elsewhere: 'working' },
    toasts: []
  } as any)
})

const asked = (channel: string) => ipc.callsTo(channel).map(([id]) => id)
const label = () => panicLabel(usePanic.getState(), useApp.getState())

test('every live console of the board is paused, in every workspace; ended and already paused ones are left alone', async () => {
  assert.deepEqual(await pauseAll(), { paused: ['a', 'member', 'b'], failed: [] })
  assert.deepEqual(asked('pty:pause'), ['a', 'member', 'b'])
  assert.deepEqual(ipc.callsTo('pty:kill'), [], 'nothing is ended')
})

test('Resume brings back what the panic stop paused, and not what was paused before it', async () => {
  await panicStop()
  assert.equal(label(), 'All paused')
  await resumeAfterPanic()
  assert.deepEqual(asked('pty:resume'), ['a', 'member', 'b'])
  assert.equal(useApp.getState().statuses.mine, 'paused')
  assert.equal(label(), null)
})

test('resumeAll takes the ids it is given', async () => {
  await resumeAll(['a', 'ended'])
  assert.deepEqual(asked('pty:resume'), ['a'], 'one that ended has nothing to resume')
})

test('a console that could not be paused is reported, and the rest still stop', async () => {
  refuses = ['member']
  assert.deepEqual(await panicStop(), { paused: ['a', 'b'], failed: ['member'] })
  assert.match(label()!, /1 could not be paused/)
  assert.doesNotMatch(label()!, /All paused/)
})

test('pressed twice, it still remembers what the first press paused', async () => {
  await panicStop()
  assert.deepEqual(await panicStop(), { paused: [], failed: [] })
  assert.deepEqual(usePanic.getState().ids, ['a', 'member', 'b'])
})

test('a console resumed by hand is no longer the panic stop’s, even when the user pauses it again', async () => {
  await panicStop()
  setStatus('a', 'idle')
  assert.equal(label(), '2 paused')
  setStatus('a', 'paused')
  await resumeAfterPanic()
  assert.deepEqual(asked('pty:resume'), ['member', 'b'])
})

test('the bar goes away once the consoles it is about have ended', async () => {
  await panicStop()
  for (const id of ['a', 'member', 'b']) useApp.getState().setLive(id, false)
  assert.equal(label(), null)
})

test('paused from the phone, the board shows it, and catches a console main did not know was on the board', async () => {
  setStatus('a', 'paused')
  ipc.emit('remote:paused', ['a'], [])
  await new Promise((r) => setTimeout(r, 0))
  assert.deepEqual(asked('pty:pause'), ['member', 'b'])
  assert.deepEqual([...usePanic.getState().ids].sort(), ['a', 'b', 'member'])
})

test('the shortcut is the key marked with a full stop, and never Dvorak’s paste', () => {
  const key = (k: string, code: string, mods = {}) => isPanicKey({ key: k, code, ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, ...mods } as KeyboardEvent)
  assert.ok(key('>', 'Period'), 'US')
  assert.ok(key(':', 'Period'), 'German')
  assert.ok(key('>', 'KeyE'), 'Dvorak')
  assert.ok(!key('V', 'Period'), 'Dvorak: Ctrl+Shift+V is paste')
  assert.ok(!key('.', 'Period', { shiftKey: false }))
  assert.ok(!key('>', 'Period', { altKey: true }))
})

test('"stop everything" is understood at once and waits for no confirm', () => {
  for (const text of ['stop everything', 'Stop everything!', 'please stop everything now', 'stop all agents', 'stop everyone', 'panic stop']) {
    const p = parseLocal(text)
    assert.deepEqual(p?.actions, [{ type: 'pauseAll' }], text)
    assert.deepEqual(confirmReasons(p!.actions, text, false), [], text)
  }
  for (const text of ['stop', 'stop maya', 'stop everything in the backend folder from being linted']) assert.notDeepEqual(parseLocal(text)?.actions, [{ type: 'pauseAll' }], text)
})

test('"stop everything" stops everything even while another plan waits for its confirm', async () => {
  // "stop" alone answers that question with a no, and used to be all this heard
  useVoice.setState({ pending: { id: 'x', actions: [{ type: 'kill', targets: ['a'] }], steps: [], prompt: '', projectId: 'p', workspaceId: 'w1', at: Date.now() } } as any)
  await runCommand('stop everything', 'voice')
  assert.deepEqual(asked('pty:pause'), ['a', 'member', 'b'])
  assert.equal(useVoice.getState().pending, null, 'and the plan is dropped')
  assert.deepEqual(asked('pty:kill'), [])
})
