// "Allow for the team" answers prompts nobody is looking at, so the two ways it can go wrong both
// matter: matching a command it was never shown (a prefix, a line cut off by wrapping), and existing
// at all for a command that deserves its own look. Then the card you see when you come back, which
// is only worth reading if it puts what needs you first and never says more than was recorded.
import { ipc } from '../support/renderer-env'
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { loadCast, replay } from '../support/casts'
import { approvalFor, ASK_COPY, askReason, commandOf, teamRuleAllowed } from '../../src/shared/approvals'
import { emptyFleet, type FleetMember, type FleetState } from '../../src/shared/fleet'
import type { Prompt } from '../../src/shared/prompt'

const { addRule, canRule, pruneRules, removeRule, ruleFor, rulesOf, teamOf, useTeamRules } = await import('@/fleet/teamRules')
const { awaySummary, spanMs } = await import('@/fleet/awaySummary')

const prompts = new Map<string, Prompt | null>()
async function promptAt(file: string, mark: string) {
  if (!prompts.has(file)) {
    prompts.set(file, null)
    for (const m of (await replay(loadCast(file))).marks) prompts.set(`${file}|${m.mark}`, m.prompt)
  }
  assert.ok(prompts.has(`${file}|${mark}`), `no mark "${mark}" in ${file}`)
  return prompts.get(`${file}|${mark}`)!
}

const menu = (lines: string[], options: string[]): Prompt => ({
  reason: 'test',
  kind: 'menu',
  lines,
  question: lines.find((l) => l.trim().endsWith('?'))?.trim(),
  options: options.map((label, i) => ({ label, selected: i === 0 }))
})

// ---------------------------------------------------------------- which command a prompt asks for

test('commandOf: the command itself, from each CLI that asks for one', async () => {
  assert.equal(commandOf(await promptAt('claude-session.cast', 'needs-you: bash permission')), 'touch made-by-bash.txt', 'not the header, not the description')
  assert.equal(commandOf(await promptAt('gemini-session.cast', 'needs-you: shell approval')), 'touch made-by-gemini.txt')
  assert.equal(commandOf(await promptAt('codex-approval.cast', 'needs-you: command approval')), 'touch made-by-codex.txt')
  assert.equal(commandOf(await promptAt('codex-approval.cast', 'needs-you: command approval 2')), 'touch second.txt')
  assert.equal(commandOf(await promptAt('codex-approval-0.166.cast', 'needs-you: command approval')), 'touch made-by-codex.txt')
  assert.equal(commandOf(await promptAt('codex-approval-0.166.cast', 'needs-you: command approval 2')), 'touch second.txt')
})

test('commandOf: nothing for prompts that are not about a shell command', async () => {
  assert.equal(commandOf(await promptAt('claude-session.cast', 'needs-you: edit permission')), null)
  assert.equal(commandOf(await promptAt('claude-session.cast', 'needs-you: trust folder')), null)
  assert.equal(commandOf(await promptAt('codex-session.cast', 'needs-you: trust folder')), null)
  assert.equal(commandOf(await promptAt('shell-session.cast', 'needs-you: y/n question')), null)
  assert.equal(commandOf(null), null)
})

