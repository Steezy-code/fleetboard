// A refused open with no project open before it. Its own file: once a board has been opened in a process
// there is no way back to "nothing open" (see store-refused-open.test.ts for the rest).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ipcMain } from '../support/electron-stub'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-refused-first-'))
process.env.FLEETBOARD_HOME = home
const store = await import('../../src/main/store')
const roots = await import('../../src/main/roots')
const { DEFAULT_SETTINGS } = await import('../../src/shared/types')

test('the first open is refused: no folder is left allowed', async () => {
  store.register({ ipc: ipcMain as never, win: () => null, ptys: null as never, settings: () => DEFAULT_SETTINGS, emit: () => {} })
  const p = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-refused-only-'))
  const id = store.projectIdFor(p)
  fs.writeFileSync(path.join(home, 'projects', `${id}.json`), JSON.stringify({ schema: 999, id, path: p, workspaces: [] }))
  assert.equal(await ipcMain.invoke('store:projectId', p), id)
  assert.equal(roots.insideAllowed(path.join(p, 'x.ts')), true, 'while it is being opened')
  await assert.rejects(() => ipcMain.invoke('store:loadProject', id) as Promise<unknown>, /newer version/)
  assert.equal(roots.projectRoot(), null)
  assert.equal(roots.declaredProject(), null)
  assert.equal(store.currentProject(), null)
  assert.equal(roots.insideAllowed(path.join(p, 'x.ts')), false)
  assert.deepEqual(roots.allowedRoots(), [home])
})
