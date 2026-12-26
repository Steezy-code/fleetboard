// What a bare answer does with two things in front: an empty Enter, a number, a yes. Each may be meant for a plan that
// waits, a card of Oracle's or the Inbox's card, and the table below says who gets it in every pair.
import { ipc } from '../support/renderer-env'
import { mock, test } from 'node:test'
import assert from 'node:assert/strict'

const { useApp } = await import('@/state/store')
const { useThread, useVoice } = await import('@/voice/thread')
const { useHelm } = await import('@/voice/helm/helm')
const { useNotice } = await import('@/voice/helm/notice')
const { noteListening, runCommand } = await import('@/voice/planner')
const { frontItem, readQuestions, runAction, useInbox } = await import('@/fleet/inboxModel')
const { settled, useOnScreen } = await import('@/lib/onScreen')
const { digit, enter } = await import('@/voice/bar')

const log: string[] = []
const button = (label: string, more = {}) => ({ label, run: () => void log.push(label), ...more })
const agent = { replyTo: { label: 'Rowan', send: () => void log.push('to Rowan') } }
/** the Inbox's card in front */
const INBOX: Record<string, object | null> = {
  nothing: null,
  question: { kind: 'approval', actions: [button('Allow', { primary: true, tone: 'allow' }), button('Always allow'), button('Deny', { tone: 'deny' })] },
  ready: { kind: 'ready', ...agent, actions: [button('Merge', { primary: true }), button('View diff'), button('Discard', { tone: 'deny' })] },
  charter: { kind: 'charter', ...agent, actions: [button('Confirm', { primary: true }), button('Dismiss')] },
  'red CI': { kind: 'notice', actions: [button('Fix it', { primary: true }), button('Details'), button('Dismiss', { tone: 'deny' })] }
}
const tried = (to: object | null) => ({ tried: { doing: 'd', failed: 'f', tried: 't', next: 'Start the database first.', request: 'r', to, at: 0 } })
const card = (options: object[]) => ({ card: { id: 'h', request: 'r', source: 'typed', reply: 'Hello', options, ran: null, at: 0 } })
const panel = (name: string) => ({ kind: 'panel', label: name, detail: '', panel: name })
/** Oracle's card above the bar */
const ORACLE: Record<string, object> = {
  '': {},
  summary: tried({ id: 'a', name: 'Maya' }),
  'summary, no button': tried(null),
  routes: card([panel('memory'), panel('settings')]),
  'plain answer': card([]),
  notice: {}
}
const node = { id: 'a', type: 'console', x: 0, y: 0, w: 1, h: 1, z: 1, data: { name: 'Maya', agentId: 'claude' } }

/** what was typed for the last one is a while ago */
let later = 0
performance.now = () => Date.now() + later

async function put(plan: boolean, oracle: string, inbox: string) {
  later += 1000
  // (what the last one did to the Inbox is read again on a timer)
  if (log.length) await new Promise((r) => setTimeout(r, 1))
  log.length = ipc.calls.length = ipc.sent.length = 0
  for (const channel of ['journal:read', 'usage:tokens']) ipc.handle(channel, () => ({ days: [] }))
  ipc.handle('cli:run', () => ({ code: 0, text: '{"reply":"Hm","options":[]}' }))
  useApp.setState({
    panel: null, drawer: null, confirms: [], toasts: [], approving: {}, live: { a: true }, statuses: { a: 'idle' }, selection: ['a'], focusedNode: null,
    settings: { ...useApp.getState().settings, speakReplies: false, barTo: 'claude', helm: true, plannerAgent: 'codex' },
    project: { schema: 1, id: 'p', name: 'p', path: '/tmp/p', activeWorkspaceId: 'w', lastOpened: 0, extras: {}, workspaces: [{ id: 'w', name: 'W', nodes: [node], groups: [], wires: [], ink: [], camera: { x: 0, y: 0, zoom: 1 }, extras: {} }] }
  } as never)
  useThread.setState({ entries: [] })
  useHelm.setState({ card: null, tried: null, ...ORACLE[oracle] } as never)
  useNotice.setState({ up: oracle === 'notice' ? { signal: { key: 'k', kind: 'stuck', consoleIds: ['a'], detail: 'd' }, routes: [], at: 0 } : null } as never)
  useInbox.setState({ items: INBOX[inbox] ? [{ key: 'k', who: 'Rowan', sub: '', since: 0, ...INBOX[inbox] }] : [], front: 'k', folded: false } as never)
  const waits = { id: 'plan', actions: [{ type: 'openPanel', name: 'loops' }], steps: ['open loops'], prompt: 'Confirm?', projectId: 'p', workspaceId: 'w', at: Date.now() }
  useVoice.setState({ phase: 'idle', reply: '', captionUntil: 0, cancelThinking: null, pending: plan ? waits : null } as never)
  longThere()
}
/** All of it has been on screen for a while. */
const longThere = () => (useOnScreen.setState({ inbox: 0, oracle: 0, plan: 0, front: 0, panel: 0 }), noteListening())

