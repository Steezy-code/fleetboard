// Panic stop: one key, phrase or phone button freezes every running console of the open board, and one
// button thaws exactly those. It never ends a console and never asks first: a question on the way to
// stopping everything is the thing it exists to skip.
//
// Main keeps what a stop paused (main/stop.ts), so this runs the real one behind the window's channels,
// over consoles that are only a status.
import { ipc } from '../support/renderer-env'
import '../support/long-there'
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.FLEETBOARD_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-stop-'))
const { useApp, afterCrash } = await import('@/state/store')
const { attachConsole, closing, wireConsoleEvents, killConsoles, pauseConsoles, resumeAll, spawnIsolated, startConsole } = await import('@/engine/consoles')
const { usePanic, panicStop, resumeAfterPanic, panicLabel, isPanicKey, onPanicKey, wirePanic } = await import('@/engine/panic')
const { heldRestart, tuneConsole, restarts } = await import('@/engine/tune')
const { checkLimits } = await import('@/engine/limits')
const { enter, isReply, tellClaude } = await import('@/voice/bar')
const { useInbox } = await import('@/fleet/inboxModel')
const { useHelm } = await import('@/voice/helm/helm')
const { saysStopAll } = await import('@/voice/planner')
const { parseLocal, runCommand } = await import('@/voice/planner')
const { confirmReasons } = await import('@/voice/actions')
const { useVoice } = await import('@/voice/thread')
const main = await import('../../src/main/stop')

const consoleNode = (id: string, groupId?: string) => ({ id, type: 'console', x: 0, y: 0, w: 1, h: 1, z: 1, groupId, data: { name: id, agentId: 'claude' } })
const ws = (id: string, nodes: unknown[]) => ({ id, name: id, nodes, groups: [], wires: [], ink: [], camera: { x: 0, y: 0, zoom: 1 }, extras: {} })
const project = (id: string, workspaces: unknown[]) => ({ schema: 1, id, name: id, path: `/tmp/${id}`, activeWorkspaceId: 'w1', lastOpened: 0, extras: {}, workspaces }) as any
// a team member, one the user paused, one that ended; and a second workspace out of sight
const boardA = () => project('p', [ws('w1', [consoleNode('a'), consoleNode('member', 'team'), consoleNode('mine'), consoleNode('ended')]), ws('w2', [consoleNode('b')])])
const boardB = () => project('q', [ws('w1', [consoleNode('elsewhere')])])

/** main's consoles, and what it was asked to do to them */
const running = new Map<string, string>()
let refuses: string[] = []
/** ids whose freeze is less than whole, and how */
let doubts: Record<string, 'partial' | 'unconfirmed'> = {}
const setDoubt = (id: string, doubt: string | null) => ipc.emit('pty:doubt', id, doubt)
let paused: string[] = []
let resumed: string[] = []
/** closed by the user, and waiting for their turn to be ended: on Windows one goes after another */
const waits = new Set<string>()
/** closed by the user, and could not be ended */
const undead = new Set<string>()
const ending = (id: string) => waits.has(id) || (undead.has(id) ? false : undefined)
let gate: Promise<void> | null = null
const setStatus = (id: string, s: string) => {
  running.set(id, s)
  ipc.emit('pty:status', id, s)
}
const ctx = {
  emit: (ch: string, ...a: unknown[]) => ipc.emit(ch, ...a),
  ptys: {
    list: () => [...running.keys()].map((id) => ({ id, doubt: useApp.getState().doubts[id], ending: ending(id) })),
    status: (id: string) => running.get(id) ?? null,
    startingIds: () => [],
    pauseMany: async (ids: string[]) => {
      const fresh = ids.filter((id) => running.get(id) !== 'paused')
      paused.push(...fresh)
      fresh.forEach((id) => (setDoubt(id, 'pausing'), setStatus(id, 'paused')))
      await gate
      const bad = fresh.filter((id) => refuses.includes(id))
      bad.forEach((id) => setStatus(id, 'working'))
      ids.forEach((id) => setDoubt(id, doubts[id] ?? null))
      return ids.map((id) => (bad.includes(id) ? 'failed' : (doubts[id] ?? 'ok')))
    },
    resumeMany: async (ids: string[]) => {
      resumed.push(...ids)
      const bad = ids.filter((id) => refuses.includes(id))
      ids.forEach((id) => !bad.includes(id) && setStatus(id, 'idle'))
      return bad
    }
  }
} as any
const handlers = () => {
  ipc.handle('stop:pauseAll', (id: string, known: string[]) => main.stopBoard(ctx, id, known))
  ipc.handle('stop:resume', (id: string) => main.resumeBoard(ctx, id))
  ipc.handle('stop:state', (id: string) => main.stopState(id))
  ipc.handle('pty:info', (id: string) => ({ id, autoApproves: false }))
  ipc.handle('pty:resume', (id: string) => main.resumeOne(ctx, id))
  ipc.handle('pty:kill', (id: string) => waits.add(id))
}
/** what main sends when a console ends */
const ends = (id: string) => {
  running.delete(id)
  waits.delete(id)
  undead.delete(id)
  ipc.emit('pty:exit', id)
  main.release(ctx, id)
}

