// Oracle speaks first: the rules by which it notices something, and what a notice may do. It is quiet and
// stays away from hands at work, it is answered on its card and nowhere else, and what others wrote is
// shown and never sent.
import { ipc } from '../support/renderer-env'
import { beforeEach, test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import type { NoticeSnapshot } from '@/voice/helm/notice'

const { useApp } = await import('@/state/store')
const { useFleet } = await import('@/engine/fleet')
const { usePanic } = await import('@/engine/panic')
const { useInbox } = await import('@/fleet/inboxModel')
const { useThread, useVoice } = await import('@/voice/thread')
const { useBar } = await import('@/voice/bar')
const { runCommand } = await import('@/voice/planner')
const { dismissHelm, primaryIndex, useHelm } = await import('@/voice/helm/helm')
const { look, nextNotice, notNow, pick, signals, useNotice, watchNotices } = await import('@/voice/helm/notice')

const SEC = 1000
const MIN = 60 * SEC
const NOW = Date.UTC(2026, 0, 5, 12)

// ---------------------------------------------------------------- the rules

type Console = NoticeSnapshot['consoles'][number]
const maya = (o: Partial<Console> = {}): Console => ({ id: 'a', name: 'Maya', status: 'working', since: NOW, held: 0, errors: [], ...o })
const board = (o: Partial<NoticeSnapshot> = {}): NoticeSnapshot => ({ consoles: [], team: null, ...o })
const kinds = (o: Partial<NoticeSnapshot>) => signals(NOW, board(o)).map((s) => s.kind)

test('stuck: working for 10 minutes with nothing new to show, and not a second less', () => {
  assert.deepEqual(kinds({ consoles: [maya({ since: NOW - 10 * MIN + SEC })] }), [])
  const [s] = signals(NOW, board({ consoles: [maya({ since: NOW - 10 * MIN })] }))
  assert.equal(s?.key, 'stuck:a')
  assert.deepEqual(s?.consoleIds, ['a'])
  assert.equal(s?.detail, 'Maya has been working for 10 minutes with nothing new on its screen.')
  for (const status of ['idle', 'needs-you', 'paused', 'done', 'exited'] as const) assert.deepEqual(kinds({ consoles: [maya({ status, since: NOW - 60 * MIN })] }), [], status)
})

test('stuck: the same error line three times, in three looks, the last of them within 10 minutes', () => {
  const error = (times: number, at: number, looks = 3) => ({ consoles: [maya({ errors: [{ line: 'Error: no such table', times, looks, at }] })] })
  assert.deepEqual(kinds(error(2, NOW)), [])
  assert.deepEqual(kinds(error(9, NOW, 1)), [], 'one burst')
  assert.deepEqual(kinds(error(9, NOW, 2)), [], 'run, fixed, run again')
  assert.deepEqual(kinds(error(3, NOW - 10 * MIN)), ['stuck'])
  assert.deepEqual(kinds(error(3, NOW - 10 * MIN - SEC)), [])
  const [s] = signals(NOW, board(error(4, NOW)))
  assert.equal(s?.detail, 'Maya has printed the same error 4 times.')
  assert.equal(s?.said, 'Error: no such table')
})

test('stuck: not for 10 minutes after its clocks started again', () => {
  const since = (held: number) => ({ consoles: [maya({ held, since: NOW - 60 * MIN, errors: [{ line: 'Error: x', times: 9, looks: 9, at: NOW }] })] })
  assert.deepEqual(kinds(since(NOW - 10 * MIN + SEC)), [])
  assert.deepEqual(kinds(since(NOW - 10 * MIN)), ['stuck'])
})

test('stuck: a Lead that waits for its workers is not, however little it shows', () => {
  const lead = (atWork: string[]) => ({ consoles: [maya({ since: 0 })], team: { lead: 'a', members: ['a', 'b'], todo: 0, changed: atWork.map((id) => ({ id, paths: [] })) } })
  assert.deepEqual(kinds(lead(['b'])), [])
  assert.deepEqual(kinds(lead([])), ['stuck'])
})

test('idle-with-plan: everyone on the team ready for 3 minutes, and a task nobody has started', () => {
  const team = (since: number, todo = 1, status: Console['status'] = 'idle') => ({
    consoles: [maya({ status: 'idle', since: NOW - 60 * MIN }), maya({ id: 'b', name: 'Bo', status, since })],
    team: { lead: 'a', members: ['a', 'b'], todo, changed: [] }
  })
  assert.deepEqual(kinds(team(NOW - 3 * MIN + SEC)), [])
  assert.deepEqual(kinds(team(NOW - 3 * MIN)), ['idle-with-plan'])
  assert.deepEqual(kinds(team(NOW - 3 * MIN, 0)), [], 'the whole plan is taken up')
  assert.deepEqual(kinds(team(NOW - 3 * MIN, 1, 'needs-you')), [], 'one of them waits for the user')
})

test('conflict: two worktrees of a team with the same file changed', () => {
  const team = (b: string[]) => ({
    consoles: [maya(), maya({ id: 'b', name: 'Bo' })],
    team: { lead: 'l', members: ['a', 'b'], todo: 0, changed: [{ id: 'a', paths: ['src/api.ts', 'src/db.ts'] }, { id: 'b', paths: b }] }
  })
  assert.deepEqual(kinds(team(['src/ui.ts'])), [])
  const [s] = signals(NOW, board(team(['src/ui.ts', 'src/db.ts'])))
  assert.deepEqual([s?.kind, s?.consoleIds, s?.detail], ['conflict', ['a', 'b'], 'Maya and Bo have both changed the same file.'])
  assert.equal(s?.said, 'src/db.ts')
  const [two] = signals(NOW, board(team(['src/api.ts', 'src/db.ts'])))
  assert.deepEqual([two?.detail, two?.said], ['Maya and Bo have both changed the same 2 files.', 'src/api.ts, src/db.ts'])
})

test('spend: 80% of a console’s own limit, until it is hit', () => {
  const limit = (used: number, o = {}) => ({ consoles: [maya({ limit: { tokens: 500_000, used, ...o } })] })
  assert.deepEqual(kinds(limit(399_999)), [])
  assert.deepEqual(kinds(limit(400_000)), ['spend'])
  assert.deepEqual(kinds(limit(500_000, { hit: true })), [])
  assert.deepEqual(kinds({ consoles: [maya()] }), [], 'no limit, no notice')
  assert.equal(signals(NOW, board(limit(410_000)))[0]?.detail, 'Maya has used 82% of its token limit, 410K of 500K. It is paused when it gets there.')
})

test('a key is shown at most once in 30 minutes, and the next signal has its turn meanwhile', () => {
  const [a, b] = signals(NOW, board({ consoles: [maya({ since: 0 }), maya({ id: 'b', since: 0 })] }))
  assert.equal(nextNotice([a!], {}, NOW), a)
  assert.equal(nextNotice([a!], { 'stuck:a': NOW - 29 * MIN }, NOW), null)
  assert.equal(nextNotice([a!], { 'stuck:a': NOW - 31 * MIN }, NOW), a)
  assert.equal(nextNotice([a!, b!], { 'stuck:a': NOW - 29 * MIN }, NOW), b)
})

test('what a console printed is one plain line of at most 140 characters', () => {
  const said = (line: string) => signals(NOW, board({ consoles: [maya({ errors: [{ line, times: 3, looks: 3, at: NOW }] })] }))[0]!.said!
  assert.equal(said('Error:\u0007 \u001b[31mbad\u001b[0m\tthing\r\nhappened \u202egnp.exe'), 'Error: bad thing happened gnp.exe')
  assert.equal([...said(`Error: ${'x'.repeat(500)}`)].length, 140)
  const file = `src/${'y'.repeat(300)}.ts`
  const [s] = signals(NOW, board({ consoles: [maya(), maya({ id: 'b', name: 'Bo' })], team: { lead: 'l', members: [], todo: 0, changed: [{ id: 'a', paths: [file] }, { id: 'b', paths: [file] }] } }))
  assert.equal([...s!.said!].length, 140)
  assert.ok(!s!.detail.includes('yyy'), 'nor is it in the sentence, which goes in the Night log')
})

// ---------------------------------------------------------------- the board it looks at

const node = (id: string, name: string, data: object = {}) => ({ id, type: 'console', x: 0, y: 0, w: 1, h: 1, z: 1, data: { name, agentId: 'claude', ...data } })
let screen: Record<string, string[]> = {}
/** its console prints something new for every look, unless a test is about one that does not */
let busy = true
let lines = 0
let started = false

/** a key or a pointer in the window */
let hand = () => {}
window.addEventListener = ((type: string, fn: () => void) => void (type === 'keydown' && (hand = fn))) as never

beforeEach(() => {
  dismissHelm()
  useNotice.setState({ up: null })
  screen = {}
  busy = true
  ipc.calls.length = 0
  ipc.sent.length = 0
  ipc.handle('pty:tail', (id: string) => [...(busy ? [`compiled ${++lines} files`] : []), ...(screen[id] ?? [])].join('\n'))
  ipc.handle('pty:prompt', () => null)
  ipc.handle('pty:say', () => true)
  ipc.handle('fleet:userMessage', () => true)
  ipc.handle('pty:pause', () => 'ok')
  useFleet.setState({ state: null })
  useInbox.setState({ items: [], front: null })
  useVoice.setState({ phase: 'idle', pending: null, reply: '', transcript: '', captionUntil: 0 })
  useThread.setState({ entries: [] })
  useBar.setState({ once: false, filled: false })
  usePanic.setState({ projectId: 'p', paused: [], failed: [], pausing: false })
  useApp.setState({
    panel: null, drawer: null, confirms: [], toasts: [], doubts: {}, focusedNode: null, selection: [], approving: {},
    live: { a: true, b: true }, statuses: { a: 'working', b: 'idle' },
    settings: { ...useApp.getState().settings, speakReplies: false, helm: true, oracleSpeaksFirst: true, barTo: 'team' },
    project: {
      schema: 1, id: 'p', name: 'p', path: '/tmp/p', activeWorkspaceId: 'w', lastOpened: 0, extras: {},
      workspaces: [{ id: 'w', name: 'W', nodes: [node('a', 'Maya'), node('b', 'Bo')], groups: [], wires: [], ink: [], camera: { x: 0, y: 0, zoom: 1 }, extras: {} }]
    }
  } as never)
})

/** Oracle at work on a clock of the test's own, for as many minutes of 30-second looks as asked. */
async function watch(t: TestContext) {
  // each test starts hours after the one before, which nothing of it reaches
  clock += 5 * 60 * MIN
  // (the interval too, or the one that is started here would keep this file from ending)
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: clock })
  if (!started) watchNotices()
  started = true
  await look()
  return async (minutes: number) => {
    for (let i = 0; i < minutes * 2; i++) {
      clock += 30 * SEC
      t.mock.timers.setTime(clock)
      await look()
    }
  }
}
let clock = NOW

