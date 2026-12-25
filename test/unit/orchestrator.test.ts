// The Orchestrator types a command into the consoles it @mentions, against the real store.
import { ipc } from '../support/renderer-env'
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const { useApp } = await import('@/state/store')
const { commandFrom, dispatchCommand, parseMentions, useCommandLog } = await import('@/engine/orchestrator')
const { OrchestratorView } = await import('@/orchestration/OrchestratorView')
const { default: OrchestratorPanel } = await import('@/panels/OrchestratorPanel')

function seed() {
  const con = (id: string, name: string, agentId = 'claude', groupId?: string) => ({ id, type: 'console', x: 0, y: 0, w: 100, h: 100, z: 1, groupId, data: { name, agentId } })
  useApp.setState({
    project: {
      schema: 1,
      id: 'p',
      name: 'p',
      path: '/tmp/p',
      activeWorkspaceId: 'w',
      lastOpened: 0,
      extras: {},
      workspaces: [
        {
          id: 'w',
          name: 'W',
          nodes: [
            con('maya', 'Maya'),
            con('leo', 'Leo', 'codex', 'g1'),
            con('ivy', 'Ivy', 'claude', 'g1'),
            { id: 'note1', type: 'note', x: 0, y: 0, w: 10, h: 10, z: 1, groupId: 'g1', data: { text: 'a note in the team' } },
            con('maya2', 'Maya 2')
          ],
          groups: [{ id: 'g1', name: 'Backend', role: 'backend', x: 0, y: 0, w: 10, h: 10 }],
          wires: [],
          ink: [],
          camera: { x: 0, y: 0, zoom: 1 },
          extras: {}
        }
      ]
    } as any,
    live: { maya: true, leo: true, ivy: true, maya2: true },
    statuses: { maya: 'idle', leo: 'idle', ivy: 'idle', maya2: 'idle' }
  })
}
const pastes = () => ipc.sent.filter((s) => s.channel === 'pty:paste').map((s) => [s.args[0], s.args[1]])

beforeEach(() => {
  ipc.sent.length = 0
  seed()
})

test('@names pick the consoles and are taken out of the text', () => {
  const r = dispatchCommand('@Maya run the tests')
  assert.deepEqual(pastes(), [['maya', 'run the tests']])
  assert.deepEqual(r.unresolved, [])
  dispatchCommand('@Maya2, @Leo: pull first')
  assert.deepEqual(pastes().slice(1), [['maya2', 'pull first'], ['leo', 'pull first']])
})

test('an @word that names no console stays in the text: scoped packages, decorators, handles', () => {
  dispatchCommand('@Maya install @types/node and use @Injectable on the service, then ping @octocat')
  assert.deepEqual(pastes(), [['maya', 'install @types/node and use @Injectable on the service, then ping @octocat']])
})

test('nothing is sent when every @mention is unknown (a typo must not go to everyone)', () => {
  const r = dispatchCommand('@Mya run the tests')
  assert.deepEqual(pastes(), [])
  assert.deepEqual(r.unresolved, ['Mya'])
})

test('a text with no @mention goes to the default targets, @words in it untouched', () => {
  dispatchCommand('add @types/node', ['maya', 'leo'])
  assert.deepEqual(pastes(), [['maya', 'add @types/node'], ['leo', 'add @types/node']])
})

test('a team mention reaches its consoles only, not the other tiles in the group', () => {
  const r = dispatchCommand('@backend migrate the db')
  assert.deepEqual(pastes().map((p) => p[0]).sort(), ['ivy', 'leo'])
  assert.deepEqual(r.skipped, [])
})

test('parseMentions: e-mail addresses and paths are not mentions', () => {
  const isName = (w: string) => w === 'Maya'
  assert.deepEqual(parseMentions('@Maya: mail bob@example.com about it.', isName), { mentions: ['Maya'], unknown: [], body: 'mail bob@example.com about it.' })
  assert.deepEqual(parseMentions('ask @Maya.', isName), { mentions: ['Maya'], unknown: [], body: 'ask' })
  assert.deepEqual(parseMentions('bump @angular/core', isName), { mentions: [], unknown: [], body: 'bump @angular/core' })
})

/** On the board besides: a terminal that is with the Backend team, and a dev server started from a claude tile. */
function withShells() {
  const { project, live } = useApp.getState()
  const ws = project!.workspaces[0]!
  const con = (id: string, groupId: string | undefined, data: object) => ({ ...ws.nodes[0]!, id, groupId, data })
  const nodes = [...ws.nodes, con('sh', 'g1', { name: 'build-shell', agentId: 'shell' }), con('dev', undefined, { name: 'web', agentId: 'claude', command: 'npm run dev' })]
  useApp.setState({ toasts: [], live: { ...live, sh: true, dev: true }, project: { ...project!, workspaces: [{ ...ws, nodes }] } as never })
  useCommandLog.setState({ logs: {} })
}