/** Who got it, in a word or two. */
async function got(plan: boolean, oracle: string, inbox: string, act: () => unknown): Promise<string> {
  await put(plan, oracle, inbox)
  const before = useHelm.getState()
  const waited = useVoice.getState().pending
  await act()
  for (let i = 0; i < 25; i++) await new Promise((r) => setImmediate(r))
  const { pending, reply } = useVoice.getState()
  const said = useThread.getState().entries.map((e) => e.text)
  const now = useHelm.getState()
  const out = [...log]
  const open = useApp.getState().panel?.name
  if (open) out.push(open === 'loops' ? 'plan' : open === 'memory' ? 'route 1' : `opens ${open}`)
  if (waited && !pending && open !== 'loops') out.push(said.includes('Cancelled.') ? 'cancels plan' : 'DROPS PLAN')
  if (pending && pending.id !== waited?.id) out.push('new plan')
  if ([reply, ...useApp.getState().toasts.map((t) => t.text)].some((t) => t.startsWith('Nothing was answered'))) out.push('neither')
  if (ipc.callsTo('cli:run').length) out.push('asks Oracle')
  else if ((before.card && now.card?.id !== before.card.id && !open) || (before.tried && !now.tried)) out.push('closes card')
  if ([...ipc.sent, ...ipc.calls].some((c) => /^pty:(paste|say|send)$/.test(c.channel))) out.push('to Maya')
  return out.join(' + ') || '-'
}

/** Typed in the bar, where a number is a key as long as the Inbox's card has that button. */
const typed = (word: string) => async () => (/^\d$/.test(word) && digit(Number(word))) || enter(word)
const said = (word: string) => () => runCommand(word, 'voice')