wireConsoleEvents()
wirePanic()
useApp.setState((s) => ({ settings: { ...s.settings, speakReplies: false } }))
const settle = () => new Promise((r) => setTimeout(r, 5))

beforeEach(async () => {
  for (const id of ['a', 'member', 'mine', 'b', 'elsewhere', 'worker', 'late']) main.release(ctx, id)
  refuses = []
  doubts = {}
  gate = null
  handlers()
  useVoice.setState({ pending: null } as any)
  for (const id of [...waits, ...undead]) ends(id)
  closing.clear()
  running.clear()
  useApp.setState({ project: null, live: {}, statuses: {}, doubts: {}, toasts: [] } as any)
  useApp.setState({ project: boardA() })
  for (const [id, s] of Object.entries({ a: 'working', member: 'needs-you', mine: 'paused', b: 'idle', elsewhere: 'working' })) setStatus(id, s)
  await settle()
  paused = []
  resumed = []
  ipc.calls.length = 0
})

const label = () => panicLabel(usePanic.getState(), useApp.getState())
const toasts = () => ((useApp.getState() as any).toasts ?? []).map((t: any) => t.text).join(' ')

test('every running console of the board is paused, in every workspace; ended, already paused and other boards’ are left alone', async () => {
  assert.deepEqual(await panicStop(), { paused: ['a', 'member', 'b'], partial: [], unconfirmed: [], failed: [] })
  assert.deepEqual(paused, ['a', 'member', 'b'])
  assert.deepEqual(ipc.callsTo('pty:kill'), [], 'nothing is ended')
})

test('Resume brings back what the panic stop paused, and not what was paused before it', async () => {
  await panicStop()
  assert.equal(label(), 'All paused')
  await resumeAfterPanic()
  assert.deepEqual(resumed, ['a', 'member', 'b'])
  assert.equal(running.get('mine'), 'paused')
  assert.equal(label(), null)
})

test('a worker main started in a workspace out of sight, known only by its status, is stopped, counted and resumed', async () => {
  // Board mounts the workspace in front only: no tile of this one ever said it was live
  const p = boardA()
  p.workspaces[1].nodes.push(consoleNode('worker'))
  useApp.setState({ project: p })
  setStatus('worker', 'starting')
  assert.ok(useApp.getState().live.worker, 'a console that reports is running')
  await panicStop()
  assert.ok(paused.includes('worker'))
  assert.equal(label(), 'All paused')
  await resumeAfterPanic()
  assert.equal(running.get('worker'), 'idle')

  // and from the phone, which does not go through the window
  await main.stopBoard(ctx, 'p', ['a', 'worker'])
  assert.equal(running.get('worker'), 'paused')
  assert.match(label()!, /^2 paused/)
  await resumeAfterPanic()
  assert.equal(running.get('worker'), 'idle')
})

test('while the freeze is on its way the bar says so, and only then that all are paused', async () => {
  let open = () => {}
  gate = new Promise((r) => (open = r))
  const stop = panicStop()
  await settle()
  assert.equal(label(), 'Pausing…')
  open()
  await stop
  assert.equal(label(), 'All paused')
})

