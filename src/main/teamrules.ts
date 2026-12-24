import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { askReason, type AskReason, type RuleBinding } from '@shared/approvals'
import { readRegularFile } from './paths'

// What a team rule (renderer fleet/teamRules.ts) is bound to besides its command.
//
// A rule matches a command's text, and `npm test` is whatever package.json says it is. Workers edit
// files freely, so without this a worker could rewrite the "test" script and every later `npm test`
// would be answered for the team by the yes the user gave to the old one. The rule therefore carries a
// fingerprint of the files that define such commands, taken where the user said yes; each later answer
// takes it again in the asking console's own folder, and a difference means the user is asked again.
//
// Honest about the residue: `npm test` also runs the tests, which workers write too. That is what
// allowing a team to run its tests means, and the card says which command it is. What this stops is
// the command itself turning into something else under a yes that was given to it.

/** Files at a project's top level that decide what a test, check or build command runs. */
const DEFINES = [
  'package.json',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  'bunfig.toml',
  'deno.json',
  'deno.jsonc',
  'Makefile',
  'makefile',
  'GNUmakefile',
  'justfile',
  'Justfile',
  'Taskfile.yml',
  'Taskfile.yaml',
  'pyproject.toml',
  'setup.cfg',
  'setup.py',
  'tox.ini',
  'noxfile.py',
  'pytest.ini',
  'conftest.py',
  'Cargo.toml',
  '.cargo/config.toml',
  'go.mod',
  'build.gradle',
  'build.gradle.kts',
  'pom.xml',
  'tsconfig.json'
]
/** and the runners' own config files, whatever their extension */
const RUNNER_CONFIG = /^(vitest|vite|jest|playwright|webpack|rollup|babel|karma|mocha|ava|cypress|eslint|tsup|turbo|nx)\.config\.[cm]?[jt]s$|^\.mocharc(\.[a-z]+)?$|^\.babelrc(\.[a-z]+)?$|^\.eslintrc(\.[a-z]+)?$|^vitest\.workspace\.([cm]?[jt]s|json)$|^(turbo|nx|lerna)\.json$/

/** The most that is read of a folder's definition files together, since the app waits while it is: a folder with more matches nothing. */
const MAX_TOTAL = 64 * 1024 * 1024

/**
 * One string for the definition files in `cwd` as they are now: which exist, and what they hold.
 * Null when the folder, or one of those files, cannot be read in full: a rule is never taken to match
 * what nobody looked at.
 */
export function definitionFingerprint(cwd: string): string | null {
  let names: string[]
  try {
    if (!fs.statSync(cwd).isDirectory()) return null
    names = fs.readdirSync(cwd).filter((n) => RUNNER_CONFIG.test(n))
  } catch {
    return null
  }
  const hash = crypto.createHash('sha256')
  let left = MAX_TOTAL
  for (const name of [...new Set([...DEFINES, ...names])].sort()) {
    let body: Buffer
    try {
      body = readRegularFile(path.join(cwd, name), left)
      left -= body.length
    } catch (e: any) {
      if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') continue
      // there but not readable as a file (too big, a FIFO, no permission): what it says is unknown, and
      // it could change without this noticing
      return null
    }
    hash.update(name).update('\0').update(String(body.length)).update('\0').update(body).update('\0')
  }
  return hash.digest('hex')
}

/** Whether a rule given for `fingerprint` still holds in `cwd`. Never for a folder that cannot be read. */
export function ruleHolds(cwd: string, fingerprint: string): boolean {
  const now = definitionFingerprint(cwd)
  return now !== null && now === fingerprint
}

/**
 * The rules the board has now, as it last told us; null until it has. Only for saying why a card is
 * asking: whether a rule answers is decided from what pty:answerByRule is given, never from this.
 */
let known: RuleBinding[] | null = null

export function setTeamRules(rules: RuleBinding[]) {
  known = rules
}

/** Why this command needs the user (approvals.ts askReason), in the folder of the console asking. */
export function whyAsked(command: string, leadId: string | null, cwd: string | null): AskReason | null {
  const rule = known?.find((r) => r.leadId === leadId && r.command === command)
  const reason = askReason(command, { inTeam: !!leadId, rule, fingerprintNow: rule && cwd ? definitionFingerprint(cwd) : null })
  // the board has not said which rules there are, so "no rule" would be a guess
  return reason === 'no-rule' && !known ? null : reason
}
