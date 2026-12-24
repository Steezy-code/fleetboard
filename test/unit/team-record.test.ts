// The record a merged team leaves in the Night log, which the plan card's estimate is made from. Its
// tokens are read from Claude Code's logs under a sandboxed home, so what is not in them must read as
// unknown, never as a smaller number.
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { FleetMember, FleetState } from '../../src/shared/fleet'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-team-'))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.FLEETBOARD_HOME = path.join(home, '.fleetboard')
delete process.env.CLAUDE_CONFIG_DIR

const { projectSlug } = await import('../../src/main/usage')
const { recordTeam } = await import('../../src/main/teamrecord')
const { read } = await import('../../src/main/journal')
const { pastTeams } = await import('../../src/shared/estimate')
const { fleetLaunch, mergeReady, register, startLead, stopFleetTicks } = await import('../../src/main/fleet')
const { ipcMain } = await import('../support/electron-stub')

const cwd = (n: string) => path.join(home, 'wt', n)
const log = (name: string, id: string, usage: object) => {
  const file = path.join(home, '.claude', 'projects', projectSlug(cwd(name)), `${id}.jsonl`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), requestId: 'r' + id, sessionId: id, message: { id, model: 'claude-x', usage } }) + '\n')
}
// the scan is cached for a while, so every log is written before the first read
log('lead', 'm1', { input_tokens: 1000, output_tokens: 200, cache_creation_input_tokens: 300, cache_read_input_tokens: 90_000 })
log('ada', 'm2', { input_tokens: 5000, output_tokens: 0 })
log('old', 'm3', { input_tokens: 700_000, output_tokens: 0 })

const T0 = 1_000_000
const member = (id: string, role: FleetMember['role'], more: Partial<FleetMember> = {}): FleetMember => ({ id, role, name: id, agentId: 'claude', projectId: 'p', cwd: cwd(id), status: 'reported', createdAt: T0, ...(role === 'lead' ? { plans: 1, cards: 1 } : { leadId: 'lead' }), ...more })
const stateOf = (...crew: FleetMember[]): FleetState => {
  const all = [member('lead', 'lead'), ...crew]
  return {
    projectId: 'p', projectPath: '/tmp/p', messages: [], asks: [],
    members: Object.fromEntries(all.map((m) => [m.id, m])),
    tasks: [{ id: 't1', title: 'a', status: 'done' }, { id: 't2', title: 'b', status: 'done' }],
    ready: { leadId: 'lead', branch: 'fleet/x', summary: '', commits: 1, files: [], at: T0 + 22 * 60_000 }
  }
}
const record = async (s: FleetState) => {
  await recordTeam(s, s.members.lead!)
  return read({ kind: 'team' })[0]!
}

test('a team is recorded with its tasks, its time up to the Ready card, and what its worktrees spent', async () => {
  const s = stateOf(member('ada', 'worker', { status: 'closed' }), member('rev', 'reviewer', { cwd: cwd('lead') }), member('old', 'worker', { leadId: 'an earlier lead' }))
  const pending = recordTeam(s, s.members.lead!)
  // what mergeReady does next: the record is of the team as it was
  s.tasks = []
  s.ready = null
  await pending
  const e = read({ kind: 'team' })[0]!
  // cache reads are left out, as on the Ready card; the reviewer shares the Lead's worktree and is counted once
  assert.deepEqual(e.detail, { projectId: 'p', tasks: 2, tokens: 6500, ms: 22 * 60_000, unknown: [], plans: 1, cards: 1 })
  assert.equal(e.project, '/tmp/p')
  assert.equal(e.text, 'Team finished · 2 tasks · 22 min · 6.5K tokens')
  assert.deepEqual(pastTeams([e]), [{ tasks: 2, tokens: 6500, ms: 22 * 60_000 }])
})

test('a member whose CLI keeps no count per folder makes the tokens unknown, and the record says which', async () => {
  const e = await record(stateOf(member('ada', 'worker'), member('cy', 'worker', { agentId: 'codex' })))
  assert.deepEqual(e.detail, { projectId: 'p', tasks: 2, tokens: null, ms: 22 * 60_000, unknown: ['codex'], plans: 1, cards: 1 })
  assert.equal(e.text, 'Team finished · 2 tasks · 22 min · tokens unknown (codex)')
  assert.deepEqual(pastTeams([e]), [{ tasks: 2, tokens: null, ms: 22 * 60_000 }], 'so only its time counts toward the estimate')
})

test("another CLI reviewing in the Lead's worktree is unknown too, though that folder has a figure", async () => {
  const e = await record(stateOf(member('rev', 'reviewer', { cwd: cwd('lead'), agentId: 'gemini' })))
  assert.equal(e.detail?.tokens, null)
  assert.deepEqual(e.detail?.unknown, ['gemini'])
})

test('a Claude member with no log found is unknown, not zero', async () => {
  const e = await record(stateOf(member('ghost', 'worker')))
  assert.equal(e.detail?.tokens, null)
  assert.deepEqual(e.detail?.unknown, ['claude'])
})

test('a member whose CLI could not be started spent nothing, so it does not make the total unknown', async () => {
  const e = await record(stateOf(member('ada', 'worker'), member('cy', 'worker', { agentId: 'codex', status: 'closed', neverRan: true })))
  assert.equal(e.detail?.tokens, 6500)
  assert.deepEqual(e.detail?.unknown, [])
})

// ---- the team itself: the real fleet module and its server, with no process behind the consoles