test('while one console is still pausing the bar says so, also when it was paused again by hand during the stop', async () => {
  // no stop yet: the bar is not there for a pause on one tile
  setDoubt('mine', 'pausing')
  assert.equal(label(), null)
  setDoubt('mine', null)
  let open = () => {}
  gate = new Promise((r) => (open = r))
  const stop = panicStop()
  await settle()
  // one freeze has landed, the others not yet
  setDoubt('a', null)
  assert.deepEqual([useApp.getState().doubts.a, useApp.getState().doubts.b], [undefined, 'pausing'])
  assert.equal(label(), 'Pausing…')
  open()
  await stop
  assert.equal(label(), 'All paused')
  // resumed and paused again on its own tile, once the stop is through
  await resumeAll(['a'])
  setDoubt('a', 'pausing')
  setStatus('a', 'paused')
  assert.equal(label(), 'Pausing…')
  setDoubt('a', null)
  assert.equal(label(), 'All paused')
  // it ends while it pauses: nothing is left of that, for the bar or anyone else
  setDoubt('a', 'pausing')
  ends('a')
  assert.equal(label(), 'All paused')
  assert.ok(!('a' in useApp.getState().doubts))
})

test('a console whose freeze failed is named, and a second press tries it again', async () => {
  refuses = ['member']
  assert.deepEqual(await panicStop(), { paused: ['a', 'b'], partial: [], unconfirmed: [], failed: ['member'] })
  assert.equal(label(), '2 of 3 paused · member could not be paused')
  refuses = []
  paused = []
  assert.deepEqual(await panicStop(), { paused: ['member'], partial: [], unconfirmed: [], failed: [] })
  assert.deepEqual(paused, ['member'])
  assert.equal(label(), 'All paused')
  await resumeAfterPanic()
  assert.deepEqual(resumed, ['a', 'b', 'member'], 'the second press did not forget the first')
})

test('the bar never says "All paused" over a console paused only in part or not for sure', async () => {
  doubts = { member: 'partial' }
  await panicStop()
  assert.equal(label(), '3 paused · member only in part: something it started is still running')
  doubts = { member: 'unconfirmed' }
  await panicStop()
  assert.equal(label(), '2 of 3 paused · member not confirmed: it may still be running')
  assert.ok(usePanic.getState().paused.includes('member'), 'and Resume is there for it')
  await resumeAfterPanic()
  assert.ok(resumed.includes('member'))
})

test('nor over one the user had paused before, when that pause was in part', async () => {
  doubts = { mine: 'partial' }
  await panicStop()
  assert.match(label()!, /mine only in part/)
  await resumeAfterPanic()
  assert.ok(!resumed.includes('mine'))
})

test('"stop everything" says it in the same words', async () => {
  doubts = { member: 'partial' }
  await runCommand('stop everything', 'voice')
  assert.match(useVoice.getState().reply, /member only in part: something it started is still running/)
})

test('consoles the user closed that still wait to be ended are stopped like the rest, from the window and from the phone', async () => {
  await killConsoles(['a', 'member'], { confirm: false })
  assert.ok(!nodesOf().some((n) => n.id === 'a'), 'its tile is gone')
  await panicStop()
  assert.deepEqual(paused, ['a', 'member', 'b'])
  assert.equal(label(), 'All paused')
  await resumeAfterPanic()
  // the phone's stop goes by the board as saved, which has no such tile either
  await main.stopBoard(ctx, 'p')
  assert.equal(running.get('a'), 'paused')
})

test('nor does the bar say "All paused" over a closed one that could not be paused, or not wholly', async () => {
  await killConsoles(['a'], { confirm: false })
  refuses = ['a']
  await panicStop()
  assert.equal(label(), '2 of 3 paused · A console could not be paused')
  refuses = []
  doubts = { a: 'partial' }
  await panicStop()
  assert.equal(label(), '3 paused · A console only in part: something it started is still running')
  ends('a')
  assert.equal(label(), 'All paused')
})

test('a closed one that could not be ended has no tile, and is stopped and counted all the same', async () => {
  await killConsoles(['a'], { confirm: false })
  waits.delete('a')
  undead.add('a')
  await panicStop()
  assert.deepEqual(paused, ['a', 'member', 'b'])
  assert.equal(label(), 'All paused')
  await resumeAll(['a'])
  assert.equal(label(), '2 paused · 1 still running')
  // the window is loaded again and knows of no closed ones any more; main does
  closing.clear()
  await panicStop()
  assert.deepEqual(paused, ['a', 'member', 'b', 'a'])
})