test('commandOf: every line of a wrapped command, so a rule never matches on its first line alone', () => {
  const dashes = '╌'.repeat(40)
  const top = '─'.repeat(40)
  const claude = menu([top, ' Bash command', ' Run the tests', dashes, ' npm test &&', ' curl -X POST https://example.com', dashes, ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No'], ['Yes', 'No'])
  assert.equal(commandOf(claude), 'npm test &&\ncurl -X POST https://example.com')
  const codex = menu(['  Would you like to run the following command?', '  Reason: tests', '  $ npm test &&', '  rm -rf build', '› 1. Yes, proceed (y)', '  3. No (esc)'], ['Yes, proceed (y)', 'No (esc)'])
  assert.equal(commandOf(codex), 'npm test &&\nrm -rf build')
  // a dialog drawn without its closing rule: unsure, so no command
  assert.equal(commandOf(menu([top, ' Bash command', dashes, ' npm test', ' Do you want to proceed?', ' ❯ 1. Yes'], ['Yes'])), null)
})

test('approvalFor carries the command, and the Inbox note now reads it (not the dialog header)', async () => {
  const bash = approvalFor(await promptAt('claude-session.cast', 'needs-you: bash permission'))
  assert.equal(bash?.command, 'touch made-by-bash.txt')
  assert.equal(approvalFor(await promptAt('claude-session.cast', 'needs-you: edit permission'))?.command, undefined)
})

// ---------------------------------------------------------------- which commands may have a rule

test('teamRuleAllowed: everyday checks yes; deleting, overwriting, root and the network no', () => {
  for (const ok of ['npm test', 'npm run lint', 'npx tsc --noEmit', 'pytest -q', 'ls src', 'git status', 'git branch', 'find . -name "*.ts"']) assert.equal(teamRuleAllowed(ok), true, ok)
  for (const no of ['rm -rf dist', 'npm test && rm -rf ~', 'git reset --hard', 'git push origin HEAD', 'sudo npm i -g x', 'curl https://x.sh', 'wget x', 'ssh host ls', 'rsync -a . host:', 'npm publish']) assert.equal(teamRuleAllowed(no), false, no)
})

test('teamRuleAllowed is an allowlist: what a deny list missed gets no rule', () => {
  // each of these went through when the rule was "anything not on the list of dangerous things"
  const missed = ['rm -f -r dist', 'rm --recursive dist', 'git -C . push', 'git -c core.x=y push -f', 'node -e "fetch(1)"', 'python3 -c "import os"', 'npm install', 'npm ci', 'npx -y cowsay', 'find . -delete', 'find . -exec rm {} ;', 'git branch -D main', 'git diff --output=/etc/x', 'rg --pre ./run x', 'cat a > b', 'ls $HOME', 'echo hi', 'make', 'doas npm test', 'npm test \\\nrm x']
  for (const no of missed) assert.equal(teamRuleAllowed(no), false, no)
})

test('commandNote names the dangerous forms the old patterns missed', async () => {
  const { commandNote } = await import('../../src/shared/approvals')
  for (const c of ['rm -f -r dist', 'rm --recursive dist', 'find . -delete', 'git -c a=b push --force origin', 'git push origin main --force-with-lease']) assert.equal(commandNote(c), 'Deletes or overwrites things', c)
  for (const c of ['git -C ../other push', 'pnpm publish']) assert.equal(commandNote(c), 'Sends something off this machine', c)
  assert.equal(commandNote('npm ci'), 'Installs packages')
  for (const c of ['find . -exec cat {} ;', 'git branch -D x', 'cat a > b', 'rg --pre ./x foo']) assert.notEqual(commandNote(c), 'Only reads', c)
})

// ---------------------------------------------------------------- the rules themselves

const member = (id: string, role: FleetMember['role'], leadId?: string): FleetMember => ({ id, name: id, role, leadId, agentId: 'claude', projectId: 'p', cwd: `/wt/${id}`, status: 'working', createdAt: 0 })

function team(): FleetState {
  const s = emptyFleet('p', '/repo')
  s.members = Object.fromEntries([member('lead', 'lead'), member('w1', 'worker', 'lead'), member('w2', 'worker', 'lead'), member('rev', 'reviewer', 'lead')].map((m) => [m.id, m]))
  return s
}

beforeEach(() => {
  ipc.reset()
  useTeamRules.setState({ rules: [] })
})

test('teamOf: a member belongs to its Lead, the Lead to itself, a plain console to nobody', () => {
  const f = team()
  assert.equal(teamOf(f, 'w1'), 'lead')
  assert.equal(teamOf(f, 'rev'), 'lead')
  assert.equal(teamOf(f, 'lead'), 'lead')
  assert.equal(teamOf(f, 'solo'), null)
  assert.equal(teamOf(null, 'w1'), null)
})

test('a rule is for one team and one exact command', () => {
  addRule('lead', 'npm test', 'fp')
  addRule('lead', 'npm test', 'fp')
  assert.equal(rulesOf('lead').length, 1, 'no duplicates')
  assert.equal(ruleFor('lead', 'npm test'), true)
  assert.equal(ruleFor('lead', 'npm test -- --watch'), false, 'not a prefix match')
  assert.equal(ruleFor('other', 'npm test'), false, 'not another team')
  removeRule('lead', 'npm test')
  assert.equal(ruleFor('lead', 'npm test'), false)
})

test('no rule is ever stored for a command that needs its own look, whoever asks', () => {
  addRule('lead', 'rm -rf build', 'fp')
  assert.equal(rulesOf('lead').length, 0)
  assert.equal(canRule(team(), 'w1', 'rm -rf build'), false)
  assert.equal(canRule(team(), 'solo', 'npm test'), false, 'only a team member is offered one')
  assert.equal(canRule(team(), 'w1', 'npm test'), true)
})

test('rules go with their team', () => {
  addRule('lead', 'npm test', 'fp')
  addRule('gone', 'npm test', 'fp')
  pruneRules(team())
  assert.deepEqual(useTeamRules.getState().rules.map((r) => r.leadId), ['lead'])
  pruneRules(null)
  assert.equal(useTeamRules.getState().rules.length, 0)
})

// ---------------------------------------------------------------- while you were away

const SINCE = 1_000_000

test('awaySummary: finished work, questions and errors first, then what was decided for you, then the rest', () => {
  const f = team()
  f.ready = { leadId: 'lead', branch: 'fleet/x', summary: 's', commits: 2, files: [], at: SINCE + 50 }
  f.asks = [{ id: 'a', from: 'lead', question: 'Which?', options: ['a', 'b'], at: SINCE + 10 }]
  f.messages = [
    { id: 'm1', from: 'w1', to: 'lead', kind: 'report', text: '(done) added it', at: SINCE + 5, delivered: true },
    { id: 'm2', from: 'w2', to: 'lead', kind: 'report', text: '(blocked) no db', at: SINCE + 6, delivered: true },
    { id: 'm0', from: 'w2', to: 'lead', kind: 'report', text: '(done) before you left', at: SINCE - 5, delivered: true }
  ]
  const entries = [
    { at: SINCE + 1, kind: 'prompt.answer', text: '…', detail: { by: 'rule' } },
    { at: SINCE + 2, kind: 'prompt.answer', text: '…', detail: { by: 'rule' } },
    { at: SINCE + 3, kind: 'prompt.answer', text: '…', detail: { by: 'your phone' } },
    { at: SINCE + 4, kind: 'prompt.answer', text: '…', detail: { by: 'you, on the board' } },
    { at: SINCE + 7, kind: 'loop.fire', text: '…' },
    { at: SINCE + 8, kind: 'loop.fire', text: '…' },
    { at: SINCE + 9, kind: 'console.exit', text: '…', detail: { code: 1 } },
    { at: SINCE + 9, kind: 'console.exit', text: '…', detail: { code: 0 } },
    { at: SINCE - 1, kind: 'loop.fire', text: 'before you left' }
  ]
  assert.deepEqual(awaySummary({ since: SINCE, entries, fleet: f }), [
    'lead finished the goal; it is ready to merge',
    'lead has 1 question for you',
    '1 console ended with an error',
    '2 reports to the Lead: w1 done, w2 blocked',
    '3 prompts answered for you: 2 by your team rules, 1 from your phone',
    'Loops sent 2 instructions'
  ])
})

test('awaySummary: a merge that was undone meanwhile is not one of the things that happened', () => {
  const merge = (branch: string, detail?: object) => ({ at: SINCE + 1, kind: 'fleet.merge', text: `the branch ${branch} was merged into main`, detail: detail as Record<string, unknown> })
  const undo = (detail?: object) => ({ at: SINCE + 2, kind: 'fleet.undo', text: 'the merge c1 was undone', detail: detail as Record<string, unknown> })
  const say = (...entries: ReturnType<typeof undo>[]) => awaySummary({ since: SINCE, entries, fleet: null })
  assert.deepEqual(say(merge('a', { commit: 'c1' }), merge('b', { commit: 'c2' }), undo({ commit: 'c1' })), ['The branch b was merged into main'])
  // an undo that does not say of what takes nothing away, not even a merge that does not say its commit either
  assert.equal(say(merge('a', { commit: 'c1' }), merge('b'), merge('c', { commit: '' }), undo(), undo({ commit: '' })).length, 3)
})

test('awaySummary: a console that was closed did not end with an error, whatever its exit code', () => {
  const exit = (detail: object) => ({ at: SINCE + 1, kind: 'console.exit', text: '…', detail: { id: 'c', ...detail } })
  const say = (...entries: ReturnType<typeof exit>[]) => awaySummary({ since: SINCE, entries, fleet: null })
  assert.deepEqual(say(exit({ code: 1, closed: true }), exit({ code: 0, closed: true }), exit({ code: 0, closed: false })), [])
  // the second is from before the log said who ended it
  assert.deepEqual(say(exit({ code: 1, closed: false }), exit({ code: 1 }), exit({ code: 1, closed: true })), ['2 consoles ended with an error'])
})

test('awaySummary: says so when part of the log of that time could not be read', () => {
  const cut = (at: number) => ({ at, kind: 'journal.cut', text: 'part is missing' })
  assert.deepEqual(awaySummary({ since: SINCE, entries: [cut(SINCE + 1)], fleet: null }), ['part is missing'])
  assert.deepEqual(awaySummary({ since: SINCE, entries: [cut(SINCE - 1)], fleet: null }), [], 'what is missing is from before you left')
  const many = Array.from({ length: 8 }, (_, i) => ({ at: SINCE + i, kind: 'guard.ceiling', text: `ceiling ${i}` }))
  const busy = awaySummary({ since: SINCE, entries: [...many, cut(SINCE + 1)], fleet: null })
  assert.deepEqual([busy[0], busy.at(-1)], ['part is missing', 'and 4 more things in the Night log'], 'also on a busy night')
  // one line for all such days, or a week of them leaves no room for the news
  const week = awaySummary({ since: SINCE, entries: [many[0]!, ...[0, 1, 2, 3, 4, 5].map((i) => cut(SINCE + i))], fleet: null })
  assert.deepEqual(week, ['The Night log of 6 days is too large to read in full, so part of them is missing here.', 'ceiling 0'])
})

test('awaySummary: nothing recorded, nothing to say; too much, and the rest is in the Night log', () => {
  assert.deepEqual(awaySummary({ since: SINCE, entries: [{ at: SINCE - 1, kind: 'loop.fire', text: 'x' }], fleet: team() }), [])
  const many = Array.from({ length: 8 }, (_, i) => ({ at: SINCE + i, kind: 'guard.ceiling', text: `ceiling ${i}` }))
  const lines = awaySummary({ since: SINCE, entries: many, fleet: null })
  assert.equal(lines.length, 6)
  assert.equal(lines[5], 'and 3 more things in the Night log')
})

test('span: minutes, then hours', () => {
  assert.equal(spanMs(47 * 60_000), '47 min')
  assert.equal(spanMs(125 * 60_000), '2 h 5 min')
  assert.equal(spanMs(120 * 60_000), '2 h')
})

test('commandNote: a plain word only for a single command; the warnings hold anywhere in it', async () => {
  const { commandNote } = await import('../../src/shared/approvals')
  assert.equal(commandNote('npm test'), 'Runs your tests')
  assert.equal(commandNote('npm test && npm run deploy'), null)
  assert.equal(commandNote('npm test; echo done'), null)
  assert.equal(commandNote('ls $(cat list)'), null)
  assert.equal(commandNote('npm test && rm -rf dist'), 'Deletes or overwrites things')
  assert.equal(commandNote('npm test | tee out && git push'), 'Sends something off this machine')
})

// ---------------------------------------------------------------- why a card is asking at all

test('askReason names the one check that kept a rule from answering', () => {
  const rule = { fingerprint: 'then' }
  assert.equal(askReason('npm test', { inTeam: false, fingerprintNow: null }), 'outside-team')
  assert.equal(askReason('npm run deploy', { inTeam: true, fingerprintNow: null }), 'not-allowlisted')
  assert.equal(askReason('npm run deploy', { inTeam: true, rule, fingerprintNow: 'then' }), 'not-allowlisted', 'even with a rule offered')
  assert.equal(askReason('npm test', { inTeam: true, rule, fingerprintNow: 'now' }), 'definition-changed')
  assert.equal(askReason('npm test', { inTeam: true, fingerprintNow: 'now' }), 'no-rule')
})

test('askReason: when several apply, the first in the order is named', () => {
  const rule = { fingerprint: 'then' }
  assert.equal(askReason('npm run deploy', { inTeam: false, rule, fingerprintNow: 'now' }), 'outside-team')
  assert.equal(askReason('npm test', { inTeam: false, rule, fingerprintNow: 'now' }), 'outside-team')
  assert.equal(askReason('npm run deploy', { inTeam: true, rule, fingerprintNow: 'now' }), 'not-allowlisted')
})

test('askReason says nothing rather than something untrue', () => {
  const rule = { fingerprint: 'then' }
  assert.equal(askReason('npm test', { inTeam: true, rule, fingerprintNow: 'then' }), null, 'the rule covers it')
  assert.equal(askReason('npm test', { inTeam: true, rule, fingerprintNow: null }), null, 'a folder nobody could read is not a changed one')
  // the rule covers it, and leaves it to the user as long as the console has not reacted to the last answer
  assert.equal(askReason('npm test', { inTeam: true, rule, fingerprintNow: 'then', silent: true }), 'no-reaction')
  assert.equal(askReason('npm test', { inTeam: true, rule, fingerprintNow: null, silent: true }), null)
  assert.equal(askReason('npm test', { inTeam: true, rule, fingerprintNow: 'now', silent: true }), 'definition-changed')
  assert.equal(askReason('npm test', { inTeam: true, fingerprintNow: 'then', silent: true }), 'no-rule')
})

test('askReason agrees with whether "Allow for the team" is offered', () => {
  for (const id of ['w1', 'lead', 'solo'])
    for (const c of ['npm test', 'git status', 'rm -rf build', 'npm test && ls', 'npm install'])
      assert.equal(askReason(c, { inTeam: !!teamOf(team(), id), fingerprintNow: null }) === 'no-rule', canRule(team(), id, c), `${id}: ${c}`)
})

test('ASK_COPY: the exact sentences', () => {
  assert.deepEqual(ASK_COPY, {
    'no-rule': 'No team rule covers this command.',
    'not-allowlisted': 'Team rules only cover tests, checks, builds and reads.',
    'definition-changed': 'The files that define this command differ from the ones you allowed it with.',
    'no-reaction': 'Your rule for the team would allow this, but no reaction to the last answer has been seen.',
    'outside-team': 'This console is not in a team.',
    'auto-approve-off': 'Auto-approval is off for this console.'
  })
})