// "said / typed" where the two are not the same. Rowan is the agent of the Inbox's card and Maya the one that is selected;
// "neither" is the line that says what to do. "new plan" offers to close Maya, which waits for a "confirm" of its own.
const TABLE = `
in front                  | Inbox    | Enter   | 1                     | yes                    | no                     | cancel                 | close it            | confirm
nothing                   | nothing  | -       | asks Oracle / to Maya | asks Oracle / to Maya  | asks Oracle / to Maya  | - / to Maya            | new plan / to Maya  | asks Oracle / to Maya
nothing                   | question | Allow   | Allow                 | Allow / to Maya        | Deny / to Maya         | - / to Maya            | new plan / to Maya  | asks Oracle / to Maya
nothing                   | ready    | Merge   | Merge                 | asks Oracle / to Rowan | asks Oracle / to Rowan | - / to Rowan           | new plan / to Rowan | asks Oracle / to Rowan
nothing                   | charter  | Confirm | Confirm               | asks Oracle / to Rowan | asks Oracle / to Rowan | - / to Rowan           | Dismiss / to Rowan  | Confirm / to Rowan
nothing                   | red CI   | Fix it  | Fix it                | asks Oracle / to Maya  | asks Oracle / to Maya  | - / to Maya            | Dismiss / to Maya   | asks Oracle / to Maya
plan                      | nothing  | neither | neither               | plan                   | cancels plan           | cancels plan           | neither             | plan
plan                      | question | neither | neither               | neither                | neither                | cancels plan           | neither             | plan
plan                      | ready    | neither | neither               | neither                | cancels plan           | cancels plan           | neither / to Rowan  | plan
plan                      | charter  | neither | neither               | neither                | cancels plan           | cancels plan           | Dismiss / to Rowan  | plan
plan                      | red CI   | neither | neither               | neither                | cancels plan           | cancels plan           | Dismiss / neither   | plan
summary                   | nothing  | -       | neither / to Maya     | neither / to Maya      | closes card / to Maya  | closes card / to Maya  | closes card         | neither / to Maya
summary                   | question | neither | neither               | neither / to Maya      | neither / to Maya      | closes card / to Maya  | closes card         | neither / to Maya
summary                   | ready    | neither | neither               | neither / to Rowan     | closes card / to Rowan | closes card / to Rowan | closes card         | neither / to Rowan
summary                   | charter  | neither | neither               | neither / to Rowan     | closes card / to Rowan | closes card / to Rowan | closes card         | neither / to Rowan
summary                   | red CI   | neither | neither               | neither / to Maya      | closes card / to Maya  | closes card / to Maya  | closes card         | neither / to Maya
summary, no button        | nothing  | -       | asks Oracle / to Maya | asks Oracle / to Maya  | closes card / to Maya  | closes card / to Maya  | closes card         | asks Oracle / to Maya
summary, no button        | question | Allow   | Allow                 | Allow / to Maya        | Deny / to Maya         | closes card / to Maya  | closes card         | asks Oracle / to Maya
summary, no button        | ready    | Merge   | Merge                 | asks Oracle / to Rowan | closes card / to Rowan | closes card / to Rowan | closes card         | asks Oracle / to Rowan
summary, no button        | charter  | Confirm | Confirm               | asks Oracle / to Rowan | closes card / to Rowan | closes card / to Rowan | closes card         | Confirm / to Rowan
summary, no button        | red CI   | Fix it  | Fix it                | asks Oracle / to Maya  | closes card / to Maya  | closes card / to Maya  | closes card         | asks Oracle / to Maya
routes                    | nothing  | route 1 | route 1               | route 1                | closes card            | closes card            | closes card         | route 1
routes                    | question | neither | neither               | neither                | neither                | closes card            | closes card         | neither
routes                    | ready    | neither | neither               | neither                | closes card            | closes card            | closes card         | neither
routes                    | charter  | neither | neither               | neither                | closes card            | closes card            | closes card         | neither
routes                    | red CI   | neither | neither               | neither                | closes card            | closes card            | closes card         | neither
plain answer              | nothing  | -       | asks Oracle           | asks Oracle            | closes card            | closes card            | closes card         | asks Oracle
plain answer              | question | Allow   | Allow                 | Allow / asks Oracle    | Deny / closes card     | closes card            | closes card         | asks Oracle
plain answer              | ready    | Merge   | Merge                 | asks Oracle            | closes card            | closes card            | closes card         | asks Oracle
plain answer              | charter  | Confirm | Confirm               | asks Oracle            | closes card            | closes card            | closes card         | Confirm / asks Oracle
plain answer              | red CI   | Fix it  | Fix it                | asks Oracle            | closes card            | closes card            | closes card         | asks Oracle
plan + summary            | nothing  | neither | neither               | neither                | cancels plan           | cancels plan           | closes card         | plan
plan + summary            | question | neither | neither               | neither                | neither                | cancels plan           | closes card         | plan
plan + summary            | ready    | neither | neither               | neither                | cancels plan           | cancels plan           | closes card         | plan
plan + summary            | charter  | neither | neither               | neither                | cancels plan           | cancels plan           | closes card         | plan
plan + summary            | red CI   | neither | neither               | neither                | cancels plan           | cancels plan           | closes card         | plan
plan + summary, no button | nothing  | neither | neither               | plan                   | cancels plan           | cancels plan           | closes card         | plan
plan + summary, no button | question | neither | neither               | neither                | neither                | cancels plan           | closes card         | plan
plan + summary, no button | ready    | neither | neither               | neither                | cancels plan           | cancels plan           | closes card         | plan
plan + summary, no button | charter  | neither | neither               | neither                | cancels plan           | cancels plan           | closes card         | plan
plan + summary, no button | red CI   | neither | neither               | neither                | cancels plan           | cancels plan           | closes card         | plan
plan + routes             | nothing  | neither | neither               | neither                | cancels plan           | cancels plan           | closes card         | plan
plan + routes             | question | neither | neither               | neither                | neither                | cancels plan           | closes card         | plan
plan + routes             | ready    | neither | neither               | neither                | cancels plan           | cancels plan           | closes card         | plan
plan + routes             | charter  | neither | neither               | neither                | cancels plan           | cancels plan           | closes card         | plan
plan + routes             | red CI   | neither | neither               | neither                | cancels plan           | cancels plan           | closes card         | plan
plan + plain answer       | nothing  | neither | neither               | plan                   | cancels plan           | cancels plan           | closes card         | plan
plan + plain answer       | question | neither | neither               | neither                | neither                | cancels plan           | closes card         | plan
plan + plain answer       | ready    | neither | neither               | neither                | cancels plan           | cancels plan           | closes card         | plan
plan + plain answer       | charter  | neither | neither               | neither                | cancels plan           | cancels plan           | closes card         | plan
plan + plain answer       | red CI   | neither | neither               | neither                | cancels plan           | cancels plan           | closes card         | plan
`