test('until Undo brings it back: then it is its own board’s, not the open one’s', async () => {
  ipc.handle('pty:info', (id: string) => ({ id, autoApproves: false, ending: ending(id) }))
  await killConsoles(['a', 'b'], { confirm: false })
  // a could not be ended, and its tile asked main for its output (pty:buffer), which makes it an open one again
  waits.delete('a')
  useApp.setState({ project: boardA() })
  await Promise.all(['a', 'b'].map(attachConsole))
  assert.deepEqual([...closing], ['b'], 'b ends all the same')
  ends('b')
  useApp.setState({ project: boardB() })
  await settle()
  await panicStop()
  assert.deepEqual(paused, ['elsewhere'])
  assert.equal(label(), 'All paused')
})

test('one that is brought back and started again is its own board’s, not the open one’s', async () => {
  ipc.handle('pty:spawn', ({ id }: { id: string }) => (running.set(id, 'working'), { id, status: 'working', autoApproves: false, ending: waits.has(id) }))
  // it had ended before its tile was closed, so no exit follows
  await killConsoles(['ended'], { confirm: false })
  waits.delete('ended')
  useApp.setState({ project: boardA() })
  await startConsole(consoleNode('ended') as any, 80, 24)
  useApp.setState({ project: boardB() })
  await settle()
  await panicStop()
  assert.deepEqual(paused, ['elsewhere'])
  assert.equal(label(), 'All paused')
})

test('but a start that finds the old one still waiting to be ended leaves it among the closed', async () => {
  ipc.handle('pty:spawn', ({ id }: { id: string }) => ({ id, status: 'working', autoApproves: false, ending: waits.has(id) }))
  await killConsoles(['a'], { confirm: false })
  useApp.setState({ project: boardA() })
  await startConsole(consoleNode('a') as any, 80, 24)
  assert.ok(closing.has('a'))
  ends('a')
  assert.ok(!closing.has('a'))
})

test('nor over one that is closed after the stop, until it has ended', async () => {
  await panicStop()
  await resumeAll(['a'])
  await killConsoles(['a'], { confirm: false })
  assert.equal(label(), '2 paused · 1 still running')
  ends('a')
  assert.equal(label(), 'All paused')
})

test('a console started after the stop is counted as running, and a second press pauses it', async () => {
  await panicStop()
  const p = boardA()
  p.workspaces[0].nodes.push(consoleNode('late'))
  useApp.setState({ project: p })
  setStatus('late', 'working')
  assert.equal(label(), '3 paused · 1 still running')
  await panicStop()
  assert.equal(label(), 'All paused')
})

test('a window that is loaded again finds the stop still in effect, and can resume it', async () => {
  await panicStop()
  // the page is new: it knows nothing, then opens its board
  useApp.setState({ project: null })
  assert.equal(label(), null)
  // and a stop from the phone meanwhile is not lost on it either
  setStatus('late', 'working')
  await main.stopBoard(ctx, 'p', ['late'])
  useApp.setState({ project: boardA() })
  await settle()
  assert.equal(label(), 'All paused')
  await resumeAfterPanic()
  assert.deepEqual(resumed, ['a', 'member', 'b', 'late'])
})

test('after a crash the window does not claim that paused consoles kept running', () => {
  assert.equal(afterCrash(0, 0), '')
  assert.equal(afterCrash(3, 0), ' Your consoles kept running.')
  assert.doesNotMatch(afterCrash(3, 2), /kept running/)
  assert.match(afterCrash(3, 2), /2 of 3 are still paused/)
})

test('a stop belongs to its board: another one neither shows it nor resumes it', async () => {
  await panicStop()
  useApp.setState({ project: boardB() })
  await settle()
  assert.equal(label(), null)
  await resumeAfterPanic()
  assert.deepEqual(resumed, [])
  assert.deepEqual((await panicStop()).paused, ['elsewhere'])
  assert.equal(label(), 'All paused')
  useApp.setState({ project: boardA() })
  await settle()
  await resumeAfterPanic()
  assert.deepEqual(resumed, ['a', 'member', 'b'])
  assert.equal(running.get('elsewhere'), 'paused')
})

