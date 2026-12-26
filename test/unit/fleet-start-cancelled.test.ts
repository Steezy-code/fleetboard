// A team console closed before it had started: whoever asked for it closed it, so nobody is told of a
// failure, nothing is sent to it, and it holds no place in the team. No console is started here: the
// manager is a stand-in, and the tools are called over the team server as an agent calls them.
import { after, beforeEach, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-start-cancelled-'))
process.env.FLEETBOARD_HOME = path.join(dir, 'fb')
process.env.HOME = process.env.USERPROFILE = dir
delete process.env.CLAUDE_CONFIG_DIR
const { fleetLaunch, fleetState, register, startCancelled, startLead, stopFleetTicks } = await import('../../src/main/fleet')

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
const exits: ((id: string, code: number | undefined, appClosing: boolean) => void)[] = []
// the team's timers run all the while, and ask for readyForInput and lastOutput
const ptys = { disposing: false, onExit: (fn: (typeof exits)[number]) => exits.push(fn), onSpawn: () => {}, status: () => null, isStarting: () => false, readyForInput: () => false, lastOutput: () => null, stop: async () => {}, spawn: async (req: { id: string }) => (spawned.push(req.id), spawn(req)) }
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
  assert.equal(r.text, 'The user closed Ada before it had started. Ask before you start it again.')
  const w = s().members[spawned.at(-1)!]!
  assert.equal(w.status, 'closed')
  assert.deepEqual(s().messages.filter((x) => x.to === w.id), [])
  free()
  assert.deepEqual(troubles(), [])
})

test('one dismissed while the board makes its tile is not started at all, and that is not said to be the user\'s doing', async () => {
  const m = await lead()
  await call(m.id, 'fleet_plan', { tasks: ['write it'] })
  onBoard = (w) => (s().members[w.id]!.status = 'closed')
  const r = await call(m.id, 'fleet_spawn_worker', { task: 'write it', owns: ['a'], done_when: 'done', task_ref: '1' })
  assert.equal(r.text, 'Ada was closed before it had started.')
  assert.deepEqual(spawned, [m.id])
  free()
})

test('a worker that is to own more files than are compared is not started, and its Lead is told what to do', async () => {
  const m = await lead()
  const owning = (n: number) => call(m.id, 'fleet_spawn_worker', { task: 'write it', owns: [...Array.from({ length: n }, (_, i) => `src/${i}.ts`), ' '], done_when: 'done' })
  const r = await owning(51)
  assert.deepEqual([r.isError, r.text], [true, 'No worker was started: owns names 51 files or folders, and 50 is the most for one worker. Name the folders they are in, or split the task.'])
  assert.deepEqual(spawned, [m.id])
  assert.match((await owning(50)).text, /^Ada started/)
})

test('the task of a worker that could not start is free again too', async () => {
  const m = await lead()
  await call(m.id, 'fleet_plan', { tasks: ['write it'] })
  spawn = () => { throw new Error('not installed') }
  const r = await call(m.id, 'fleet_spawn_worker', { task: 'write it', owns: ['a'], done_when: 'done', task_ref: '1' })
  assert.match(r.text, /Ada could not start: not installed/)
  free()
})

test('a member closed while it was starting again has ended: its Lead is told, once, and its place is free', async () => {
  const m = await lead()
  await call(m.id, 'fleet_spawn_worker', { task: 'write it', owns: ['a'], done_when: 'done' })
  const w = s().members[spawned.at(-1)!]!
  const told = () => s().messages.filter((x) => x.to === m.id && x.kind === 'report').length
  // its first start is answered for where it was asked for
  startCancelled(w.id)
  assert.equal(w.status, 'working')
  // the app was started again meanwhile, or it ended after it had reported: either way it is not known as started
  for (const fn of exits) fn(w.id, 1, false)
  assert.equal(told(), 1)
  w.status = 'working'
  startCancelled(w.id)
  startCancelled(w.id)
  assert.equal(w.status, 'reported')
  assert.equal(told(), 2)
})

test('in a repository, the worktree and branch of a member that never ran go, and its name can be used again; a branch with a commit of its own stays', async () => {
  const repo = path.join(dir, 'repo')
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { cwd, encoding: 'utf8' }).trim()
  const left = () => [git(repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm)!.length, git(repo, 'branch', '--list', 'fleet/*', '--format=%(refname:short)').split('\n').filter(Boolean)]
  fs.mkdirSync(repo)
  git(repo, 'init', '-q')
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'first')
  const start = () => startLead({ projectId: 'r', projectPath: repo, goal: 'tidy up' })

  spawn = () => null
  assert.equal((await start()).status, 'closed')
  assert.deepEqual(left(), [1, []])

  spawn = (req) => ({ id: req.id })
  const m = await start()
  // the Lead has merged work: its workers start from commits that the user's branch does not have
  git(m.cwd, 'commit', '-q', '--allow-empty', '-m', 'merged')
  const worker = () => call(m.id, 'fleet_spawn_worker', { task: 'write it', owns: ['a'], done_when: 'done', name: 'Ada' })
  for (const never of [() => null, () => { throw new Error('not installed') }]) {
    spawn = never
    assert.equal((await worker()).isError, true)
    assert.deepEqual(left(), [2, [m.branch]])
  }
  spawn = (req) => ({ id: req.id })
  const r = await worker()
  assert.match(r.text, /^Ada started/)
  assert.deepEqual(left(), [3, [m.branch, `${m.branch}--ada`]])

  // someone committed in it before it had started: the worktree goes, the branch stays, for it holds the only copy
  onBoard = (w) => void git((w as { cwd: string } & typeof w).cwd, 'commit', '-q', '--allow-empty', '-m', 'by hand')
  spawn = () => null
  assert.equal((await call(m.id, 'fleet_spawn_worker', { task: 'write it', owns: ['b'], done_when: 'done', name: 'Bea' })).isError, true)
  assert.deepEqual(left(), [3, [m.branch, `${m.branch}--ada`, `${m.branch}--bea`]])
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
