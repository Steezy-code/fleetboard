// The record a merged team leaves in the Night log, which the plan card's estimate is made from. Its
// tokens are read from Claude Code's logs under a sandboxed home, so what is not in them must read as
// unknown, never as a smaller number.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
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
const member = (id: string, role: FleetMember['role'], more: Partial<FleetMember> = {}): FleetMember => ({ id, role, name: id, agentId: 'claude', projectId: 'p', cwd: cwd(id), status: 'reported', createdAt: T0, ...(role === 'lead' ? {} : { leadId: 'lead' }), ...more })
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
  assert.deepEqual(e.detail, { projectId: 'p', tasks: 2, tokens: 6500, ms: 22 * 60_000, unknown: [] })
  assert.equal(e.project, '/tmp/p')
  assert.equal(e.text, 'Team finished · 2 tasks · 22 min · 6.5K tokens')
  assert.deepEqual(pastTeams([e]), [{ tasks: 2, tokens: 6500, ms: 22 * 60_000 }])
})

test('a member whose CLI keeps no count per folder makes the tokens unknown, and the record says which', async () => {
  const e = await record(stateOf(member('ada', 'worker'), member('cy', 'worker', { agentId: 'codex' })))
  assert.deepEqual(e.detail, { projectId: 'p', tasks: 2, tokens: null, ms: 22 * 60_000, unknown: ['codex'] })
  assert.equal(e.text, 'Team finished · 2 tasks · 22 min · tokens unknown (codex)')
  assert.deepEqual(pastTeams([e]), [], 'so it does not count toward the estimate')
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

test('only a team that was merged is recorded: not one that was discarded, closed or replaced', () => {
  const src = fs.readFileSync('src/main/fleet.ts', 'utf8').replace(/\r\n/g, '\n')
  const calls = [...src.matchAll(/recordTeam\(/g)]
  assert.equal(calls.length, 1)
  const merge = src.indexOf('export async function mergeReady(')
  const end = src.indexOf('\n}\n', merge)
  assert.ok(calls[0]!.index > src.indexOf("kind: 'fleet.merge'", merge) && calls[0]!.index < src.indexOf("dismissTeam(s, lead, 'merged')", merge) && calls[0]!.index < end, 'after the merge, before the team is taken apart')
})
