// "Sent" on the board is this handler's word that a message will reach the agent. A member that was
// dismissed, or whose console has stopped, has nobody to type it to: the answer is false and nothing
// is queued, so no message waits for a console that is gone.
import { after, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import childProcess, { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import type { FleetMember } from '../../src/shared/fleet'
import { emptyFleet } from '../../src/shared/fleet'

process.env.FLEETBOARD_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-delivery-'))
const { fleetLaunch, fleetState, mergeReady, register, stateFileFor, stopFleetTicks } = await import('../../src/main/fleet')
const { PtyManager } = await import('../../src/main/pty')
const { DEFAULT_SETTINGS } = await import('../../src/shared/types')

const member = (id: string, status: FleetMember['status']): FleetMember => ({ id, name: id, role: 'lead', agentId: 'claude', projectId: 'p', cwd: '/repo', status, createdAt: 0 })
const saved = emptyFleet('p', '/repo')
saved.members = Object.fromEntries([member('live', 'working'), member('paused', 'working'), member('stopped', 'working'), member('starting', 'working'), member('gone', 'closed'), { ...member('codexWorker', 'working'), role: 'worker' as const, agentId: 'codex' }, { ...member('codexLead', 'working'), agentId: 'codex' }].map((m) => [m.id, m]))
fs.mkdirSync(path.dirname(stateFileFor('p')), { recursive: true })
fs.writeFileSync(stateFileFor('p'), JSON.stringify(saved))

// a team with work ready, whose user has the same file open with changes not committed yet
const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-delivery-repo-'))
const g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...a], { cwd: repo, encoding: 'utf8' }).trim()
const write = (text: string) => fs.writeFileSync(path.join(repo, 'a.txt'), text)
g('init', '-q', '-b', 'main')
for (const [k, v] of [['user.name', 't'], ['user.email', 't@t.invalid'], ['merge.autoStash', 'true']] as const) g('config', k, v)
write('one')
g('add', '.')
g('commit', '-qm', 'one')
g('switch', '-qc', 'fleet/x')
write('theirs')
g('commit', '-qam', 'theirs')
const merging = emptyFleet('m', repo)
merging.members = { lead: { ...member('lead', 'working'), projectId: 'm', cwd: repo, branch: 'fleet/x' } }
merging.ready = { leadId: 'lead', head: g('rev-parse', 'HEAD'), files: [], commits: 1 } as any
g('switch', '-q', 'main')
write('being written')
fs.writeFileSync(stateFileFor('m'), JSON.stringify(merging))

// and one that brings in a file that the user has here too
const unsure = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-delivery-unsure-'))
// before the clean-up, as no hook runs after one that has failed: a connection holds this process for ten minutes
let server: http.Server | undefined
after(() => server?.closeAllConnections())
after(() => fs.rmSync(unsure, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }))
{
  const u = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...a], { cwd: unsure, encoding: 'utf8' }).trim()
  u('init', '-q', '-b', 'main')
  u('commit', '-q', '--allow-empty', '-m', 'one')
  u('switch', '-qc', 'fleet/x')
  fs.writeFileSync(path.join(unsure, 'x'), 'theirs')
  u('add', '.')
  u('commit', '-qm', 'theirs')
  const state = emptyFleet('u', unsure)
  state.members = { lead: { ...member('lead', 'working'), projectId: 'u', cwd: unsure, branch: 'fleet/x' } }
  state.ready = { leadId: 'lead', head: u('rev-parse', 'HEAD'), files: [], commits: 1 } as any
  u('switch', '-q', 'main')
  fs.writeFileSync(path.join(unsure, 'x'), 'mine')
  fs.writeFileSync(stateFileFor('u'), JSON.stringify(state))
}

// a team whose starting point is no commit here (any more)
const lost = emptyFleet('l', repo)
lost.members = { lead2: { ...member('lead2', 'working'), projectId: 'l', cwd: repo, branch: 'fleet/x', base: 'f'.repeat(40) } }
lost.ready = { leadId: 'lead2', head: merging.ready!.head, files: [], commits: 1, summary: 'before' } as any
fs.writeFileSync(stateFileFor('l'), JSON.stringify(lost))

// the team server register() starts is left running by the app's quit; it must not hold this process open
const createServer = http.createServer
mock.method(http, 'createServer', (...a: Parameters<typeof createServer>) => (server = createServer(...a).unref()))

const handlers = new Map<string, (...a: any[]) => any>()
// a dismissed member's console can still be shutting down, so it counts as running here
const running: Record<string, string> = { live: 'working', paused: 'paused', gone: 'idle', codexWorker: 'idle', codexLead: 'idle' }
const typed = new Map<string, string>()
await register({
  ipc: { handle: (ch: string, fn: any) => handlers.set(ch, fn) },
  emit: () => {},
  settings: () => ({ names: [] }),
  ptys: { onExit: () => {}, onSpawn: () => {}, status: (id: string) => running[id] ?? null, isStarting: (id: string) => id === 'starting' || id === 'gone', readyForInput: (id: string) => id.startsWith('codex'), typeAndSubmit: (id: string, text: string) => typed.set(id, text), lastOutput: () => null, screen: () => null }
} as any)
after(stopFleetTicks)

