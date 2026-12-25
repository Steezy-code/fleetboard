// A team console closed before it had started: whoever asked for it closed it, so nobody is told of a
// failure, nothing is sent to it, and it holds no place in the team. No console is started here: the
// manager is a stand-in, and the tools are called over the team server as an agent calls them.
import { after, beforeEach, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-start-cancelled-'))
process.env.FLEETBOARD_HOME = path.join(dir, 'fb')
process.env.HOME = process.env.USERPROFILE = dir
delete process.env.CLAUDE_CONFIG_DIR
const { fleetLaunch, fleetState, register, startLead, stopFleetTicks } = await import('../../src/main/fleet')

// the team server is left running by the app's quit; it must not hold this process open, nor what is connected to it
const createServer = http.createServer
let server: http.Server
mock.method(http, 'createServer', (...a: Parameters<typeof createServer>) => (server = createServer(...a)))

const handlers = new Map<string, (...a: any[]) => any>()
const emitted: any[][] = []
/** what a start gives, and what happens while the board is asked for the tile */
let spawn: (req: { id: string }) => unknown
let onBoard: (member: { id: string }) => void
const spawned: string[] = []
const ptys = { disposing: false, onExit: () => {}, onSpawn: () => {}, status: () => null, isStarting: () => false, stop: async () => {}, spawn: async (req: { id: string }) => (spawned.push(req.id), spawn(req)) }
await register({
  ipc: { handle: (ch: string, fn: any) => handlers.set(ch, fn) },
  emit: (ch: string, ...a: any[]) => {
    emitted.push([ch, ...a])
    if (ch !== 'fleet:addConsole') return
    onBoard(a[0].member)
    handlers.get('fleet:ack')!({}, a[0].reqId, {})
  },
  settings: () => ({ names: ['Ada', 'Bea', 'Cy', 'Dee'] }),
  ptys
} as any)
after(async () => {
  // the team is saved a moment after it changed
  await new Promise((r) => setTimeout(r, 200))
  stopFleetTicks()
  server.close()
  server.closeAllConnections()
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})
beforeEach(() => {
  spawn = (req) => ({ id: req.id })
  onBoard = () => {}
  ptys.disposing = false
  spawned.length = emitted.length = 0
})

const s = () => fleetState('p')!
const lead = () => startLead({ projectId: 'p', projectPath: dir, goal: 'tidy up' })
/** Call a fleet tool as this member's CLI does. */
async function call(id: string, name: string, args: object): Promise<{ isError?: boolean; text: string }> {
  const launch = fleetLaunch({ id, agentId: 'claude', cwd: dir, cols: 80, rows: 24 })!
  const { url } = JSON.parse(fs.readFileSync(launch.args[1]!, 'utf8')).mcpServers.fleet
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${launch.env.FB_MCP_TOKEN}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })
  const { result } = (await r.json()) as any
  return { isError: result.isError, text: result.content[0].text }
}
/** The one task of the plan is as it was before it was given to anyone. */
const free = () => assert.deepEqual({ ...s().tasks[0], id: '' }, { id: '', title: 'write it', status: 'todo' })
const troubles = () => emitted.filter(([ch]) => ch === 'fleet:trouble')

test('a Lead that starts is given its goal', async () => {
  const m = await lead()
  assert.equal(m.status, 'working')
  assert.deepEqual(s().messages.filter((x) => x.to === m.id).map((x) => x.kind), ['goal'])
})

test('a Lead closed before it had started is no error, is given no goal and leaves no team behind', async () => {
  spawn = () => null
  const m = await lead()
  assert.deepEqual(spawned, [m.id])
  assert.equal(s().members[m.id]!.status, 'closed')
  assert.deepEqual(s().messages.filter((x) => x.to === m.id), [])
})

test('a worker closed before it had started: its Lead is told, the user is not, and its task is free', async () => {
  const m = await lead()
  await call(m.id, 'fleet_plan', { tasks: ['write it'] })
  spawn = () => null
  const r = await call(m.id, 'fleet_spawn_worker', { task: 'write it', owns: ['a'], done_when: 'done', task_ref: '1' })
  assert.equal(r.isError, true)
  assert.match(r.text, /was closed before it had started/)
  const w = s().members[spawned.at(-1)!]!
  assert.equal(w.status, 'closed')
  assert.deepEqual(s().messages.filter((x) => x.to === w.id), [])
  free()
  assert.deepEqual(troubles(), [])
})

test('one dismissed while the board makes its tile is not started at all', async () => {
  const m = await lead()
  await call(m.id, 'fleet_plan', { tasks: ['write it'] })
  onBoard = (w) => (s().members[w.id]!.status = 'closed')
  const r = await call(m.id, 'fleet_spawn_worker', { task: 'write it', owns: ['a'], done_when: 'done', task_ref: '1' })
  assert.match(r.text, /was closed before it had started/)
  assert.deepEqual(spawned, [m.id])
  free()
})

test('the task of a worker that could not start is free again too', async () => {
  const m = await lead()
  await call(m.id, 'fleet_plan', { tasks: ['write it'] })
  spawn = () => { throw new Error('not installed') }
  const r = await call(m.id, 'fleet_spawn_worker', { task: 'write it', owns: ['a'], done_when: 'done', task_ref: '1' })
  assert.match(r.text, /Ada could not start: not installed/)
  free()
})

test('members the quit kept from starting stay in their team with their tasks, for the next launch', async () => {
  const m = await lead()
  await call(m.id, 'fleet_plan', { tasks: ['write it'] })
  spawn = () => ((ptys.disposing = true), null)
  await call(m.id, 'fleet_spawn_worker', { task: 'write it', owns: ['a'], done_when: 'done', task_ref: '1' })
  const w = s().members[spawned.at(-1)!]!
  assert.equal(w.status, 'working')
  assert.equal(s().tasks[0]!.owner, w.id)
})