const rows = TABLE.trim().split('\n').map((l) => l.split('|').map((c) => c.trim()))
const words = rows[0]!.slice(2)
for (const oracle of Object.keys(ORACLE))
  for (const plan of [false, true]) {
    // a notice of Oracle's takes no answer, so it changes nothing
    const front = [plan ? 'plan' : '', oracle === 'notice' ? '' : oracle].filter(Boolean).join(' + ') || 'nothing'
    test(`who gets a short answer with ${front}${oracle === 'notice' ? ' and a notice' : ''} in front`, async () => {
      for (const inbox of Object.keys(INBOX)) {
        const is = [front, inbox]
        for (const word of words) {
          const byKey = await got(plan, oracle, inbox, typed(word === 'Enter' ? '' : word))
          const spoken = word === 'Enter' ? byKey : await got(plan, oracle, inbox, said(word === '1' ? 'Option 1.' : word))
          is.push(spoken === byKey ? spoken : `${spoken} / ${byKey}`)
        }
        assert.deepEqual(is, rows.find((r) => r[0] === front && r[1] === inbox))
      }
    })
  }

const HELD = 'Nothing was answered. Say “confirm” or “cancel” for the plan, or click a button.'
const toasts = () => useApp.getState().toasts.map((t) => t.text)
/** the Inbox's card in front, with these buttons */
const buttons = (...labels: string[]) => {
  useInbox.setState({ items: [{ key: 'k', kind: 'approval', actions: labels.map((l) => button(l)) }], front: 'k' } as never)
  longThere()
}

test('a card that is folded away is not in front: no key and no short word answers what is not in view', async () => {
  for (const [oracle, word, is] of [['', '', '-'], ['', '1', 'to Maya'], ['', 'allow', 'asks Oracle'], ['routes', '', 'route 1'], ['routes', '1', 'route 1']] as const) {
    const act = word === 'allow' ? said(word) : typed(word)
    assert.equal(await got(false, oracle, 'question', () => (useInbox.setState({ folded: true }), longThere(), act())), is, `${oracle} ${word}`)
  }
  assert.equal(await got(true, '', 'question', () => (useInbox.setState({ folded: true }), longThere(), said('yes')())), 'plan')
})

test('typed beside an agent that would get it, only a plain yes or no is for the plan', async () => {
  for (const word of ['confirm', 'Confirm.', 'confirm it, please']) assert.equal(await got(true, '', 'ready', typed(word)), 'plan', word)
  for (const word of ['cancel', 'Cancel that.', 'okay, cancel the plan', 'never mind', 'don’t', 'no']) assert.equal(await got(true, '', 'ready', typed(word)), 'cancels plan', word)
  for (const word of ['no, use the other one', 'confirm that the tests pass', 'stop the server first', 'go on with the second part']) assert.equal(await got(true, '', 'ready', typed(word)), 'to Rowan', word)
})

test('a plan that is on the screen for longer than a minute runs no more, and holds Enter like any other', async () => {
  const old = (act: () => unknown) => () => (useVoice.setState((s) => ({ pending: { ...s.pending!, at: Date.now() - 60_000 } })), longThere(), act())
  assert.equal(await got(true, '', 'ready', old(typed(''))), 'neither')
  for (const act of [typed('confirm'), said('confirm')]) {
    assert.equal(await got(true, '', 'ready', old(act)), 'DROPS PLAN')
    assert.equal(useVoice.getState().reply, 'I asked more than a minute ago, so I did nothing. Say it again.')
  }
})