test('a console resumed on its own tile is no longer the panic stop’s, even when the user pauses it again', async () => {
  await panicStop()
  await resumeAll(['a'])
  resumed = []
  assert.equal(label(), '2 paused · 1 still running')
  setStatus('a', 'paused')
  await resumeAfterPanic()
  assert.deepEqual(resumed, ['member', 'b'])
})

test('the bar goes away once the consoles it is about have ended', async () => {
  await panicStop()
  for (const id of ['a', 'member', 'b']) ends(id)
  assert.equal(label(), null)
})

test('a resume that fails is said, and Resume stays there to press again', async () => {
  await panicStop()
  refuses = ['b']
  await resumeAfterPanic()
  assert.match(toasts(), /b could not be fully resumed/)
  assert.deepEqual(usePanic.getState().paused, ['b'])
  ipc.handle('stop:resume', () => {
    throw new Error('main is gone')
  })
  await resumeAfterPanic()
  assert.match(toasts(), /Could not resume: main is gone/)
})

test('Pause on a tile, team or workspace says which one it could not pause', async () => {
  ipc.handle('pty:pause', (id: string) => {
    if (id === 'b') throw new Error('no')
    return 'ok'
  })
  assert.deepEqual((await pauseConsoles(['a', 'b'])).failed, ['b'])
  assert.match(toasts(), /b could not be paused/)
  ipc.handle('pty:pause', () => 'partial')
  await pauseConsoles(['a'])
  assert.match(toasts(), /a only in part: something it started is still running/)
})

test('after a phone stop, the window adds a console it knows and the saved board did not', async () => {
  ipc.emit('remote:paused', 'p')
  await settle()
  assert.deepEqual(paused, ['a', 'member', 'b'])
  ipc.emit('remote:paused', 'q')
  await settle()
  assert.equal(running.get('elsewhere'), 'working', 'not for a board that is not open')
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
  assert.deepEqual(paused, ['a', 'member', 'b'])
  assert.equal(useVoice.getState().pending, null, 'and the plan is dropped')
  assert.deepEqual(ipc.callsTo('pty:kill'), [])
})

// ---------------------------------------------------------------- what came with one agent on its own: the bar, own windows, own worktrees, limits

const nodesOf = () => useApp.getState().project!.workspaces.flatMap((w) => w.nodes) as any[]
const until = async (ok: () => boolean, ms = 4000) => {
  for (const end = Date.now() + ms; !ok() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 25))
}

test('"stop everything" typed while the bar talks to one Claude stops the board, and is not said to that Claude', async () => {
  const before = nodesOf().length
  for (const selection of [[], ['a']]) {
    useApp.setState({ selection } as any)
    await tellClaude('stop everything')
    assert.deepEqual(new Set(usePanic.getState().paused), new Set(['a', 'member', 'b']))
    await resumeAfterPanic()
  }
  assert.equal(nodesOf().length, before, 'no console was started for it')
  assert.deepEqual(ipc.sent.filter((c) => c.channel === 'pty:paste'), [])
})

