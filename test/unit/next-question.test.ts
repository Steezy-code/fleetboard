// One question of a console right behind the other: the second is in the Inbox too, wherever the first was answered,
// and the first does not come back. The window's side and main's own, joined as index.ts joins them; only the CLI is made up.
import { ipc } from '../support/renderer-env'
import { after, afterEach, beforeEach, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-next-question-'))
process.env.FLEETBOARD_HOME = home
const { PtyManager } = await import('../../src/main/pty')
const { StatusTracker } = await import('../../src/main/status')
const { TermScreen } = await import('../../src/main/screen')
const { DEFAULT_SETTINGS } = await import('../../src/shared/types')
const { useApp } = await import('@/state/store')
const { useFleet } = await import('@/engine/fleet')
const { wireConsoleEvents } = await import('@/engine/consoles')
const { useTeamRules } = await import('@/fleet/teamRules')
const { frontItem, readQuestions, refreshInbox, runAction, useInbox } = await import('@/fleet/inboxModel')
const { settled } = await import('@/lib/onScreen')
const { digit, enter } = await import('@/voice/bar')
const { noteListening, runCommand } = await import('@/voice/planner')

const ptys = new PtyManager(() => ({ isDestroyed: () => false, send: (channel: string, ...a: unknown[]) => ipc.emit(channel, ...a) }) as any, () => DEFAULT_SETTINGS)
clearInterval((ptys as any).tick)
after(() => fs.rmSync(home, { recursive: true, force: true }))

const press = (item: Parameters<typeof runAction>[0], i: number) => void (settled() && runAction(item, i))
const settle = () => new Promise((r) => setTimeout(r, 40))
const node = { id: 'a', type: 'console', x: 0, y: 0, w: 1, h: 1, z: 1, data: { name: 'Maya', agentId: 'claude' } }
/** what was typed into the console, and every status that the window was told */
let typed: string[] = []
let told: string[] = []
/** what is on its screen once the Enter of an answer is in: nothing drawn yet, if null */
let next: string | null = null
const DASHES = '╌'.repeat(79)
const dialog = (command: string, selected = 0) =>
  `\x1b[2J\x1b[H\x1b[?25l${'─'.repeat(79)}\r\n Bash command\r\n\r\n${DASHES}\r\n ${command}\r\n${DASHES}\r\n Do you want to proceed?\r\n${['Yes', "Yes, and don't ask again for this command", 'No'].map((o, i) => ` ${i === selected ? '❯' : ' '} ${i + 1}. ${o}`).join('\r\n')}`
const WORKING = '\x1b[2J\x1b[H✻ Working… (esc to interrupt)'
const session = () => (ptys as any).sessions.get('a')
async function draw(what: string) {
  session().tracker.output(Date.now())
  session().screen.write(what)
  await session().screen.flush()
}
/** main looks at every console, as it does each 700 ms, and the window reads the questions of the ones that ask */
async function look(afterMs = 700) {
  mock.timers.setTime(Date.now() + afterMs)
  ;(ptys as any).refreshStatuses()
  const { statuses } = useApp.getState()
  await readQuestions(Object.keys(statuses).filter((id) => statuses[id] === 'needs-you'))
  await settle()
}
const approval = () => {
  const f = frontItem()
  return f?.kind === 'approval' ? f.approval : null
}
const card = () => approval()?.command ?? null

beforeEach(async () => {
  mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  ipc.calls.length = 0
  typed = []
  told = []
  next = null
  const proc = {
    pid: 4,
    write: (d: string) => {
      typed.push(d)
      if (d === '\r' && next !== null) void draw(next)
    }
  }
  const tracker = new StatusTracker(Date.now() - 60_000, true)
  ;(ptys as any).sessions.set('a', { id: 'a', agentId: 'claude', cwd: home, proc, screen: new TermScreen(80, 24), tracker, activity: null, activityAt: 0, outputAt: 0, turn: 0 })
  ipc.handle('pty:answer', (_id, answer) => ptys.answer('a', answer))
  ipc.handle('pty:answerByRule', (_id, answer, command) => ptys.answer('a', answer, command))
  ipc.handle('pty:prompt', () => ptys.screen('a')?.prompt ?? null)
  ipc.handle('pty:tail', () => '')
  ipc.handle('pty:askReason', () => null)
  useFleet.setState({ state: null } as never)
  useTeamRules.setState({ rules: [] })
  useApp.setState({
    panel: null, drawer: null, confirms: [], toasts: [], live: { a: true }, statuses: { a: 'working' }, selection: ['a'], focusedNode: null,
    settings: { ...useApp.getState().settings, speakReplies: false, barTo: 'claude' },
    project: { schema: 1, id: 'p', name: 'p', path: home, activeWorkspaceId: 'w', lastOpened: 0, extras: {}, workspaces: [{ id: 'w', name: 'W', nodes: [node], groups: [], wires: [], ink: [], camera: { x: 0, y: 0, zoom: 1 }, extras: {} }] }
  } as never)
  useInbox.setState({ items: [], front: null, folded: false } as never)
  wireConsoleEvents()
  // the hook that says so comes for the first; for the ones behind it a CLI has often said it already
  ptys.hook('a', 'PermissionRequest', {})
  await draw(dialog('ls -la'))
})
const off = useApp.subscribe((s, was) => {
  if (s.statuses.a === was.statuses.a) return
  told.push(s.statuses.a!)
  // (as useInboxWatcher does)
  refreshInbox()
})
after(off)
afterEach(async () => {
  useApp.setState({ statuses: { a: 'idle' } } as never)
  await readQuestions([])
  await settle()
  mock.timers.reset()
})

const HOW: Record<string, () => unknown> = {
  'a spoken yes': () => (noteListening(), runCommand('yes', 'voice')),
  Enter: () => enter(''),
  'a number': () => digit(1),
  'a click': () => press(frontItem()!, 0),
  'its own terminal': () => ptys.write('a', '\r'),
  // (remote.ts hands it to the same function, with the mark of the card on the phone)
  'the phone': () => ptys.answer('a', approval()!.options[0]!.answer)
}
for (const [how, act] of Object.entries(HOW)) {
  test(`the first question is answered by ${how}: the one right behind it comes up in the Inbox`, async () => {
    await look()
    assert.equal(card(), 'ls -la')
    mock.timers.setTime(Date.now() + 700)
    next = dialog('rm -rf build')
    told = []
    await act()
    await settle()
    assert.deepEqual(typed, ['\r'])
    await look()
    assert.deepEqual([useApp.getState().statuses.a, card()], ['needs-you', 'rm -rf build'])
    // and that one is there to be answered in its turn
    mock.timers.setTime(Date.now() + 700)
    next = WORKING
    await act()
    await settle()
    await look()
    assert.deepEqual(typed, ['\r', '\r'])
    assert.equal(frontItem(), null)
  })

  if (how === 'its own terminal') continue
  test(`the first question is answered by ${how}: it leaves the Inbox at once, and stays away while the CLI has not drawn over it`, async () => {
    await look()
    mock.timers.setTime(Date.now() + 700)
    told = []
    await act()
    await settle()
    assert.deepEqual([useApp.getState().statuses.a, frontItem(), ptys.status('a')], ['working', null, 'working'])
    // main looks at the screen, and the question is still there
    await look(600)
    assert.deepEqual([useApp.getState().statuses.a, frontItem()], ['working', null])
    // a second answer to it would be for what comes next
    assert.deepEqual(await ptys.answer('a', { option: 'Yes' }), { ok: false, reason: 'gone' })
    assert.deepEqual(typed, ['\r'])
    await draw(dialog('rm -rf build'))
    await look(100)
    assert.equal(card(), 'rm -rf build')
    assert.deepEqual(told, ['working', 'needs-you'])
  })
}

test('a team rule answers the first question: the one right behind it comes up too', async () => {
  const member = { id: 'a', name: 'Maya', role: 'worker', leadId: 'lead', agentId: 'claude', projectId: 'p', cwd: home, status: 'working', createdAt: Date.now() }
  useFleet.setState({ state: { projectId: 'p', projectPath: home, members: { a: member }, tasks: [], messages: [], asks: [], ready: null } } as never)
  useTeamRules.setState({ rules: [{ leadId: 'lead', command: 'ls -la', fingerprint: 'f' }] } as never)
  next = dialog('rm -rf build')
  const cards: (string | null)[] = []
  const stop = useInbox.subscribe(() => cards.push(card()))
  await look()
  assert.deepEqual(typed, ['\r'], 'the rule answered')
  assert.deepEqual(cards.filter(Boolean), [], 'and no card came up for it')
  await look()
  stop()
  assert.equal(card(), 'rm -rf build')
})

test('the same question twice in a row is asked twice, and one whose answer did not arrive comes back', async () => {
  for (const drawn of [dialog('ls -la'), null]) {
    await draw(dialog('ls -la'))
    await look(5000)
    assert.equal(card(), 'ls -la')
    next = drawn
    mock.timers.setTime(Date.now() + 700)
    press(frontItem()!, 0)
    await settle()
    assert.equal(frontItem(), null)
    await look(2500)
    assert.equal(card(), 'ls -la')
  }
})

test('the same question in the next turn is there at once: what its CLI reports after the answer ends the wait', async () => {
  await look()
  next = WORKING
  mock.timers.setTime(Date.now() + 700)
  press(frontItem()!, 0)
  await settle()
  mock.timers.setTime(Date.now() + 200)
  ptys.hook('a', 'Stop', {})
  await draw('\x1b[2J\x1b[H> ')
  mock.timers.setTime(Date.now() + 200)
  ptys.hook('a', 'UserPromptSubmit', {})
  ptys.hook('a', 'PermissionRequest', {})
  await draw(dialog('ls -la'))
  told = []
  await look(100)
  await look(700)
  assert.deepEqual([useApp.getState().statuses.a, card(), told], ['needs-you', 'ls -la', []])
  next = WORKING
  mock.timers.setTime(Date.now() + 100)
  press(frontItem()!, 0)
  await settle()
  assert.deepEqual(typed, ['\r', '\r'])
})

const REFUSED = 'Maya has not reacted to the last answer yet, so nothing was sent. If it stays like that, open its console and answer there.'
for (const [how, act] of Object.entries(HOW).filter(([how]) => how !== 'its own terminal'))
  test(`a console that hangs after an answer: its question comes back, and a second answer by ${how} is not taken until it prints something, or 15 seconds are over`, async () => {
    await look()
    mock.timers.setTime(Date.now() + 700)
    await act()
    await settle()
    assert.deepEqual(typed, ['\r'])
    await look(2500)
    assert.deepEqual([useApp.getState().statuses.a, card()], ['needs-you', 'ls -la'], 'a key that got lost shows')
    for (const ms of [700, 11_000]) {
      await look(ms)
      useApp.setState({ toasts: [] })
      const res = await act()
      await settle()
      assert.deepEqual(typed, ['\r'], 'it would answer what the console asks next')
      if (how === 'the phone') assert.deepEqual(res, { ok: false, reason: 'silent' })
      else assert.deepEqual(useApp.getState().toasts.map((t) => t.text), [REFUSED])
      assert.equal(card(), 'ls -la')
    }
    // it goes on, with a question that nobody has seen yet
    await draw(dialog('rm -rf build'))
    await look(100)
    assert.equal(card(), 'rm -rf build')
    mock.timers.setTime(Date.now() + 700)
    await act()
    await settle()
    assert.deepEqual(typed, ['\r', '\r'])
    // and one that prints nothing for that long takes another answer
    await look(14_000)
    await act()
    await settle()
    assert.equal(typed.length, 2)
    await look(1001)
    await act()
    await settle()
    assert.equal(typed.length, 3)
  })

test('what is typed into the console itself goes in, whether it hangs or not', async () => {
  await look()
  mock.timers.setTime(Date.now() + 700)
  press(frontItem()!, 0)
  await settle()
  await look(2500)
  ptys.write('a', '\r')
  assert.deepEqual(typed, ['\r', '\r'])
})

test('a selection that moves under the arrow keys is no reaction to the Enter behind them', async () => {
  await look()
  mock.timers.setTime(Date.now() + 700)
  const answering = ptys.answer('a', { option: 'No' })
  await new Promise((r) => setTimeout(r, 20))
  await draw(dialog('ls -la', 2))
  assert.deepEqual(await answering, { ok: true })
  assert.deepEqual(typed, ['\x1b[B', '\x1b[B', '\r'])
  await look(2500)
  assert.deepEqual(await ptys.answer('a', { option: 'No' }), { ok: false, reason: 'silent' })
})

test('a message for a console that hangs after an answer waits, also between its questions when it goes on', async () => {
  await look()
  mock.timers.setTime(Date.now() + 700)
  press(frontItem()!, 0)
  await settle()
  await look(5000)
  assert.equal(await ptys.say('a', '1'), false)
  ptys.send('a', '1')
  await draw('\x1b[2J\x1b[H')
  await look(100)
  assert.equal(ptys.screen('a')?.prompt, null, 'the first is gone and the second not drawn yet')
  assert.equal(useApp.getState().statuses.a, 'working')
  assert.equal(await ptys.say('a', '1'), false)
  await new Promise((r) => setTimeout(r, 350))
  assert.deepEqual(typed, ['\r'])
  // (or it would wait for the next test's console)
  ;(ptys as any).sessions.delete('a')
  await new Promise((r) => setTimeout(r, 350))
})

test('a team rule never presses again in a console that has printed nothing since its answer: the card is there, and stays for the user', async () => {
  const member = { id: 'a', name: 'Maya', role: 'worker', leadId: 'lead', agentId: 'claude', projectId: 'p', cwd: home, status: 'working', createdAt: Date.now() }
  useFleet.setState({ state: { projectId: 'p', projectPath: home, members: { a: member }, tasks: [], messages: [], asks: [], ready: null } } as never)
  useTeamRules.setState({ rules: [{ leadId: 'lead', command: 'ls -la', fingerprint: 'f' }] } as never)
  // (in the app the answer takes a moment)
  ipc.handle('pty:answerByRule', async (_id, answer, command) => {
    await new Promise((r) => setTimeout(r, 10))
    return ptys.answer('a', answer, command)
  })
  await look()
  assert.deepEqual(typed, ['\r'], 'the rule answered')
  await look(2500)
  assert.equal(card(), 'ls -la')
  const cards: (string | null)[] = []
  const stop = useInbox.subscribe(() => cards.push(card()))
  for (const ms of [1500, 1500, 1500, 1500, 14_000, 3_600_000, -7_200_000, 1500]) await look(ms)
  stop()
  assert.deepEqual(typed, ['\r'], 'not after the 15 seconds either, nor with the clock set back')
  assert.deepEqual([...new Set(cards)], ['ls -la'], 'no blinking each time it is read')
  // the user can answer it there, and that is an answer that the rule waits for as well
  await look(3_700_000 + 3_600_000)
  press(frontItem()!, 0)
  await settle()
  for (const ms of [2500, 20_000]) await look(ms)
  assert.deepEqual(typed, ['\r', '\r'])
  // once it prints, the rule answers as before
  await draw(WORKING)
  await look(100)
  await draw(dialog('ls -la'))
  await look(2500)
  assert.deepEqual(typed, ['\r', '\r', '\r'])
})

test('the same question again in the same turn, which a CLI reports before it draws it, is there at once and stays', async () => {
  await look()
  mock.timers.setTime(Date.now() + 700)
  press(frontItem()!, 0)
  await settle()
  // reported while the first is still drawn: that one does not come back for it
  mock.timers.setTime(Date.now() + 50)
  told = []
  ptys.hook('a', 'PermissionRequest', {})
  await look(10)
  assert.deepEqual([told, frontItem()], [[], null])
  await draw('\x1b[2J\x1b[H')
  ptys.hook('a', 'PermissionRequest', {})
  await draw(dialog('ls -la'))
  for (const ms of [40, 100, 700, 700, 700]) {
    await look(ms)
    assert.deepEqual([useApp.getState().statuses.a, card()], ['needs-you', 'ls -la'])
  }
  assert.deepEqual(told, ['needs-you'])
})

test('the clock of the computer set back does not make an answer of a moment ago last', async () => {
  await look()
  mock.timers.setTime(Date.now() + 700)
  press(frontItem()!, 0)
  await settle()
  mock.timers.setTime(Date.now() - 3_600_000)
  await look(0)
  assert.equal(card(), 'ls -la')
  assert.deepEqual(await ptys.answer('a', { option: 'Yes' }), { ok: true })
})

test('the reply to an answer comes after word of the next question: the console still asks', async () => {
  ipc.handle('pty:answer', async (_id, answer) => {
    const res = await ptys.answer('a', answer as never)
    await draw(dialog('rm -rf build'))
    ;(ptys as any).refreshStatuses()
    return res
  })
  await look()
  mock.timers.setTime(Date.now() + 700)
  press(frontItem()!, 0)
  await settle()
  assert.equal(useApp.getState().statuses.a, 'needs-you')
  await look()
  assert.equal(card(), 'rm -rf build')
})

test('an answer that moves the selection first is one answer: the question is not another one with its last line picked', async () => {
  await look()
  mock.timers.setTime(Date.now() + 700)
  const deny = frontItem()!.actions.findIndex((a) => a.tone === 'deny')
  press(frontItem()!, deny)
  await new Promise((r) => setTimeout(r, 200))
  assert.deepEqual(typed, ['\x1b[B', '\x1b[B', '\r'])
  await draw(dialog('ls -la', 2))
  await look(100)
  assert.deepEqual([useApp.getState().statuses.a, frontItem()], ['working', null])
})

test('an answered console goes on with its turn: it is not idle for a moment, which would set off what waits for it to finish', async () => {
  await look(10_000)
  next = WORKING
  told = []
  mock.timers.setTime(Date.now() + 700)
  press(frontItem()!, 0)
  await settle()
  // its spinner has only just begun
  for (const ms of [300, 700, 700]) {
    await look(ms)
    await draw(WORKING)
  }
  assert.deepEqual(told, ['working'])
  // what its CLI says itself goes before that
  ptys.hook('a', 'Stop', {})
  assert.deepEqual(told, ['working', 'idle'])
})

test('nothing is typed for the board between two questions', async () => {
  await look()
  mock.timers.setTime(Date.now() + 700)
  press(frontItem()!, 0)
  await settle()
  await draw('\x1b[2J\x1b[H')
  assert.equal(ptys.screen('a')?.prompt, null, 'the first is gone and the second not drawn yet')
  assert.equal(await ptys.say('a', 'hello'), false)
  assert.deepEqual(typed, ['\r'])
})
