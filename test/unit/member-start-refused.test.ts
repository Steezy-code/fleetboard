// A worker or reviewer that does not start (its CLI is refused, or the board was stopped meanwhile): the
// Lead is a model, so the user is told as well.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { ipcMain } from '../support/electron-stub'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-refused-'))
process.env.FLEETBOARD_HOME = path.join(tmp, 'fb')
const { fleetLaunch, register, stateFileFor, stopFleetTicks } = await import('../../src/main/fleet')

const stop = await import('../../src/main/stop')

const REFUSED =
  'antigravity starts through a .cmd file, and the text passed to it has a character Windows could change on the way (anything other than plain English letters, digits and punctuation, or a % or !). Install a version of antigravity that is a .exe or a Node script to run it from here.'

test('a member whose CLI is refused: the user is told the whole reason, and so is the Lead', async (t) => {
  const id = 'con_lead'
  const lead = { id, name: 'Lead', role: 'lead', agentId: 'claude', projectId: 'p', cwd: tmp, status: 'working', createdAt: 1 }
  fs.writeFileSync(stateFileFor('p'), JSON.stringify({ projectId: 'p', projectPath: tmp, members: { [id]: lead }, tasks: [], messages: [], asks: [] }))
  const created = t.mock.method(http, 'createServer')
  t.after(() => {
    stopFleetTicks()
    for (const c of created.mock.calls) {
      c.result?.close()
      c.result?.closeAllConnections()
    }
  })
  const troubles: any[] = []
  const emit = (channel: string, v: any) => {
    if (channel === 'fleet:trouble') troubles.push(v)
    // the board answers once the node is there; not from inside the call that asks
    if (channel === 'fleet:addConsole') setImmediate(() => ipcMain.invoke('fleet:ack', v.reqId, {}))
  }
  let asked = 0
  const ptys = {
    onExit() {}, onSpawn() {}, has: () => false, stop: async () => {}, spawn: async () => { asked++; throw new Error(REFUSED) },
    list: () => [{ id }], startingIds: () => [], status: () => 'working', pauseMany: async () => ['ok'], resumeMany: async () => []
  }
  await register({ ipc: ipcMain, ptys, emit, settings: () => ({ names: ['Ada', 'Bo'] }) } as any)

  const { env, args } = fleetLaunch({ id, agentId: 'claude', cwd: tmp, cols: 80, rows: 24 }, { HOME: tmp, USERPROFILE: tmp })! as any
  const port = (created.mock.calls[0].result!.address() as any).port
  const token = env?.FB_MCP_TOKEN ?? /Bearer ([^"\\]+)/.exec(fs.readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8'))![1]
  const spawnReviewer = async () => {
    const r = await fetch(`http://127.0.0.1:${port}/mcp/${id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'fleet_spawn_reviewer', arguments: { scope: 'the work', name: 'Rex' } } })
    })
    return ((await r.json()) as any).result
  }
  const result = await spawnReviewer()
  assert.equal(result.isError, true)
  assert.equal(result.content[0].text, `Rex could not start: ${REFUSED}`)
  assert.deepEqual(troubles, [{ projectId: 'p', message: `Rex could not start: ${REFUSED}`, tone: 'warn' }])

  // asked for just before the panic stop froze the Lead: nothing new is started into a stopped board
  troubles.length = 0
  asked = 0
  const ctx = { ptys, emit: () => {} } as any
  await stop.stopBoard(ctx, 'p', [id])
  const held = await spawnReviewer()
  const why = 'Rex could not start: the board was paused before it had started. Its Lead can start it again after Resume.'
  assert.deepEqual([held.isError, held.content[0].text, asked], [true, why, 0])
  assert.deepEqual(troubles, [{ projectId: 'p', message: why, tone: 'warn' }])
  await stop.resumeBoard(ctx, 'p')
  await spawnReviewer()
  assert.equal(asked, 1, 'after Resume it is tried again')
})