const repo = path.join(home, 'repo')
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...args], { cwd, stdio: 'pipe' })
let nth = 0
const created: http.Server[] = []

before(async () => {
  fs.writeFileSync(path.join(home, '.gitconfig'), '[user]\n\tname = t\n\temail = t@t.invalid\n')
  fs.mkdirSync(repo)
  git(repo, 'init', '-q')
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init')
  const real = http.createServer
  http.createServer = ((...a: Parameters<typeof real>) => {
    const s = real(...a)
    created.push(s)
    return s
  }) as typeof real
  await register({
    ipc: ipcMain,
    settings: () => ({}),
    emit: (channel: string, p: any) => channel === 'fleet:addConsole' && void ipcMain.invoke('fleet:ack', p.reqId, {}),
    ptys: {
      onExit() {},
      onSpawn() {},
      status: () => 'working',
      readyForInput: () => false,
      stop: async () => {},
      spawn: async (r: { agentId: string }) => {
        if (r.agentId === 'codex') throw new Error('Codex is not installed')
      }
    }
  } as any)
  http.createServer = real
})
// the app never closes its server; this process has to, or it would not end
after(() => {
  stopFleetTicks()
  for (const s of created) {
    s.close()
    s.closeAllConnections()
  }
})

/** A started Lead, and its tools called over the team server as its CLI would. */
async function startTeam() {
  const projectId = `team${++nth}`
  const lead = await startLead({ projectId, projectPath: repo, goal: 'add a file', agentId: 'claude' })
  const { args, env } = fleetLaunch({ id: lead.id, agentId: 'claude', cwd: lead.cwd, cols: 80, rows: 24 })!
  const { url } = JSON.parse(fs.readFileSync(args[args.indexOf('--mcp-config') + 1]!, 'utf8')).mcpServers.fleet
  const call = async (name: string, a: object) => {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${env.FB_MCP_TOKEN}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: a } })
    })
    return (await r.json()).result as { isError?: boolean; content: { text: string }[] }
  }
  const finish = async () => {
    fs.appendFileSync(path.join(lead.cwd, `${projectId}.txt`), 'x\n')
    git(lead.cwd, 'add', '-A')
    git(lead.cwd, 'commit', '-qm', 'work')
    assert.ok(!(await call('fleet_finish', { summary: 'done' })).isError)
  }
  return { projectId, call, finish }
}
const recordOf = (projectId: string) => read({ kind: 'team' }).find((e) => e.detail?.projectId === projectId)
/** The record is not waited for by the merge: a moment later it is there. */
async function recorded(projectId: string) {
  for (let i = 0; i < 100 && !recordOf(projectId); i++) await new Promise((r) => setTimeout(r, 50))
  const e = recordOf(projectId)
  assert.ok(e, 'the merged team is recorded')
  return e
}

test('merging a team records it; discarding one, or closing it with Done, does not', async () => {
  const merged = await startTeam()
  await merged.call('fleet_plan', { tasks: ['a', 'b'] })
  const discarded = await startTeam()
  await discarded.call('fleet_plan', { tasks: ['a'] })
  const done = await startTeam()
  await done.call('fleet_plan', { tasks: ['a'] })
  for (const t of [discarded, done, merged]) await t.finish()
  assert.equal(await ipcMain.invoke('fleet:discard', discarded.projectId), true)
  assert.equal(await ipcMain.invoke('fleet:done', done.projectId), true)
  assert.equal((await mergeReady(merged.projectId)).ok, true)

  // the merged one was finished last, so by the time it is recorded the others would have been
  const { detail } = await recorded(merged.projectId)
  assert.deepEqual([detail?.tasks, detail?.plans, detail?.cards], [2, 1, 1])
  assert.equal(recordOf(discarded.projectId), undefined)
  assert.equal(recordOf(done.projectId), undefined)
})

test('a Lead that planned twice did more than its last plan says: recorded so, and left out of the estimate', async () => {
  const t = await startTeam()
  await t.call('fleet_plan', { tasks: ['a', 'b', 'c', 'd', 'e'] })
  await t.call('fleet_plan', { tasks: ['one more'] })
  await t.finish()
  assert.equal((await mergeReady(t.projectId)).ok, true)
  const e = await recorded(t.projectId)
  assert.deepEqual([e.detail?.tasks, e.detail?.plans, e.detail?.cards], [1, 2, 1])
  assert.match(e.text, /planned 2 times/)
  assert.deepEqual(pastTeams([e]), [])
})

test('a team sent back to work after its Ready card is left out too', async () => {
  const t = await startTeam()
  await t.call('fleet_plan', { tasks: ['a'] })
  await t.finish()
  await t.finish()
  assert.equal((await mergeReady(t.projectId)).ok, true)
  const e = await recorded(t.projectId)
  assert.deepEqual([e.detail?.plans, e.detail?.cards], [1, 2])
  assert.match(e.text, /2 Ready cards/)
  assert.deepEqual(pastTeams([e]), [])
})

test('a worker whose CLI could not be started is not among the unknown', async () => {
  const t = await startTeam()
  await t.call('fleet_plan', { tasks: ['a'] })
  assert.match((await t.call('fleet_spawn_worker', { task: 'a', owns: ['a'], done_when: 'a', name: 'Cy', agent: 'codex' })).content[0]!.text, /could not start/)
  await t.finish()
  assert.equal((await mergeReady(t.projectId)).ok, true)
  // the Lead wrote no log here, so it is the only one
  assert.deepEqual((await recorded(t.projectId)).detail?.unknown, ['claude'])
})
