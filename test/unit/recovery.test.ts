import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ipcMain, dialog } from '../support/electron-stub'
import type { Project } from '../../src/shared/types'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-recovery-'))
process.env.FLEETBOARD_HOME = path.join(root, 'state')
const { saveProject, currentProject } = await import('../../src/main/store')
const { register } = await import('../../src/main/recovery')
const { dirs } = await import('../../src/main/paths')
const p: Project = { schema: 1, id: 'project', name: 'Repo', path: root, activeWorkspaceId: 'w', lastOpened: 1, extras: {}, workspaces: [{ id: 'w', name: 'Work', nodes: [], groups: [], wires: [], ink: [], camera: { x: 0, y: 0, zoom: 1 }, extras: {} }] }
let consoles: { ending?: boolean }[] = []
const ptys = { list: () => consoles }
saveProject(p)
register({ ipc: ipcMain, ptys } as any)

test('native import/export round trip previews, refuses live consoles and backs up before apply', async () => {
  const file = path.join(root, 'board.json')
  ;(dialog as any).showSaveDialog = async () => ({ canceled: false, filePath: file })
  assert.equal(await ipcMain.invoke('recovery:export'), file)
  assert.match(fs.readFileSync(file, 'utf8'), /\n  "workspaces"/, 'an export is for people too: indented')
  const exported = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(exported.workspaces.length, 1)
  exported.workspaces[0].name = 'Imported workspace'
  fs.writeFileSync(file, JSON.stringify(exported))
  ;(dialog as any).showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
  const preview = await ipcMain.invoke('recovery:import')
  assert.equal(preview.contents[0].name, 'Imported workspace')
  assert.equal(currentProject()?.workspaces[0].name, 'Work', 'preview never changes the active board')
  const refused = async (...now: typeof consoles) => {
    consoles = now
    return ipcMain.invoke('recovery:apply', preview.token).then(() => 'applied', (e: Error) => e.message)
  }
  assert.equal(await refused({ ending: true }, {}), 'Close running consoles before replacing the board')
  // closed, and without a tile that could be closed: waiting for their end, or it did not come
  for (const ending of [true, false]) assert.equal(await refused({ ending }), 'A console you closed has not ended yet. Try again in a few seconds; if that does not help, restart Fleetboard.')
  consoles = []
  await ipcMain.invoke('recovery:apply', preview.token)
  assert.equal(currentProject()?.workspaces[0].name, 'Imported workspace')
  const backups = fs.readdirSync(dirs.history).filter((f) => f.startsWith('project-')).map((f) => JSON.parse(fs.readFileSync(path.join(dirs.history, f), 'utf8')))
  assert.ok(backups.some((p) => p.workspaces[0].name === 'Work'))
  for (const f of fs.readdirSync(dirs.history).filter((f) => f.startsWith('project-'))) assert.doesNotMatch(fs.readFileSync(path.join(dirs.history, f), 'utf8'), /\n/, 'on one line: the list leaves out a backup over 20 MB')
  await assert.rejects(ipcMain.invoke('recovery:apply', preview.token), /expired/)
  await assert.rejects(ipcMain.invoke('recovery:preview', '../app.json'), /not found/)
})
