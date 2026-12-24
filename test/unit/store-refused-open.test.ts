// Opening a folder declares it as the project root before its board is read. When that board is then
// refused, the page stays on the one it had, so main has to go back to it as well: otherwise nothing
// can start in the board on screen, and the refused folder is the one allowed.
import { test, before, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ipcMain } from '../support/electron-stub'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-refused-'))
process.env.FLEETBOARD_HOME = home
let store: typeof import('../../src/main/store')
let roots: typeof import('../../src/main/roots')

const folder = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `fb-refused-${name}-`))
const [a, b, tooNew, unreadable, fresh] = ['a', 'b', 'new', 'locked', 'fresh'].map(folder) as [string, string, string, string, string]
const board = (p: string, schema = 1) => ({
  schema,
  id: store.projectIdFor(p),
  name: path.basename(p),
  path: p,
  activeWorkspaceId: 'ws1',
  lastOpened: 1,
  extras: {},
  workspaces: [{ id: 'ws1', name: 'W', nodes: [], groups: [], wires: [], ink: [], camera: { x: 0, y: 0, zoom: 1 }, extras: {} }]
})
const boardFile = (p: string) => path.join(home, 'projects', `${store.projectIdFor(p)}.json`)
/** The two requests openProject makes, in its order. */
const declare = (p: string) => ipcMain.invoke('store:projectId', p)
const load = (p: string) => ipcMain.invoke('store:loadProject', store.projectIdFor(p))
const only = (open: string, not: string[]) => {
  assert.equal(roots.projectRoot(), open)
  assert.equal(roots.insideAllowed(path.join(open, 'x.ts')), true, 'the board on screen can be worked in')
  for (const p of not) assert.equal(roots.insideAllowed(path.join(p, 'x.ts')), false, `${p} is not allowed`)
}

before(async () => {
  store = await import('../../src/main/store')
  roots = await import('../../src/main/roots')
  const { DEFAULT_SETTINGS } = await import('../../src/shared/types')
  store.register({ ipc: ipcMain as never, win: () => null, ptys: null as never, settings: () => DEFAULT_SETTINGS, emit: () => {} })
  for (const p of [a, b]) fs.writeFileSync(boardFile(p), JSON.stringify(board(p)))
  fs.writeFileSync(boardFile(tooNew), JSON.stringify(board(tooNew, 999)))
  // there, and not readable as a file, on every platform
  fs.mkdirSync(boardFile(unreadable))
})

beforeEach(async () => {
  await declare(a)
  assert.ok(await load(a))
})

for (const [why, p, message] of [
  ['saved by a newer Fleetboard', tooNew, /newer version/],
  ['that cannot be read', unreadable, /could not be read/]
] as const)
  test(`a board ${why} is refused, and the open one stays the project`, async () => {
    await declare(p)
    await assert.rejects(() => load(p), message)
    only(a, [p])
    assert.equal(store.currentProject()?.path, a, 'the phone Inbox still has the board on screen')
    // and it keeps being so as the page goes on saving it
    store.saveProject(board(a) as never)
    only(a, [p])
  })

test('refused after a folder with no saved board yet: back to that folder', async () => {
  await declare(fresh)
  assert.equal(await load(fresh), null)
  await declare(tooNew)
  await assert.rejects(() => load(tooNew))
  only(fresh, [a, tooNew])
})

test('two opens at once: a refusal goes back to the last board that did open', async () => {
  // both refused: back to where it all started, not to the first of the refused ones
  await declare(unreadable)
  await declare(tooNew)
  await assert.rejects(() => load(unreadable))
  assert.equal(roots.projectRoot(), tooNew, 'the later one is still being opened')
  await assert.rejects(() => load(tooNew))
  only(a, [unreadable, tooNew])
  // the first opened, the second refused: the first is the one on screen
  await declare(fresh)
  await declare(tooNew)
  assert.equal(await load(fresh), null)
  await assert.rejects(() => load(tooNew))
  only(fresh, [a, tooNew])
})

test('the later open refused first, then the earlier one succeeds: the earlier one is the project', async () => {
  // a folder with a saved board, and one with none yet
  for (const p of [b, fresh]) {
    await declare(p)
    await declare(tooNew)
    await assert.rejects(() => load(tooNew))
    only(a, [p, tooNew])
    assert.equal((await load(p))?.path, p === b ? b : undefined)
    assert.equal(roots.declaredProject(), p)
    only(p, [a, tooNew])
    // the page saves the board it left, then the one it opened
    store.saveProject(board(a) as never)
    only(p, [a, tooNew])
    await declare(a)
    await load(a)
  }
})