const card = () => useNotice.getState().up
const labels = () => card()?.routes.map((r) => r.label)
const night = () => ipc.callsTo('journal:append').map(([e]) => (e as { text: string }).text)
const typed = () => ipc.callsTo('pty:say')
const toasts = () => useApp.getState().toasts.map((x) => x.text)
const ERROR = 'Error: connect ECONNREFUSED 127.0.0.1:5432'
/** Once more the same error, and the look that sees it. */
const again = async (pass: (minutes: number) => Promise<void>, line = `  ⎿  ${ERROR}`) => {
  screen.a = [...(screen.a ?? []), 'once more', line]
  await pass(0.5)
}
/** Maya, whose command failed the same way in each of the last three looks. */
async function stuck(t: TestContext) {
  const pass = await watch(t)
  await pass(11)
  for (let i = 0; i < 3; i++) await again(pass)
  assert.equal(card()?.signal.kind, 'stuck', 'the notice is up')
  return pass
}
/** a moment later, when its buttons take a click */
const later = (t: TestContext, ms = 700) => t.mock.timers.setTime((clock += ms))

test('a notice is quiet: no caption, no speech, nothing in the thread, and it says what it is about', async (t) => {
  useApp.setState((s) => ({ settings: { ...s.settings, speakReplies: true } }))
  await stuck(t)
  assert.deepEqual([card()?.signal.detail, card()?.signal.said], ['Maya has printed the same error 3 times.', ERROR])
  assert.deepEqual(card()?.routes.map((r) => [r.label, r.detail]), [
    ['Ask it what is blocking', 'Send to Maya: “What is blocking you? Say it in one or two sentences, and say what you need from me.”'],
    ['Summarise what it tried', 'Oracle reads the end of its terminal. Nothing is sent to Maya.'],
    ['Show it', 'Go to Maya']
  ])
  assert.deepEqual(useThread.getState().entries, [])
  assert.deepEqual([useVoice.getState().reply, useVoice.getState().captionUntil, useVoice.getState().speaking], ['', 0, false])
})

