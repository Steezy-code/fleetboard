// Closing the window: main asks this page, and the page asks the user, once.
import { ipc } from '../support/renderer-env'
import { test } from 'node:test'
import assert from 'node:assert/strict'

const { useApp } = await import('@/state/store')
const { wireQuit } = await import('@/lib/quit')
const { setUnsaved } = await import('@/lib/unsaved')

const settle = () => new Promise((r) => setTimeout(r, 0))
const asked = () => useApp.getState().confirms.map((c) => c.title)
const answer = async (ok: boolean) => {
  useApp.getState().confirms[0]!.resolve(ok)
  await settle()
}
const quits = () => ipc.callsTo('app:quit').length
const acks = () => ipc.sent.splice(0).filter((m) => m.channel === 'app:quitAck').length

test('closing the window twice asks to quit once, and again after a no', async () => {
  ipc.handle('app:quit', () => {})
  const off = wireQuit()
  const close = async () => {
    ipc.emit('app:confirmQuit', 2)
    await settle()
  }
  await close()
  await close()
  assert.deepEqual(asked(), ['Quit with 2 consoles running?'])
  assert.equal(acks(), 2, 'main hears of both: it asks by itself when the page does not answer')
  await answer(false)
  assert.equal(quits(), 0)
  await close()
  assert.deepEqual(asked(), ['Quit with 2 consoles running?'])
  await answer(true)
  assert.equal(quits(), 1)
  assert.deepEqual(asked(), [])
  off()
  await close()
  assert.deepEqual(asked(), [])
})

test('unsaved edits in an editor are asked about first, and a no quits nothing', async () => {
  ipc.reset()
  ipc.handle('app:quit', () => {})
  const off = wireQuit()
  setUnsaved('code', 'parser.ts')
  for (const [ok, next] of [[false, []], [true, ['Quit with 1 console running?']]] as const) {
    ipc.emit('app:confirmQuit', 1)
    await settle()
    assert.deepEqual(asked(), ['Quit without saving parser.ts?'])
    await answer(ok)
    assert.deepEqual(asked(), next)
    assert.equal(quits(), 0)
  }
  await answer(false)
  // with nothing running it is the only question
  ipc.emit('app:saveAndQuit')
  await settle()
  assert.deepEqual(asked(), ['Quit without saving parser.ts?'])
  await answer(true)
  assert.equal(quits(), 1)
  setUnsaved('code', null)
  off()
})

test('with nothing running it asks nothing, but for a board that cannot be saved: that once too', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const turns = async () => { for (let i = 0; i < 50; i++) await Promise.resolve() }
  ipc.reset()
  ipc.handle('app:quit', () => {})
  ipc.handle('store:saveProject', () => { throw new Error('ENOSPC') })
  useApp.setState({ project: { schema: 1, id: 'p', name: 'p', path: '/tmp/p', activeWorkspaceId: 'w', lastOpened: 0, extras: {}, workspaces: [{ id: 'w', name: 'W', nodes: [], groups: [], wires: [], ink: [], camera: { x: 0, y: 0, zoom: 1 }, extras: {} }] } as never })
  const off = wireQuit()
  for (let i = 0; i < 2; i++) {
    ipc.emit('app:saveAndQuit')
    await turns()
    t.mock.timers.tick(1000)
    await turns()
  }
  assert.deepEqual(asked(), ['The board could not be saved'])
  ipc.handle('store:saveProject', () => {})
  useApp.getState().confirms[0]!.resolve(true)
  await turns()
  assert.equal(quits(), 1)
  off()
})
