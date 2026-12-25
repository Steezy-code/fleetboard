// The record a merged team leaves in the Night log, which the plan card's estimate is made from. Its
// tokens are read from Claude Code's logs under a sandboxed home, so what is not in them must read as
// unknown, never as a smaller number.
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import childProcess, { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import type { FleetMember, FleetState } from '../../src/shared/fleet'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-team-'))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.FLEETBOARD_HOME = path.join(home, '.fleetboard')
// only the git config written below: the machine's may sign commits
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.GIT_CONFIG_GLOBAL = path.join(home, '.gitconfig')
delete process.env.CLAUDE_CONFIG_DIR

const { projectSlug } = await import('../../src/main/usage')
const { recordTeam } = await import('../../src/main/teamrecord')
const { read } = await import('../../src/main/journal')
const { pastTeams } = await import('../../src/shared/estimate')
const { fleetLaunch, fleetState, mergeReady, register, revertMerge, startLead, stateFileFor, stopFleetTicks } = await import('../../src/main/fleet')
const { ipcMain } = await import('../support/electron-stub')

const cwd = (n: string) => path.join(home, 'wt', n)
const MIN = 60_000
const T0 = Date.now() - 120 * MIN
/** one message a member's CLI logged, some minutes after the Lead started (the Ready card is at 22) */
const log = (name: string, id: string, usage: object, at = 10) => {
  const file = path.join(home, '.claude', 'projects', projectSlug(cwd(name)), `${id}.jsonl`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ type: 'assistant', timestamp: new Date(T0 + at * MIN).toISOString(), requestId: 'r' + id, sessionId: id, message: { id, model: 'claude-x', usage } }) + '\n')
}
// the scan is cached for a while, so every log is written before the first read
log('lead', 'm1', { input_tokens: 1000, output_tokens: 200, cache_creation_input_tokens: 300, cache_read_input_tokens: 90_000 })
log('ada', 'm2', { input_tokens: 5000, output_tokens: 0 })
log('old', 'm3', { input_tokens: 700_000, output_tokens: 0 })
// a Lead that worked on after its card, in a folder something else had used before it started
log('on', 'm4', { input_tokens: 40_000, output_tokens: 0 }, -5)
log('on', 'm5', { input_tokens: 3000, output_tokens: 0 }, 22)
log('on', 'm6', { input_tokens: 80_000, output_tokens: 0 }, 23)
log('late', 'm7', { input_tokens: 9000, output_tokens: 0 }, 30)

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

test('only what was spent between the start and the Ready card counts, as the time does', async () => {
  const s = stateOf()
  s.members.lead!.cwd = cwd('on')
  const pending = recordTeam(s, s.members.lead!)
  s.ready = null
  await pending
  assert.equal(read({ kind: 'team' })[0]!.detail?.tokens, 3000)
  // a worker with nothing logged until after the card is known to have spent nothing by then
  const e = await record(stateOf(member('late', 'worker')))
  assert.equal(e.detail?.tokens, 1500)
  assert.deepEqual(e.detail?.unknown, [])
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

/** The fleet module, from the team files on disk: at launch, and again as after a restart. */
async function boot() {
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
      isStarting: () => false,
      readyForInput: () => false,
      lastOutput: () => null,
      screen: () => null,
      stop: async () => {},
      spawn: async (r: { agentId: string }) => {
        if (r.agentId === 'codex') throw new Error('Codex is not installed')
        // the user closes its tile before it has started
        return r.agentId !== 'gemini'
      }
    }
  } as any)
  http.createServer = real
}

before(async () => {
  fs.writeFileSync(path.join(home, '.gitconfig'), '[user]\n\tname = t\n\temail = t@t.invalid\n')
  fs.mkdirSync(repo)
  git(repo, 'init', '-q')
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init')
  await boot()
})
// the app never closes its server; this process has to, or it would not end
after(() => {
  stopFleetTicks()
  for (const s of created) {
    s.close()
    s.closeAllConnections()
  }
})

/** The next answer of git that `last` picks is held back, until the function this gives is called. */
function holdGit(last: (args: string[]) => boolean) {
  const real = childProcess.execFile as any
  let letGo = () => {}
  const until = new Promise<void>((r) => (letGo = r))
  const asked = new Promise<void>((reached) => {
    childProcess.execFile = ((file: string, args: string[], opts: object, done: (...a: any[]) => void) => {
      if (!last(args)) return real(file, args, opts, done)
      childProcess.execFile = real
      syncBuiltinESMExports()
      return real(file, args, opts, (...a: any[]) => (reached(), void until.then(() => done(...a))))
    }) as never
    syncBuiltinESMExports()
  })
  return { asked, letGo }
}

