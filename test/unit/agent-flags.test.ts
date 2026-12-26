// The flags Fleetboard passes to each agent CLI, checked against the installed CLI's own --help: CLIs
// drop and rename flags (Codex dropped --full-auto, and every Codex team worker failed to start).
// A CLI that is not installed is skipped; FLEETBOARD_CLI_PATH adds directories to look in.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { findExecutable, launch, launchOptions, pathOf } from '../../src/main/platform'
import { AGENTS, tuneArgs } from '../../src/shared/agents'
import { TESTED, versionState } from '../../src/shared/capabilities'

// Found and started the way the app does it. On Windows npm puts an extensionless sh script beside the
// .cmd: looking for the bare name picked that up, could not start it, and read its silence as the help.
const env = { ...process.env, NO_COLOR: '1', CI: '1' }
const lookIn = { ...env, PATH: [process.env.FLEETBOARD_CLI_PATH, pathOf(process.env)].filter(Boolean).join(path.delimiter) }
const which = (bin: string) => findExecutable(bin, lookIn)
/** What the CLI prints for these arguments (stdout and stderr: some print help on stderr). */
function run(bin: string, args: string[]): string {
  const l = launch(bin, args, lookIn)
  const r = spawnSync(l.file, l.args, { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'], env, ...launchOptions(l) })
  assert.ifError(r.error) // a CLI that never ran rejects nothing, so every flag would pass
  return `${r.stdout ?? ''}\n${r.stderr ?? ''}`
}
const helps = new Map<string, string>()
function help(bin: string, sub: string[]): string {
  const key = [bin, ...sub].join(' ')
  if (!helps.has(key)) helps.set(key, run(bin, [...sub, '--help']))
  return helps.get(key)!
}
/** A flag missing from --help may still be taken (hidden): what does the CLI say when given it? */
const rejected = (bin: string, sub: string[], flag: string) => /unknown (option|argument|flag)|unexpected argument|unrecognized|invalid option/i.test(run(bin, [...sub, flag, '--help']))
const ID = '00000000-0000-4000-8000-000000000000'
/** the subcommand words an argument list starts with ("resume", "threads continue"), then its flags */
function split(args: string[]) {
  const sub: string[] = []
  for (const a of args) {
    if (!/^[a-z][a-z-]*$/.test(a)) break
    sub.push(a)
  }
  return { sub, flags: args.slice(sub.length).filter((a) => a.startsWith('-')) }
}

for (const agent of AGENTS) {
  if (agent.id === 'shell') continue
  const bin = which(agent.bin)
  test(`${agent.name}: every flag Fleetboard passes exists`, { skip: !bin && `${agent.bin} is not installed` }, () => {
    const base = agent.args ?? []
    // interactive launches: the agent's own args, then these
    const launches = [agent.yoloArgs, agent.editsArgs, agent.resumeArgs, agent.session?.start?.(ID), agent.session?.resume(ID), agent.session?.fork?.(ID, ID), ...(agent.tune ? [tuneArgs(agent, { model: 'opus' }), ...agent.tune.efforts.map((effort) => tuneArgs(agent, { effort })), ...agent.tune.modes.map((mode) => tuneArgs(agent, { mode }))] : [])].filter((a): a is string[] => !!a?.length).map((a) => [...base, ...a])
    // headless runs stand alone
    if (agent.headless) launches.push(agent.headless('x'))
    for (const args of launches) {
      const { sub, flags } = split(args)
      const text = help(bin!, sub)
      assert.ok(text.trim(), `${[agent.bin, ...sub].join(' ')} --help printed nothing to check against`)
      for (const f of flags) assert.ok(text.includes(f) || !rejected(bin!, sub, f), `${agent.bin}${sub.length ? ' ' + sub.join(' ') : ''} has no ${f} (passed as: ${args.join(' ')})`)
      // a flag's fixed value ("--approval-mode auto_edit") must be one it takes
      for (let i = 0; i < args.length - 1; i++)
        if (args[i].startsWith('-') && /^[a-z][\w-]*$/.test(args[i + 1]) && args[i + 1] !== 'x' && args.indexOf(args[i + 1]) > sub.length - 1)
          assert.ok(text.includes(args[i + 1]), `${agent.bin} ${args[i]}: no value ${args[i + 1]}`)
    }
  })
}

// Prompt detection reads each CLI's screens, and an update can redraw them. A failure here is a reminder,
// not a bug: record the new version (test/tools/record.mjs), see the casts pass, then raise TESTED.
for (const id of Object.keys(TESTED)) {
  const agent = AGENTS.find((a) => a.id === id)!
  const bin = which(agent.bin)
  test(`${agent.name}: the installed version is one the recordings cover`, { skip: !bin && `${agent.bin} is not installed` }, () => {
    const installed = run(bin!, ['--version']).trim()
    const state = versionState(id, installed)
    assert.notEqual(state, 'unknown', `${agent.bin} is installed, but its --version has no version in it: ${JSON.stringify(installed)}`)
    assert.notEqual(state, 'newer', `${agent.bin} is ${installed}, TESTED is ${TESTED[id]}: re-record casts, then bump TESTED`)
  })
}