test('the line about the plan is there once, however often Enter is pressed', async () => {
  await got(true, '', 'ready', async () => (await typed('')(), await typed('')()))
  assert.deepEqual(toasts(), [HELD])
})

test('a button of the Inbox is said by its number or by all of its words, digits too', async () => {
  for (const [word, is] of [
    ['Option 1.', 'Use port 8080'], ['1.', 'Use port 8080'], ['number 2, please', 'Fix it'], ['the second one', 'Fix it'], ['Option three', 'Use port 80'],
    ['Use port 80.', 'Use port 80'], ['use port 8080', 'Use port 8080'], ['Fix it', 'Fix it'],
    ['use port', 'asks Oracle'], ['is there 1 left', 'asks Oracle'], ['option 4', 'asks Oracle']
  ] as const) assert.equal(await got(false, '', 'nothing', () => (buttons('Use port 8080', 'Fix it', 'Use port 80'), said(word)())), is, word)
})

const CHANGED = 'What was in front has just changed, so nothing was answered.'

test('a spoken "close it" does not close a card that came to the front while it was said', async () => {
  assert.equal(await got(false, '', 'charter', () => (useVoice.setState({ heardAt: 0 }), said('close it')())), '-')
  assert.equal(useVoice.getState().reply, CHANGED)
})

test('a spoken answer to a card that is gone by then does not go on to a route or a plan', async () => {
  const gone = (word: string) => () => (longThere(), useInbox.setState({ items: [], front: null }), said(word)())
  for (const [plan, oracle, word] of [[false, 'routes', 'yes'], [false, 'routes', 'option one'], [true, '', 'yes'], [false, '', 'yes']] as const) {
    assert.equal(await got(plan, oracle, 'question', gone(word)), '-', `${plan} ${oracle} ${word}`)
    // (a plan has the caption)
    assert.equal(plan ? toasts().at(-1) : useVoice.getState().reply, CHANGED)
  }
  // the word that a plan asks for is for the plan, whatever else went away
  assert.equal(await got(true, '', 'question', gone('confirm')), 'plan')
  // a card that was folded away all along was not what the user spoke to
  assert.equal(await got(false, 'routes', 'question', () => (useInbox.setState({ folded: true }), gone('yes')())), 'route 1')
})

// ---------------------------------------------------------------- one question of a console behind the other

const YES_NO = [{ label: 'Yes, proceed (y)', selected: true }, { label: 'No (esc)', selected: false }]
const menu = (question: string, rows: string[]) => ({ reason: 'test', kind: 'menu', question, lines: [question, ...rows, '1. Yes, proceed (y)', '2. No (esc)'], options: YES_NO })
const runs = (...rows: string[]) => menu('Would you like to run the following command?', rows.map((r, i) => (i ? r : `$ ${r}`)))
const edits = (...rows: string[]) => menu('Would you like to make the following edits?', rows)
let clock = Date.now() + 1e6
/** Maya's console asks, and nothing else is in front. `next`: what is on her screen and her card from then on; `answered`: how many answers went to her */
async function maya(run: (next: (prompt: object | null, afterMs: number) => Promise<void>, answered: () => number) => Promise<void>) {
  await put(false, '', 'nothing')
  mock.timers.enable({ apis: ['Date'], now: (clock += 60_000) })
  const settle = () => new Promise((r) => setTimeout(r, 3))
  try {
    ipc.handle('pty:answer', () => ({ ok: false, reason: 'changed' }))
    ipc.handle('pty:askReason', () => null)
    ipc.handle('pty:tail', () => '')
    useApp.setState({ statuses: { a: 'needs-you' }, toast: () => {} } as never)
    await run(async (prompt, afterMs) => {
      mock.timers.setTime((clock += afterMs))
      ipc.handle('pty:prompt', () => prompt)
      await readQuestions(['a'])
      await settle()
    }, () => ipc.callsTo('pty:answer').length)
  } finally {
    // (a refresh with nobody asking forgets her question)
    useApp.setState({ statuses: { a: 'idle' }, toast } as never)
    await readQuestions([])
    await settle()
    mock.timers.reset()
  }
}
const { toast } = useApp.getState()
const wait = (ms: number) => mock.timers.setTime((clock += ms))
const PRESSES: Record<string, () => unknown> = { Enter: () => enter(''), 1: () => digit(1), 'a click': () => settled() && runAction(frontItem()!, 0) }