test('"stop everything" is the board’s stop with a question or a charter in front as well; words around it make it a reply', async () => {
  const stops = [
    'stop everything', 'Stop everything!', ' halt all agents. ', 'panic', 'panic stop', 'STOP ALL',
    'stop everything now', 'stop everything please', 'stop everything, please!', 'please stop everything', 'Please, stop everything now!!',
    'stop  everything', 'stop\teverything', 'stop everything?', 'stop everything...', 'stop everything ;'
  ]
  // as speech is written down: a full stop at every pause
  const spoken = ['Okay. Stop everything.', 'Panic. Stop.', 'Stop. Everything.', 'Stop everything. Now.', 'Stop everything. Please.', 'Hey. Please. Stop. All agents. Right now.', 'Um... stop everything...']
  const replies = [
    'yes, stop everything', 'ok stop everything', 'no, stop everything now', 'do not stop everything', 'please do not stop everything',
    'stop everything that writes to the database', 'please stop everything in CI', 'stop everything now that it is merged', 'stop everything right now, then merge',
    'stop everything. Then merge', 'stop', 'please', 'now', 'no', 'pause the worker', 'stop please'
  ]
  for (const t of stops) {
    assert.equal(isReply(t), false, t)
    assert.equal(saysStopAll(t), true, `past the reply, it must be the stop: ${t}`)
  }
  for (const t of spoken) assert.equal(saysStopAll(t), true, t)
  for (const t of replies) assert.equal(isReply(t), true, t)
  assert.equal(isReply('@Maya stop everything'), false, 'said to somebody else, as before')

  // what Enter does with it, also with a plan that waits or a card of Oracle's beside the question
  const got: string[] = []
  const question = { key: 'q', kind: 'ready', actions: [], replyTo: { label: 'a', send: (t: string) => got.push(t) } }
  const beside = [
    () => {},
    () => useVoice.setState({ pending: { id: 'x', actions: [], steps: [], prompt: '', projectId: 'p', at: Date.now() } } as any),
    () => useHelm.setState({ tried: { request: '', doing: '', failed: '', tried: '', next: 'go on', to: { id: 'a', name: 'a' } } } as any),
    () => useHelm.setState({ tried: null, card: { id: 'c', request: '', source: 'typed', reply: '', options: [{ kind: 'panel', label: 'Loops', detail: '', panel: 'loops' }], ran: null, at: 0 } } as any)
  ]
  for (const put of beside) {
    useInbox.setState({ items: [question], front: 'q' } as any)
    put()
    enter('stop everything, please!')
    await settle()
    assert.deepEqual([got, new Set(usePanic.getState().paused)], [[], new Set(['a', 'member', 'b'])])
    await resumeAfterPanic()
  }
  useHelm.setState({ card: null })
  useVoice.setState({ pending: null })
  enter('yes, stop everything')
  await settle()
  assert.deepEqual([got, usePanic.getState().paused], [['yes, stop everything'], []])
  useInbox.setState({ items: [], front: null })
})

test('the shortcut works in a window of consoles too: the same handler takes the key there', async () => {
  let taken = 0
  const key = (k: object) => ({ ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, key: '>', code: 'Period', repeat: false, preventDefault: () => taken++, stopPropagation: () => taken++, ...k }) as any
  onPanicKey(key({ key: 'V', code: 'KeyV' }))
  await settle()
  assert.deepEqual([taken, paused], [0, []])
  onPanicKey(key({}))
  await settle()
  assert.deepEqual([taken, new Set(paused)], [2, new Set(['a', 'member', 'b'])])
  // drawn by this page, but with a window, and so key presses, of its own
  assert.match(fs.readFileSync('src/renderer/src/chrome/Popouts.tsx', 'utf8'), /w\.addEventListener\('keydown', onPanicKey, \{ capture: true \}\)/)
})

test('worktrees made for new consoles take a moment: a stop pressed meanwhile starts none of them', async () => {
  let made!: () => void
  const git = new Promise<void>((r) => (made = r))
  ipc.handle('solo:create', async () => (await git, { cwd: '/trees/p/solo-x', branch: 'solo/x' }))
  const before = nodesOf().length
  const spawning = spawnIsolated({ agentId: 'claude' })
  await panicStop()
  made()
  assert.deepEqual(await spawning, [])
  assert.equal(nodesOf().length, before)
  assert.match(toasts(), /not started/i)
  // and one started after it is the user's own doing
  assert.equal((await spawnIsolated({ agentId: 'claude' })).length, 1)
})

