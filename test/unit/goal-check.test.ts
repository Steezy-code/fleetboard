// A loop's "stop when this command passes": run by the app in the project, decided by the exit code.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-goal-'))
process.env.SHELL = '/bin/sh'
process.env.FLEETBOARD_HOME = path.join(dir, 'fb') // a check's receipt goes in the journal there
// set before the login environment is read (once, and kept): what a check must not be handed
process.env.GH_TOKEN = 'gh-value-1'
process.env.fb_lower_secret = 'lower-value-2'
process.env.FB_PLAIN = 'plain-value-3'
process.env.HOME = dir
fs.writeFileSync(path.join(dir, '.profile'), 'export FB_PROFILE_TOKEN=profile-value-4\n')
const { checkEnv, runGoalCheck } = await import('../../src/main/goal')
const { observeCheck } = await import('../../src/main/live')
/** these write their commands for sh; on Windows a check runs in cmd.exe */
const posix = { skip: process.platform === 'win32' }

test('exit 0 is met; anything else is not, with the end of the output', posix, async () => {
  fs.writeFileSync(path.join(dir, 'ok.sh'), 'echo "3 passing"\n')
  const ok = await runGoalCheck(dir, 'sh ok.sh')
  assert.deepEqual([ok.code, ok.tail], [0, '3 passing\n'])
  const r = await runGoalCheck(dir, 'printf "\\033[31m1 failing\\033[0m\\n" >&2; exit 3')
  assert.equal(r.code, 3)
  assert.equal(r.tail, '1 failing\n', 'stderr too, colors removed')
})

test('it runs in the project folder', posix, async () => {
  assert.equal((await runGoalCheck(dir, 'pwd')).tail.trim(), fs.realpathSync(dir))
})

test('too slow: stopped, with whatever it started', posix, async () => {
  const marker = path.join(dir, 'child-alive')
  const t0 = Date.now()
  const r = await runGoalCheck(dir, `(sleep 2 && touch ${marker}) & sleep 30`, 500)
  assert.equal(r.code, null)
  assert.equal(r.timedOut, true)
  assert.ok(Date.now() - t0 < 5000)
  await new Promise((res) => setTimeout(res, 2500))
  assert.equal(fs.existsSync(marker), false, 'its background child was stopped too')
})

test('a missing folder or an empty command is an error, not a pass', async () => {
  assert.equal((await runGoalCheck(path.join(dir, 'nope'), 'true')).error?.startsWith('folder not found'), true)
  assert.equal((await runGoalCheck(dir, '  ')).error, 'no command')
})

test('stopped by its caller: ended at once, with whatever it started, and not read as a result', posix, async () => {
  const marker = path.join(dir, 'stopped-child-alive')
  const ac = new AbortController()
  const t0 = Date.now()
  const p = runGoalCheck(dir, `(sleep 2 && touch ${marker}) & sleep 30`, 60_000, ac.signal)
  setTimeout(() => ac.abort(), 300)
  const r = await p
  assert.equal(r.code, null)
  assert.equal(r.error, 'stopped')
  assert.ok(Date.now() - t0 < 5000)
  await new Promise((res) => setTimeout(res, 2500))
  assert.equal(fs.existsSync(marker), false)
  assert.equal((await runGoalCheck(dir, 'true', 1000, ac.signal)).error, 'stopped', 'an already-stopped signal starts nothing')
})

test('checkEnv withholds credentials and keeps the rest', () => {
  const r = checkEnv({ PATH: '/bin', DATABASE_URL: 'x', GH_TOKEN: 'a', ANTHROPIC_API_KEY: 'b', AWS_SECRET_ACCESS_KEY: 'c', NPM_CONFIG__AUTH: 'd', FB_MCP_TOKEN: 'e', SSH_AUTH_SOCK: '/s', MY_PASSWORD: 'f' })
  assert.deepEqual(Object.keys(r.env).sort(), ['DATABASE_URL', 'PATH'])
  assert.deepEqual(r.withheld.sort(), ['ANTHROPIC_API_KEY', 'AWS_SECRET_ACCESS_KEY', 'FB_MCP_TOKEN', 'GH_TOKEN', 'MY_PASSWORD', 'NPM_CONFIG__AUTH', 'SSH_AUTH_SOCK'])
})

test('who a check commits as is not a credential, though GIT_AUTHOR_NAME has _AUTH in it', () => {
  const who = { GIT_AUTHOR_NAME: 'Ada', GIT_AUTHOR_EMAIL: 'ada@example.com', GIT_COMMITTER_NAME: 'Ada' }
  assert.deepEqual(checkEnv({ ...who, NPM_CONFIG__AUTH: 'd', HTTP_AUTH: 'e', HTTP_AUTHORIZATION: 'f' }), { env: who, withheld: ['NPM_CONFIG__AUTH', 'HTTP_AUTH', 'HTTP_AUTHORIZATION'] })
})

test('checkEnv reads names whatever their case, and keeps what Windows needs to run anything', () => {
  const needed = { Path: 'p', SystemRoot: 'r', PATHEXT: '.EXE', ComSpec: 'c', TEMP: 't', USERPROFILE: 'u', APPDATA: 'a', LOCALAPPDATA: 'l' }
  const r = checkEnv({ ...needed, gh_token: 'a', Npm_Config__Auth: 'b', ssh_auth_sock: 's', gpg_agent_info: 'g' })
  assert.deepEqual(r.env, needed)
  assert.deepEqual(r.withheld.sort(), ['Npm_Config__Auth', 'gh_token', 'gpg_agent_info', 'ssh_auth_sock'])
})

// a script file, so neither cmd.exe nor sh has any quoting to do; one line per name, so the end of the output has them all
fs.writeFileSync(path.join(dir, 'print-env.js'), "for (const n of ['GH_TOKEN', 'fb_lower_secret', 'FB_PROFILE_TOKEN', 'FB_PLAIN']) console.log(n, process.env[n])\n")

test('a check cannot read a withheld variable', async () => {
  const r = await runGoalCheck(dir, 'node print-env.js')
  assert.equal(r.code, 0, JSON.stringify(r))
  assert.match(r.tail, /FB_PLAIN plain-value-3/, 'the rest of the environment is there')
  assert.doesNotMatch(r.tail, /gh-value-1|lower-value-2/)
  assert.ok(r.withheld?.includes('GH_TOKEN'))
  assert.ok(r.withheld?.some((n) => n.toLowerCase() === 'fb_lower_secret'))
})

test('nor one the login shell’s profile exports again as the check starts', posix, async () => {
  const r = await runGoalCheck(dir, 'node print-env.js')
  assert.equal(r.code, 0, JSON.stringify(r))
  assert.doesNotMatch(r.tail, /profile-value-4/)
  assert.ok(r.withheld?.includes('FB_PROFILE_TOKEN'))
})

test('a team’s check run says what it ran without', async () => {
  const run = await observeCheck({ projectId: 'p', projectPath: dir }, dir, 'node -e "process.exit(0)"')
  assert.equal(run.code, 0, JSON.stringify(run))
  assert.ok(run.withheld?.includes('GH_TOKEN'))
})
