// The × on a workspace tab: running consoles are asked about, and everything else can be brought
// back with one Undo, at the place it had.
import { ipc } from '../support/renderer-env'
import { test } from 'node:test'
import assert from 'node:assert/strict'

const { useApp } = await import('@/state/store')
const { closeWorkspaceAsking } = await import('@/chrome/closeWorkspace')
const { killConsoles, startConsole } = await import('@/engine/consoles')

const ws = (id: string, nodes: unknown[] = []) => ({ id, name: id, nodes, groups: [], wires: [], ink: [], camera: { x: 0, y: 0, zoom: 1 }, extras: {} })

test('a workspace of notes closes at once, and Undo puts it back where it was', async () => {
  ipc.handle('store:saveProject', () => {})
  const note = { id: 'n1', type: 'note', x: 0, y: 0, w: 10, h: 10, z: 1, data: { text: 'keep me' } }
  useApp.setState({ toasts: [], confirms: [], live: {}, project: { schema: 1, id: 'p', name: 'p', path: '/tmp/p', activeWorkspaceId: 'a', lastOpened: 0, extras: {}, workspaces: [ws('a'), ws('plans', [note]), ws('c')] } } as never)
  await closeWorkspaceAsking('plans')
  assert.equal(useApp.getState().confirms.length, 0, 'nothing running: no question')
  assert.deepEqual(useApp.getState().project!.workspaces.map((w) => w.id), ['a', 'c'])
  const toast = useApp.getState().toasts.at(-1) as { action?: { run: () => void } }
  toast.action!.run()
  assert.deepEqual(useApp.getState().project!.workspaces.map((w) => w.id), ['a', 'plans', 'c'])
  assert.equal((useApp.getState().project!.workspaces[1]!.nodes[0] as { data: { text: string } }).data.text, 'keep me')
})

test('a console closed while it is still starting is ended too: it is not live yet, and would run without a tile', async () => {
  ipc.reset()
  ipc.handle('store:saveProject', () => {})
  ipc.handle('pty:kill', () => {})
  const console_ = (id: string) => ({ id, type: 'console', x: 0, y: 0, w: 10, h: 10, z: 1, data: { agentId: 'shell', name: id, cwd: '/tmp/p' } })
  const note = { id: 'n1', type: 'note', x: 0, y: 0, w: 10, h: 10, z: 1, data: { text: '' } }
  useApp.setState({ toasts: [], confirms: [], live: {}, project: { schema: 1, id: 'p', name: 'p', path: '/tmp/p', activeWorkspaceId: 'a', lastOpened: 0, extras: {}, workspaces: [ws('a', [console_('tile'), console_('other')]), ws('b', [note, console_('inWorkspace')])] } } as never)
  await closeWorkspaceAsking('b')
  await killConsoles(['tile'])
  assert.equal(useApp.getState().confirms.length, 0, 'nothing has been said to it yet: no question')
  assert.deepEqual(ipc.callsTo('pty:kill').map(([id]) => id), ['inWorkspace', 'tile'])
})

test('a console closed before it had started is not shown as running, and is no error', async () => {
  ipc.handle('pty:spawn', () => null)
  const node = { id: 'tile', type: 'console', x: 0, y: 0, w: 10, h: 10, z: 1, data: { agentId: 'shell', name: 'tile', cwd: '/tmp/p' } }
  assert.equal(await startConsole(node as never, 80, 24), null)
  assert.equal(useApp.getState().live.tile, undefined)
})