test('a console that is started again for another model is not, once the board is stopped', async () => {
  const kills = () => ipc.callsTo('pty:kill').flat()
  // waiting for its moment while the freeze is on its way
  let land!: () => void
  gate = new Promise<void>((r) => (land = r))
  const freeze = ctx.ptys.pauseMany
  // on Windows a console still reads as idle until the freeze has landed
  ctx.ptys.pauseMany = async (ids: string[]) => (await gate, freeze(ids))
  tuneConsole('b', { model: 'opus' })
  const stopping = panicStop()
  await new Promise((r) => setTimeout(r, 1300))
  assert.deepEqual(kills(), [], 'not ended under the stop')
  land()
  await stopping
  gate = null
  ctx.ptys.pauseMany = freeze
  await resumeAfterPanic()
  await until(() => kills().length > 0)
  assert.deepEqual(kills(), ['b'], 'its turn comes after Resume')
  assert.equal(restarts('b'), true)
  // ended, and the stop comes before its terminal has started it again
  ends('b')
  await panicStop()
  assert.equal(restarts('b'), false, 'it stays ended, with Resume on its tile')
  // its workspace was not on screen: the tile is drawn later, with what the board has for it
  const launch = () => nodesOf().find((n) => n.id === 'b').data.launch
  assert.equal(launch(), 'resume', 'as it was asked for before the stop')
  await resumeAfterPanic()
  assert.equal(heldRestart('b'), true)
  assert.equal(launch(), 'ask', 'it waits to be resumed')
  assert.equal(heldRestart('b'), false, 'once: from here on it is like any console that is asked about')
  assert.equal(heldRestart('a'), false, 'one that was not ended for this')
  // the tile asks this first, before it starts what is to be resumed
  assert.match(fs.readFileSync('src/renderer/src/nodes/ConsoleNode.tsx', 'utf8'), /if \(heldRestart\(node\.id\) \|\| node\.data\.launch === 'ask'\) setPhase\('ask'\)\s+else launch\(node\.data\.launch === 'resume'\)/)
})

test('one that could not be ended for another model is not started again whenever it does end', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  for (const id of ['a', 'b']) {
    setStatus(id, 'idle')
    tuneConsole(id, { model: 'opus' })
  }
  t.mock.timers.tick(1200)
  assert.deepEqual(ipc.callsTo('pty:kill').flat(), ['a', 'b'])
  // b has ended, and its tile, in the other workspace, is only drawn later
  ends('b')
  t.mock.timers.tick(9000)
  assert.equal(restarts('a'), true, 'on a busy machine it takes seconds, and more when others are closed before it')
  t.mock.timers.tick(1000)
  const launch = (ws: number, id: string) => useApp.getState().project!.workspaces[ws]!.nodes.find((n) => n.id === id)!.data.launch
  assert.equal(restarts('a'), false)
  assert.equal(launch(0, 'a'), 'ask', 'nor when it is next drawn')
  assert.equal(restarts('b'), true)
  assert.equal(launch(1, 'b'), 'resume')
})

test('a console that used its tokens is only said to be paused when it is, and one that could not be is tried again', async () => {
  const limited = () => useApp.getState().updateNodeData('a', { sessionId: 's1', limit: { tokens: 10, used: 0, session: 's1', total: 0 } } as any)
  const limit = () => nodesOf().find((n) => n.id === 'a').data.limit
  ipc.handle('usage:sessions', () => ({ s1: 12 }))
  ipc.handle('pty:pause', () => 'failed')
  limited()
  await checkLimits()
  assert.doesNotMatch(toasts(), /is paused/)
  assert.match(toasts(), /a could not be paused/)
  assert.ok(!limit().hit, 'or the next look would count it as resumed, with as much again')
  useApp.setState({ toasts: [] } as any)
  ipc.handle('pty:pause', () => 'partial')
  await checkLimits()
  assert.match(toasts(), /a only in part/)
  assert.doesNotMatch(toasts(), /and is paused/)
  assert.equal(limit().hit, true)
  useApp.setState({ toasts: [] } as any)
  ipc.handle('pty:pause', () => 'ok')
  limited()
  await checkLimits()
  assert.match(toasts(), /a used its 10 tokens and is paused\. Resume gives it as many again\./)
})

test('a message for a console that has not started yet is not said to be for one that stopped', async () => {
  const id = 'late'
  useApp.setState((s: any) => ({ selection: [id], project: { ...s.project, workspaces: s.project.workspaces.map((w: any, i: number) => (i ? w : { ...w, nodes: [...w.nodes, consoleNode(id)] })) } }))
  await tellClaude('hello')
  assert.match(toasts(), /late has not started yet, so nothing was sent/)
  useApp.setState({ toasts: [] } as any)
  setStatus(id, 'idle')
  ends(id)
  await tellClaude('hello')
  assert.match(toasts(), /late is not running, so nothing was sent/)
})