test('a notice does not take the Enter key', async (t) => {
  await stuck(t)
  assert.equal(primaryIndex(), null)
})

test('no word answers a notice: typed or spoken, it goes where it would have gone', async (t) => {
  const pass = await stuck(t)
  ipc.handle('cli:run', () => ({ code: 1, text: '' }))
  for (const w of ['yes', 'no', '2', 'option 2', 'not now', 'dismiss']) {
    void runCommand(w, 'typed')
    await new Promise((r) => setImmediate(r))
    useHelm.setState({ thinking: false })
    useVoice.setState({ phase: 'idle', pending: null })
    useApp.setState({ confirms: [] })
    dismissHelm()
  }
  assert.deepEqual([typed(), ipc.callsTo('fleet:userMessage')], [[], []], 'none of its routes ran')
  assert.equal(night().length, 1, 'and nobody answered it')
  await pass(0.5)
  assert.ok(card(), 'it is there, or back')
})

test('"Not now" keeps it away for 30 minutes from then, and the Night log says so', async (t) => {
  const pass = await stuck(t)
  await pass(5)
  assert.ok(card(), 'it does not go by itself while its cause is there')
  notNow()
  assert.equal(card(), null)
  assert.deepEqual(night(), [
    'Oracle noticed: Maya has printed the same error 3 times. It offered “Ask it what is blocking”, “Summarise what it tried” and “Show it”.',
    "You said “Not now” to Oracle's notice: Maya has printed the same error 3 times."
  ])
  for (let m = 0; m < 29; m++) {
    await again(pass)
    await pass(0.5)
    assert.equal(card(), null, `after ${m + 1} minutes`)
  }
  await pass(1.5)
  assert.ok(card())
})