/** the second is another question, however alike they look */
const PAIRS: [string, object | null, object][] = [
  ['another command', runs('ls -la'), runs('rm -rf build')],
  ['a longer one', runs('npm test'), runs('npm test -- --watch')],
  ['a shorter one', runs('rm -rf build/cache'), runs('rm -rf build')],
  ['one with a space more', runs('rm -rf ab'), runs('rm -rf a b')],
  ['a command after an edit', edits('a.ts', '+ one'), runs('ls')],
  ['another edit', edits('a.ts', '+ one'), edits('a.ts', '+ two')],
  ['an edit that says what it is about only now', edits(), edits('a.ts', '+ one')],
  ['one that could not be read before', null, runs('rm -rf build')]
]
for (const [name, first, second] of PAIRS) {
  for (const [how, act] of Object.entries(PRESSES))
    test(`${how} for one question of a console does not answer the next in its place: ${name}`, () => maya(async (next, answered) => {
      await next(first, 0)
      await next(second, 1500)
      act()
      wait(600)
      act()
      assert.equal(answered(), 0)
      wait(1)
      act()
      assert.equal(answered(), 1, 'and does once it has been there for a moment')
    }))
  test(`a spoken yes to one question of a console does not allow the next in its place: ${name}`, () => maya(async (next, answered) => {
    await next(first, 0)
    noteListening()
    await next(second, 5000)
    wait(5000)
    await said('yes')()
    assert.deepEqual([answered(), useVoice.getState().reply], [0, CHANGED])
    noteListening()
    await said('yes')()
    assert.equal(answered(), 1)
  }))
}

test('a question that is only drawn again is the same one: it keeps its time and takes an answer at once', () => maya(async (next, answered) => {
  const drawn = [runs('npm run build --if-present'), runs('npm run build', '--if-present')]
  await next(drawn[0]!, 1500)
  wait(700)
  const { since } = frontItem()!
  noteListening()
  // (as often as it is read, for longer than anybody looks at it)
  for (const again of [...drawn, ...drawn, ...drawn]) {
    await next(again, 100)
    assert.equal(frontItem()!.since, since)
    const before = answered()
    for (const act of Object.values(PRESSES)) act()
    await said('yes')()
    assert.equal(answered(), before + 4)
  }
}))

test('one that shows more of its text, or less, or was not there for a reading, has waited since it was asked, and takes no answer at once', () => maya(async (next, answered) => {
  await next(edits('a.ts', '+ one'), 1500)
  const { since } = frontItem()!
  for (const again of [edits('a.ts', '+ one', '+ two'), edits('a.ts', '+ one', '+ two', '+ three'), edits('+ one'), edits('a.ts', '+ one', '+ two'), null, edits('a.ts', '+ one', '+ two')]) {
    noteListening()
    await next(again, 700)
    // (without its question the card has only the button that opens the console)
    if (!again) continue
    for (const act of [...Object.values(PRESSES), said('yes')]) await act()
    assert.deepEqual([frontItem()!.since, answered()], [since, 0])
  }
}))

test('with a dialog open no key and no short word goes to what is behind it', async () => {
  const open = (act: () => unknown) => () => (useApp.setState({ confirms: [{ id: 'c', title: 'Send this to Maya?', resolve: () => log.push('dialog') }] } as never), act())
  for (const [plan, oracle, inbox] of [[false, '', 'question'], [false, 'routes', 'nothing'], [true, '', 'nothing'], [false, 'summary', 'charter'], [true, 'routes', 'question']] as const)
    for (const word of ['', '1', 'yes', 'confirm', ...(plan || oracle ? ['no', 'cancel', 'close it'] : []), ...(inbox === 'question' ? ['no', 'allow'] : [])])
      for (const act of [...(word ? [said(word)] : []), ...(!word || (word === '1' && inbox !== 'nothing') ? [typed(word)] : [])]) {
        assert.equal(await got(plan, oracle, inbox, open(act)), 'neither', `${plan} ${oracle} ${inbox} ${word}`)
        assert.deepEqual(toasts(), ['Nothing was answered. Click a button in the open question first.'])
      }
})

