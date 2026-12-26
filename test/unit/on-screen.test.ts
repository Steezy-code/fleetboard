// An answer counts only for what was on screen when it was begun, and not in the first moment of something new: every way
// to answer, with everything that can change under it. (The phone page has the same rule: remote-page-script.test.ts.)
import { ipc } from '../support/renderer-env'
import { afterEach, beforeEach, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import type { ReactNode } from 'react'

// drawn on a server a store has only what it began with: here the components are to see what is in it now
const React = createRequire(import.meta.url)('react')
const { useSyncExternalStore } = React
React.useSyncExternalStore = (subscribe: unknown, get: unknown) => useSyncExternalStore(subscribe, get, get)
const { renderToStaticMarkup } = await import('react-dom/server')
const { useApp } = await import('@/state/store')
const { useThread, useVoice } = await import('@/voice/thread')
const { dismissHelm, showHelm, useHelm } = await import('@/voice/helm/helm')
const { noteListening, runCommand } = await import('@/voice/planner')
const { toggleFolded, useInbox } = await import('@/fleet/inboxModel')
const { digit, enter } = await import('@/voice/bar')
const { InboxTray } = await import('@/fleet/InboxTray')
const { HelmCard } = await import('@/voice/helm/HelmCard')
const { Caption } = await import('@/voice/Caption')

const log: string[] = []
let clock = Date.now() + 1e6
const wait = (ms: number) => mock.timers.setTime((clock += ms))
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r))
}

/** The buttons that are on screen now, with what is on them, as the components draw them. */
function buttons(): { text: string; props: any }[] {
  const found: { text: string; props: any }[] = []
  const walk = (n: ReactNode): string => {
    if (Array.isArray(n)) return n.map(walk).join('')
    if (!React.isValidElement(n)) return typeof n === 'string' || typeof n === 'number' ? String(n) : ''
    const { type, props } = n as { type: unknown; props: any }
    if (typeof type === 'function') return walk(type(props))
    const text = walk(props.children)
    if (type === 'button') found.push({ text, props })
    return text
  }
  const All = () => (walk([InboxTray({}), HelmCard(), Caption()]), null)
  renderToStaticMarkup(React.createElement(All))
  return found
}
const click = (label: string) => () => {
  const b = buttons().find((b) => b.text.startsWith(label))
  assert.ok(b, `${label} is on screen`)
  b.props.onClick({ detail: 1 })
}
const typed = (word: string) => () => enter(word)
const said = (word: string) => () => runCommand(word, 'voice')

const card = (item: object, labels: string[]) => ({ key: 'approval:a', who: 'Maya', sub: '', since: 0, kind: 'approval', context: [], why: null, note: null, team: null, rules: [], ...item, actions: labels.map((label, i) => ({ label, primary: !i, run: () => void log.push(label) })) })
const inbox = (item: object, labels: string[]) => useInbox.setState({ items: [card(item, labels)], front: 'approval:a' } as never)
const asks = (detail: string, command?: string) => inbox({ approval: { title: 'Do you want to proceed?', detail, command, options: [] } }, ['Allow', 'Always', 'Deny'])
const charter = (...options: string[]) =>
  inbox({ kind: 'charter', charter: { request: 'r', understood: 'Split the export', assumptions: [], wontTouch: [], doneWhen: '', at: 0, question: options.length ? { text: 'How?', options } : undefined } }, ['Confirm', ...options, 'Dismiss'])
const oracle = (label: string) => showHelm({ reply: 'Hm', options: [{ kind: 'panel', label, detail: '', panel: label }], auto: null } as never, 'r', 'typed')
const plan = (name: string) =>
  useVoice.setState({ pending: { id: name, actions: [{ type: 'openPanel', name }], steps: [name], prompt: 'Confirm?', projectId: 'p', workspaceId: 'w', at: Date.now() } } as never)