test('its buttons take no click in the first moment: it may have come up under one', async (t) => {
  await stuck(t)
  later(t, 500)
  notNow()
  await pick(0)
  assert.ok(card())
  assert.deepEqual(typed(), [])
  later(t, 200)
  notNow()
  assert.equal(card(), null)
})

test('a stuck console is asked in its own terminal at once, also one of a team, with the words the row showed', async (t) => {
  useFleet.setState({ state: { projectId: 'p', projectPath: '/tmp/p', members: { a: { id: 'a', role: 'lead', name: 'Maya', agentId: 'codex', projectId: 'p', cwd: '/t', status: 'working', createdAt: 1 } }, tasks: [], messages: [], asks: [], ready: null } as never })
  await stuck(t)
  const row = card()!.routes[0]!.detail
  later(t)
  await pick(0)
  const [[to, words]] = typed() as [[string, string]]
  assert.equal(to, 'a')
  assert.ok(row.includes(`“${words}”`))
  assert.doesNotMatch(words, /ECONNREFUSED|Maya/)
  assert.deepEqual(ipc.callsTo('fleet:userMessage'), [], 'a team’s messages wait until it is idle, which a stuck one never is')
  assert.match(night().at(-1)!, /^You picked “Ask it what is blocking” on Oracle's notice: /)
  assert.deepEqual(toasts(), ['Asked Maya'])
})

test('a console that asks something by the time of the pick is shown, and the user is told that nothing was typed', async (t) => {
  let shown = 0
  Object.assign(globalThis, { CSS: { escape: (s: string) => s } })
  document.querySelector = (() => ({ checkVisibility: () => true, focus: () => shown++ })) as never
  for (const ask of [() => ipc.handle('pty:prompt', () => ({ question: 'Run rm -rf build?', options: [] })), () => useApp.getState().setStatus('a', 'needs-you')]) {
    await stuck(t)
    later(t)
    ipc.handle('pty:say', () => false)
    ask()
    await pick(0)
    assert.deepEqual(toasts().slice(-1), ['Maya is asking you something, so nothing was typed. Answer that first.'])
    assert.equal(card(), null)
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(shown, 1, 'the keyboard is in its terminal')
    shown = 0
    t.mock.timers.reset()
    useApp.getState().setStatus('a', 'working')
    ipc.handle('pty:prompt', () => null)
    screen = {}
  }
})

test('"Asked Maya" is said only when main typed the words: she may have ended while a question was open', async (t) => {
  await stuck(t)
  later(t)
  ipc.handle('pty:say', () => false)
  const { live } = useApp.getState()
  useApp.setState({ live: {} })
  await pick(0)
  assert.deepEqual(toasts(), ['Maya is not running, so nothing was sent.'])
  useApp.setState({ toasts: [], live })
})

test('a console that was answered a moment ago takes no words yet, and is not said to have ended', async (t) => {
  await stuck(t)
  later(t)
  ipc.handle('pty:say', () => false)
  useApp.setState({ live: { ...useApp.getState().live, a: true } })
  await pick(0)
  assert.deepEqual(toasts(), ['Maya could not take that just now, so nothing was sent. Try again in a moment.'])
  useApp.setState({ toasts: [] })
})

test('"Summarise what it tried" is picked when there is an answer, and the Night log has none of it', async (t) => {
  await stuck(t)
  later(t)
  ipc.handle('cli:run', () => ({ code: 0, text: '{"doing":"Migrating","failed":"The database","tried":"Three times","next":"Start it"}' }))
  await pick(1)
  assert.ok(useHelm.getState().tried)
  assert.equal(card(), null)
  assert.deepEqual(night(), [
    'Oracle noticed: Maya has printed the same error 3 times. It offered “Ask it what is blocking”, “Summarise what it tried” and “Show it”.',
    "You picked “Summarise what it tried” on Oracle's notice: Maya has printed the same error 3 times."
  ])
  assert.deepEqual(typed(), [])
})

test('a summary left open keeps no other notice away', async (t) => {
  useApp.getState().setStatus('b', 'working')
  const pass = await stuck(t)
  later(t)
  ipc.handle('cli:run', () => ({ code: 0, text: '{"doing":"Migrating","failed":"The database","tried":"Three times","next":"Start it now"}' }))
  await pick(1)
  const { tried } = useHelm.getState()
  assert.equal(card(), null)
  for (let i = 0; i < 3; i++) {
    screen.b = [...(screen.b ?? []), 'once more', 'psql: error: the same for Bo']
    await pass(0.5)
  }
  assert.equal(card()?.signal.detail, 'Bo has printed the same error 3 times.')
  assert.ok(tried && useHelm.getState().tried === tried)
})

test('what Oracle’s card says is about the board it was asked on: another one, or none, and it is gone', async (t) => {
  await watch(t)
  const cards = [
    { card: null, tried: { request: 'r', doing: 'd', failed: 'f', tried: 't', next: 'Start it now', to: { id: 'a', name: 'Maya' }, at: 0 } },
    { card: { id: 'h', request: 'r', source: 'typed' as const, reply: 'Pick one', options: [], ran: null, at: 0 }, tried: null }
  ]
  const { project } = useApp.getState()
  for (const up of cards)
    for (const next of [{ ...project!, id: 'q' }, null]) {
      useApp.setState({ project })
      useHelm.setState(up)
      useApp.setState({ project: { ...project!, name: 'renamed' } })
      assert.deepEqual([useHelm.getState().card, useHelm.getState().tried], [up.card, up.tried], 'the same board')
      useApp.setState({ project: next })
      assert.deepEqual([useHelm.getState().card, useHelm.getState().tried], [null, null])
    }
})

test('a summary that came to nothing leaves the notice with its other buttons', async (t) => {
  await stuck(t)
  later(t, 5000)
  hand()
  ipc.handle('cli:run', () => {
    assert.equal(card(), null, 'it makes way while Oracle reads')
    throw new Error('Claude Code (claude) is not on your PATH')
  })
  await pick(1)
  assert.deepEqual(toasts(), ['Oracle could not summarise what Maya tried: Claude Code (claude) is not on your PATH'])
  assert.deepEqual(labels(), ['Ask it what is blocking', 'Summarise what it tried', 'Show it'])
  assert.equal(night().length, 1, 'nothing was picked, and it is the same notice')

  later(t)
  ipc.handle('cli:run', () => (hand(), { code: 1, text: '' }))
  await pick(1)
  assert.equal(card(), null, 'not under hands that went on to something else')
  later(t, 5000)
  await look()
  assert.ok(card())
  assert.equal(night().length, 1)
})

test('it stays when its agent is ready for a moment, and that moment is no look of its own', async (t) => {
  useApp.getState().setStatus('b', 'working')
  await stuck(t)
  for (let i = 0; i < 3; i++) {
    screen.b = [...(screen.b ?? []), 'psql: error: the same for Bo']
    for (const status of ['idle', 'working'] as const) {
      later(t, 1000)
      useApp.getState().setStatus('a', status)
      await new Promise((r) => setImmediate(r))
      assert.ok(card(), status)
    }
  }
  await look()
  assert.equal(card()?.signal.consoleIds[0], 'a')
  notNow()
  await look()
  assert.equal(card(), null, 'Bo printed its error in one burst')
})

test('it goes at once when its console is paused or ends, also in the middle of a look', async (t) => {
  const gone: [string, () => unknown][] = [
    ['paused', () => useApp.getState().setStatus('a', 'paused')],
    ['ended', () => (useApp.getState().setLive('a', false), useApp.getState().setStatus('a', 'exited'))],
    ['paused in a look', () => {
      ipc.handle('pty:tail', () => (useApp.getState().setStatus('a', 'paused'), screen.a!.join('\n')))
      return look()
    }]
  ]
  for (const [what, go] of gone) {
    await stuck(t)
    await go()
    await new Promise((r) => setImmediate(r))
    assert.equal(card(), null, what)
    assert.match(night().at(-1)!, /^Oracle's notice went by itself: /)
    t.mock.timers.reset()
    useApp.getState().setLive('a', true)
    useApp.getState().setStatus('a', 'working')
    screen = {}
  }
})

test('an agent that approves by itself is asked about first, and to decline is to pick nothing', async (t) => {
  useApp.setState({ approving: { a: true } } as never)
  const pass = await stuck(t)
  for (const yes of [false, true]) {
    later(t)
    const picked = pick(0)
    await new Promise((r) => setImmediate(r))
    const [question] = useApp.getState().confirms
    assert.match(JSON.stringify(question), /What is blocking you\?/)
    assert.equal(card(), null, 'the question is in front')
    question!.resolve(yes)
    useApp.setState({ confirms: [] })
    await picked
    assert.equal(typed().length, yes ? 1 : 0)
    assert.equal(night().length, yes ? 2 : 1)
    if (!yes) await pass(0.5)
    assert.equal(!!card(), !yes, yes ? 'answered' : 'not answered, so it is back')
  }
})

test('it goes by itself when its cause is gone, and the Night log says so', async (t) => {
  const pass = await stuck(t)
  useApp.getState().setStatus('a', 'idle')
  await pass(0.5)
  assert.equal(card(), null)
  assert.match(night().at(-1)!, /^Oracle's notice went by itself: Maya has printed/)
})

test('it does not come while something else is in front, nor stay when something comes', async (t) => {
  const pass = await stuck(t)
  const inFront: [string, () => void, () => void][] = [
    ['a panel', () => useApp.setState({ panel: { name: 'settings' } }), () => useApp.setState({ panel: null })],
    ['a drawer', () => useApp.setState({ drawer: { name: 'ci' } }), () => useApp.setState({ drawer: null })],
    ['a console on the full screen', () => useApp.setState({ focusedNode: 'b' }), () => useApp.setState({ focusedNode: null })],
    ['a dialog', () => useApp.setState({ confirms: [{} as never] }), () => useApp.setState({ confirms: [] })],
    ['an Inbox card', () => useInbox.setState({ items: [{ key: 'k', kind: 'ask', actions: [] } as never] }), () => useInbox.setState({ items: [] })],
    ['a plan to confirm', () => useVoice.setState({ pending: {} as never }), () => useVoice.setState({ pending: null })],
    ['a listening voice', () => useVoice.setState({ phase: 'listening' }), () => useVoice.setState({ phase: 'idle' })],
    ['a thinking Oracle', () => useHelm.setState({ thinking: true }), () => useHelm.setState({ thinking: false })],
    ['an answer of Oracle’s', () => useHelm.setState({ card: { id: 'h', request: 'r', source: 'typed', reply: 'mine', options: [], ran: null, at: 0 } }), () => dismissHelm()],
    ['text in the bar', () => useBar.setState({ filled: true }), () => useBar.setState({ filled: false })]
  ]
  for (const [what, put, take] of inFront) {
    assert.ok(card(), `there before ${what}`)
    put()
    assert.equal(card(), null, `makes way for ${what}`)
    await pass(0.5)
    assert.equal(card(), null, `not over ${what}`)
    take()
    await again(pass)
    assert.ok(card(), `back after ${what}`)
  }
  assert.equal(night().length, 1, 'one line, for it was the same notice each time')
})

test('an Inbox that is folded away is not in front', async (t) => {
  await stuck(t)
  useInbox.setState({ items: [{ key: 'k', kind: 'notice', actions: [] } as never], folded: true })
  assert.ok(card())
  useInbox.setState({ folded: false })
  assert.equal(card(), null)
  useInbox.setState({ items: [] })
})

test('one that made way for an hour is still the same notice, and one whose cause was gone that long is not', async (t) => {
  const pass = await stuck(t)
  useApp.setState({ focusedNode: 'b' })
  for (let m = 0; m < 60; m++) {
    await again(pass)
    await pass(0.5)
  }
  assert.equal(card(), null)
  useApp.setState({ focusedNode: null })
  await pass(0.5)
  assert.ok(card(), 'back')
  assert.equal(night().length, 1, 'written once')

  useApp.setState({ focusedNode: 'b' })
  screen.a = []
  await pass(60)
  useApp.setState({ focusedNode: null })
  for (let i = 0; i < 3; i++) await again(pass)
  assert.ok(card(), 'another')
  assert.equal(night().length, 2)
})

test('it does not come within 3 seconds of a key or a click, wherever that was', async (t) => {
  const pass = await watch(t)
  await pass(11)
  await again(pass)
  await again(pass)
  screen.a = [...screen.a!, ERROR]
  later(t, 27_500)
  hand()
  later(t, 2500)
  await look()
  assert.equal(card(), null)
  await pass(0.5)
  assert.ok(card())
})

const read = (file: string) => fs.readFileSync(path.join('test', 'fixtures', 'notice', file), 'utf8').split(/\r?\n/)

test('a run with several failures is no loop: node --test, a traceback, ESLint, a diff, 40 numbered cases', async (t) => {
  const pass = await watch(t)
  await pass(11)
  const run = (line: (i: number) => string) => Array.from({ length: 40 }, (_, i) => [line(i + 1), '    at run (src/run.ts:12:5)']).flat()
  const runs: Record<string, string[]> = {
    spec: read('node-spec.txt'), tap: read('node-tap.txt'), traceback: read('traceback.txt'), eslint: read('eslint.txt'), diff: read('catch.diff'),
    cases: run((i) => `✗ case ${i} failed`), files: run((i) => `FAIL src/part${i}.test.ts`), pytest: run((i) => `FAILED tests/test_api.py::test_${i} - TypeError: bad`)
  }
  for (const [what, lines] of Object.entries(runs)) {
    screen.a = lines
    await pass(1.5)
    assert.equal(card(), null, what)
    screen.a = []
    await pass(0.5)
  }
})

test('the same command that fails in three looks is a loop', async (t) => {
  const pass = await watch(t)
  await pass(11)
  const failed = ['● Bash(npm run migrate)', '  ⎿  Error: Exit code 1', '     psql: error: connection to server at "127.0.0.1", port 5432 failed: Connection refused']
  screen.a = failed
  await pass(0.5)
  screen.a = [...failed, ...failed]
  await pass(0.5)
  assert.equal(card(), null, 'twice')
  screen.a = [...failed, ...failed, ...failed]
  await pass(0.5)
  assert.match(card()?.signal.said ?? '', /^psql: error: connection to server/)
})

test('run, fix, run again is no loop, however often the first run had it', async (t) => {
  const pass = await watch(t)
  await pass(11)
  const tsc = (line: number) => `src/db.ts(${line},5): error TS2322: Type 'string' is not assignable to type 'number'.`
  screen.a = ['● Bash(npx tsc)', tsc(12), tsc(31), tsc(48)]
  await pass(0.5)
  screen.a = [...screen.a, '● Bash(npx tsc)', tsc(48)]
  await pass(0.5)
  assert.equal(card(), null)
})

test('other failures, run after run, are no loop: what only announces an error is not one', async (t) => {
  const pass = await watch(t)
  await pass(11)
  const tap = (i: string) => [`not ok 1 - ${i}`, '  error: |-', '    Expected values to be strictly equal:', "  name: 'AssertionError'", '  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:', 'Traceback (most recent call last):', '} catch (error) {', '  ⎿  Error: Exit code 1']
  screen.a = []
  for (const i of ['adds', 'takes away', 'divides', 'rounds']) {
    screen.a = [...screen.a, ...tap(i)]
    await pass(0.5)
    assert.equal(card(), null, i)
  }
})

test('the same error is the same with another time, number at the end of a word or line of the file', async (t) => {
  const pass = await watch(t)
  await pass(11)
  await again(pass, '12:04:01 ERROR job12 failed in src/job.ts:14:3 after 1.2s')
  await again(pass, '12:04:09 ERROR job13 failed in src/job.ts:15:3 after 900ms')
  await again(pass, '12:05:22 ERROR job14 failed in src/job.ts:14 after 3s')
  assert.match(card()?.signal.detail ?? '', /the same error 3 times/)
})

test('lines that only mention errors are none', async (t) => {
  const pass = await watch(t)
  await pass(11)
  for (const line of ['Found 0 errors', '12 passed, 0 failed', 'errors: 0', 'Read(src/error.ts)', 'src/errors/index.ts', '❯ fix the failed build', '+   log("request failed")', '- error: no such table', '⎿  Error: Exit code 1', 'no errors']) {
    for (let i = 0; i < 4; i++) await again(pass, line)
    assert.equal(card(), null, line)
  }
})

test('errors that were on the screen before it was looked at are history', async (t) => {
  screen.a = [ERROR, 'a', ERROR, 'b', ERROR]
  const pass = await watch(t)
  await pass(11)
  await again(pass)
  await again(pass)
  assert.equal(card(), null, 'twice since')
  await again(pass)
  assert.match(card()?.signal.detail ?? '', /6 times/)
})

test('a spinner and its clock are nothing new, and a line of output is', async (t) => {
  busy = false
  const pass = await watch(t)
  const spin = (i: number) => (screen.a = ['● Running the tests', `${'✻✽✶'[i % 3]} Working… (${i > 2 ? `${Math.floor(i / 2)}m ` : ''}${i}s · esc to interrupt)`])
  const minutes = async (n: number, more: string[] = []) => {
    for (let i = 0; i < n * 2; i++) {
      spin(i)
      screen.a = [...more, ...screen.a!]
      await pass(0.5)
    }
  }
  await minutes(9)
  await minutes(9, ['● Something else'])
  assert.equal(card(), null, 'there was something new 9 minutes ago')
  await minutes(2, ['● Something else'])
  assert.match(card()?.signal.detail ?? '', /^Maya has been working for \d+ minutes with nothing new on its screen\.$/)
})

test('nothing is stuck on a stopped board, for 10 minutes after Resume, or right after the computer woke up', async (t) => {
  busy = false
  const pass = await watch(t)
  await pass(5)
  useApp.getState().setStatus('a', 'paused')
  await pass(20)
  assert.equal(card(), null)
  useApp.getState().setStatus('a', 'working')
  await pass(1)
  for (let i = 0; i < 3; i++) await again(pass)
  await pass(7)
  assert.equal(card(), null, 'resumed 9 and a half minutes ago')
  await pass(0.5)
  assert.match(card()?.signal.detail ?? '', /the same error 3 times/)
  later(t)
  notNow()

  clock += 8 * 60 * MIN
  t.mock.timers.setTime(clock)
  await look()
  for (let i = 0; i < 3; i++) await again(pass)
  await pass(8)
  assert.equal(card(), null, 'awake for 9 and a half minutes')
  await pass(0.5)
  assert.ok(card())

  usePanic.setState({ paused: ['b'] })
  await pass(0.5)
  assert.equal(card(), null, 'the board was stopped')
})

test('two workers on one file: pause both, without a second question, or ask the Lead', async (t) => {
  const member = (id: string, role: string, o = {}) => ({ id, role, name: id, agentId: 'claude', projectId: 'p', cwd: `/t/${id}`, status: 'working', createdAt: 1, ...o })
  const paths = (...paths: string[]) => ({ leadId: 'l', branch: 'x', diff: { files: 1, add: 1, del: 0, at: 1, paths } })
  useApp.setState((s) => ({ live: { a: true, b: true, l: true }, statuses: { a: 'working', b: 'working', l: 'idle' }, project: { ...s.project!, workspaces: [{ ...s.project!.workspaces[0]!, nodes: [node('a', 'Maya'), node('b', 'Bo'), node('l', 'Lead')] as never }] } }))
  useFleet.setState({ state: { projectId: 'p', projectPath: '/tmp/p', members: { l: member('l', 'lead'), a: member('a', 'worker', paths('src/api.ts')), b: member('b', 'worker', paths('src/ui.ts')) }, tasks: [], messages: [], asks: [], ready: null } as never })
  const pass = await watch(t)
  assert.equal(card(), null)
  useFleet.setState((s) => ({ state: { ...s.state!, members: { ...s.state!.members, b: member('b', 'worker', paths('src/ui.ts', 'src/api.ts')) } } as never }))
  await pass(0.5)
  assert.deepEqual([card()?.signal.detail, card()?.signal.said], ['Maya and Bo have both changed the same file.', 'src/api.ts'])
  assert.deepEqual(labels(), ['Pause both', 'Ask the Lead about it'])
  assert.ok(night().every((l) => !l.includes('api.ts')))
  later(t)
  await pick(0)
  assert.deepEqual([useVoice.getState().pending, useApp.getState().confirms], [null, []], 'not asked again')
  assert.deepEqual(ipc.callsTo('pty:pause'), [['a'], ['b']])

  // the Lead may be waiting for reports: a message of the team's is what ends that wait
  await pass(31)
  await pick(1)
  const [[to, words]] = ipc.callsTo('fleet:userMessage') as [[string, string]]
  assert.equal(to, 'l')
  assert.doesNotMatch(words, /api|Maya|Bo/)
})

test('only working consoles are read, and none with the setting off or Oracle off', async (t) => {
  const pass = await watch(t)
  await pass(1)
  assert.deepEqual([...new Set(ipc.callsTo('pty:tail').map(([id]) => id))], ['a'])
  for (const off of [{ oracleSpeaksFirst: false }, { helm: false }]) {
    useApp.setState((s) => ({ settings: { ...s.settings, oracleSpeaksFirst: true, helm: true, ...off } }))
    ipc.calls.length = 0
    for (let i = 0; i < 4; i++) await again(pass)
    await pass(20)
    assert.deepEqual(ipc.calls, [], JSON.stringify(off))
    assert.equal(card(), null)
  }
})

test('switched off with a notice up, or another project opened, the notice goes', async (t) => {
  const pass = await stuck(t)
  useApp.setState((s) => ({ settings: { ...s.settings, oracleSpeaksFirst: false } }))
  assert.equal(card(), null)
  useApp.setState((s) => ({ settings: { ...s.settings, oracleSpeaksFirst: true } }))
  await pass(11)
  for (let i = 0; i < 3; i++) await again(pass)
  assert.ok(card())
  useApp.setState((s) => ({ project: { ...s.project!, id: 'q' } }))
  assert.equal(card(), null)
})

test('what was read while the setting went off, or another project opened, is not shown', async (t) => {
  const pass = await watch(t)
  await pass(11)
  await again(pass)
  await again(pass)
  screen.a = [...screen.a!, ERROR]
  later(t, 30_000)
  ipc.handle('pty:tail', () => (useApp.setState((s) => ({ project: { ...s.project!, id: 'other' } })), screen.a!.join('\n')))
  await look()
  assert.equal(card(), null)
})

test('a Lead that works alone can be stuck, and a console that is still pausing cannot', async (t) => {
  useFleet.setState({ state: { projectId: 'p', projectPath: '/tmp/p', members: { a: { id: 'a', role: 'lead', name: 'Maya', agentId: 'claude', projectId: 'p', cwd: '/t', status: 'working', createdAt: 1 } }, tasks: [], messages: [], asks: [], ready: null } as never })
  busy = false
  const pass = await watch(t)
  await pass(9)
  useApp.setState({ doubts: { a: 'pausing' } } as never)
  await pass(3)
  assert.equal(card(), null, 'pausing')
  useApp.setState({ doubts: {} })
  await pass(0.5)
  assert.match(card()?.signal.detail ?? '', /nothing new on its screen/)
})

for (const [what, agentId] of [['a shell', 'shell'], ['a console whose agent is gone from the settings', 'my-agent']])
  test(`${what} is not typed into: it is shown or paused`, async (t) => {
    useApp.setState((s) => ({ project: { ...s.project!, workspaces: [{ ...s.project!.workspaces[0]!, nodes: [node('a', 'dev', { agentId })] as never }] } }))
    await stuck(t)
    assert.deepEqual(labels(), ['Pause it', 'Summarise what it tried', 'Show it'])
  })