/** A started Lead, and its tools called over the team server as its CLI would. */
async function startTeam(projectPath = repo) {
  const projectId = `team${++nth}`
  const lead = await startLead({ projectId, projectPath, goal: 'add a file', agentId: 'claude' })
  const call = async (name: string, a: object) => {
    // asked for each time: a restart moves the server
    const { args, env } = fleetLaunch({ id: lead.id, agentId: 'claude', cwd: lead.cwd, cols: 80, rows: 24 })!
    const { url } = JSON.parse(fs.readFileSync(args[args.indexOf('--mcp-config') + 1]!, 'utf8')).mcpServers.fleet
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
  return { projectId, leadId: lead.id, call, finish }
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

test('a merge is in the Night log with its title and size, and undoing it is there too', async () => {
  const t = await startTeam()
  await t.finish()
  const { commit } = await mergeReady(t.projectId)
  const of = (kind: string) => read({ kind }).filter((e) => e.detail?.commit === commit)
  const [merged] = of('fleet.merge')
  assert.deepEqual([merged?.detail?.title, merged?.detail?.files, merged?.detail?.added, merged?.detail?.removed], ['add a file', 1, 1, 0])
  assert.deepEqual(of('fleet.undo'), [])
  assert.equal((await revertMerge(t.projectId, commit!)).ok, true)
  assert.deepEqual(of('fleet.undo').map((e) => [e.project, e.text]), [[repo, `the merge ${commit!.slice(0, 7)} was undone`]])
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

test('two Ready cards made at the same time are two', async () => {
  const t = await startTeam()
  await t.call('fleet_plan', { tasks: ['a'] })
  await Promise.all([t.call('fleet_finish', { summary: 'done' }), t.call('fleet_finish', { summary: 'done again' })])
  await t.finish()
  assert.equal((await mergeReady(t.projectId)).ok, true)
  assert.equal((await recorded(t.projectId)).detail?.cards, 3)
})

test('a team that is discarded while its Lead finishes stays so: no card brings its work back', async () => {
  const t = await startTeam()
  await t.finish()
  // the last thing it asks before it makes the card
  const git_ = holdGit((args) => args.includes('get-url'))
  const again = t.call('fleet_finish', { summary: 'done again' })
  await git_.asked
  assert.equal(await ipcMain.invoke('fleet:discard', t.projectId), true)
  git_.letGo()
  const { isError, content } = await again
  assert.deepEqual([isError, content[0]!.text], [true, 'This console has left its team.'])
  assert.equal(fleetState(t.projectId)!.ready, null)
  assert.equal(fleetState(t.projectId)!.members[t.leadId]!.status, 'closed')
  assert.equal((await mergeReady(t.projectId)).ok, false)
})

test('a team in a folder without git has nothing to merge, so it leaves no record that could read as one that spent nothing', async () => {
  const projectPath = path.join(home, 'plain')
  fs.mkdirSync(projectPath)
  const t = await startTeam(projectPath)
  await t.call('fleet_plan', { tasks: ['a'] })
  assert.ok(!(await t.call('fleet_finish', { summary: 'done' })).isError)
  assert.deepEqual(await mergeReady(t.projectId), { ok: true, into: '' })
  // a team merged after it is recorded, so by then this one would have been
  const next = await startTeam()
  await next.finish()
  assert.equal((await mergeReady(next.projectId)).ok, true)
  await recorded(next.projectId)
  assert.equal(recordOf(t.projectId), undefined)
})

test('the counts survive a restart, and a team from before they were kept is counted from its plan and card', async () => {
  const t = await startTeam()
  await t.call('fleet_plan', { tasks: ['a'] })
  await t.finish()
  const file = stateFileFor(t.projectId)
  const saved = () => JSON.parse(fs.readFileSync(file, 'utf8')) as FleetState
  const until = async (cards: number) => {
    for (let i = 0; i < 100 && !(fs.existsSync(file) && saved().members[t.leadId]!.cards === cards); i++) await new Promise((r) => setTimeout(r, 50))
    return saved()
  }
  const before = await until(1)
  assert.deepEqual([before.members[t.leadId]!.plans, before.members[t.leadId]!.cards], [1, 1])
  await boot()
  await t.call('fleet_plan', { tasks: ['b'] })
  await t.finish()
  const after = await until(2)
  assert.deepEqual([after.members[t.leadId]!.plans, after.members[t.leadId]!.cards], [2, 2])

  // the same team as an older version saved it: a plan and a card, and no counts
  delete before.members[t.leadId]!.plans
  delete before.members[t.leadId]!.cards
  fs.writeFileSync(file, JSON.stringify(before))
  await boot()
  await t.call('fleet_plan', { tasks: ['b'] })
  await t.finish()
  assert.equal((await mergeReady(t.projectId)).ok, true)
  const e = await recorded(t.projectId)
  assert.deepEqual([e.detail?.plans, e.detail?.cards], [2, 2])
})

test('a worker whose CLI could not be started, or that was closed before it had, is not among the unknown', async () => {
  const t = await startTeam()
  await t.call('fleet_plan', { tasks: ['a'] })
  assert.match((await t.call('fleet_spawn_worker', { task: 'a', owns: ['a'], done_when: 'a', name: 'Gem', agent: 'gemini' })).content[0]!.text, /closed Gem before it had started/)
  assert.match((await t.call('fleet_spawn_worker', { task: 'a', owns: ['a'], done_when: 'a', name: 'Cy', agent: 'codex' })).content[0]!.text, /could not start/)
  await t.finish()
  assert.equal((await mergeReady(t.projectId)).ok, true)
  // the Lead wrote no log here, so it is the only one
  assert.deepEqual((await recorded(t.projectId)).detail?.unknown, ['claude'])
})