test('a shell gets a command only by its name; left out, the toast and the log say so and how it would get there', () => {
  const both = 'Left out build-shell, web, which would run it as a command. To send it there, name one.'
  const one = (name: string) => `Left out ${name}, which would run it as a command. To send it there, name it.`
  const all = ['maya', 'leo', 'ivy', 'maya2']
  const cases: [string, string[], string, string][] = [
    ['run the tests', all, `Sent to 4 agents. ${both}`, both],
    ['@all run the tests', all, `Sent to 4 agents. ${both}`, both],
    ['@backend run the tests', ['leo', 'ivy'], `Sent to 2 agents. ${one('build-shell')}`, one('build-shell')],
    ['@claude run the tests', ['maya', 'ivy', 'maya2'], `Sent to 3 agents. ${one('web')}`, one('web')],
    ['@shell run the tests', [], `Nothing was sent. ${one('build-shell')}`, one('build-shell')],
    ['@build-shell run the tests', ['sh'], 'Sent to build-shell', ''],
    ['@Maya @web run the tests', ['maya', 'dev'], 'Sent to 2 agents', ''],
    ['@backend @build-shell run the tests', ['leo', 'ivy', 'sh'], 'Sent to 3 agents', '']
  ]
  for (const [text, to, toast, log] of cases) {
    ipc.sent.length = 0
    seed()
    withShells()
    commandFrom('drawer', text, useApp.getState().project!.workspaces[0]!.nodes.filter((n) => n.type === 'console').map((n) => n.id))
    assert.deepEqual(pastes(), to.map((id) => [id, 'run the tests']), text)
    assert.deepEqual(useApp.getState().toasts.map((t) => t.text), [toast], text)
    assert.equal(useCommandLog.getState().logs.drawer![0]!.left, log, text)
  }
  // one that is not running would not get it by its name either
  useApp.setState((s) => ({ live: { ...s.live, sh: false } }))
  const r = dispatchCommand('@shell run the tests')
  assert.deepEqual([r.left, r.skipped.map((s) => s.id)], [[], ['sh']])
})

test('what the Orchestrator counts is who a command without a name reaches, and its log shows who was left out', () => {
  withShells()
  const drawn = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el)
  assert.match(drawn(createElement(OrchestratorView, { scope: 'drawer' })), /placeholder="Command 4 agents…/)
  assert.match(drawn(createElement(OrchestratorPanel)), />4 agents · 1 group</)
  commandFrom('drawer', '@shell run the tests', [])
  // server rendering reads the store's initial state
  useCommandLog.getInitialState().logs = useCommandLog.getState().logs
  assert.match(drawn(createElement(OrchestratorView, { scope: 'drawer' })), /not sent[\s\S]*Left out build-shell, which would run it as a command\. To send it there, name it\./)
})

test('a name in another script is one', () => {
  const { project, live } = useApp.getState()
  const ws = project!.workspaces[0]!
  const con = (id: string, name: string) => ({ ...ws.nodes[0]!, id, groupId: undefined, data: { name, agentId: 'shell' } })
  useApp.setState({ live: { ...live, k: true, t: true }, project: { ...project!, workspaces: [{ ...ws, nodes: [...ws.nodes, con('k', '構築'), con('t', 'テスト')] }] } as never })
  assert.deepEqual(dispatchCommand('@構築 npm test').sent.map((s) => s.id), ['k'])
  assert.deepEqual(parseMentions('@構築, @テスト npm test, mail a@構築.jp').mentions, ['構築', 'テスト'])
})

test('a name with an emoji is one, and the text may follow a mention without a space', () => {
  const { project } = useApp.getState()
  const [ws] = project!.workspaces
  useApp.setState({ project: { ...project!, workspaces: [{ ...ws!, nodes: ws!.nodes.map((n) => (n.id === 'leo' ? { ...n, data: { ...n.data, name: '⚙️ Web' } } : n)) }] } as never })
  const got = (text: string) => { const r = dispatchCommand(text); return [r.sent.map((s) => s.id), r.text] }
  assert.deepEqual(got('@web run the tests'), [['leo'], 'run the tests'])
  assert.deepEqual(got('@Mayaテストを実行して'), [['maya'], 'テストを実行して'])
  assert.deepEqual(got('@Maya, @ivy에게 테스트'), [['maya', 'ivy'], '에게 테스트'])
  for (const word of ['Mayaë', 'Maya-Zoë', 'Maya-développeur', 'Ivy2ë', 'Ivy２']) assert.deepEqual(parseMentions(`@${word} fix it`).mentions, [], word)
  for (const more of ['さん', 'テスト', '에게', 'привет']) assert.deepEqual(parseMentions(`@Maya${more} fix it`), { mentions: ['Maya'], unknown: [], body: `${more} fix it` })
})
