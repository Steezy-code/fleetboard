// Oracle speaks first: the rules by which it notices something, and what a notice may do. It is quiet, it
// never runs anything by itself, no word that only agrees picks one of its routes, and what others wrote
// is shown and never sent.
import { ipc } from '../support/renderer-env'
import { beforeEach, test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import type { NoticeSnapshot } from '@/voice/helm/notice'

const { useApp } = await import('@/state/store')
const { useFleet } = await import('@/engine/fleet')
const { useCi } = await import('@/workbench/ciStore')
const { usePanic } = await import('@/engine/panic')
const { useInbox } = await import('@/fleet/inboxModel')
const { useThread, useVoice } = await import('@/voice/thread')
const { useBar } = await import('@/voice/bar')
const { runCommand } = await import('@/voice/planner')
const { autoSafe, closeHelm, dismissHelm, pickHelmOption, primaryIndex, runHelmOption, showHelm, useHelm } = await import('@/voice/helm/helm')
const { look, nextNotice, signals, watchNotices } = await import('@/voice/helm/notice')

const SEC = 1000
const MIN = 60 * SEC
const NOW = Date.UTC(2026, 0, 5, 12)

// ---------------------------------------------------------------- the rules

type Console = NoticeSnapshot['consoles'][number]
const maya = (o: Partial<Console> = {}): Console => ({ id: 'a', name: 'Maya', status: 'working', since: NOW, held: 0, errors: [], ...o })
const board = (o: Partial<NoticeSnapshot> = {}): NoticeSnapshot => ({ consoles: [], team: null, ci: null, ...o })
const kinds = (o: Partial<NoticeSnapshot>) => signals(NOW, board(o)).map((s) => s.kind)

test('stuck: working for 10 minutes with nothing new to show, and not a second less', () => {
  assert.deepEqual(kinds({ consoles: [maya({ since: NOW - 10 * MIN + SEC })] }), [])
  const [s] = signals(NOW, board({ consoles: [maya({ since: NOW - 10 * MIN })] }))
  assert.equal(s?.key, 'stuck:a')
  assert.deepEqual(s?.consoleIds, ['a'])
  assert.equal(s?.detail, 'Maya has been working for 10 minutes with nothing new on its screen.')
  for (const status of ['idle', 'needs-you', 'paused', 'done', 'exited'] as const) assert.deepEqual(kinds({ consoles: [maya({ status, since: NOW - 60 * MIN })] }), [], status)
})

test('stuck: the same error line three times, the last of them within 10 minutes', () => {
  const error = (times: number, at: number) => ({ consoles: [maya({ errors: [{ line: 'Error: no such table', times, at }] })] })
  assert.deepEqual(kinds(error(2, NOW)), [])
  assert.deepEqual(kinds(error(3, NOW - 10 * MIN)), ['stuck'])
  assert.deepEqual(kinds(error(3, NOW - 10 * MIN - SEC)), [])
  const [s] = signals(NOW, board(error(4, NOW)))
  assert.equal(s?.detail, 'Maya has printed the same error 4 times.')
  assert.equal(s?.said, 'Error: no such table')
})

test('stuck: not for 10 minutes after its clocks started again', () => {
  const since = (held: number) => ({ consoles: [maya({ held, since: NOW - 60 * MIN, errors: [{ line: 'Error: x', times: 9, at: NOW }] })] })
  assert.deepEqual(kinds(since(NOW - 10 * MIN + SEC)), [])
  assert.deepEqual(kinds(since(NOW - 10 * MIN)), ['stuck'])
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
  assert.deepEqual([s?.kind, s?.consoleIds, s?.detail], ['conflict', ['a', 'b'], 'Maya and Bo have both changed src/db.ts.'])
  assert.equal(signals(NOW, board(team(['src/api.ts', 'src/db.ts'])))[0]?.detail, 'Maya and Bo have both changed src/api.ts and 1 more file.')
})

test('spend: 80% of a console’s own limit, until it is hit', () => {
  const limit = (used: number, o = {}) => ({ consoles: [maya({ limit: { tokens: 500_000, used, ...o } })] })
  assert.deepEqual(kinds(limit(399_999)), [])
  assert.deepEqual(kinds(limit(400_000)), ['spend'])
  assert.deepEqual(kinds(limit(500_000, { hit: true })), [])
  assert.deepEqual(kinds({ consoles: [maya()] }), [], 'no limit, no notice')
  assert.equal(signals(NOW, board(limit(410_000)))[0]?.detail, 'Maya has used 82% of its token limit, 410K of 500K. It is paused when it gets there.')
})

test('ci-red-unowned: red for 5 minutes', () => {
  const ci = (since: number) => ({ ci: { key: 'run:test', workflow: 'test', branch: 'main', since } })
  assert.deepEqual(kinds(ci(NOW - 5 * MIN + SEC)), [])
  const [s] = signals(NOW, board(ci(NOW - 5 * MIN)))
  assert.deepEqual([s?.kind, s?.detail], ['ci-red-unowned', 'The build “test” has been red on main for 5 minutes, and no agent is on it.'])
})

test('a key is shown at most once in 30 minutes, and the next signal has its turn meanwhile', () => {
  const [a, b] = signals(NOW, board({ consoles: [maya({ since: 0 }), maya({ id: 'b', since: 0 })] }))
  assert.equal(nextNotice([a!], {}, NOW), a)
  assert.equal(nextNotice([a!], { 'stuck:a': NOW - 29 * MIN }, NOW), null)
  assert.equal(nextNotice([a!], { 'stuck:a': NOW - 31 * MIN }, NOW), a)
  assert.equal(nextNotice([a!, b!], { 'stuck:a': NOW - 29 * MIN }, NOW), b)
})

test('what a console printed is one plain line of at most 140 characters', () => {
  const said = (line: string) => signals(NOW, board({ consoles: [maya({ errors: [{ line, times: 3, at: NOW }] })] }))[0]!.said!
  assert.equal(said('Error:\u0007 \u001b[31mbad\u001b[0m\tthing\r\nhappened \u202egnp.exe'), 'Error: bad thing happened gnp.exe')
  assert.equal([...said(`Error: ${'x'.repeat(500)}`)].length, 140)
  const file = `src/${'y'.repeat(300)}.ts`
  const [s] = signals(NOW, board({ consoles: [maya(), maya({ id: 'b', name: 'Bo' })], team: { lead: 'l', members: [], todo: 0, changed: [{ id: 'a', paths: [file] }, { id: 'b', paths: [file] }] } }))
  assert.ok(s!.detail.length < 180, s!.detail)
})

// ---------------------------------------------------------------- the board it looks at

const node = (id: string, name: string, data: object = {}) => ({ id, type: 'console', x: 0, y: 0, w: 1, h: 1, z: 1, data: { name, agentId: 'claude', ...data } })
let screen: Record<string, string[]> = {}
/** its console prints something new for every look, unless a test is about one that does not */
let busy = true
let lines = 0
let started = false

beforeEach(() => {
  dismissHelm()
  screen = {}
  busy = true
  ipc.calls.length = 0
  ipc.sent.length = 0
  ipc.handle('pty:tail', (id: string) => [...(busy ? [`compiled ${++lines} files`] : []), ...(screen[id] ?? [])].join('\n'))
  ipc.handle('fleet:userMessage', () => true)
  ipc.handle('pty:pause', () => 'ok')
  useFleet.setState({ state: null })
  useCi.setState({ status: null, path: null })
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

const card = () => useHelm.getState().card
const night = () => ipc.callsTo('journal:append').map(([e]) => (e as { text: string }).text)
const ERROR = 'Error: connect ECONNREFUSED 127.0.0.1:5432'
/** Maya, who has printed the same error three times since the look before. */
async function stuck(t: TestContext) {
  const pass = await watch(t)
  await pass(11)
  screen.a = ['starting', `  ⎿  ${ERROR}`, 'once more', `  ⎿  ${ERROR}`, 'once more', `  ⎿  ${ERROR}`]
  await pass(0.5)
  assert.equal(card()?.source, 'notice', 'the notice is up')
  return pass
}

test('a notice is quiet: no caption, no speech, nothing in the thread, and it says what it is about', async (t) => {
  useApp.setState((s) => ({ settings: { ...s.settings, speakReplies: true } }))
  await stuck(t)
  assert.equal(card()?.reply, `Maya has printed the same error 3 times. “${ERROR}”`)
  assert.deepEqual(card()?.options.map((o) => o.label), ['Ask it what is blocking', 'Show it'])
  assert.deepEqual(useThread.getState().entries, [])
  assert.deepEqual([useVoice.getState().reply, useVoice.getState().captionUntil, useVoice.getState().speaking], ['', 0, false])
})

test('a notice does not take the Enter key', async (t) => {
  await stuck(t)
  assert.equal(primaryIndex(), null)
  await runHelmOption()
  assert.equal(card()?.source, 'notice', 'and it is still there')
})

test('nothing of a notice runs by itself, whatever it says', () => {
  const panel = { kind: 'panel', label: 'Open CI', detail: '', panel: 'ci' } as const
  assert.equal(autoSafe(panel), true)
  assert.equal(autoSafe(panel, 'notice'), false)
  showHelm({ reply: 'r', options: [panel], auto: 0 }, '', 'notice')
  assert.equal(card()?.ran, null)
  assert.equal(useApp.getState().drawer, null)
})

test('words that agree to nothing pick none of its routes; "not now" and an option by its number do', async (t) => {
  await stuck(t)
  for (const w of ['yes', 'ok', 'Do it!', 'go ahead', 'sure', 'confirm', 'the first one please', 'one', '2', 'the second one', 'last']) assert.equal(pickHelmOption(w), null, w)
  for (const w of ['not now', 'Not now.', 'dismiss']) assert.equal(pickHelmOption(w), 'dismiss', w)
  for (const w of ['option 2', 'option two', 'run option 2 please']) assert.equal(pickHelmOption(w), 1, w)
  assert.equal(pickHelmOption('option 3'), null)
})

test('"yes" to a notice is a new request, and its key is not used up', async (t) => {
  const pass = await stuck(t)
  ipc.handle('cli:run', () => ({ code: 1, text: '' }))
  void runCommand('yes', 'typed')
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(ipc.sent.filter((s) => s.channel.startsWith('pty:')), [], 'nothing was typed into a console')
  assert.deepEqual(ipc.callsTo('fleet:userMessage'), [])
  assert.equal(card(), null, 'the notice made way')
  useHelm.setState({ thinking: false })
  useVoice.setState({ phase: 'idle' })
  useApp.setState({ confirms: [] })
  await pass(0.5)
  assert.equal(card()?.source, 'notice', 'and is back once nothing is in front')
  assert.equal(night().length, 1, 'written down once')
})

test('"not now" keeps it away for 30 minutes from then, and the Night log says so', async (t) => {
  const pass = await stuck(t)
  await pass(5)
  assert.ok(card(), 'it does not go by itself while its cause is there')
  await runCommand('not now', 'typed')
  assert.equal(card(), null)
  assert.deepEqual(night(), [
    'Oracle noticed: Maya has printed the same error 3 times. It offered “Ask it what is blocking” and “Show it”.',
    "You said “Not now” to Oracle's notice: Maya has printed the same error 3 times."
  ])
  for (let m = 0; m < 29; m++) {
    screen.a = [...screen.a!, ERROR]
    await pass(1)
    assert.equal(card(), null, `after ${m + 1} minutes`)
  }
  await pass(1.5)
  assert.equal(card()?.source, 'notice')
})

test('Esc and the X are the same as "Not now"', async (t) => {
  await stuck(t)
  closeHelm()
  assert.match(night().at(-1)!, /^You said “Not now”/)
})

test('a picked route types the words the row showed, and nothing of what the console printed', async (t) => {
  await stuck(t)
  const [send] = card()!.options
  assert.deepEqual(send?.targets, ['a'])
  assert.doesNotMatch(send!.text!, /ECONNREFUSED|Maya/)
  await runHelmOption(0)
  const typed = JSON.stringify(ipc.sent.concat(ipc.calls.filter((c) => c.channel.startsWith('pty:') && c.channel !== 'pty:tail')))
  assert.ok(typed.includes(send!.text!), typed)
  assert.ok(!typed.includes('ECONNREFUSED'))
  assert.match(night().at(-1)!, /^You picked “Ask it what is blocking” on Oracle's notice: /)
})

test('it goes by itself when its cause is gone, and the Night log says so', async (t) => {
  const pass = await stuck(t)
  useApp.getState().setStatus('a', 'idle')
  await pass(0.5)
  assert.equal(card(), null)
  assert.match(night().at(-1)!, /^Oracle's notice went by itself: Maya has printed/)
})

test('it does not come while something else is in front, nor stay when something comes', async (t) => {
  const pass = await watch(t)
  await pass(11)
  screen.a = [ERROR, 'a', ERROR, 'b', ERROR]
  const inFront: [string, () => void, () => void][] = [
    ['a panel', () => useApp.setState({ panel: { name: 'settings' } }), () => useApp.setState({ panel: null })],
    ['a console on the full screen', () => useApp.setState({ focusedNode: 'b' }), () => useApp.setState({ focusedNode: null })],
    ['a dialog', () => useApp.setState({ confirms: [{} as never] }), () => useApp.setState({ confirms: [] })],
    ['an Inbox card', () => useInbox.setState({ items: [{ key: 'k', kind: 'ask' } as never] }), () => useInbox.setState({ items: [] })],
    ['a plan to confirm', () => useVoice.setState({ pending: {} as never }), () => useVoice.setState({ pending: null })],
    ['a thinking Oracle', () => useHelm.setState({ thinking: true }), () => useHelm.setState({ thinking: false })]
  ]
  for (const [what, put, take] of inFront) {
    put()
    await pass(0.5)
    assert.equal(card(), null, `not over ${what}`)
    take()
    await pass(0.5)
    assert.equal(card()?.source, 'notice', `back after ${what}`)
    put()
    assert.equal(card(), null, `makes way for ${what}`)
    take()
  }
  const only: [string, () => void, () => void][] = [
    ['a listening voice', () => useVoice.setState({ phase: 'listening' }), () => useVoice.setState({ phase: 'idle' })],
    ['text in the bar', () => useBar.setState({ filled: true }), () => useBar.setState({ filled: false })],
    ['another card', () => useHelm.setState({ card: { id: 'h', request: 'r', source: 'typed', reply: 'mine', options: [], ran: null } }), () => dismissHelm()]
  ]
  for (const [what, put, take] of only) {
    put()
    await pass(0.5)
    assert.notEqual(card()?.source, 'notice', `not over ${what}`)
    take()
  }
  assert.equal(night().length, 1, 'one line, for it was the same notice each time')
})

test('a test runner that prints 40 different failures is not stuck', async (t) => {
  const pass = await watch(t)
  await pass(11)
  const run = (line: (i: number) => string) => Array.from({ length: 40 }, (_, i) => [line(i + 1), '    at run (src/run.ts:12:5)']).flat()
  for (const line of [(i: number) => `✗ case ${i} failed`, (i: number) => `FAIL src/part${i}.test.ts`, (i: number) => `FAILED tests/test_api.py::test_${i} - TypeError: bad`, (i: number) => `not ok ${i} - Error in number ${i * 7}`]) {
    screen.a = run(line)
    await pass(0.5)
    assert.equal(card(), null, line(1))
    screen.a = []
    await pass(0.5)
  }
})

test('the same error is the same with another time, number at the end of a word or line of the file', async (t) => {
  const pass = await watch(t)
  await pass(11)
  screen.a = [
    '12:04:01 ERROR job12 failed in src/job.ts:14:3 after 1.2s',
    'trying again',
    '12:04:09 ERROR job13 failed in src/job.ts:15:3 after 900ms',
    'trying again',
    '12:05:22 ERROR job14 failed in src/job.ts:14 after 3s'
  ]
  await pass(0.5)
  assert.match(card()?.reply ?? '', /the same error 3 times/)
})

test('lines that only mention errors are none', async (t) => {
  const pass = await watch(t)
  await pass(11)
  const lines = ['Found 0 errors', '12 passed, 0 failed', 'errors: 0', 'Read(src/error.ts)', 'src/errors/index.ts', '❯ fix the failed build', '⎿  Error: Exit code 1', 'no errors']
  screen.a = [...lines, 'a', ...lines, 'b', ...lines]
  await pass(0.5)
  assert.equal(card(), null)
})

test('errors that were on the screen before it was looked at are history', async (t) => {
  screen.a = [ERROR, 'a', ERROR, 'b', ERROR]
  const pass = await watch(t)
  await pass(9)
  assert.equal(card(), null)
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
  assert.match(card()?.reply ?? '', /^Maya has been working for \d+ minutes with nothing new on its screen\.$/)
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
  screen.a = [ERROR, 'a', ERROR, 'b', ERROR]
  await pass(8.5)
  assert.equal(card(), null, 'resumed 9 and a half minutes ago')
  await pass(0.5)
  assert.match(card()?.reply ?? '', /the same error 3 times/)
  closeHelm()

  clock += 8 * 60 * MIN
  t.mock.timers.setTime(clock)
  await look()
  screen.a = [...screen.a, ERROR, 'c', ERROR, 'd', ERROR]
  await pass(9.5)
  assert.equal(card(), null, 'awake for 9 and a half minutes')
  await pass(1)
  assert.equal(card()?.source, 'notice')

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
  assert.equal(card()?.reply, 'Maya and Bo have both changed src/api.ts.')
  assert.deepEqual(card()?.options.map((o) => o.label), ['Pause both', 'Ask the Lead about it'])
  const ask = card()!.options[1]!
  assert.doesNotMatch(ask.text!, /api|Maya|Bo/)

  await runHelmOption(0)
  assert.equal(useVoice.getState().pending, null, 'not asked again')
  assert.deepEqual(ipc.callsTo('pty:pause'), [['a'], ['b']])

  // a question to a member of a team is no new work for it: it goes as the Inbox's "Ask for a status" does
  await pass(31)
  ipc.calls.length = 0
  await runHelmOption(1)
  assert.deepEqual(ipc.callsTo('fleet:userMessage'), [['l', ask.text]])
})

test('a red build counts on the default branch only, from when it was first seen red', async (t) => {
  const status = (o = {}) => ({ ok: true as const, at: 1, branch: 'main', defaultBranch: 'main', slug: 'me/demo', prs: [], runs: [{ id: 1, workflow: 'test', title: '', branch: 'main', sha: '', event: 'push', state: 'failing' as const, detail: '', createdAt: '', url: '' }], ...o })
  useApp.setState({ statuses: { a: 'idle', b: 'idle' } })
  const pass = await watch(t)
  for (const other of [{ branch: 'feature' }, { defaultBranch: undefined }, { runs: [] }]) {
    useCi.setState({ status: status(other) })
    await pass(6)
    assert.equal(card(), null, JSON.stringify(other))
  }
  useCi.setState({ status: status() })
  await pass(5)
  assert.equal(card(), null)
  await pass(0.5)
  assert.match(card()?.reply ?? '', /^The build “test” has been red on main for 5 minutes/)
  assert.deepEqual(card()?.options.map((o) => [o.label, o.panel]), [['Open CI', 'ci']])
})

test('only working consoles are read, and none with the setting off or Oracle off', async (t) => {
  const pass = await watch(t)
  await pass(1)
  assert.deepEqual([...new Set(ipc.callsTo('pty:tail').map(([id]) => id))], ['a'])
  for (const off of [{ oracleSpeaksFirst: false }, { helm: false }]) {
    useApp.setState((s) => ({ settings: { ...s.settings, oracleSpeaksFirst: true, helm: true, ...off } }))
    ipc.calls.length = 0
    screen.a = [ERROR, 'a', ERROR, 'b', ERROR]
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
  screen.a = [...screen.a!, ERROR]
  await pass(0.5)
  assert.equal(card()?.source, 'notice')
  useApp.setState((s) => ({ project: { ...s.project!, id: 'q' } }))
  assert.equal(card(), null)
})

test('a shell is not typed into: it is shown or paused', async (t) => {
  useApp.setState((s) => ({ project: { ...s.project!, workspaces: [{ ...s.project!.workspaces[0]!, nodes: [node('a', 'dev', { agentId: 'shell' })] as never }] } }))
  await stuck(t)
  assert.deepEqual(card()?.options.map((o) => [o.kind, o.label]), [['actions', 'Pause it'], ['actions', 'Show it']])
})
