// What a team member spent, read from Claude Code's logs under a sandboxed home. Its subagents write
// their own logs a folder deeper, and a long worktree path is filed under a shortened name.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-spent-'))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.FLEETBOARD_HOME = path.join(home, '.fleetboard')
delete process.env.CLAUDE_CONFIG_DIR

const line = (id: string, input: number, session: string, at: number) =>
  JSON.stringify({ type: 'assistant', timestamp: new Date(at).toISOString(), requestId: 'r' + id, sessionId: session, message: { id, model: 'claude-x', usage: { input_tokens: input, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } }) + '\n'
const session = '11111111-1111-4111-8111-111111111111'
const projects = path.join(home, '.claude', 'projects')
const log = (folder: string, rel: string, id: string, input: number, at = Date.now(), of = session) => {
  const file = path.join(projects, folder, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, line(id, input, of, at))
}

// recent: of a message over 35 days old only the day is kept (usage-fold-order.test.ts)
const start = Date.now() - 2 * 3600_000
const at = (min: number) => start + min * 60_000
const { spentIn, projectSlug } = await import('../../src/main/usage')

// the scan is cached for a while, so every log is written before the first read
const cwd = path.join(home, 'wt', 'w1')
log(projectSlug(cwd), `${session}.jsonl`, 'm1', 1000)
log(projectSlug(cwd), path.join(session, 'subagents', 'agent-a1.jsonl'), 'm2', 9000)
const long = path.join(home, 'wt', 'x'.repeat(230))
log(`${projectSlug(long).slice(0, 200)}-abc123`, `${session}.jsonl`, 'm3', 500)
// two folders with the same first 200 characters: which is whose cannot be told without the hash
const twin = path.join(home, 'wt', 'y'.repeat(230))
log(`${projectSlug(twin).slice(0, 200)}-abc123`, `${session}.jsonl`, 'm4', 700)
log(`${projectSlug(twin).slice(0, 200)}-def456`, `${session}.jsonl`, 'm5', 800)

const windowed = path.join(home, 'wt', 'w2')
for (const [id, min, input] of [['w1', 0, 1], ['w2', 10, 10], ['w3', 20, 100], ['w4', 21, 1000]] as const)
  log(projectSlug(windowed), `${id}.jsonl`, id, input, at(min), 'other')

test('a time window counts what was logged in it, ends included; without one, everything', async () => {
  const total = async (when?: Parameters<typeof spentIn>[1]) => (await spentIn([windowed], when))[windowed]?.total
  assert.equal(await total(), 1111)
  assert.equal(await total({ since: at(10), until: at(20) }), 110)
  assert.equal(await total({ until: at(20) }), 111)
  assert.equal(await total({ since: at(10) }), 1110)
  assert.equal(await total({ since: at(30) }), 0, 'a log with nothing in the window is nothing spent, not unknown')
  const none = path.join(home, 'wt', 'none')
  assert.equal((await spentIn([none], { since: at(0) }))[none], null, 'no log at all is still unknown')
})

test("a member's spend counts its subagents' logs", async () => {
  assert.equal((await spentIn([cwd]))[cwd]?.total, 10_000)
})

test('a worktree path over 200 characters is found under its shortened folder, only when that is unambiguous', async () => {
  const r = await spentIn([long, twin])
  assert.equal(r[long]?.total, 500)
  assert.equal(r[twin], null)
})

test('a conversation’s spend is all its logs, subagents included, each message once', async () => {
  const { spentBy } = await import('../../src/main/usage')
  assert.deepEqual(await spentBy([session, 'nobody']), { [session]: 12_000 })
})