const queued = () => fleetState('p')!.messages.map((m) => [m.from, m.to, m.text])

for (const [channel, from] of [['fleet:userMessage', 'user'], ['fleet:fromGitHub', 'github']] as const) {
  const say = (to: string) => handlers.get(channel)!({}, to, 'hello')

  test(`${channel} queues for a member whose console is running, a paused one included`, () => {
    fleetState('p')!.messages = []
    assert.equal(say('live'), true)
    assert.equal(say('paused'), true, 'it is typed in once the console is resumed')
    assert.deepEqual(queued(), [[from, 'live', 'hello'], [from, 'paused', 'hello']])
  })

  test(`${channel} queues for a console that is still being started`, () => {
    fleetState('p')!.messages = []
    assert.equal(say('starting'), true, 'it has no status yet, and will take the message once it is up')
    assert.deepEqual(queued(), [[from, 'starting', 'hello']])
  })

  test(`${channel} says no, and queues nothing, when nobody would get it`, () => {
    fleetState('p')!.messages = []
    assert.equal(say('gone'), false, 'dismissed')
    assert.equal(say('stopped'), false, 'its console has stopped')
    assert.equal(say('nobody'), false, 'no such member')
    assert.deepEqual(queued(), [])
  })
}

test('the rules of a Lead go before a message to a Lead that is not Claude, and to nobody else', async () => {
  fleetState('p')!.messages = []
  for (const id of ['codexWorker', 'codexLead']) assert.equal(handlers.get('fleet:userMessage')!({}, id, 'where are you up to?'), true)
  while (typed.size < 2) await new Promise((r) => setTimeout(r, 50))
  assert.equal(typed.get('codexWorker'), 'where are you up to?')
  assert.match(typed.get('codexLead')!, /^You are codexLead, the Lead .* where are you up to\?$/)
})

test('a team’s merge over uncommitted work is refused, also where git is set to stash that work first', async () => {
  const r = await mergeReady('m')
  assert.equal(r.ok, false)
  assert.match(r.error!, /^Not merged: you have work in a\.txt that is not committed/)
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'being written')
  assert.equal(g('stash', 'list'), '')
  assert.ok(fleetState('m')!.ready, 'the work is still offered')
})

test('a team’s changes that git cannot read are not shown as none', async () => {
  assert.match(await handlers.get('fleet:diff')!({}, 'l'), /^The changes could not be read: fatal: /)
  const { env, args } = fleetLaunch({ id: 'lead2', agentId: 'claude', cwd: repo, cols: 80, rows: 24 }, { HOME: repo, USERPROFILE: repo })! as any
  const token = env?.FB_MCP_TOKEN ?? /Bearer ([^"\\]+)/.exec(fs.readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8'))![1]
  const r = await fetch(`http://127.0.0.1:${(server!.address() as any).port}/mcp/lead2`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'fleet_finish', arguments: { summary: 'after' } } })
  })
  const { result } = (await r.json()) as any
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /^No Ready card was made: what is on fleet\/x could not be read \(fatal: /)
  assert.equal(fleetState('l')!.ready!.summary, 'before')
})

test('a team’s merge is refused where git cannot say which files it ignores', async (t) => {
  const real = childProcess.execFile as any
  t.mock.method(childProcess, 'execFile', (file: string, args: string[], opts: object, cb: any) => {
    if (!args.includes('check-ignore')) return real(file, args, opts, cb)
    cb(Object.assign(new Error('Command failed'), { code: 128 }), '', 'fatal: no\n')
    return { stdin: { write() {}, end() {} } }
  })
  syncBuiltinESMExports()
  t.after(() => (t.mock.restoreAll(), syncBuiltinESMExports()))
  const r = await mergeReady('u')
  assert.equal(r.ok, false)
  assert.match(r.error!, /^Not merged: .* could not be checked \(fatal: no\)\. .*fleet\/x/)
  assert.equal(fs.readFileSync(path.join(unsure, 'x'), 'utf8'), 'mine')
  assert.ok(fleetState('u')!.ready, 'the work is still offered')
})

test('a console counts as starting from the moment it is asked for until it runs or fails', async () => {
  // a CLI that is not installed: the start gets as far as looking for it, and nothing is launched
  const settings = { ...DEFAULT_SETTINGS, customAgents: [{ id: 'absent', name: 'Absent', bin: 'fb-no-such-cli', color: '#fff' }] } as any
  const ptys = new PtyManager(() => null, () => settings)
  try {
    assert.equal(ptys.isStarting('c'), false)
    const start = ptys.spawn({ id: 'c', agentId: 'absent', cwd: os.tmpdir(), cols: 80, rows: 24 })
    assert.equal(ptys.status('c'), null, 'no status in that gap')
    assert.equal(ptys.isStarting('c'), true)
    assert.deepEqual(ptys.folders(), [os.tmpdir()], 'and its folder is in use')
    await assert.rejects(start, /not installed/)
    assert.equal(ptys.isStarting('c'), false)
    assert.deepEqual(ptys.folders(), [])
  } finally {
    await ptys.dispose()
  }
})