test('with a panel open no key and no word goes to the card that it covers: a "merge" is not for the team\'s work behind Finish', async () => {
  const behind = (name: string, act: () => unknown) => async () => {
    useApp.setState({ panel: { name } } as never)
    longThere()
    await act()
    for (let i = 0; i < 25; i++) await new Promise((r) => setImmediate(r))
    if (useApp.getState().panel?.name === name) useApp.setState({ panel: null })
  }
  const WORDS: Record<string, string[]> = {
    question: ['yes', 'no', 'allow', 'always allow', 'deny', 'Option 1.', 'the second one', 'next'],
    ready: ['merge', 'Merge it, please.', 'view diff', 'discard', 'Option 1.', 'next'],
    charter: ['confirm', 'dismiss', 'close it', 'Option 2.'],
    'red CI': ['fix it', 'details', 'close it']
  }
  const CLOSE_IT = 'Nothing was answered. Close the open panel first.'
  for (const name of ['finish', 'fleetDiff', 'settings', 'help']) {
    for (const [inbox, words] of Object.entries(WORDS))
      for (const act of [typed(''), typed('1'), ...words.map(said)]) {
        assert.equal(await got(false, '', inbox, behind(name, act)), 'neither', `${name} ${inbox} ${act}`)
        assert.deepEqual(toasts(), [CLOSE_IT])
      }
    for (const word of ['yes', 'the first one', 'no', 'cancel', 'close it']) {
      assert.equal(await got(false, 'routes', 'nothing', behind(name, said(word))), 'neither', word)
      assert.deepEqual(toasts(), [CLOSE_IT])
    }
  }
  // a plan has words of its own
  for (const [oracle, inbox] of [['', 'nothing'], ['', 'ready'], ['routes', 'question']] as const) {
    assert.equal(await got(true, oracle, inbox, behind('finish', said('confirm'))), 'plan')
    assert.equal(await got(true, oracle, inbox, behind('finish', said('cancel'))), 'cancels plan')
  }
  assert.equal(await got(true, '', 'ready', behind('finish', said('merge'))), 'neither')
  // (the plan's buttons are behind the panel as well)
  assert.equal(await got(true, '', 'nothing', behind('finish', typed(''))), 'neither')
  assert.deepEqual(toasts(), ['Nothing was answered. Say “confirm” or “cancel” for the plan.'])
  assert.equal(await got(true, 'routes', 'nothing', behind('finish', said('close it'))), 'neither')
  // no button of the panel's own is pressed by a word, and one that stands beside the cards is in nobody's way
  assert.equal(await got(false, '', 'nothing', behind('finish', said('merge'))), 'asks Oracle')
  assert.equal(await got(false, '', 'ready', behind('diagrams', said('merge'))), 'Merge')
})

test('a word that was said to a panel is not for the card that is there once it has closed', async () => {
  assert.equal(await got(false, '', 'ready', () => {
    useApp.setState({ panel: { name: 'finish' } } as never)
    longThere()
    useApp.setState({ panel: null })
    return said('merge')()
  }), '-')
  assert.equal(useVoice.getState().reply, CHANGED)
})

test('nor is a key or a word that comes right after a question in a window of its own', async () => {
  for (const act of [typed(''), typed('1'), said('merge')])
    assert.equal(await got(false, '', 'ready', () => {
      useApp.setState({ confirms: [{ id: 'c', title: 'Discard the team’s work?', resolve: () => {} }] } as never)
      longThere()
      useApp.setState({ confirms: [] })
      return act()
    }), '-')
  assert.equal(useVoice.getState().reply, CHANGED)
})

test('"cancel" is for the plan that asks for it, also beside a card with a button of that name', async () => {
  for (const word of ['cancel', 'Cancel it.', 'cancel the plan', 'cancel, please'])
    for (const act of [typed(word), said(word)]) assert.equal(await got(true, '', 'question', () => (buttons('Go on', 'Cancel'), act())), 'cancels plan', word)
  // all of a longer name is that button's
  assert.equal(await got(true, '', 'question', () => (buttons('Go on', 'Cancel merge'), said('cancel merge')())), 'neither')
  assert.equal(await got(true, '', 'question', () => (buttons('Confirm merge'), said('confirm merge')())), 'neither')
})