type Ways = Record<string, () => unknown>
const QUESTION: Ways = { Enter: typed(''), 'a number': () => digit(1), 'a click': click('Allow'), 'a spoken yes': said('yes'), 'a spoken number': said('option one'), 'the name of its button, said': said('allow') }
const CHANGES: Record<string, { before: () => void; change: () => void; ways: Ways; does: string }> = {
  'the next question of a console': { before: () => asks('ls -la', 'ls -la'), change: () => asks('rm -rf build', 'rm -rf build'), ways: QUESTION, does: 'Allow' },
  'the next edit of the same file': { before: () => asks('src/a.ts'), change: () => asks('src/a.ts\n- one\n+ two'), ways: QUESTION, does: 'Allow' },
  'a question that grew by a letter': { before: () => asks('Create file src/a.ts'), change: () => asks('Create file src/a.tsx'), ways: QUESTION, does: 'Allow' },
  'another card that takes the front': {
    before: () => asks('ls -la', 'ls -la'), ways: QUESTION, does: 'Allow',
    change: () => useInbox.setState((s) => ({ items: [card({ key: 'approval:b', approval: { title: 'Do you want to proceed?', detail: 'ls -la', options: [] } }, ['Allow', 'Deny']), ...s.items], front: 'approval:b' }) as never)
  },
  'a card that was folded away': { before: () => (asks('rm -rf build', 'rm -rf build'), toggleFolded()), change: toggleFolded, ways: QUESTION, does: 'Allow' },
  'a card with other buttons': { before: () => charter('by page', 'by size'), change: () => charter(), ways: { 'a number': () => digit(2), 'a click': click('Dismiss'), 'a spoken word': said('close it'), 'a spoken number': said('option two') }, does: 'Dismiss' },
  'another card of Oracle’s': {
    before: () => oracle('settings'), change: () => oracle('memory'), does: 'opens memory',
    ways: { Enter: typed(''), 'a typed yes': typed('yes'), 'a typed number': typed('1'), 'a click': click('memory'), 'a spoken yes': said('yes'), 'a spoken number': said('option one') }
  },
  'a card of Oracle’s where there was none': { before: () => {}, change: () => oracle('memory'), ways: { Enter: typed(''), 'a typed yes': typed('yes'), 'a spoken yes': said('yes') }, does: 'opens memory' },
  'what is left when the Inbox’s card is gone': { before: () => (oracle('memory'), asks('ls')), change: () => useInbox.setState({ items: [], front: null }), ways: { Enter: typed(''), 'a typed yes': typed('yes'), 'a spoken yes': said('yes') }, does: 'opens memory' },
  'another plan': { before: () => plan('settings'), change: () => plan('memory'), ways: { 'a typed confirm': typed('confirm'), 'a typed yes': typed('yes'), 'a click': click('Confirm'), 'a spoken confirm': said('confirm'), 'a spoken yes': said('yes') }, does: 'opens memory' }
}

beforeEach(() => {
  mock.timers.enable({ apis: ['Date'], now: (clock += 60_000) })
  log.length = 0
  for (const channel of ['journal:read', 'usage:tokens']) ipc.handle(channel, () => ({ days: [] }))
  ipc.handle('cli:run', () => (log.push('asks Oracle'), { code: 0, text: '{"reply":"Hm","options":[]}' }))
  useApp.setState({
    panel: null, drawer: null, confirms: [], toasts: [], approving: {}, live: {}, statuses: {}, selection: [], focusedNode: null,
    openPanel: (name: string) => void log.push(`opens ${name}`),
    settings: { ...useApp.getState().settings, speakReplies: false, barTo: 'team', helm: true, tipsSeen: ['inbox', 'ready'] },
    project: { schema: 1, id: 'p', name: 'p', path: '/tmp/p', activeWorkspaceId: 'w', lastOpened: 0, extras: {}, workspaces: [{ id: 'w', name: 'W', nodes: [], groups: [], wires: [], ink: [], camera: { x: 0, y: 0, zoom: 1 }, extras: {} }] }
  } as never)
  useThread.setState({ entries: [] })
  dismissHelm()
  useVoice.setState({ phase: 'idle', reply: '', captionUntil: 0, cancelThinking: null, pending: null })
  useInbox.setState({ items: [], front: null, folded: false, open: false })
})
afterEach(async () => {
  // (an answer has the Inbox read again, on a timer)
  await new Promise((r) => setTimeout(r, 3))
  mock.timers.reset()
})

test('what was typed for one question of the Lead is not the answer to the next: it is in the bar again, and sent there by another Enter', () => {
  const ask = (question: string) => useInbox.setState({ items: [{ ...card({ kind: 'ask', ask: { question, options: [] } }, []), key: question, replyTo: { label: 'Ada', send: (t: string) => void log.push(`${question} ${t}`) } }] } as never)
  ask('Which database?')
  wait(5000)
  ask('Which port?')
  enter('SQLite')
  assert.deepEqual([log, useHelm.getState().draft?.text, useApp.getState().toasts.map((t) => t.text)], [[], 'SQLite', ['What is in front has just changed, so nothing was sent. Press Enter again to send it there.']])
  wait(601)
  enter('SQLite')
  assert.deepEqual(log, ['Which port? SQLite'])
})

test('a reply typed while the Inbox is folded away does not go to the Lead who has just come to the front', () => {
  const ask = (who: string) => ({ ...card({ kind: 'ask', ask: { question: `${who}?`, options: [] } }, []), key: who, replyTo: { label: who, send: (t: string) => void log.push(`${who} ${t}`) } })
  useInbox.setState({ items: [ask('Ada')], front: 'Ada', folded: true } as never)
  wait(5000)
  useInbox.setState({ items: [ask('Rafa'), ask('Ada')], front: 'Rafa' } as never)
  wait(150)
  enter('SQLite')
  assert.deepEqual([log, useHelm.getState().draft?.text], [[], 'SQLite'])
  wait(451)
  enter('SQLite')
  assert.deepEqual(log, ['Rafa SQLite'])
})

test('Enter or Space that is held down on a button presses it once, and Space counts as of when it went down', () => {
  asks('ls')
  wait(5000)
  const { props } = buttons().find((b) => b.text === 'Allow')!
  const down = (repeat: boolean, key: string) => {
    let stopped = false
    props.onKeyDown({ repeat, key, preventDefault: () => (stopped = true) })
    return stopped
  }
  assert.deepEqual([down(false, 'Enter'), down(true, 'Enter'), down(true, ' '), down(true, 'Tab')], [false, true, true, false])
  // the browser presses it when Space goes up: by then the next question is there
  down(false, ' ')
  asks('rm -rf build')
  wait(5000)
  props.onClick({ detail: 0 })
  assert.deepEqual(log, [])
  // a screen reader presses it without a key, and the last one is not counted again
  props.onClick({ detail: 0 })
  assert.deepEqual(log, ['Allow'])
})

test('with the computer’s clock set back an answer counts as before', (t) => {
  let up = Date.now() - 10_000
  t.mock.method(performance, 'now', () => up)
  asks('ls')
  up += 5000
  wait(-3_600_000)
  noteListening()
  for (const act of [typed(''), () => digit(1), click('Allow'), said('yes')]) act()
  assert.deepEqual(log, ['Allow', 'Allow', 'Allow', 'Allow'])
  // (the window's own clock never goes back, and in the other tests it is this one)
  wait(3_600_000)
})

for (const [what, { before, change, ways, does }] of Object.entries(CHANGES))
  for (const [how, act] of Object.entries(ways))
    test(`${how} is not for ${what} until it has been there for a moment`, async () => {
      const spoken = /said|spoken/.test(how)
      before()
      wait(5000)
      noteListening()
      change()
      // (writing down what was said takes a while)
      if (spoken) wait(5000)
      const nothing = async (when: string) => {
        await act()
        await settle()
        assert.deepEqual(log, [], when)
      }
      await nothing('begun before it was there')
      if (spoken) {
        before()
        wait(5000)
        change()
      }
      wait(600)
      noteListening()
      if (spoken) wait(5000)
      await nothing('begun in its first moment')
      wait(1)
      noteListening()
      await act()
      await settle()
      assert.deepEqual(log, [does])
    })
