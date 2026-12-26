import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import type { PtySpawnRequest, PushPreview } from '@shared/types'
import type { FleetAsk, FleetMember, FleetMessage, FleetReady, FleetRole, FleetState, FleetTask, StartLeadRequest } from '@shared/fleet'
import { LINKED_DIRS, emptyFleet, forecast, ignoredEntries, MAX_ENTRIES, namedEntries, overlapNote, planClaims, plannedOwns, teamIdOf, withinLimits } from '@shared/fleet'
import type { Charter } from '@shared/charter'
import { charterMessage, coerceCharter } from '@shared/charter'
import { COMMITS_UNREAD, excludedBy, notRead, patchCommits, patchFiles, riskFlags, RISKS_PARTIAL, SCRIPTS_UNREAD, type Risk } from '@shared/mergeReview'
import { commandLike, estimateOf, numstat, stampTask } from '@shared/live'
import { agentById, TEAM_AGENTS, fleetPromptFor, tuneArgs } from '@shared/agents'
import { agentProfile, removeAgentProfile } from './agent-profile'
import type { MainContext } from './context'
import { dirs, readJson, writeJsonAtomic } from './paths'
import { logError } from './errors'
import { allowedPath, outsideMessage } from './roots'
import { loginEnv } from './env'
import { DRIVEN, endUpload, ghEnv, run, git as runGit, strayFolder, uploadLfs, workTree, type GitOpts } from './run'
import { append as journal, answered } from './journal'
import { homeOf, linkPath, removeTree } from './platform'
import { newSecret, refuse, sameSecret } from './localserver'
import { findTask, guessTask } from './plan'
import { geminiTeamHome, geminiTrusts, removeGeminiTeamHome } from './gemini-home'
import { stopState } from './stop'
import { recordTeam } from './teamrecord'
import { observeCheck, outsideWork, runCheck, startLive, stopCheck, stopLive } from './live'

// Lead/worker teams. Every fleet console is connected to this local MCP server, which gives the lead
// tools to plan, start workers, message them and merge their work, and gives workers a way to report.
// Workers run in their own git worktree branched from the lead's integration branch, so they can't
// step on each other or on the user's checkout. Messages are typed into a console when it goes idle.

const fleetDir = path.join(dirs.root, 'fleet')
export const treesDir = path.join(dirs.root, 'worktrees')
fs.mkdirSync(fleetDir, { recursive: true })
fs.mkdirSync(treesDir, { recursive: true })

let ctx: MainContext
let port = 0
/** this run's secret, from which each team console's own bearer token for the MCP server is made */
const secret = newSecret()
/**
 * A member's token: good for that member only. The server takes who is calling from the URL, so one
 * token for all would let any console that reads its own config call as another (a worker as the Lead).
 */
const memberToken = (id: string) => crypto.createHmac('sha256', secret).update(id).digest('base64url')
/** the most a call may send (a report or a plan is a few KB) */
const MAX_BODY = 4 * 1024 * 1024
const states = new Map<string, FleetState>()
const verifications = new Map<string, AbortController>()
/** console id → project id */
const memberProject = new Map<string, string>()
/** this module's timers, so they can be stopped (see register / stopFleetTicks) */
const ticks: NodeJS.Timeout[] = []
/** lead id → pending fleet_wait resolver */
const waiters = new Map<string, (events: FleetMessage[]) => void>()
/** ask id → pending fleet_ask_user resolver */
const askWaiters = new Map<string, (answer: string) => void>()
/** request id → renderer ack for a new console node */
const acks = new Map<string, (v: { name?: string }) => void>()

const uid = (p: string) => `${p}${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`
const MAX_WORKERS = 4
const TASK_STATUSES: FleetTask['status'][] = ['todo', 'doing', 'review', 'done', 'blocked']
/** CLIs that can be team members: they reach the fleet tools over MCP (see fleetLaunch) */
const WAIT_CAP_MS = 170_000

// ---------------------------------------------------------------- state

/**
 * A project id is a hash from store.projectIdFor, and it is used as a file name and as a folder name
 * under ~/.fleetboard/worktrees. It arrives over IPC, and store.ts checks exactly this before using
 * one as a path (`/^[\w-]+$/`) — fleet.ts did not, so `fleet:startLead` with an id of
 * "../../.config/autostart/x" wrote its state outside ~/.fleetboard and created folders there too.
 */
const assertProjectId = (projectId: string) => {
  if (!/^[\w-]+$/.test(projectId)) throw new Error('Bad project id')
  return projectId
}

const stateFile = (projectId: string) => path.join(fleetDir, `${assertProjectId(projectId)}.json`)
/** exported for the test that pins the check above */
export const stateFileFor = stateFile

/** Enough of a team's shape to load it: anything less is set aside, not trusted to be a team. */
export function validFleetState(v: unknown): v is FleetState {
  const o = v as FleetState | null
  return (
    !!o &&
    typeof o === 'object' &&
    typeof o.projectId === 'string' &&
    !!o.projectId &&
    !!o.members &&
    typeof o.members === 'object' &&
    !Array.isArray(o.members) &&
    Object.values(o.members).every((m) => !!m && typeof m === 'object' && typeof m.id === 'string' && typeof m.role === 'string') &&
    ['tasks', 'messages', 'asks'].every((k) => (o as unknown as Record<string, unknown>)[k] === undefined || Array.isArray((o as unknown as Record<string, unknown>)[k]))
  )
}

function loadAll() {
  for (const f of fs.readdirSync(fleetDir)) {
    if (!f.endsWith('.json')) continue
    const file = path.join(fleetDir, f)
    const s = readJson<unknown>(file, null)
    if (s === null) continue
    if (!validFleetState(s)) {
      // one unreadable team must not stop the others, nor the app (index.ts used to open no window)
      logError('fleet', new Error(`${f} is not a team's state; set aside as ${f}.invalid`))
      try {
        fs.renameSync(file, `${file}.invalid`)
      } catch {
        /* gone meanwhile */
      }
      continue
    }
    s.tasks ??= []
    s.messages ??= []
    s.asks ??= []
    states.set(s.projectId, s)
    for (const m of Object.values(s.members)) memberProject.set(m.id, s.projectId)
  }
}

function state(projectId: string, projectPath = ''): FleetState {
  let s = states.get(projectId)
  if (!s) {
    s = emptyFleet(projectId, projectPath)
    states.set(projectId, s)
  }
  // A running team keeps the folder it started in: merges land there and worktrees are removed from
  // it, so a later call naming another folder (fleet:state takes one from the renderer) must not move
  // it. A team with nobody left on it may follow the project to where it is now.
  if (projectPath && projectPath !== s.projectPath && mayMoveTeam(s)) s.projectPath = projectPath
  return s
}

/** Whether a team's folder may change: only once nobody on it is still working there. */
export const mayMoveTeam = (s: FleetState) => !Object.values(s.members).some((m) => m.status !== 'closed')

const saveTimers = new Map<string, NodeJS.Timeout>()
function changed(s: FleetState) {
  clearTimeout(saveTimers.get(s.projectId))
  saveTimers.set(
    s.projectId,
    setTimeout(() => {
      s.messages = s.messages.slice(-300)
      writeJsonAtomic(stateFile(s.projectId), s)
      ctx.emit('fleet:state', s)
    }, 80)
  )
}

const memberOf = (id: string): { s: FleetState; m: FleetMember } | null => {
  const pid = memberProject.get(id)
  const s = pid ? states.get(pid) : undefined
  const m = s?.members[id]
  return s && m ? { s, m } : null
}

function findMember(s: FleetState, ref: string): FleetMember | undefined {
  const r = ref.trim().replace(/^@/, '').toLowerCase()
  const all = Object.values(s.members).filter((m) => m.status !== 'closed')
  return all.find((m) => m.id === ref) ?? all.find((m) => m.name.toLowerCase() === r) ?? all.find((m) => m.name.toLowerCase().replace(/\s+/g, '') === r.replace(/\s+/g, ''))
}

// ---------------------------------------------------------------- git

/**
 * A merge or a worktree add can take a while, hence the long timeout. The hardened environment comes
 * with it now: this module parses --numstat and --stat output, which LC_ALL=C exists to keep stable,
 * and it used to set GIT_TERMINAL_PROMPT alone.
 */
async function git(cwd: string, args: string[], input?: string, opts?: GitOpts): Promise<{ ok: boolean; code: number; out: string; err: string }> {
  // the team's commits, merges, worktree adds and removals are the app's, made on files agents wrote:
  // no repository hook runs on them, the user's own checkout included (run.ts git)
  const r = await runGit(cwd, args, { timeout: 120_000, maxBuffer: 8 * 1024 * 1024, input, ...opts })
  // with -z it is names, and one can begin with a space
  return { ok: r.code === 0, code: r.code, out: args.includes('-z') ? r.stdout : r.stdout.trim(), err: r.stderr.trim() }
}

export const slugify = (t: string) =>
  t
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !['a', 'an', 'the', 'to', 'and', 'of', 'for', 'with', 'please', 'add', 'make'].includes(w))
    .slice(0, 4)
    .join('-') || 'task'

/** Give a worktree the repo's installed dependencies without copying them. */
function linkHeavyDirs(projectPath: string, wt: string) {
  for (const d of LINKED_DIRS) {
    const src = path.join(projectPath, d)
    const dst = path.join(wt, d)
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      try {
        linkPath(src, dst)
      } catch {
        /* best effort */
      }
    }
  }
}
/** Take those links out again, before a worktree is removed. False when one is still there. */
export function unlinkHeavyDirs(wt: string): boolean {
  for (const d of LINKED_DIRS) {
    const p = path.join(wt, d)
    try {
      // not rmSync: in Electron it takes a junction for a folder and refuses
      if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(p)
    } catch {
      return false
    }
  }
  return true
}
/** Stage everything a member changed, dependency folders aside. */
const addAll = async (cwd: string) => git(cwd, ['add', '-A', '--', '.', ...(await outsideWork(cwd))])

export async function createWorktree(repoCwd: string, projectPath: string, projectId: string, dirName: string, branch: string) {
  const dir = path.join(treesDir, assertProjectId(projectId), dirName)
  fs.mkdirSync(path.dirname(dir), { recursive: true })
  // the files in a second step, which git otherwise takes in a process of its own: that one reads the config as it is for
  // the new folder and branch (includeIf), and a hook named only there was not among those switched off for this call.
  // Where they go is said to git, as in every call (run.ts workTree): an agent that watches can write a config in between.
  // ponytail: an app that ends between the two leaves a folder without its files, and the branch. sweepSolo keeps it, as
  // to git every file in it is deleted, and that could be work. The user can remove it with `git worktree remove --force`
  const r = await git(repoCwd, ['worktree', 'add', '--no-checkout', '-b', branch, dir, 'HEAD'])
  if (!r.ok) throw new Error(`git worktree add failed: ${r.err}`)
  const files = await git(dir, ['reset', '--hard'])
  if (!files.ok) {
    // as git does when it cannot write them
    const rm = await git(repoCwd, ['worktree', 'remove', '--force', dir])
    throw new Error(`git worktree add failed: ${files.err}${rm.ok ? '' : `. Its folder could not be removed (${rm.err.slice(0, 160)}), so it is left at ${dir}.`}`)
  }
  linkHeavyDirs(projectPath, dir)
  return dir
}

/** Tell the user about something that put a member's work at risk: the lead is a model, so a note
 *  in its chat is not a report to anyone who can act on it. */
function trouble(s: FleetState, message: string, tone: 'warn' | 'info' = 'warn') {
  if (tone === 'warn') logError('fleet', message)
  ctx.emit('fleet:trouble', { projectId: s.projectId, message, tone })
}

/** Is every commit on `branch` already on `into`? (`git branch -d` asks about HEAD, not the lead.) */
export async function containedIn(projectPath: string, branch?: string, into?: string) {
  if (!branch) return true // nothing of its own to lose
  if (!into) return false
  return (await git(projectPath, ['merge-base', '--is-ancestor', branch, into])).ok
}

/** What keepUncommitted did: there was nothing to keep, it made a rescue commit, or it could not. */
export type Kept = 'clean' | 'rescued' | 'failed'

/**
 * Commit whatever a member never committed, so its worktree can be removed without losing work.
 * 'failed' when there is uncommitted work it could not save — then the worktree stays.
 */
async function keepUncommitted(s: FleetState, m: FleetMember): Promise<Kept> {
  const add = await addAll(m.cwd)
  if (!add.ok) {
    trouble(s, `${m.name}'s changes could not be staged (${add.err.slice(0, 160)}), so its folder is kept at ${m.cwd}.`)
    return 'failed'
  }
  if ((await git(m.cwd, ['diff', '--cached', '--quiet'])).ok) return 'clean' // nothing of its own uncommitted
  if (!m.branch) {
    trouble(s, `${m.name} has uncommitted changes and no branch of its own, so its folder is kept at ${m.cwd}.`)
    return 'failed'
  }
  const r = await git(m.cwd, [
    'commit',
    '-m',
    `Unreported work from ${m.name} (Fleetboard)\n\nCommitted so removing its worktree could not throw it away.\nTask: ${m.task?.slice(0, 500) ?? ''}`
  ])
  if (!r.ok) {
    trouble(s, `${m.name} has uncommitted work that could not be committed (${r.err.slice(0, 160)}), so its folder is kept at ${m.cwd}.`)
    return 'failed'
  }
  trouble(s, `${m.name} had work it never reported; it is kept as a commit on ${m.branch}.`, 'info')
  return 'rescued'
}

/**
 * Whether a member's branch may still be deleted once its worktree is gone.
 *
 * `asked` was decided by the caller, and dismissTeam decides it with containedIn *before* any of this
 * runs — so it can only speak for the commits that existed then. keepUncommitted may put a new commit
 * on the branch a moment later, one the lead's branch cannot possibly contain, right after telling the
 * user the work "is kept as a commit on <branch>". Deleting the branch there made that commit
 * unreachable and the message a lie, so a rescue commit always keeps the branch.
 */
export const branchToDelete = (asked: 'merged' | 'force' | 'keep', kept: Kept): 'merged' | 'force' | 'keep' =>
  kept === 'rescued' ? 'keep' : asked

/**
 * Whether a member's worktree is its own to remove.
 *
 * It must sit inside the worktrees folder — with the separator, so a sibling like `worktrees-old`
 * cannot pass as being inside it — and no other live member may be working in the same folder. A
 * reviewer is given its lead's cwd, so without the second test, dismissing a reviewer removed the
 * lead's worktree.
 */
export function ownWorktree(
  m: { id: string; cwd: string },
  members: { id: string; cwd: string; status: string }[],
  trees: string
): boolean {
  if (!m.cwd.startsWith(trees + path.sep)) return false
  return !members.some((x) => x.id !== m.id && x.status !== 'closed' && x.cwd === m.cwd)
}

/**
 * Remove a member's worktree once nothing of its own would go with it.
 *
 * Two ways this used to lose work. A reviewer runs in its *lead's* worktree (fleet_spawn_reviewer
 * hands it the lead's cwd and no branch), so dismissing a reviewer removed the lead's worktree and
 * everything the lead had not committed. And `worktree remove --force` is precisely what makes git
 * discard uncommitted changes, while a worker's work is only ever committed by fleet_report — so a
 * worker dismissed before it reported lost every edit it had made.
 */
async function removeWorktree(s: FleetState, m: FleetMember, deleteBranch: 'merged' | 'force' | 'keep') {
  const projectPath = s.projectPath
  if (!ownWorktree(m, Object.values(s.members), treesDir)) return
  const kept = await keepUncommitted(s, m)
  if (kept === 'failed') return
  unlinkHeavyDirs(m.cwd)
  const rm = await git(projectPath, ['worktree', 'remove', '--force', m.cwd])
  if (!rm.ok) return trouble(s, `${m.name}'s folder could not be removed (${rm.err.slice(0, 160)}); it is kept at ${m.cwd}.`)
  const how = branchToDelete(deleteBranch, kept)
  // -d refuses a branch with commits the checkout lacks (a Lead's after its Ready card): it is kept then
  const deleted = !!m.branch && how !== 'keep' && (await git(projectPath, ['branch', how === 'force' ? '-D' : '-d', m.branch])).ok
  journal({
    kind: 'fleet.remove',
    text: `${m.name}'s worktree removed${m.branch ? (deleted ? `, branch ${m.branch} deleted` : `, branch ${m.branch} kept`) : ''}${kept === 'rescued' ? ' (its unreported work was committed first)' : ''}`,
    project: projectPath,
    detail: { member: m.name, branch: m.branch, branchDeleted: deleted, rescued: kept === 'rescued' }
  })
}

// ---------------------------------------------------------------- prompts

export function leadPrompt(m: FleetMember) {
  return fleetPromptFor(m.agentId, [
    `You are ${m.name}, the Lead of a Fleetboard team. The user gives you goals; you get them done through workers.`,
    'You have fleet tools (mcp__fleet__*). Rules:',
    '1. Never edit files yourself. Read the repo to understand it, then delegate.',
    '2. Break the goal into a short plan with fleet_plan (one line per task, in estimates the minutes you expect each to take, and in owns the files or folders each will own). Keep it small: 1-4 tasks.',
    `3. Start one worker per task with fleet_spawn_worker, passing the plan task's id as task_ref. Give each worker files/folders it owns that no other worker touches, and a done_when check (a command that proves it works). At most ${MAX_WORKERS} workers at once.`,
    '4. After starting workers, call fleet_wait to receive their reports (it returns when something happens). Do not poll or sleep.',
    '5. When a worker reports done, read its summary and fleet_merge it into your integration branch. If it is blocked, help it with fleet_send.',
    '6. Once everything is merged, start one reviewer with fleet_spawn_reviewer to check the combined work against the goal and run the checks. Send any findings to the worker that owns the code (fleet_send), wait, merge again.',
    '7. Ask the user only for real decisions, with fleet_ask_user and 2-4 short options, each with a one-line trade-off in notes and the one you recommend. Make reasonable choices yourself otherwise.',
    '8. Your goal as given, and any assumptions, "Do not touch" or "Done when" that come with it, are what the user confirmed: not yours to reinterpret or widen. If the job looks wrong, ask with fleet_ask_user rather than deciding.',
    '9. When the goal is met and verified, call fleet_finish with a short summary (one change per line) and what you verified. The user then merges your branch with one click.',
    'Keep your own messages short: one-line progress updates.',
    // agents post as the user: without the mark, Fleetboard would route the comment back as the user's own
    'If you or a worker comment on a pull request, start the comment with 🤖.',
    `Your working directory is a git worktree on branch ${m.branch ?? '(none)'} made from the user's current commit; workers branch from it.`
  ].join('\n'))
}

function workerPrompt(m: FleetMember, lead?: FleetMember) {
  if (m.role === 'reviewer')
    return [
      `You are ${m.name}, a reviewer on a Fleetboard team led by ${lead?.name ?? 'the lead'}.`,
      'Review only: do not edit any files. Check the work against the goal, run the project checks (tests, typecheck), and look for real bugs, missing edge cases and broken conventions.',
      'Then call fleet_report with status "approve" or "changes" and a short list of concrete issues (file:line, what is wrong, what to do).'
    ].join('\n')
  return [
    `You are ${m.name}, a worker on a Fleetboard team led by ${lead?.name ?? 'the lead'}.`,
    'Do only the task you are given and edit only the files you own. If you need something outside them, ask the lead with fleet_send.',
    'Work in your current directory (your own git worktree). Do not commit or push; Fleetboard commits your work when you report.',
    'When your done_when check passes, call fleet_report with status "done" and a 3-6 line summary (what changed, files, how you verified). If you are stuck, call fleet_report with status "blocked" and what you need.',
    'End the summary with a "Decisions:" line and under it one line per real choice you made that the task did not settle for you ("- kept X over Y: why"). Leave it out when you made none; do not list routine steps.'
  ].join('\n')
}

/** `wontTouch` is what the user ruled out when they confirmed the charter; a worker cannot read the lead's brief to learn it. */
export function briefFor(m: FleetMember, lead?: FleetMember, wontTouch: string[] = []) {
  const parts = [`Task from ${lead?.name ?? 'the lead'}: ${m.task}`]
  if (m.owns?.length) parts.push(`You own: ${m.owns.join(', ')}.`)
  if (wontTouch.length) parts.push(`Do not touch: ${wontTouch.join(', ')}.`)
  if (m.doneWhen) parts.push(`Done when: ${m.doneWhen}.`)
  parts.push(fleetPromptFor(m.agentId, m.role === 'reviewer' ? 'When finished, call fleet_report with your verdict.' : 'When done, call fleet_report.'))
  // CLIs without a system-prompt flag get the role rules inline
  if (m.agentId !== 'claude') parts.unshift(fleetPromptFor(m.agentId, workerPrompt(m, lead)).replace(/\n/g, ' '))
  return parts.join(' ')
}

// ---------------------------------------------------------------- launch args (used by pty.spawn)

const mcpFile = (id: string) => path.join(dirs.hooks, `mcp-${id}.json`)

/** Extra CLI args/env for a console that belongs to a team. */
export function fleetLaunch(req: PtySpawnRequest, loginEnvFor: Record<string, string | undefined> = process.env): { args: string[]; env: Record<string, string> } | null {
  const found = memberOf(req.id)
  if (!found || !port) return null
  const { m, s } = found
  const url = `http://127.0.0.1:${port}/mcp/${m.id}`
  const env: Record<string, string> = { MCP_TOOL_TIMEOUT: '600000' }
  if (m.agentId === 'claude') {
    // The token stays out of the file: Claude Code expands ${VAR} in an MCP config's headers, so the
    // file names the variable and the token is in this console's environment, as Codex's is. A file at
    // a predictable path with the Lead's token in it was readable by every member running as the same
    // user, which made the role checks only as strong as a `cat`. (A process of the same user can
    // still read another's environment through /proc: this narrows the reach, it is not isolation.)
    writeJsonAtomic(mcpFile(m.id), { mcpServers: { fleet: { type: 'http', url, headers: { Authorization: 'Bearer ${FB_MCP_TOKEN}' } } } }, 0o600)
    env.FB_MCP_TOKEN = memberToken(m.id)
    const lead = m.leadId ? s.members[m.leadId] : undefined
    const args = ['--mcp-config', mcpFile(m.id), '--append-system-prompt', m.role === 'lead' ? leadPrompt(m) : workerPrompt(m, lead)]
    // model and effort only: what a role may do is decided here, not in Settings
    const tune = ctx.settings().teamTune?.[m.role]
    args.push(...tuneArgs(agentById('claude')!, { model: tune?.model, effort: tune?.effort }))
    if (m.role === 'worker') args.push('--permission-mode', 'acceptEdits')
    if (m.role === 'reviewer') args.push('--disallowedTools', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit')
    // the fleet tools themselves never need a permission prompt
    args.push('--allowedTools', 'mcp__fleet')
    return { args, env }
  }
  if (m.agentId === 'codex') {
    // the token comes from the environment: command lines are visible to every process on the machine
    const args = ['-c', `mcp_servers.fleet.url="${url}"`, '-c', 'mcp_servers.fleet.bearer_token_env_var="FB_MCP_TOKEN"']
    // the fleet tools never ask the user (Claude Code: --allowedTools mcp__fleet); without this Codex asks
    // "Allow the fleet MCP server to run tool …?" before every report, message and wait
    args.push('-c', 'mcp_servers.fleet.default_tools_approval_mode="approve"')
    env.FB_MCP_TOKEN = memberToken(m.id)
    // edits in its worktree without asking, commands sandboxed (what --full-auto was before Codex dropped it)
    if (m.role === 'worker') args.push(...(agentById('codex')?.editsArgs ?? []))
    return { args, env }
  }
  if (m.agentId === 'gemini') {
    // Gemini takes MCP servers only from settings: a home of its own with the fleet server added
    env.GEMINI_CLI_HOME = geminiTeamHome(m.id, { url, token: memberToken(m.id) }, loginEnvFor)
    // its settings name the variable, as Claude's config does: the token is only in the environment
    env.FB_MCP_TOKEN = memberToken(m.id)
    const args: string[] = []
    if (m.role === 'worker') args.push(...(agentById('gemini')?.editsArgs ?? []))
    // its worktree is a new folder: trusted for this session when the user trusts the project itself
    if (m.cwd.startsWith(treesDir) && geminiTrusts(s.projectPath, loginEnvFor)) args.push('--skip-trust')
    return { args, env }
  }
  if (m.agentId === 'antigravity' || m.agentId === 'freebuff') {
    Object.assign(env, agentProfile(m.agentId, m.id, loginEnvFor, { reviewOnly: m.role === 'reviewer', server: { url, token: memberToken(m.id) } }))
    return { args: m.role === 'worker' ? [...(agentById(m.agentId)?.editsArgs ?? [])] : [], env }
  }
  return { args: [], env }
}

/** Whether a console belongs to a team (its launch arguments come from fleetLaunch). */
export const isTeamConsole = (id: string) => !!memberOf(id)

/** The team a console is on, by its Lead's id; null for a console that is on no team. */
export function teamOfConsole(id: string): string | null {
  const found = memberOf(id)
  return found ? teamIdOf(found.m) : null
}

// ---------------------------------------------------------------- messaging

function post(s: FleetState, msg: Omit<FleetMessage, 'id' | 'at' | 'delivered'>) {
  const full: FleetMessage = { ...msg, id: uid('msg'), at: Date.now(), delivered: false }
  s.messages.push(full)
  ctx.emit('fleet:traffic', { from: msg.from, to: msg.to, kind: msg.kind })
  const w = waiters.get(msg.to)
  if (w) {
    waiters.delete(msg.to)
    full.delivered = true
    w([full])
  }
  changed(s)
  return full
}

/** Who a PR's review comments or CI failure are from: never the user, whose goal a Lead does not question. */
const GITHUB = 'github'
const labelOf = (s: FleetState, id: string) => (id === 'user' ? 'the user' : id === GITHUB ? 'GitHub (passed on by Fleetboard, not the user)' : (s.members[id]?.name ?? id))

function render(s: FleetState, msg: FleetMessage) {
  switch (msg.kind) {
    case 'goal': {
      const lead = s.members[msg.to]
      // (a worker the user writes to is no Lead)
      return lead?.role === 'lead' && lead.agentId !== 'claude' ? leadPrompt(lead).replace(/\\n/g, ' ') + ' ' + msg.text : msg.text
    }
    case 'report':
      return `[Fleet] ${labelOf(s, msg.from)} reported: ${msg.text}`
    case 'answer':
      return `[Fleet] ${msg.text}`
    case 'message':
      return `[Fleet] Message from ${labelOf(s, msg.from)}: ${msg.text}`
    default:
      return msg.text
  }
}

// ---------------------------------------------------------------- folder trust

/**
 * Claude Code's global config, where it records trusted folders: ~/.claude.json, or .claude.json in
 * CLAUDE_CONFIG_DIR when the user's environment sets one (team consoles start with that environment).
 */
let claudeConfigFile = ''
async function findClaudeConfig() {
  const env = await loginEnv()
  claudeConfigFile = env.CLAUDE_CONFIG_DIR ? path.join(env.CLAUDE_CONFIG_DIR, '.claude.json') : path.join(homeOf(env), '.claude.json')
}

/** Is this folder (or a parent) trusted in the user's Claude Code config? Read-only. */
let trustCache: { at: number; dirs: string[] } = { at: 0, dirs: [] }
function claudeTrusts(dir: string) {
  if (!claudeConfigFile) return false
  if (Date.now() - trustCache.at > 30_000) {
    const cfg = readJson<any>(claudeConfigFile, {})
    trustCache = {
      at: Date.now(),
      dirs: Object.entries(cfg?.projects ?? {})
        .filter(([, v]: [string, any]) => v?.hasTrustDialogAccepted)
        .map(([k]) => k.replace(/\/+$/, ''))
    }
  }
  const d = path.resolve(dir)
  return trustCache.dirs.some((t) => d === t || d.startsWith(t + path.sep))
}

/**
 * Team worktrees are copies of the user's repo, so they inherit its trust: when Claude asks
 * "Do you trust this folder?" for one and the user already trusts the source repo, answer yes.
 * Otherwise the prompt stays in the user's Inbox.
 */
function trustTick() {
  for (const s of states.values()) {
    if (!claudeTrusts(s.projectPath)) continue
    for (const m of Object.values(s.members)) {
      if (m.status === 'closed' || m.agentId !== 'claude' || !m.cwd.startsWith(treesDir)) continue
      if (ctx.ptys.status(m.id) !== 'needs-you' || trustAnswered.has(m.id)) continue
      const trust = ctx.ptys.screen(m.id)?.prompt?.options?.find((o) => /^yes, i trust this folder$/i.test(o.label))
      if (!trust) continue
      trustAnswered.add(m.id)
      void ctx.ptys.answer(m.id, { option: trust.label }).then((r) => {
        if (r.ok) answered(`Fleetboard, trusting the folder for ${m.name}`, m.id, trust.label)
        if (!r.ok) trustAnswered.delete(m.id)
      })
    }
  }
}
const trustAnswered = new Set<string>()

/** Type queued messages into consoles that are idle. */
function deliverTick() {
  for (const s of states.values()) {
    for (const msg of s.messages) {
      if (msg.delivered || msg.to === 'user') continue
      if (waiters.has(msg.to)) continue
      if (!ctx.ptys.readyForInput(msg.to)) continue
      msg.delivered = true
      const text = render(s, msg).replace(/\s*\n\s*/g, ' ').trim()
      ctx.ptys.typeAndSubmit(msg.to, text)
      changed(s)
      break // one message per tick per project, so the CLI sees them one at a time
    }
  }
}

// ---------------------------------------------------------------- consoles

/**
 * Ask the board to add a node for a new team console, then start its process. Closed (by the user, on its
 * tile) or dismissed before it had one, or the app quit: someone asked for that, so there is nothing to
 * report, and nobody to brief.
 */
async function startConsole(s: FleetState, m: FleetMember): Promise<'started' | 'closed' | 'dismissed'> {
  // asked for just before a panic stop froze its Lead: the stop did not see it, so it must not start now
  if (m.leadId && stopState(s.projectId).paused.includes(m.leadId)) throw new Error('the board was paused before it had started. Its Lead can start it again after Resume.')
  // before the board can mount the node and start it: this is a first start, not a restart
  startedThisRun.add(m.id)
  const reqId = uid('req')
  const named = await new Promise<{ name?: string }>((resolve) => {
    acks.set(reqId, resolve)
    ctx.emit('fleet:addConsole', { reqId, member: m })
    setTimeout(() => acks.has(reqId) && (acks.delete(reqId), resolve({})), 4000)
  })
  if (named.name && named.name !== m.name) {
    m.name = named.name
    changed(s)
  }
  const closed = () => m.status === 'closed'
  if (closed()) return 'dismissed'
  if (await ctx.ptys.spawn({ id: m.id, agentId: m.agentId, cwd: m.cwd, cols: 100, rows: 30 })) return 'started'
  // not at a quit: it is still in its team at the next launch
  if (closed() || ctx.ptys.disposing) return 'dismissed'
  // its tile was closed: it never ran, so no exit follows to say it is gone, and it would keep its place
  await dismissUnstarted(s, m)
  return 'closed'
}

/**
 * Dismiss a member that never ran. Its branch goes too when it holds nothing but what it was made from: left
 * behind, it would stop the next start under that name. `branch -d` cannot tell, since it asks about the user's
 * checkout, which a Lead that has merged is ahead of.
 */
async function dismissUnstarted(s: FleetState, m: FleetMember) {
  const from = m.leadId ? s.members[m.leadId]?.branch : m.base
  await dismiss(s, m, (await containedIn(s.projectPath, m.branch, from)) ? 'force' : 'keep')
}

/** A free name for a member: the one the Lead asked for, reduced to plain characters since a model wrote it, else the next usual one. */
export function pickName(s: FleetState, asked?: unknown) {
  const wanted = (typeof asked === 'string' ? asked : '').replace(/\s+/g, ' ').replace(/[^A-Za-z0-9 _-]/g, '').replace(/ +/g, ' ').trim().slice(0, 40).trim()
  const used = new Set(Object.values(s.members).filter((m) => m.status !== 'closed').map((m) => m.name.toLowerCase()))
  if (wanted && !used.has(wanted.toLowerCase())) return wanted
  for (let round = 1; round < 9; round++)
    for (const n of ctx.settings().names) {
      const name = round === 1 ? n : `${n} ${round}`
      if (!used.has(name.toLowerCase())) return name
    }
  return `Worker ${used.size + 1}`
}

/** What the Lead is first told: the agreed charter, with the goal after it where that is more than the request (see charterMessage), otherwise the goal as given. */
export const goalMessageFor = (charter: Charter | undefined, goal: string) => (charter ? charterMessage(charter, goal) : goal)

/**
 * A charter off the wire, through coercion again. It arrives from the renderer like every other
 * `fleet:startLead` argument and is trusted no further than `projectId` is (see assertProjectId): an
 * `understood` that is not a string would otherwise throw where the goal is composed, after the
 * worktree and the console already exist, and a `wontTouch` that is a string has a length and would
 * throw inside the merge gate it is supposed to be guarding. The charter's own `request` is kept —
 * it is what tells charterMessage whether `goal` says anything the brief does not.
 */
export const trustedCharter = (charter: Charter | undefined, goal: string): Charter | undefined => {
  if (!charter) return undefined
  const request = typeof charter.request === 'string' && charter.request.trim() ? charter.request : goal
  return coerceCharter(charter, request)
}

/** What a Lead is told when its console comes back. A restored conversation still has its goal, so it is not repeated. */
export function leadRestartNote(o: { how: string; team: string; task: string; charter: Charter | undefined; resume: boolean }) {
  const goal = o.resume ? '' : ` Your goal: ${goalMessageFor(o.charter, o.task)}`
  return `[Fleet] ${o.how}${goal} Team: ${o.team}. Merge any finished work that is not merged yet, call fleet_wait for reports, then carry on.`
}

export async function startLead(opts: StartLeadRequest): Promise<FleetMember> {
  if (!port) throw new Error('Teams are unavailable: Fleetboard could not start its local team server. The log says why.')
  const agentId = opts.agentId ?? ctx.settings().teamAgent ?? 'claude'
  if (!TEAM_AGENTS.includes(agentId)) throw new Error('This CLI cannot join a team: ' + agentId)
  const s = state(opts.projectId, opts.projectPath)
  // A project has one team: the charter, tasks and Ready card below are the new one's. A team left
  // running would go on merging under the new charter's exclusions, and a finished one would lose its
  // Merge and Discard, so it is closed here, its branch kept.
  for (const old of Object.values(s.members).filter((m) => m.role === 'lead' && m.status !== 'closed')) {
    await dismissTeam(s, old, 'keep')
    if (old.branch) trouble(s, `${old.name}'s team was closed to start the new one. Its work is kept on the branch ${old.branch}.`, 'info')
  }
  const id = uid('con')
  const charter = trustedCharter(opts.charter, opts.goal)
  const title = (opts.title ?? opts.goal).trim()
  const slug = `${slugify(title)}-${id.slice(-4)}`
  let cwd = opts.projectPath
  let branch: string | undefined
  let base: string | undefined
  const isRepo = (await git(opts.projectPath, ['rev-parse', '--verify', 'HEAD'])).ok
  if (isRepo) {
    branch = `fleet/${slug}`
    cwd = await createWorktree(opts.projectPath, opts.projectPath, opts.projectId, `${slug}-lead`, branch)
    base = (await git(cwd, ['rev-parse', 'HEAD'])).out
  }
  const m: FleetMember = {
    id,
    role: 'lead',
    name: 'Lead',
    agentId,
    projectId: opts.projectId,
    task: title,
    cwd,
    branch,
    ...(base ? { base } : {}),
    status: 'working',
    createdAt: Date.now()
  }
  s.members[id] = m
  memberProject.set(id, s.projectId)
  s.ready = null
  s.tasks = []
  s.charter = charter
  if (isRepo) s.repoPrefix = (await git(opts.projectPath, ['rev-parse', '--show-prefix'])).out || undefined
  // a new charter's check starts its own history: the last team's runs measured a different job
  stopCheck(s.projectId)
  delete s.check
  changed(s)
  try {
    if ((await startConsole(s, m)) !== 'started') return m
  } catch (e) {
    // no Lead without a console: its worktree goes, and the user is told why (the renderer shows the error)
    await dismissUnstarted(s, m)
    changed(s)
    throw e
  }
  post(s, { from: 'user', to: id, kind: 'goal', text: goalMessageFor(charter, opts.goal) })
  // the baseline, so later runs can say "down from 11"
  void runCheck(s, 'start')
  return m
}

// ---------------------------------------------------------------- tools

/**
 * The commit a branch points at now. Both gates resolve the branch once and then check and merge
 * that commit: a worker is a real CLI that stays alive for follow-ups and knows a merge comes after
 * its report, so a branch name read twice can be two commits — and the second one is the one that
 * lands, unchecked. Nothing downstream takes a branch name again.
 */
async function commitOf(cwd: string, branch: string): Promise<string | null> {
  // refs/heads/ in full, or a tag of the same name would be what is checked and merged
  const r = await git(cwd, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`])
  const sha = r.out.trim()
  return r.ok && /^[0-9a-f]{7,64}$/.test(sha) ? sha : null
}

/**
 * The files as merging `commit` into `into` makes them, as a tree: git merges the two without touching a file, by the same
 * rules and settings as it does for real, and writes a conflict as it would then. '' with a git before 2.38, which cannot.
 *
 * `conflicts` are the files that it cannot merge, if there are any. Only with `drivers` is that what the merge itself would
 * say (foretold): where changes are only looked at no merge driver runs, and a file that has one counts as a conflict
 * (run.ts DRIVER). `driven` are those files, also of the commits that git merges with each other first.
 */
export async function mergedTree(cwd: string, into: string, commit: string, drivers = false): Promise<{ tree: string; driven: string[]; conflicts?: string[]; error?: string }> {
  // git names the files from the folder that it is started in
  const r = await git(workTree(cwd), ['merge-tree', '--write-tree', '--name-only', '-z', '--no-messages', into, commit], undefined, { drivers })
  const tree = /^[0-9a-f]{40,64}(?=\0)/.exec(r.out)?.[0] ?? ''
  const driven = [...new Set([...r.err.matchAll(DRIVEN)].map((m) => m[1]!))]
  // 1 is a conflict, but also a commit that is not there. 129 is how git says that it does not know an option
  if (r.code !== 129 && !(tree && r.code < 2)) return { tree, driven, error: r.err.replace(DRIVEN, '') || 'git gave no reason' }
  return { tree, driven, ...(tree && !r.ok ? { conflicts: r.out.split('\0').slice(1).filter(Boolean) } : {}) }
}

/**
 * What merging `commit` into the checkout at `cwd` will make, with the merge drivers that the merge itself runs. Asked right
 * before it, and a merge that would end in a conflict is not started. `git merge --abort` puts each file in a conflict back
 * as the last commit has it. Git does not write every one of those: a file that the other side has deleted, or given another
 * name, it leaves as it is, and says nothing of an edit in there that is not committed. That was lost.
 *
 * A driver gets copies of the three versions, but some work in the file itself: one for a lock file has the package manager
 * mend it there. So where the user has work in a file that a driver would get (`driven`), none is run, and `here` says so.
 * And what the drivers have made of these files is put back, or their own changes would be in the way of the merge.
 *
 * ponytail: what a driver writes into other files stays there, as with git's own merge. What someone else writes into one of
 * these while the driver runs does not stay: nobody can tell the two apart. And with two common commits a file that the user
 * has renamed since can go to a driver by its new name as well, which `driven` does not have. An edit in there can be lost.
 */
export async function foretold(cwd: string, commit: string, { tree, driven }: Touches): Promise<{ tree: string; conflicts?: string[]; error?: string; here?: string }> {
  const top = workTree(cwd)
  if (driven.length) {
    const r = await git(top, ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all'])
    if (!r.ok) return { tree, error: r.err }
    const work = r.out.split('\0').filter((e) => driven.includes(e.slice(3)))
    if (work.length) return { tree, here: workIn(work.map((e) => e.slice(3)), work.some((e) => /^[^ ?]/.test(e))) }
  }
  /** null: nothing is there. undefined: a folder or a link, which no driver gets */
  const read = (at: string) => {
    const is = fs.lstatSync(at, { throwIfNoEntry: false })
    return is ? (is.isFile() ? { text: fs.readFileSync(at), mode: is.mode } : undefined) : null
  }
  let at = ''
  try {
    const were = driven.map((f) => [(at = path.join(top, f)), read(at)] as const)
    const ends = await mergedTree(cwd, 'HEAD', commit, true)
    for (const [file, was] of were) {
      const now = read((at = file))
      if (was === undefined || now === undefined || (was && now ? was.mode === now.mode && was.text.equals(now.text) : was === now)) continue
      if (!was) fs.rmSync(at)
      else {
        fs.writeFileSync(at, was.text)
        fs.chmodSync(at, was.mode)
      }
    }
    return ends
  } catch (e) {
    return { tree, error: `a merge driver works in ${path.relative(top, at).replaceAll('\\', '/')}, and that could not be put back as it was (${(e as Error).message}).` }
  }
}

/** What a merge or an Undo would overwrite (ignoredInTheWay), as a sentence for the user says it. */
export const wouldOverwrite = (files: string[]) => `it would overwrite ${files.slice(0, 5).join(', ')}${andMore(files)}, which git does not track here. Move ${files.length === 1 ? 'it' : 'them'} aside, then`

/** Where a merge would end in a conflict, as a sentence for the user says it. Git does not always name a file. */
export const inConflict = (files: string[]) => `it would end in a conflict${files.length ? ` in ${files.slice(0, 5).join(', ')}${andMore(files)}` : ''}. Your checkout is as it was.`

/** What a merge does to a checkout. */
export interface Touches {
  /** every file it would change */
  files: string[]
  /** what the files are then (mergedTree) */
  tree: string
  /** the files that a merge driver gets for it */
  driven: string[]
  /** there is nothing to merge: the checkout has it already */
  done: boolean
}

/**
 * The files merging `commit` into the checkout at `cwd` would bring in — what the exclusions are
 * matched against, at both gates (the Lead's fleet_merge and the user's mergeReady).
 *
 * Those that the work has changed, and those that the merge changes here: a file that was moved here since is another one.
 * Where the two branches have more than one commit in common to go by, a file counts that differs from it in any of them:
 * `HEAD...commit` takes the first alone, and says nothing of a change that the work has undone since another.
 *
 * `-z`: git quotes a non-ASCII name otherwise, and a quoted name matches no exclusion.
 * `--no-renames`: a move touches the file it left.
 * `--ignore-submodules=none`: .gitmodules is a file as any other, and `ignore = all` in it leaves a submodule out.
 *
 * With `undo`, those that taking the merge `commit` back would change.
 */
export async function wouldTouch(cwd: string, commit: string, undo = false): Promise<({ ok: true } & Touches) | { ok: false; error: string }> {
  const names = ['--name-only', '-z', '--no-renames', '--ignore-submodules=none']
  const bases = await git(cwd, undo ? ['rev-parse', '--verify', `${commit}~1`] : ['merge-base', '--all', 'HEAD', commit])
  // merge-base ends with 1 where the two have nothing in common, and says nothing
  if (!bases.ok) return { ok: false, error: bases.code === 1 ? 'the two branches have no commit in common.' : bases.err.slice(0, 300) }
  const { tree, driven, error } = undo ? { tree: bases.out, driven: [], error: undefined } : await mergedTree(cwd, 'HEAD', commit)
  if (error) return { ok: false, error: error.slice(0, 300) }
  const all = await Promise.all([
    // a commit, and what to compare it with, each by itself
    git(cwd, ['diff-tree', '-r', '-m', '--no-commit-id', ...names, '--stdin'], `${commit} ${bases.out.replaceAll('\n', ' ')}\n`),
    ...(tree ? [git(cwd, ['diff', ...names, 'HEAD', tree])] : [])
  ])
  const failed = all.find((r) => !r.ok)
  if (failed) return { ok: false, error: (failed.err || failed.out).slice(0, 300) }
  return { ok: true, files: [...new Set(all.flatMap((r) => r.out.split('\0')).filter(Boolean))], tree, driven, done: bases.out === commit }
}

/**
 * The range that shows what merging `commit` into `into` brings in: from the commit that the two have in common. Where there
 * is more than one, as after a merge each way, `into...commit` takes one of them, and is silent on what the branch has undone
 * since another. So the files are compared as the merge makes them. Where it ends in a conflict, git cannot say (before 2.38),
 * or a merge driver would get a file, the branch itself: that shows no less, but the newer work in `into` as taken out. A
 * driver can also be for those commits, which git merges with each other first. None runs here (mergedTree), git then takes
 * one side without a word, and a change that the merge brings in was not shown. The same where there is no such commit.
 */
export async function comesIn(cwd: string, into: string, commit: string): Promise<string> {
  const bases = (await git(cwd, ['merge-base', '--all', into, commit])).out.split('\n')
  if (bases[0] && bases.length === 1) return `${bases[0]}..${commit}`
  const { tree, conflicts, driven } = await mergedTree(cwd, into, commit)
  return `${into}..${tree && !conflicts && !driven.length ? tree : commit}`
}

/**
 * The range that a team's card shows of `head`: from where the team started, or from a newer commit of the user's that the
 * Lead has merged since. What the Lead undid of that would not show otherwise, but is merged.
 */
async function cardRange(s: FleetState, lead: FleetMember, head: string): Promise<string> {
  const start = lead.base ?? `${head}~1`
  const mine = (await git(s.projectPath, ['rev-parse', '--verify', 'HEAD'])).out
  // a branch without that start is not merged into (mergeReady), and one that has the work already says nothing of it
  if (!lead.base || !mine || !(await containedIn(s.projectPath, start, mine)) || (await containedIn(s.projectPath, head, mine))) return `${start}..${head}`
  return comesIn(s.projectPath, mine, head)
}

/** Options that make git write a patch the way patchFiles reads it, whatever the user's own config says. */
const PLAIN_PATCH = ['--no-color', '--ignore-submodules=none', '--src-prefix=a/', '--dst-prefix=b/', '-M']

const SHOWN = 400_000
/** The changes the user is shown before they merge or push them: all of them, or one file's. */
export async function shownDiff(cwd: string, range: string, file?: string): Promise<string> {
  let names = file === undefined ? [] : [file]
  if (file !== undefined) {
    // asked for one name of a file that moved, git shows all of it as new, or as gone
    const moved = (await git(cwd, ['diff', '--name-status', '-z', '-M', '--diff-filter=R', range])).out.split('\0')
    for (let i = 0; i + 2 < moved.length; i += 3) if (moved[i + 1] === file || moved[i + 2] === file) names = [moved[i + 1]!, moved[i + 2]!]
  }
  // the names as they are, from the top of the repository: never a pattern
  const only = names.length ? ['--', ...names.map((n) => `:(top,literal)${n}`)] : []
  const d = await git(cwd, ['-c', 'core.quotepath=off', 'diff', ...PLAIN_PATCH, '--stat', '-p', range, ...only])
  if (!d.ok && !d.out) return `The changes could not be read: ${d.err}`
  if (d.ok && d.out.length <= SHOWN) return d.out
  // one too large to read whole fails as well, and what came of it is shown, up to its last whole line. The backslash is
  // how git marks its own remarks in a diff, which are no line of a file
  const whole = d.out.slice(0, SHOWN + 1)
  return `${whole.slice(0, Math.max(0, whole.lastIndexOf('\n')))}\n\\ The changes go on after this. The rest is not shown here.`
}

/** An address without its user name and password. Those are before the first slash: an @ after it is a part of the path, and cut there it would read as another server. */
export const bareAddress = (url: string) => url.replace(/([a-z][\w+.-]*:\/\/)[^/\\?#]*@/gi, '$1').replace(/^[^/\\:]*@(?=[^/\\]*:)/, '')

/**
 * What a push of `head` does that its diff does not say: where it goes, and how many commits go up with it that are not in
 * the diff, as `from`, which that is measured against, has them too.
 *
 * ponytail: what origin has is what git last saw there. One that was pushed from elsewhere since is counted, and a ref that
 * an agent wrote under refs/remotes/origin hides some. To know, the server would have to be asked each time.
 */
export async function beforePush(cwd: string, from: string, head: string): Promise<PushPreview> {
  const [urls, bases] = await Promise.all([git(cwd, ['remote', 'get-url', '--push', '--all', 'origin']), git(cwd, ['merge-base', '--all', from, head])])
  if (!urls.ok) return { to: [], own: 0 }
  const own = bases.ok ? await git(cwd, ['rev-list', '--count', ...bases.out.split('\n'), '--not', '--remotes=origin']) : bases
  // merge-base ends with 1 where the two have nothing in common, and with more where it could not tell
  if (!own.ok && bases.code !== 1) throw new Error(`What would be pushed could not be read: ${own.err.slice(0, 300)}`)
  return { to: urls.out.split('\n').map(bareAddress), own: Number(own.out) }
}

/** The branch the user's checkout is on. With `shown`, only if it is still the one they were shown, and with `onto`, at that commit. */
export async function intoBranch(projectPath: string, shown?: string, onto?: string): Promise<string> {
  const into = (await git(projectPath, ['symbolic-ref', '-q', '--short', 'HEAD'])).out
  if (!into) throw new Error('Your checkout is not on a branch (detached HEAD). Check out the branch this is for first.')
  if (shown !== undefined && into !== shown) throw new Error(`Your checkout is on ${into} now, not ${shown}. Look again, then retry.`)
  if (onto === undefined) return into
  const at = await git(projectPath, ['rev-parse', 'HEAD'])
  if (!at.ok) throw new Error(`Your checkout is on ${into}, which has no commit yet. Check out the branch this is for first.`)
  if (at.out !== onto) throw new Error('Your checkout has moved to another commit since you looked. Look again, then retry.')
  return into
}

/** The address of the pull request a branch already has, from what `gh pr create` says when it refuses to open a second. */
export const existingPr = (err: string) => (/already exists/i.test(err) ? /https?:\/\/\S+/.exec(err)?.[0] : undefined)

/** Push `head` to origin as `branch` and open a draft pull request into `into`. One the branch already has gets the new commits. */
export async function openDraft(cwd: string, head: string, branch: string, into: string, title: string, body: string): Promise<{ url: string } | { error: string }> {
  const push = await git(cwd, ['push', 'origin', `${head}:refs/heads/${branch}`])
  if (!push.ok) return { error: `Push failed: ${push.err.slice(0, 400)}` }
  const r = await run('gh', ['pr', 'create', '--draft', '--base', into, '--head', branch, '--title', title, '--body', body], { cwd, env: await ghEnv(), timeout: 60_000 })
  const had = r.code !== 0 && existingPr(r.stderr)
  if (had) return { url: had }
  if (r.code !== 0) return { error: `The branch was pushed, but the pull request was not opened: ${r.stderr.trim().slice(0, 400)}` }
  const out = r.stdout.trim()
  return { url: out.split('\n').find((l) => l.startsWith('http')) ?? out }
}

/**
 * What in `base..to` deserves a second look, for the Ready card and for Finish. `to` is the commit `head`, or the files that
 * merging it makes (comesIn): those have no history, so the commits are always those of `head`. Only the flags are kept: the
 * patch itself may hold the secret one of them is about. When git gives no patch (one too big to read), the
 * per-file counts already on the card still raise what they can. `risksUnread` has the card say what was not looked at.
 */
export async function readyRisks(cwd: string, base: string, head: string, stat: NonNullable<FleetReady['stat']>, to = head): Promise<{ risks: Risk[]; risksUnread: string[] }> {
  // reading a patch holds up the main process, a few seconds for tens of megabytes: past this, say it was not read
  const range = `${base}..${to}`
  const patch = (how: string, ...args: string[]) => runGit(cwd, ['-c', 'core.quotepath=off', how, ...PLAIN_PATCH, ...args], { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 })
  // the commits without the lines around a change: they are only looked through for secrets
  const [all, log] = await Promise.all([patch('diff', '-U3', range), patch('log', '-p', '-U0', '--no-merges', '--topo-order', '--root', '--format=tformat:commit %H', `${base}..${head}`)])
  if (all.code !== 0) return { risks: riskFlags(stat.map((f) => ({ path: f.path, added: f.add, removed: f.del }))), risksUnread: [RISKS_PARTIAL] }
  const files = patchFiles(all.stdout)
  // a few lines around a change do not say whether it is in "scripts", so package.json is read whole
  const unread: string[] = []
  if (files.some((f) => /(^|\/)package\.json$/.test(f.path))) {
    const whole = await patch('diff', '-U1000000', range, '--', ':(top,glob)**/package.json')
    if (whole.code !== 0) unread.push(SCRIPTS_UNREAD)
    else for (const w of patchFiles(whole.stdout)) for (const f of files) if (f.path === w.path) f.patch = w.patch
  }
  const commits = log.code === 0 ? patchCommits(log.stdout) : []
  return { risks: riskFlags(files, commits), risksUnread: [...unread, ...(log.code === 0 ? [] : [COMMITS_UNREAD]), ...notRead([...files, ...commits.flatMap((c) => c.files)])] }
}

/** `docs\x`, `docs./x` and `docs:x` are in docs to Windows, and git writes there where core.protectNTFS is off. */
const plain = (file: string) => (process.platform === 'win32' ? file.replaceAll('\\', '/').replace(/(:[^/]*|[. ]+)(?=\/|$)/g, '') : file)
/** Two names that are the same here are one file on this system. */
const same = (file: string) => (process.platform === 'linux' ? file : plain(file).toLowerCase())

/**
 * Files the merge would bring in that the user already has here, untracked and ignored: a real .env
 * where the team's branch adds a template. git treats ignored files as expendable and overwrites them
 * on a merge without a word, so they are found first and the merge is refused. An Undo does the same with a file that the
 * merge took out of the repository. `to` is what the files are then (Touches.tree). Throws, for the user to read, where git
 * cannot say.
 *
 * The same goes for a folder with nothing but such files in it, where the branch has a file of its name, and for such a
 * file where the branch has a folder. In a sparse checkout git writes over any file that it does not track, so all of them count.
 */
export async function ignoredInTheWay(cwd: string, incoming: string[], to: string, failed = 'Not merged'): Promise<string[]> {
  const unknown = (why: string) => new Error(`${failed}: whether that would overwrite files git ignores here could not be checked (${why.trim().split('\n')[0]}).`)
  const { ok, out: top, err } = await git(cwd, ['rev-parse', '--show-toplevel'])
  if (!ok) throw unknown(err)
  const all = { timeout: 60_000, maxBuffer: 1 << 28 }
  // left out from the start: check-ignore compares each path that it is given with the whole index
  const index = await runGit(top, ['ls-files', '-z'], all)
  if (index.code !== 0) throw unknown(index.stderr)
  const tracked = new Set(index.stdout.split('\0'))
  const present = new Map<string, 'file' | 'folder'>()
  for (const file of incoming)
    // what is there of that name, or else the nearest above it
    for (let at = tracked.has(file) ? '.' : file; at !== '.'; at = path.posix.dirname(at)) {
      const here = path.join(top, plain(at))
      if (!fs.existsSync(here)) continue
      if (!fs.statSync(here).isDirectory()) present.set(at, 'file')
      else if (at === file) present.set(at, 'folder')
      break
    }
  if (!present.size) return []
  // nothing comes where the work has only taken a file out, and a submodule takes a folder as it is
  const tree = await runGit(top, ['ls-tree', '-r', '-t', '-z', to], all)
  if (tree.code !== 0) throw unknown(tree.stderr)
  const comes = new Map(tree.stdout.split('\0').map((e) => [e.slice(e.indexOf('\t') + 1), e.slice(0, 2)]))
  const files = [...present].flatMap(([at, is]) => (is === 'file' && comes.has(at) ? [at] : []))
  const folders = [...present].flatMap(([at, is]) => (is === 'folder' && /^1[02]/.test(comes.get(at) ?? '') ? [plain(at)] : []))
  const sparse = !!(files.length || folders.length) && (await git(top, ['config', '--type=bool', 'core.sparseCheckout'])).out === 'true'
  // exit 1 means none are
  const r = files.length && !sparse ? await runGit(top, ['check-ignore', '-z', '--stdin'], { ...all, input: files.join('\0') + '\0' }) : null
  if (r && r.code !== 0 && r.code !== 1) throw unknown(r.stderr)
  const found = r ? r.stdout.split('\0') : []
  const ask = sparse ? [...files.map(plain), ...folders] : folders
  // `CACHE` is the folder `cache` on Windows and macOS, but not to a pathspec. So many at a time as Windows takes on one
  // command line
  for (let i = 0; i < ask.length; i += 50) {
    const within = await runGit(top, ['ls-files', '-z', '--others', ...(sparse ? [] : ['--ignored', '--exclude-standard']), '--', ...ask.slice(i, i + 50).map((f) => `:(literal${process.platform === 'linux' ? '' : ',icase'})${f}`)], all)
    if (within.code !== 0) throw unknown(within.stderr)
    found.push(...within.stdout.split('\0'))
  }
  return found.filter(Boolean)
}

const UNPUSHED = 'commits that are on no branch of a remote'

/**
 * What would be lost with this folder of a submodule: what is not committed there, ignored or not, and, where the
 * repository itself is in it (`whole`: a `.git` folder, as a clone has that was added as it is), commits that are on no
 * remote. Else those stay in the .git/modules of the repository around it. Throws where git cannot say.
 *
 * ponytail: a commit that no branch, tag or stash has, and HEAD no more, is not seen. The reflog would name it.
 */
async function onlyThere(dir: string, whole = false): Promise<string[]> {
  const is = fs.lstatSync(dir, { throwIfNoEntry: false })
  // git takes out a link and nothing behind it
  if (!is || is.isSymbolicLink()) return []
  if (!is.isDirectory()) return [path.basename(dir)]
  // never initialized, or no repository any more: git has no record of what is in there, so all of it counts
  if (workTree(dir) !== fs.realpathSync.native(dir)) return fs.readdirSync(dir)
  const ask = async (...args: string[]) => {
    // a renamed file is then one that is gone and one that is new, each with an entry of its own
    const r = await runGit(dir, args, { timeout: 60_000, maxBuffer: 1 << 28, gitOpts: ['-c', 'status.renames=false'] })
    if (r.code !== 0) throw new Error(r.stderr.trim().split('\n')[0])
    return r.stdout.split('\0').filter(Boolean)
  }
  const status = await ask('status', '--porcelain', '-z', '--ignored', '--untracked-files=all', '--ignore-submodules=all')
  const index = (await ask('ls-files', '-s', '-v', '-z')).map((e) => ({ is: e.slice(0, 8), name: e.slice(e.indexOf('\t') + 1) }))
  // status says nothing of a file for which git was told not to look (assume-unchanged, skip-worktree)
  const untold = index.filter((e) => /^[a-zS]/.test(e.is)).map((e) => e.name)
  const lost = [...status.map((e) => e.slice(3)), ...untold].filter((f) => fs.lstatSync(path.join(dir, f), { throwIfNoEntry: false }))
  whole ||= fs.statSync(path.join(dir, '.git')).isDirectory()
  if (whole && (await ask('rev-list', '-n', '1', 'HEAD', '--all', '--not', '--remotes')).length) lost.unshift(UNPUSHED)
  for (const e of index) if (e.is.endsWith(' 160000')) lost.push(...(await onlyThere(path.join(dir, e.name), whole)).map((f) => `${e.name}/${f}`))
  return lost
}

/**
 * Why git must not write these files, or '': a submodule is there in which the user has something that is nowhere else.
 * Where a file comes in its place, or in that of a folder above it, git deletes the submodule's folder with all that is in
 * it, and does not ask, not even with `read-tree -n`. A file that comes into it goes over one that the submodule ignores.
 * A submodule that is clean, or was never initialized, is in nobody's way, and nothing in it is touched by another commit
 * of it or by a merge that takes it out.
 */
export async function submoduleInTheWay(cwd: string, incoming: string[], to: string): Promise<string> {
  const top = workTree(cwd)
  const list = async (...args: string[]) => {
    const r = await runGit(top, args, { timeout: 60_000, maxBuffer: 1 << 28 })
    if (r.code !== 0) throw new Error(r.stderr.trim().split('\n')[0])
    return r.stdout.split('\0').map((e) => ({ mode: e.slice(0, 6), name: e.slice(e.indexOf('\t') + 1) }))
  }
  try {
    const subs = (await list('ls-files', '-s', '-z')).filter((e) => e.mode === '160000')
    if (!subs.length) return ''
    const files = new Set((await list('ls-tree', '-r', '-z', to)).flatMap((e) => (/^1[02]/.test(e.mode) ? [e.name] : [])))
    const comes = incoming.filter((f) => files.has(f))
    for (const { name } of subs) {
      const over = comes.some((f) => `${same(name)}/`.startsWith(`${same(f)}/`))
      const into = new Set<string>()
      for (const f of comes.filter((f) => same(f).startsWith(`${same(name)}/`)))
        // what is there of that name, or else a file in the place of a folder above it
        for (let at = f.slice(name.length + 1); at !== '.'; at = path.posix.dirname(at)) {
          const here = path.join(top, name, plain(at))
          if (!fs.existsSync(here)) continue
          if (at === f.slice(name.length + 1) || !fs.statSync(here).isDirectory()) into.add(at)
          break
        }
      const lost = over ? await onlyThere(path.join(top, name)) : [...into]
      if (lost.length) return `the folder of the submodule ${name} is in the way, and git would delete or overwrite ${lost.slice(0, 5).join(', ')}${andMore(lost)} there. Move ${lost.some((f) => f.endsWith(UNPUSHED)) ? 'that folder aside' : `${lost.length === 1 ? 'it' : 'them'} out of there`}, then try again.`
    }
    return ''
  } catch (e) {
    return `whether a submodule is in the way could not be checked (${(e as Error).message}).`
  }
}

/** Whether `name` in the folder `dir` is a link to another folder. One to a file is not meant: git sees that as what it is. */
function leadsElsewhere(dir: string, name: string): boolean {
  const at = path.join(dir, name)
  const is = fs.lstatSync(at, { throwIfNoEntry: false })
  if (is?.isSymbolicLink()) return !fs.statSync(at, { throwIfNoEntry: false })?.isFile()
  // lstat calls a mounted volume, and a junction by volume id, a folder
  const real = fs.realpathSync.native
  return process.platform === 'win32' && !!is?.isDirectory() && real(at).toLowerCase() !== path.join(real(dir), name).toLowerCase()
}

/**
 * Why git must not write these files, or '': one of them, or a folder on the way to it, is a link to another folder. On
 * Windows git goes through a junction as if it were a folder, so what an agent's branch has under it was written over, or
 * deleted, wherever it leads. Only what comes in is looked at (wouldTouch): a link that the user has made to a folder that
 * they keep elsewhere, or npm to a package of the workspace, stops no merge that has nothing there. A folder above the
 * repository may be a link.
 *
 * One that HEAD has as a file is let through: git takes out a link that it tracks before it makes the folder, and where a
 * junction is in its place, does not start (uncommitted). So is one where `to`, what the files are then, has no file: git
 * leaves a submodule alone, or takes out the link and nothing behind it. The app's own link in a worktree (LINKED_DIRS)
 * stops only a branch that has files under it, which would get into the user's own node_modules. Where the repository has
 * some there already, no link is made.
 *
 * ponytail: looked at once, so a link that is made between this and the merge gets past, as does one in a new worktree
 * before its files are there. To close that, git itself would have to refuse a junction.
 */
export async function linkInTheWay(cwd: string, incoming: string[], to: string): Promise<string> {
  const top = workTree(cwd)
  const isFile = async (at: string, name: string) => /^1[02]/.test((await git(top, ['ls-tree', '-z', at, '--', name])).out)
  // each folder with the names in it that git writes to
  const folders = new Map<string, Set<string>>()
  for (const file of incoming.map(plain))
    for (let from = 0, end = 0; end >= 0; from = end + 1) {
      end = file.indexOf('/', from)
      const dir = file.slice(0, Math.max(0, from - 1))
      if (!folders.has(dir)) folders.set(dir, new Set())
      folders.get(dir)!.add(file.slice(from, end < 0 ? undefined : end))
    }
  const spelled = incoming.every((f) => f === plain(f))
  try {
    for (const [dir, names] of folders) {
      const at = path.join(top, dir)
      const all = await fs.promises.readdir(at, { withFileTypes: true }).catch((e) => {
        if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return []
        throw e
      })
      // one listing says whether there can be any. It calls more than that a link, as a file that only OneDrive has
      if (!all.some((e) => e.isSymbolicLink())) continue
      for (const name of names) {
        if (!leadsElsewhere(at, name)) continue
        const link = dir ? `${dir}/${name}` : name
        if (spelled && ((await isFile('HEAD', link)) || (!folders.has(link) && !(await isFile(to, link))))) continue
        return `${link} is a link to another folder, and git could change or delete files there. Move the link aside, then try again.`
      }
    }
    return ''
  } catch (e) {
    return `whether a link is in the way could not be checked (${(e as Error).message}).`
  }
}

/** Work of the user's that is not committed, as a sentence says it. What is staged is still in the way with the file moved aside. */
function workIn(files: string[], staged: boolean, undo = false): string {
  const here = `you have work in ${files.slice(0, 5).join(', ')}${andMore(files)} that is not committed, and git does not`
  if (undo) return `${here} undo a merge over it. ${staged ? 'Unstage it and move' : 'Move'} it aside, then try again. Do not commit it: Undo works only while the merge is the last commit.`
  return `${here} merge over it. Commit it${staged ? ', or unstage it and' : ' or'} move it aside, then try again.`
}

/**
 * What the user has not committed that keeps git from starting this merge, as a sentence, or ''. A merge that finds that
 * out by itself puts back every file of the last commit, and what the user had in them after that. On Windows it did so
 * behind a junction too, where nothing comes in, and an agent can have it go wrong there (`git update-index
 * --assume-unchanged`). So git's own check is asked first (`read-tree -n`), which writes nothing. It refuses what the merge
 * would refuse, and no more. Asked right before the merge.
 *
 * ponytail: a merge that fails while it writes puts them back as well, as when another program holds a file open. To close
 * that, each merge would have to be refused where a tracked file behind a link is not as it was committed, which it may well
 * be in a package that npm has linked. And before git 2.38 only what is staged is looked at here.
 */
export async function uncommitted(cwd: string, { files, tree, done }: Touches, undo = false): Promise<string> {
  if (done) return ''
  // a file that is only announced (add -N) counts to the merge, though a diff leaves it out
  const start = () => git(cwd, ['read-tree', '-m', '-u', '-n', 'HEAD', tree])
  const [staged, first] = await Promise.all([git(cwd, ['diff', '--cached', '--ita-visible-in-index', '--name-only', '-z']), tree ? start() : null])
  let r = first ?? staged
  if (tree && !r.ok) {
    // until git has looked again, a file whose time alone is another counts as changed
    await git(cwd, ['update-index', '-q', '--refresh'])
    r = await start()
  }
  if (staged.ok && r.ok && !staged.out) return ''
  const named = /^error: (?:Entry|Updating|Untracked working tree file) '(.+)' /m.exec(r.err)?.[1]
  if (!staged.ok || (!r.ok && !named)) return (staged.err || r.err).slice(0, 600)
  // git names the first alone
  const coming = new Set(files)
  const changed = named ? (await git(cwd, ['status', '--porcelain', '-z', '--untracked-files=all'])).out.split('\0').map((e) => e.slice(3)) : []
  return workIn([...new Set([...staged.out.split('\0'), named ?? '', ...changed.filter((f) => coming.has(f))])].filter(Boolean), !!staged.out, undo)
}

/** The files among `touched` an exclusion covers, each named with the rule it hit. */
const excludedHits = (touched: string[], wontTouch: string[] | undefined, prefix: string | undefined, how: string) =>
  touched.flatMap((f) => {
    const rule = excludedBy(f, wontTouch, prefix)
    return rule ? [`${f} (${how} "${rule}")`] : []
  })

export const andMore = (hits: string[]) => (hits.length > 5 ? `, and ${hits.length - 5} more` : '')

/** Why a worker's branch cannot be merged: it changed files the charter's won't-touch list rules out. Null when it can. */
export function excludedRefusal(worker: string, touched: string[], wontTouch: string[] | undefined, prefix?: string): string | null {
  const hits = excludedHits(touched, wontTouch, prefix, 'excluded by')
  if (!hits.length) return null
  return `Not merged: ${worker} changed ${hits.slice(0, 5).join(', ')}${andMore(hits)}, which the user ruled out. Ask ${worker} to revert ${hits.length === 1 ? 'it' : 'them'} with fleet_send, then merge again.`
}

/**
 * The same refusal for the user's own merge, in their words rather than the Lead's. Said by
 * mergeReady, which is the one place every client reaches — the Ready card, and the phone's
 * /api/merge (remote.ts) — so the card hiding its Merge button is the courtesy and this is the rule.
 * Both clients show it after "Merge failed:", so it does not say that itself.
 */
export function excludedMergeRefusal(touched: string[], wontTouch: string[] | undefined, prefix?: string): string | null {
  const hits = excludedHits(touched, wontTouch, prefix, 'ruled out by')
  if (!hits.length) return null
  return `this work changed ${hits.slice(0, 5).join(', ')}${andMore(hits)}. Tell the Lead to put ${hits.length === 1 ? 'it' : 'them'} back, or discard the team's work.`
}

const str = (description: string) => ({ type: 'string', description })
const strArr = (description: string) => ({ type: 'array', items: { type: 'string' }, description })

type ToolDef = { name: string; description: string; inputSchema: any; roles: FleetRole[] }
type ArgSchema = { properties?: Record<string, { type?: string; items?: { type?: string } }>; required?: string[] }

/** A list item a model sent as an object ({title, estimate}) instead of a string: its wording, not "[object Object]". */
const wordsOf = (x: unknown): string => {
  if (x && typeof x === 'object') {
    const o = x as Record<string, unknown>
    for (const k of ['title', 'label', 'text', 'name', 'task', 'description', 'option']) if (typeof o[k] === 'string' && o[k]) return o[k] as string
    return JSON.stringify(x)
  }
  return String(x ?? '')
}
/**
 * A tool call's arguments, held to the tool's own schema before any case reads them. They come from a
 * model, and inputSchema is only advertised (tools/list), never checked: a string where an array was
 * promised has a length, so it got past every `?? []` and then threw at `owns.join` in the worker's
 * brief, after the worker's console had started (trustedCharter coerces the charter for the same
 * reason). A string field becomes a string, a string-list field a list of strings (a lone value a list
 * of one, but for `owns` its parts between commas: files are often named that way, and as one entry they
 * would match nothing), and numbers pass through, since each use already guards them. A field that is
 * absent or null stays absent, and a key the schema does not name is dropped.
 */
export function coerceArgs(schema: ArgSchema | undefined, raw: unknown): Record<string, unknown> {
  const given = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const out: Record<string, unknown> = {}
  for (const [k, p] of Object.entries(schema?.properties ?? {})) {
    const v = given[k]
    if (v == null) continue
    if (p.type === 'string') out[k] = String(v)
    else if (p.type === 'array' && p.items?.type === 'string') out[k] = (Array.isArray(v) ? v : k === 'owns' ? wordsOf(v).split(',').map((f) => f.trim()) : [v]).map(wordsOf)
    else out[k] = v
  }
  return out
}

const TOOLS: ToolDef[] = [
  {
    name: 'fleet_plan',
    roles: ['lead'],
    description: 'Show your plan on the board as a task list (replaces the previous plan). Keep tasks to one line each.',
    inputSchema: {
      type: 'object',
      properties: {
        tasks: strArr('Task titles, in order'),
        estimates: { type: 'array', items: { type: 'number' }, description: 'Minutes you expect each task to take, same order as tasks' },
        owns: { type: 'array', items: strArr('Files or folders'), description: 'Files or folders each task will own, same order as tasks: one list per task' }
      },
      required: ['tasks']
    }
  },
  {
    name: 'fleet_update_task',
    roles: ['lead'],
    description: 'Update a task on the plan: status (todo, doing, review, done, blocked), owner (worker name) or a short note.',
    inputSchema: { type: 'object', properties: { task: str('Task id, its number in the plan, or its title'), status: str('todo | doing | review | done | blocked'), owner: str('Worker name'), note: str('Short note') }, required: ['task'] }
  },
  {
    name: 'fleet_spawn_worker',
    roles: ['lead'],
    description:
      'Start a worker on one task in its own git worktree (branched from your integration branch). It receives the brief automatically and reports back via fleet_wait.',
    inputSchema: {
      type: 'object',
      properties: {
        task: str('The task, specific and self-contained'),
        owns: strArr(`Files or folders this worker may edit, ${MAX_ENTRIES} at the most; no other worker may own them`),
        done_when: str('A check that proves the task is done, e.g. "npm test passes"'),
        agent: str('Agent CLI id: claude, codex, gemini, antigravity or freebuff. Defaults to the lead’s CLI'),
        name: str('Optional worker name'),
        task_ref: str('The plan task this worker does: its id (from fleet_plan), number or title')
      },
      required: ['task', 'owns', 'done_when']
    }
  },
  {
    name: 'fleet_spawn_reviewer',
    roles: ['lead'],
    description: 'Start a read-only reviewer in your integration worktree to check the merged work against the goal and run the checks. It reports a verdict via fleet_wait.',
    inputSchema: { type: 'object', properties: { scope: str('What to review and against what goal'), agent: str('claude, codex, gemini, antigravity or freebuff; defaults to the lead’s CLI'), name: str('Optional name') }, required: ['scope'] }
  },
  {
    name: 'fleet_send',
    roles: ['lead', 'worker', 'reviewer'],
    description: 'Send a message to a team member by name (workers: defaults to your lead). It is typed into their console when they are free.',
    inputSchema: { type: 'object', properties: { to: str('Member name; omit to message your lead'), message: str('The message') }, required: ['message'] }
  },
  {
    name: 'fleet_wait',
    roles: ['lead'],
    description: 'Wait for news: worker reports, messages, or the user\'s answers. Returns as soon as something arrives (or after a few minutes with nothing). Call it again to keep waiting.',
    inputSchema: { type: 'object', properties: { timeout_seconds: { type: 'number', description: 'Max seconds to wait (default 170)' } } }
  },
  {
    name: 'fleet_merge',
    roles: ['lead'],
    description: "Merge a worker's committed work into your integration branch. Returns conflicts if it can't.",
    inputSchema: { type: 'object', properties: { worker: str('Worker name') }, required: ['worker'] }
  },
  {
    name: 'fleet_dismiss',
    roles: ['lead'],
    description: 'Close a worker or reviewer you no longer need (its console and worktree). Merged work is kept.',
    inputSchema: { type: 'object', properties: { member: str('Name') }, required: ['member'] }
  },
  {
    name: 'fleet_ask_user',
    roles: ['lead'],
    description:
      'Ask the user a decision with 2-4 short options. Shown as a card on their command bar. Give each option a one-line trade-off in notes and say which you would pick, so they can decide at a glance. Waits a while for the answer; if it comes later it is delivered to you.',
    inputSchema: {
      type: 'object',
      properties: {
        question: str('One short question'),
        options: strArr('2-4 short options'),
        notes: strArr('Optional: one short trade-off per option, same order (e.g. "Works today, files vanish on redeploy")'),
        recommended: str('Optional: the option you would pick (its exact text)')
      },
      required: ['question', 'options']
    }
  },
  {
    name: 'fleet_status',
    roles: ['lead', 'worker', 'reviewer'],
    description: 'Team overview: members, their tasks and status, and the plan.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'fleet_finish',
    roles: ['lead'],
    description: 'Hand the finished, verified work to the user: shows a Ready card where they merge your branch with one click.',
    inputSchema: {
      type: 'object',
      properties: {
        summary: str('2-5 lines, one change per line starting with "- ": what was done'),
        verified: str('What you checked and its result, e.g. "typecheck and 48 tests pass". Only what you actually ran.')
      },
      required: ['summary']
    }
  },
  {
    name: 'fleet_report',
    roles: ['worker', 'reviewer'],
    description: 'Report back to your lead. Workers: status done or blocked. Reviewers: approve or changes. Your work is committed automatically.',
    inputSchema: { type: 'object', properties: { status: str('done | blocked | approve | changes'), summary: str('Short summary or findings') }, required: ['status', 'summary'] }
  }
]

/**
 * Which roles may call a tool, or null for a name that is not a fleet tool at all.
 *
 * `tools/list` only decides what a member is *told* about. A console reads its own MCP config, so it
 * can send any tool name it likes: this is where the role is actually enforced. Without it a worker
 * — that is, anything able to prompt-inject a worker through a file, issue, dependency or PR comment
 * it reads — can call fleet_finish and put its own unreviewed branch on the user's Ready card, or
 * fleet_dismiss a sibling's unmerged work.
 */
export function toolRoles(name: string): FleetRole[] | null {
  return TOOLS.find((t) => t.name === name)?.roles ?? null
}

/** The arguments a tool declares (see coerceArgs), or undefined for a name that is not a fleet tool. */
export const toolSchema = (name: string): ArgSchema | undefined => TOOLS.find((t) => t.name === name)?.inputSchema

/** Why `role` may not call `name`, or null when it may. Says what the caller can use instead. */
export function toolDenial(name: string, role: FleetRole): string | null {
  const roles = toolRoles(name)
  if (!roles) return `Unknown tool ${name}`
  if (roles.includes(role)) return null
  const mine = TOOLS.filter((t) => t.roles.includes(role)).map((t) => t.name)
  return `${name} is for the ${roles.join(' / ')} role; you are a ${role}. Your tools: ${mine.join(', ')}.`
}

const text = (t: string) => ({ content: [{ type: 'text', text: t }] })
const fail = (t: string) => ({ content: [{ type: 'text', text: t }], isError: true })
const LEFT = 'This console has left its team.'

async function callTool(callerId: string, name: string, raw: unknown, signal?: AbortSignal): Promise<any> {
  const found = memberOf(callerId)
  if (!found) return fail('This console is not part of a Fleetboard team.')
  const { s, m } = found
  // its token outlives its console, and a team that was closed is not to be acted for
  const gone = () => m.status === 'closed' || closing.has(m.id)
  if (gone()) return fail(LEFT)
  const denied = toolDenial(name, m.role)
  if (denied) return fail(denied)
  const schema = toolSchema(name)
  const a: any = coerceArgs(schema, raw)
  // only an absent field: an empty string is a value the model chose. This is what keeps a worker
  // from being started with no task at all.
  const missing = (schema?.required ?? []).filter((k) => a[k] == null)
  if (missing.length) return fail(`Missing ${missing.join(', ')}.`)
  const lead = m.role === 'lead' ? m : m.leadId ? s.members[m.leadId] : undefined
  const team = () => Object.values(s.members).filter((x) => x.leadId === (lead?.id ?? m.id) && x.status !== 'closed')

  switch (name) {
    case 'fleet_plan': {
      // (a team from before these were counted has its plan, or its card, to count from)
      m.plans = (m.plans ?? (s.tasks.length ? 1 : 0)) + 1
      const estimates: unknown[] = Array.isArray(a.estimates) ? a.estimates : []
      let ignored = 0
      s.tasks = (a.tasks ?? []).map((t: string, i: number, all: string[]): FleetTask => {
        const estimate = estimateOf(estimates[i])
        const named = plannedOwns(a.owns, i, all.length)
        const owns = withinLimits(named)
        ignored += ignoredEntries(named)
        return { id: uid('t'), title: String(t), status: 'todo', ...(estimate ? { estimate } : {}), ...(owns.length ? { owns } : {}) }
      })
      ctx.emit('fleet:plan', { leadId: m.id })
      changed(s)
      const { found: shared, partial } = forecast(planClaims(s.tasks, s.members), process.platform)
      return text(`Plan shown on the board:\n${s.tasks.map((t, i) => `${i + 1}. ${t.title} (id ${t.id})`).join('\n')}${overlapNote(shared, { ignored, partial })}`)
    }
    case 'fleet_update_task': {
      const t = findTask(s.tasks, a.task)
      if (!t) return fail(`No such task. The plan:\n${s.tasks.map((x, i) => `${i + 1}. ${x.title} (id ${x.id})`).join('\n')}`)
      if (a.status) {
        const st = String(a.status).toLowerCase().trim()
        if (!TASK_STATUSES.includes(st as FleetTask['status'])) return fail(`Unknown status "${a.status}". Use one of: ${TASK_STATUSES.join(', ')}.`)
        stampTask(t, st as FleetTask['status'], Date.now())
      }
      if (a.owner) t.owner = findMember(s, a.owner)?.id ?? a.owner
      if (a.note) t.note = a.note
      changed(s)
      return text('Updated.')
    }
    case 'fleet_spawn_worker':
    case 'fleet_spawn_reviewer': {
      const reviewer = name === 'fleet_spawn_reviewer'
      if (!reviewer && team().filter((x) => x.role === 'worker' && x.status === 'working').length >= MAX_WORKERS)
        return fail(`You already have ${MAX_WORKERS} workers running. Wait for reports (fleet_wait) before starting more.`)
      // not cut short: its brief would leave out files it is to change, and the card would call its work in them outside its scope
      const claims = namedEntries(a.owns ?? [])
      if (claims > MAX_ENTRIES) return fail(`No worker was started: owns names ${claims} files or folders, and ${MAX_ENTRIES} is the most for one worker. Name the folders they are in, or split the task.`)
      const agentId = String(a.agent ?? '').trim().toLowerCase() || m.agentId
      if (!TEAM_AGENTS.includes(agentId))
        return fail(`${agentById(agentId)?.name ?? `"${a.agent}"`} cannot join a team: it has no way to reach the fleet tools. Use ${TEAM_AGENTS.slice(0, -1).join(', ')} or ${TEAM_AGENTS.at(-1)}.`)
      const id = uid('con')
      const wname = pickName(s, a.name)
      let cwd = m.cwd
      let branch: string | undefined
      if (!reviewer && m.branch) {
        branch = `${m.branch}--${wname.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
        try {
          cwd = await createWorktree(m.cwd, s.projectPath, s.projectId, path.basename(m.cwd).replace(/-lead$/, '') + '-' + wname.toLowerCase().replace(/[^a-z0-9]+/g, '-'), branch)
        } catch (e) {
          return fail(String(e))
        }
      }
      const w: FleetMember = {
        id,
        role: reviewer ? 'reviewer' : 'worker',
        name: wname,
        agentId,
        projectId: s.projectId,
        leadId: m.id,
        task: reviewer ? `Review: ${a.scope}` : a.task,
        owns: reviewer ? undefined : a.owns,
        doneWhen: reviewer ? undefined : a.done_when,
        cwd,
        branch,
        status: 'working',
        createdAt: Date.now()
      }
      s.members[id] = w
      memberProject.set(id, s.projectId)
      const ref = reviewer ? undefined : a.task_ref ? findTask(s.tasks, a.task_ref) : guessTask(s.tasks, String(a.task ?? ''))
      if (ref) {
        ref.owner = id
        stampTask(ref, 'doing', Date.now())
      }
      // it never ran, so nobody has begun its task: that is anyone's to take up, unless it has been given on meanwhile
      const free = () => {
        w.neverRan = true
        if (ref?.owner !== id) return
        ref.status = 'todo'
        delete ref.owner
        delete ref.startedAt
      }
      const unlinked = !reviewer && !ref && s.tasks.some((t) => !t.owner && t.status === 'todo')
      changed(s)
      try {
        const start = await startConsole(s, w)
        if (start !== 'started') {
          if (w.status === 'closed') free()
          changed(s)
          return fail(start === 'closed' ? `The user closed ${w.name} before it had started. Ask before you start it again.` : `${w.name} was closed before it had started.`)
        }
      } catch (e: any) {
        // its CLI could not start (not installed, a bad path): a member left "working" with no console
        // held a worker slot and its worktree for good, and nothing would ever report for it
        free()
        await dismissUnstarted(s, w)
        changed(s)
        const why = `${w.name} could not start: ${String(e?.message ?? e).slice(0, 500)}`
        trouble(s, why)
        return fail(why)
      }
      post(s, { from: m.id, to: id, kind: 'brief', text: briefFor(w, m, s.charter?.wontTouch) })
      // against the workers whose work has not landed, on the plan or not; tasks nobody has started were fleet_plan's to compare
      const running = team().filter((x) => x.role === 'worker' && x.status !== 'merged')
      const { found: shared, partial } = forecast(running.map((x) => ({ id: x.name, files: x.owns ?? [] })), process.platform)
      return text(
        `${w.name} started (${agentById(agentId)?.name}) ${branch ? `in its own worktree on branch ${branch}` : 'in your worktree'}. It has the brief.` +
          (ref ? ` On the plan: "${ref.title}".` : '') +
          (unlinked ? ` It is not linked to a plan task${a.task_ref ? ` (no task "${a.task_ref}")` : ''}: call fleet_update_task with the task id and owner ${w.name}.` : '') +
          ' Call fleet_wait to get its report.' +
          (reviewer ? '' : overlapNote(shared.filter((o) => o.tasks.includes(w.name)), { ignored: ignoredEntries(w.owns ?? []), partial }))
      )
    }
    case 'fleet_send': {
      const to = a.to ? findMember(s, a.to) : lead && lead.id !== m.id ? lead : undefined
      if (!to) return fail(`No team member called "${a.to}". Members: ${Object.values(s.members).map((x) => x.name).join(', ')}`)
      post(s, { from: m.id, to: to.id, kind: 'message', text: String(a.message) })
      return text(`Sent to ${to.name}. It will be typed into their console when they are free.`)
    }
    case 'fleet_wait': {
      const pending = s.messages.filter((x) => x.to === m.id && !x.delivered && x.kind !== 'goal')
      if (pending.length) {
        pending.forEach((x) => (x.delivered = true))
        changed(s)
        return text(pending.map((x) => render(s, x)).join('\n\n'))
      }
      const ms = Math.min(WAIT_CAP_MS, Math.max(5, Number(a.timeout_seconds) || 170) * 1000)
      const events = await new Promise<FleetMessage[]>((resolve) => {
        const finish = (ev: FleetMessage[]) => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          if (waiters.get(m.id) === waiter) waiters.delete(m.id)
          resolve(ev)
        }
        const waiter = (ev: FleetMessage[]) => finish(ev)
        // the caller hung up (interrupted, restarted): stop waiting so news is not handed to nobody
        const onAbort = () => finish([])
        const timer = setTimeout(() => finish([]), ms)
        waiters.set(m.id, waiter)
        if (signal?.aborted) onAbort()
        else signal?.addEventListener('abort', onAbort)
      })
      if (signal?.aborted) {
        // arrived as the connection closed: keep it for the next fleet_wait, or to be typed in
        for (const x of events) x.delivered = false
        if (events.length) changed(s)
        return text('')
      }
      if (!events.length) {
        const working = team().filter((x) => x.status === 'working')
        return text(working.length ? `Nothing new yet. Still working: ${working.map((x) => x.name).join(', ')}. Call fleet_wait again.` : 'Nothing new, and nobody is working.')
      }
      changed(s)
      return text(events.map((x) => render(s, x)).join('\n\n'))
    }
    case 'fleet_report': {
      if (!lead) return fail('You have no lead.')
      let commitNote = ''
      if (m.role === 'worker' && m.branch) {
        const add = await addAll(m.cwd)
        if (!add.ok) trouble(s, `${m.name}'s changes could not be staged: ${add.err.slice(0, 160)}. They are still in ${m.cwd}.`)
        const dirty = !(await git(m.cwd, ['diff', '--cached', '--quiet'])).ok
        if (dirty) {
          // subject from the worker's own summary (what changed), body keeps the task it was given
          const summary = String(a.summary).trim()
          const subject = (summary.split('\n')[0] ?? '').replace(/^[-*•\s]+/, '').replace(/\.$/, '').slice(0, 72) || 'Work from ' + m.name
          const c = await git(m.cwd, ['commit', '-m', `${subject}\n\n${summary.slice(0, 2000)}\n\nTask: ${m.task?.slice(0, 500) ?? ''}\nBy ${m.name} (Fleetboard team)`])
          commitNote = c.ok ? ` Committed on ${m.branch}.` : ` (commit failed: ${c.err.slice(0, 200)})`
          // the lead is a model: without this the user never hears that the work was not saved
          if (!c.ok) trouble(s, `${m.name}'s work could not be committed: ${c.err.slice(0, 160)}. It is still in ${m.cwd}.`)
        } else commitNote = ' No file changes.'
      }
      m.status = 'reported'
      m.report = String(a.summary)
      const t = s.tasks.find((x) => x.owner === m.id)
      if (t) stampTask(t, a.status === 'blocked' ? 'blocked' : a.status === 'changes' ? 'review' : m.role === 'reviewer' ? t.status : 'review', Date.now())
      post(s, { from: m.id, to: lead.id, kind: 'report', text: `(${a.status}) ${a.summary}${commitNote}` })
      return text(`Reported to ${lead.name}.${commitNote} Stay available: the lead may send follow-ups.`)
    }
    case 'fleet_merge': {
      const w = findMember(s, a.worker)
      if (!w?.branch) return fail('That worker has no branch to merge.')
      const stray = await strayFolder(m.cwd)
      if (stray) return fail(`Not merged: ${stray}`)
      // the commit that is checked is the commit that is merged, whatever the worker commits meanwhile
      const at = await commitOf(m.cwd, w.branch)
      if (!at) return fail(`Not merged: ${w.name}'s branch ${w.branch} is not a commit git can find.`)
      // before the merge, so a refusal leaves the lead's worktree as it was
      const d = await wouldTouch(m.cwd, at)
      if (!d.ok) return fail(`Not merged: ${w.name}'s changes could not be checked before merging: ${d.error}`)
      const refusal = excludedRefusal(w.name, d.files, s.charter?.wontTouch, s.repoPrefix)
      if (refusal) return fail(refusal)
      const why = (await linkInTheWay(m.cwd, d.files, d.tree || at)) || (await submoduleInTheWay(m.cwd, d.files, d.tree || at))
      if (why) return fail(`Not merged: ${why}`)
      const local = await ignoredInTheWay(m.cwd, d.files, d.tree || at).catch((e: Error) => e)
      if (local instanceof Error) return fail(local.message)
      if (local.length) return fail(`Not merged: ${wouldOverwrite(local)} merge again.`)
      // the Lead's own, which it may be settling. Git would refuse, and what is taken back below is only what this call began
      const busy = await unfinishedOperation(m.cwd)
      if (busy) return fail(`Not merged: your worktree is in the middle of ${busy}. Finish or abort it, then merge again.`)
      const ends = await foretold(m.cwd, at, d)
      if (ends.error) return fail(`Not merged: ${w.name}'s changes could not be checked before merging: ${ends.error.slice(0, 300)}`)
      const failed = (files: string[], why: string, left = '') => fail(`Merge failed${files.length ? `; conflicts in: ${files.join(', ')}` : `: ${why}`}. Ask ${w.name} to fix it with fleet_send.${left}`)
      if (ends.conflicts) return failed(ends.conflicts, 'it would end in a conflict')
      const here = ends.here ?? (await uncommitted(m.cwd, { ...d, tree: ends.tree }))
      if (here) return fail(`Not merged: ${here}`)
      // -m, or the merge commit would be named after the sha rather than the branch it came from
      const r = await git(m.cwd, ['merge', '--no-ff', '--no-edit', '-m', `Merge ${w.branch}`, at])
      if (!r.ok) {
        const conflicts = (await git(m.cwd, ['diff', '--name-only', '--diff-filter=U'])).out
        const left = await takeBack(m.cwd, ends.tree, 'your worktree')
        return failed(conflicts.split('\n').filter(Boolean), r.err.slice(0, 400), left && ` ${left[0]!.toUpperCase()}${left.slice(1)}`)
      }
      w.status = 'merged'
      const t = s.tasks.find((x) => x.owner === w.id)
      if (t) stampTask(t, 'done', Date.now())
      ctx.emit('fleet:traffic', { from: w.id, to: m.id, kind: 'merge' })
      changed(s)
      // merged work has landed in the integration worktree: the one moment the charter's check can answer differently
      void runCheck(s, 'merge')
      const stat = (await git(m.cwd, ['diff', '--stat', 'HEAD~1', 'HEAD'])).out.split('\n').pop()
      return text(`Merged ${w.name}'s work into ${m.branch}: ${stat}`)
    }
    case 'fleet_dismiss': {
      const w = findMember(s, a.member)
      if (!w || w.id === m.id) return fail('No such member.')
      await dismiss(s, w, w.status === 'merged' ? 'merged' : 'keep')
      return text(`${w.name} dismissed.`)
    }
    case 'fleet_ask_user': {
      // trimmed as the phone trims its answer, which must equal one of them
      const options = (a.options ?? []).map((o: unknown) => String(o).trim()).filter(Boolean).slice(0, 4)
      const notes = Array.isArray(a.notes) ? a.notes.slice(0, options.length).map((n: unknown) => String(n ?? '').slice(0, 160)) : undefined
      const rec = a.recommended == null ? -1 : options.findIndex((o: string) => o.toLowerCase() === String(a.recommended).trim().toLowerCase())
      const ask: FleetAsk = { id: uid('ask'), from: m.id, question: String(a.question), options, at: Date.now(), ...(notes?.some(Boolean) ? { notes } : {}), ...(rec >= 0 ? { recommended: rec } : {}) }
      s.asks.push(ask)
      changed(s)
      ctx.emit('fleet:asked', ask)
      const answer = await new Promise<string | null>((resolve) => {
        const finish = (v: string | null) => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          if (askWaiters.get(ask.id) === waiter) askWaiters.delete(ask.id)
          resolve(v)
        }
        const waiter = (v: string) => finish(v)
        // without a listener, the answer is posted to the lead as a message (fleet:answer)
        const onAbort = () => finish(null)
        const timer = setTimeout(() => finish(null), WAIT_CAP_MS)
        askWaiters.set(ask.id, waiter)
        if (signal?.aborted) onAbort()
        else signal?.addEventListener('abort', onAbort)
      })
      return text(answer ? `The user chose: ${answer}` : 'No answer yet. Carry on with anything that does not depend on it; the answer will be delivered to you when they choose.')
    }
    case 'fleet_status': {
      const members = Object.values(s.members).filter((x) => x.status !== 'closed' && (x.id === (lead?.id ?? m.id) || x.leadId === (lead?.id ?? m.id)))
      const lines = members.map((x) => `- ${x.name} (${x.role}, ${x.agentId}): ${x.status}, console ${ctx.ptys.status(x.id) ?? 'stopped'}${x.task ? ` - ${x.task}` : ''}`)
      const plan = s.tasks.map((t, i) => `${i + 1}. [${t.status}] ${t.title}${t.owner ? ` (${labelOf(s, t.owner)})` : ''}`)
      return text(`Team:\n${lines.join('\n')}\n\nPlan:\n${plan.join('\n') || '(none)'}`)
    }
    case 'fleet_finish': {
      // a team from before these were counted has its card to count from, asked before this call makes its own
      m.cards ??= s.ready ? 1 : 0
      const verified = a.verified ? String(a.verified).slice(0, 200) : undefined
      if (!m.branch) {
        s.ready = { leadId: m.id, branch: '', summary: String(a.summary), commits: 0, files: [], at: Date.now(), ...(verified ? { verified } : {}) }
      } else {
        // one commit for everything the card says, and for what Merge later merges
        const head = await commitOf(m.cwd, m.branch)
        if (!head) return fail(`Your branch ${m.branch} is not a commit git can find.`)
        const range = await cardRange(s, m, head)
        const count = await git(m.cwd, ['rev-list', '--count', `${m.base ?? `${head}~1`}..${head}`])
        // git quotes a name that is not ASCII otherwise: the card would show it that way, and no exclusion would match it
        const names = await git(m.cwd, ['diff', '--name-only', '-z', '--ignore-submodules=none', range])
        const lines = await git(m.cwd, ['-c', 'core.quotepath=off', 'diff', '--numstat', '--ignore-submodules=none', range])
        // a card made of these would say that there is nothing to merge
        const failed = [count, names, lines].find((r) => !r.ok)
        if (failed) return fail(`No Ready card was made: what is on ${m.branch} could not be read (${failed.err.slice(0, 300)}).`)
        const commits = Number(count.out) || 0
        const files = names.out.split('\0').filter(Boolean)
        const stat = numstat(lines.out)
        const [from, to] = range.split('..') as [string, string]
        const { risks, risksUnread } = await readyRisks(m.cwd, from, head, stat, to)
        const hasRemote = (await git(m.cwd, ['remote', 'get-url', 'origin'])).ok
        // discarded or merged while git was asked: a card would offer to merge work the user is done with
        if (gone()) return fail(LEFT)
        s.ready = { leadId: m.id, branch: m.branch, summary: String(a.summary), commits, files, head, range, stat, risks, risksUnread, at: Date.now(), hasRemote, ...(verified ? { verified } : {}) } as FleetReady
        // an upload for the card before this one: that is not pushed any more (openPr), and this one would have to wait for it
        void endUpload(m.cwd)
      }
      const observed = s.check?.runs.at(-1)
      if (s.ready && observed && s.check && s.check.command === s.charter?.doneWhen) {
        s.ready.evidence = { command: s.check.command, run: { ...observed } }
      }
      m.cards++
      m.status = 'reported'
      changed(s)
      ctx.emit('fleet:ready', s.ready)
      return text('The user now sees a Ready card with your summary and a Merge button. Stay available for follow-ups.')
    }
  }
  return fail(`Unknown tool ${name}`)
}

async function dismiss(s: FleetState, m: FleetMember, branch: 'merged' | 'force' | 'keep') {
  // closed first: the console's exit that follows is expected, not news for the lead
  m.status = 'closed'
  ctx.emit('fleet:removeConsoles', [m.id])
  // its worktree and Gemini home go once its CLI has ended: one still shutting down would write its
  // session into them again (Gemini CLI saves on SIGHUP)
  await ctx.ptys.stop(m.id)
  await removeWorktree(s, m, branch)
  try {
    if (m.agentId === 'gemini') removeGeminiTeamHome(m.id)
    if (m.agentId === 'antigravity' || m.agentId === 'freebuff') removeAgentProfile(m.agentId, m.id)
  } catch (e) {
    // one that is still held stays, and the member and the rest of its team are dismissed all the same
    logError('fleet', 'Could not remove stopped agent profile: ' + String(e))
  }
  try {
    fs.rmSync(mcpFile(m.id), { force: true })
  } catch (e) {
    logError('fleet', `Could not remove the MCP config of a stopped member, ${mcpFile(m.id)}: ${String(e)}`)
  }
  changed(s)
}

// ---------------------------------------------------------------- MCP over HTTP (JSON-RPC, streamable HTTP without streams)

async function handleRpc(callerId: string, msg: any, signal?: AbortSignal): Promise<any | null> {
  const reply = (result: any) => ({ jsonrpc: '2.0', id: msg.id, result })
  if (msg.id === undefined || msg.id === null) return null // notification
  switch (msg.method) {
    case 'initialize':
      return reply({
        protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'fleetboard', version: '1.0.0' },
        instructions: 'Fleetboard team tools: plan, delegate to workers, message, wait for reports, merge, and hand off to the user.'
      })
    case 'ping':
      return reply({})
    case 'tools/list': {
      const role = memberOf(callerId)?.m.role ?? 'worker'
      return reply({ tools: TOOLS.filter((t) => t.roles.includes(role)).map(({ roles: _r, ...t }) => t) })
    }
    case 'tools/call': {
      try {
        return reply(await callTool(callerId, msg.params?.name, msg.params?.arguments ?? {}, signal))
      } catch (e) {
        return reply(fail(`Fleet error: ${String(e)}`))
      }
    }
    default:
      return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } }
  }
}

function startServer(): Promise<number> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const m = /^\/mcp\/([^/?]+)\/?(?:\?|$)/.exec(req.url ?? '')
      if (!m) return res.writeHead(404).end()
      const [, encoded = ''] = m
      let caller = encoded
      try {
        caller = decodeURIComponent(encoded)
      } catch {
        /* use as is */
      }
      const token = /^Bearer (\S+)$/.exec(String(req.headers.authorization ?? ''))?.[1]
      if (!sameSecret(token, memberToken(caller)) || refuse(req, port, { json: true })) {
        req.resume()
        return res.writeHead(403).end()
      }
      if (req.method === 'GET') return res.writeHead(405, { Allow: 'POST' }).end()
      if (req.method === 'DELETE') return res.writeHead(200).end()
      if (req.method !== 'POST') return res.writeHead(405).end()
      const chunks: Buffer[] = []
      let size = 0
      // a long call (fleet_wait, fleet_ask_user) must notice when its caller goes away
      const hangup = new AbortController()
      res.on('close', () => {
        if (!res.writableFinished) hangup.abort()
      })
      let tooBig = false
      // bytes until the end, decoded once: a character split across two chunks was garbled when each
      // chunk was turned into a string on its own
      req.on('data', (d: Buffer) => {
        if (tooBig) return
        size += d.length
        chunks.push(d)
        if (size > MAX_BODY) {
          tooBig = true
          chunks.length = 0
          res.writeHead(413, { Connection: 'close' }).end()
          req.resume()
        }
      })
      req.on('end', async () => {
        if (tooBig) return
        let parsed: any
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {
          return res.writeHead(400).end()
        }
        const batch = Array.isArray(parsed)
        const messages: unknown[] = batch ? parsed : [parsed]
        // `null`, a number, a string: no message at all. It used to throw reading `.id` in handleRpc,
        // inside this handler, which left the request unanswered and the rejection unhandled
        if (!messages.length || messages.some((x) => !x || typeof x !== 'object' || Array.isArray(x))) return res.writeHead(400).end()
        try {
          const out = (await Promise.all(messages.map((x) => handleRpc(caller, x, hangup.signal)))).filter(Boolean)
          if (hangup.signal.aborted) return
          if (!out.length) return res.writeHead(202).end()
          res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': encoded })
          res.end(JSON.stringify(batch ? out : out[0]))
        } catch (e) {
          logError('fleet', e)
          if (!res.headersSent) res.writeHead(500).end()
        }
      })
    })
    // No limit on a request as a whole: fleet_wait and fleet_ask_user hold one open for as long as it
    // takes. The headers, though, come before the token is checked, and any program on the machine can
    // open a connection: one that never finishes sending them is let go after a while.
    server.requestTimeout = 0
    server.headersTimeout = 30_000
    server.keepAliveTimeout = 600_000
    // no loopback to listen on: the app starts without teams (port 0) rather than wait for ever
    server.once('error', (e) => {
      logError('fleet', `the team server could not listen, so teams cannot start: ${e.message}`)
      resolve(0)
    })
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port))
  })
}

// ---------------------------------------------------------------- renderer IPC

/** Team consoles started (or restarted) by this run of the app. */
const startedThisRun = new Set<string>()
/** Team consoles whose process ended mid-task during this run. */
const stoppedThisRun = new Set<string>()

/**
 * A team console started again after the app restarted, while its work was unfinished. The CLI is
 * back (its conversation resumed, or fresh) but sitting at its prompt: its turn was cut off with the
 * old app. Queue a briefing, typed in when it is ready, so the team picks up where it was.
 */
function memberStarted(req: PtySpawnRequest) {
  if (startedThisRun.has(req.id)) return
  startedThisRun.add(req.id)
  const found = memberOf(req.id)
  if (!found) return
  const { s, m } = found
  const lead = m.leadId ? s.members[m.leadId] : undefined
  // a worker that died and was reported to its lead, brought back by the user: it carries on
  if (m.role !== 'lead' && m.status === 'reported' && m.report?.startsWith('Console exited') && lead && lead.status !== 'closed') {
    m.status = 'working'
    m.report = undefined
    const t = s.tasks.find((x) => x.owner === m.id)
    if (t) stampTask(t, 'doing', Date.now())
    post(s, { from: m.id, to: lead.id, kind: 'message', text: `${m.name}'s console was restarted; it carries on with its task and will report when done.` })
  }
  if (m.status !== 'working' && m.status !== 'starting') return
  const what = stoppedThisRun.delete(m.id) ? 'Your console was restarted after it stopped.' : 'Fleetboard was restarted.'
  const how = `${what} ${req.resume ? 'Your conversation was restored, but your last step was cut off.' : 'Your previous conversation was not restored.'}`
  if (m.role === 'lead') {
    const crew = Object.values(s.members).filter((x) => x.leadId === m.id && x.status !== 'closed')
    const team = crew.length ? crew.map((x) => `${x.name} (${x.role}): ${x.status === 'working' ? 'still working' : x.status}`).join('; ') : 'nobody started yet'
    post(s, { from: 'user', to: m.id, kind: 'system', text: (m.agentId === 'claude' ? '' : leadPrompt(m).replace(/\\n/g, ' ') + ' ') + leadRestartNote({ how, team, task: m.task ?? '', charter: s.charter, resume: !!req.resume }) })
  } else {
    post(s, { from: m.leadId ?? 'user', to: m.id, kind: 'system', text: `[Fleet] ${how} Carry on with your task. ${briefFor(m, lead, s.charter?.wontTouch)}` })
  }
}

/**
 * A member's console ended before it reported (crashed, killed, closed from the board). Tell its lead
 * so the team doesn't wait forever; the work so far stays in the member's worktree.
 */
function memberExited(id: string, code: number | undefined, appClosing: boolean) {
  if (appClosing) return
  const found = memberOf(id)
  if (!found) return
  const { s, m } = found
  if (m.status !== 'working' && m.status !== 'starting') return
  // started again by hand (Restart / Resume on its tile), it gets briefed like after an app restart
  startedThisRun.delete(id)
  stoppedThisRun.add(id)
  // a lead that stopped is shown to the user in the Inbox (its console status is "exited")
  const lead = m.leadId ? s.members[m.leadId] : undefined
  if (!lead || lead.status === 'closed') return
  const how = code ? ` (exit code ${code})` : ''
  m.status = 'reported'
  m.report = `Console exited${how} before reporting.`
  const t = s.tasks.find((x) => x.owner === m.id)
  if (t) stampTask(t, 'blocked', Date.now())
  const work = m.role === 'worker' && m.branch ? ` Anything it changed is uncommitted in its worktree (branch ${m.branch}).` : ''
  post(s, { from: m.id, to: lead.id, kind: 'report', text: `(blocked) ${m.name}'s console exited${how} before it reported.${work} Start a new ${m.role} if the task still needs doing.` })
}

/**
 * A console closed while it was starting: it never ran, so no exit follows. For a member that was starting
 * again its Lead is told as if it had ended, or it would keep its place. A first start is startConsole's.
 */
export function startCancelled(id: string) {
  if (!startedThisRun.has(id)) memberExited(id, undefined, false)
}

export async function register(c: MainContext) {
  ctx = c
  loadAll()
  ctx.ptys.onExit(memberExited)
  ctx.ptys.onSpawn(memberStarted)
  void findClaudeConfig()
  port = await startServer()
  // kept and unref'd, the way pty.ts and remote.ts handle theirs. Without this they go on ticking
  // through dispose(), typing queued messages into consoles that are being torn down, and a live
  // timer is on its own enough to hold the process open.
  for (const [fn, ms] of [
    [deliverTick, 700],
    [trustTick, 900]
  ] as const) {
    const t = setInterval(fn, ms)
    t.unref?.()
    ticks.push(t)
  }
  startLive({ ctx, teams: () => states.values(), changed, trees: treesDir })

  const { ipc } = ctx
  ipc.handle('fleet:verifyReady', async (_e, projectId: string, head: string) => {
    const s = states.get(projectId)
    const ready = s?.ready
    const lead = ready && s?.members[ready.leadId]
    const command = s?.charter?.doneWhen
    if (!s || !ready || !lead || !head || ready.head !== head) throw new Error('The Ready card changed; look again')
    if (!command || !commandLike(command)) throw new Error('The charter has no runnable completion check')
    if (verifications.has(projectId) || s.check?.running) throw new Error('A verification is already running')
    const currentHead = await git(lead.cwd, ['rev-parse', '--verify', 'HEAD^{commit}'])
    if (!currentHead.ok || currentHead.out.trim() !== head) throw new Error('The integration branch changed; ask the Lead for a new Ready card')
    const controller = new AbortController()
    verifications.set(projectId, controller)
    try {
      const run = await observeCheck(s, lead.cwd, command, head, controller.signal)
      if (controller.signal.aborted || s.ready !== ready) throw new Error('The Ready card changed during the check; look again')
      ready.evidence = { command, run }
      changed(s)
      return ready.evidence
    } finally { if (verifications.get(projectId) === controller) verifications.delete(projectId) }
  })
  // The folder a team works in arrives over IPC like goal:check's: only an absolute folder Fleetboard
  // may use (roots.ts). Kept as the renderer wrote it (forward slashes on Windows, like every path the
  // team state already holds) once it has passed.
  const teamFolder = (p: unknown, what: string): string | null => (typeof p === 'string' && path.isAbsolute(p) && allowedPath(p, what) ? p : null)
  ipc.handle('fleet:state', (_e, projectId: string, projectPath?: string) => state(projectId, teamFolder(projectPath, 'fleet:state') ?? ''))
  ipc.handle('fleet:startLead', (_e, opts: StartLeadRequest) => {
    const projectPath = teamFolder(opts?.projectPath, 'fleet:startLead')
    if (!projectPath) throw new Error(outsideMessage(opts?.projectPath))
    return startLead({ ...opts, projectPath })
  })
  /** whether a team in this folder works in worktrees of its own (a repository with a commit) */
  ipc.handle('fleet:isolation', async (_e, folder: string): Promise<'worktrees' | 'no-commits' | 'no-repo'> => {
    const projectPath = teamFolder(folder, 'fleet:isolation')
    if (!projectPath) return 'no-repo'
    if ((await git(projectPath, ['rev-parse', '--verify', 'HEAD'])).ok) return 'worktrees'
    return (await git(projectPath, ['rev-parse', '--git-dir'])).ok ? 'no-commits' : 'no-repo'
  })
  ipc.handle('fleet:ack', (_e, reqId: string, v: { name?: string }) => {
    acks.get(reqId)?.(v ?? {})
    acks.delete(reqId)
  })
  /**
   * A member a message can still reach: on its team, with a console running or being started (one that
   * is starting, busy or paused gets it when it is ready). For anyone else the handlers below answer false and queue nothing, because
   * the board says "Sent" on a true.
   */
  const reachable = (id: string) => {
    const f = memberOf(id)
    if (!f || f.m.status === 'closed') return null
    const status = ctx.ptys.status(id)
    return (status && status !== 'exited') || ctx.ptys.isStarting(id) ? f : null
  }
  /** The user writes to a team member (usually the lead). */
  ipc.handle('fleet:userMessage', (_e, toId: string, text: string) => {
    const f = reachable(toId)
    if (!f) return false
    post(f.s, { from: 'user', to: toId, kind: 'goal', text })
    return true
  })
  ipc.handle('fleet:fromGitHub', (_e, toId: string, text: string) => {
    const f = reachable(toId)
    if (!f) return false
    post(f.s, { from: GITHUB, to: toId, kind: 'message', text: String(text) })
    return true
  })
  ipc.handle('fleet:answer', (_e, askId: string, answer: string) => answerAsk(askId, answer))
  /** The user switches the charter's live check off or on. Off also ends a run in flight; on runs it now. */
  ipc.handle('fleet:checkOff', (_e, projectId: string, off: boolean) => {
    const s = states.get(projectId)
    if (!s?.charter?.doneWhen) return false
    s.check = { ...(s.check ?? { command: s.charter.doneWhen, runs: [] }), off: !!off }
    if (!s.check.off) delete s.check.off
    if (off) {
      stopCheck(projectId)
      delete s.check.running
    }
    changed(s)
    if (!off) void runCheck(s, 'user')
    return true
  })
  /** The user runs the charter's check now, on whatever the team has merged so far. */
  ipc.handle('fleet:runCheck', (_e, projectId: string) => {
    const s = states.get(projectId)
    if (!s?.charter?.doneWhen) return false
    void runCheck(s, 'user')
    return true
  })
  ipc.handle('fleet:diff', async (_e, projectId: string, file?: string, commit?: string) => {
    const s = states.get(projectId)
    const lead = s?.ready ? s.members[s.ready.leadId] : undefined
    if (!s || !lead?.branch) return ''
    // what Merge would bring in: the card's commit, not whatever the Lead has committed since
    const head = s.ready!.head ?? 'HEAD'
    // or what one commit that the card names did
    if (commit) return s.ready!.risks?.some((r) => r.commit === commit) ? shownDiff(lead.cwd, `${commit}~1..${commit}`, file) : ''
    return shownDiff(lead.cwd, s.ready!.range ?? `${lead.base ?? `${head}~1`}..${head}`, file)
  })
  ipc.handle('fleet:mergeReady', (_e, projectId: string, head?: string) => mergeReady(projectId, typeof head === 'string' ? head : undefined))
  ipc.handle('fleet:revertMerge', (_e, projectId: string, commit: string) => revertMerge(projectId, String(commit)))
  // a card saved by an older version. The branch may have moved on since, and nobody was shown that
  const NO_HEAD = 'This card does not say which commit it is for, so nothing was pushed. Have the team finish again, and open the pull request from its new card.'
  /** What the user reads before they press "Open draft PR". */
  ipc.handle('fleet:beforePr', async (_e, projectId: string) => {
    const s = states.get(projectId)
    const lead = s?.ready ? s.members[s.ready.leadId] : undefined
    if (!s || !lead?.branch) throw new Error('Nothing to open a PR for.')
    const head = s.ready!.head
    if (!head) throw new Error(NO_HEAD)
    const into = await intoBranch(s.projectPath)
    const push = await beforePush(lead.cwd, s.ready!.range?.split('..')[0] ?? lead.base ?? `${head}~1`, head)
    if (!push.to.length) throw new Error('This repository has no origin to push to.')
    return { into, ...push }
  })
  /** Push the team's branch and open a draft PR whose description is the lead's summary: the card and the branch the user was asked about. */
  const opening = new Set<string>()
  ipc.handle('fleet:openPr', async (_e, projectId: string, head: string | undefined, into: string) => {
    // an upload can take long, and the button can be pressed again meanwhile
    if (opening.has(projectId)) return { ok: false, error: "The pull request for this team's work is already being opened. Nothing was pushed a second time." }
    opening.add(projectId)
    try {
      return await openPr(projectId, head, into)
    } finally {
      opening.delete(projectId)
    }
  })
  const openPr = async (projectId: string, head: string | undefined, shown: string) => {
    const s = states.get(projectId)
    const ready = s?.ready
    const lead = ready ? s.members[ready.leadId] : undefined
    if (!ready || !lead?.branch) return { ok: false, error: 'Nothing to open a PR for.' }
    // as Merge does: the card the user confirmed, and not one that took its place while they were asked
    if (head !== ready.head) return { ok: false, error: 'The Ready card changed since you looked at it. Check it again, then open the pull request.' }
    // the card's commit, as Merge would take: a commit the Lead made after finishing is not in it
    const at = ready.head
    if (!at) return { ok: false, error: NO_HEAD }
    const gone = () => s.ready !== ready || lead.status === 'closed' || closing.has(lead.id) || merging.has(projectId)
    const meanwhile = { ok: false, error: 'Nothing was pushed: meanwhile this work was merged or discarded, or the team finished again. If its card is still there, look at it and try again.' }
    const into = await intoBranch(s.projectPath, shown).catch((e: Error) => e)
    if (into instanceof Error) return { ok: false, error: into.message }
    // right before the upload too: a Discard that came earlier has found none to end
    if (gone()) return meanwhile
    const held = await uploadLfs(lead.cwd, at, (message) => trouble(s, message, 'info'), 'have the Lead commit it and finish again')
    if (gone()) return meanwhile
    if (held) return { ok: false, error: held }
    const summary = ready.summary.trim()
    const title = ((summary.split('\n')[0] ?? '').replace(/^[-*#\s]+/, '').slice(0, 72) || lead.task?.slice(0, 72) || lead.branch).replace(/\.$/, '')
    const body = `${summary}\n\n---\nGoal: ${lead.task ?? ''}\n\nBuilt by a Fleetboard team (${lead.name} and ${Object.values(s.members).filter((x) => x.leadId === lead.id).length} helpers). ${ready.commits} commits, ${ready.files.length} files.`
    const r = await openDraft(lead.cwd, at, lead.branch, into, title, body)
    if ('error' in r) return { ok: false, error: r.error }
    ready.prUrl = r.url
    changed(s)
    return { ok: true, url: r.url }
  }
  /** Close the team. A pushed branch (PR) is kept; an empty report-only branch is deleted. */
  ipc.handle('fleet:done', async (_e, projectId: string) => {
    const s = states.get(projectId)
    if (!s?.ready) return false
    const lead = s.members[s.ready.leadId]
    if (!lead) return false
    await dismissTeam(s, lead, s.ready.prUrl || s.ready.commits || (await commitsSinceReady(s, lead)) ? 'keep' : 'force')
    return true
  })
  ipc.handle('fleet:discard', async (_e, projectId: string, leadId?: string) => {
    const s = states.get(projectId)
    const lead = leadId ? s?.members[leadId] : s?.ready ? s.members[s.ready.leadId] : Object.values(s?.members ?? {}).find((m) => m.role === 'lead' && m.status !== 'closed')
    if (!s || !lead) return false
    await dismissTeam(s, lead, 'force')
    return true
  })
}

/** The user's answer to a lead's question (the Inbox on the board or a phone). */
/**
 * `fromOptions`: the answer must be one the Lead offered, when it offered any (the phone has no free
 * text). `projectId`: only a question in that project (the phone shows the open one).
 */
export function answerAsk(askId: string, answer: string, opts: { fromOptions?: boolean; projectId?: string } = {}): boolean {
  for (const s of states.values()) {
    if (opts.projectId !== undefined && s.projectId !== opts.projectId) continue
    const ask = s.asks.find((a) => a.id === askId)
    if (!ask) continue
    if (ask.answer) return false
    if (opts.fromOptions && ask.options.length && !ask.options.includes(answer)) return false
    ask.answer = answer
    const w = askWaiters.get(askId)
    if (w) {
      askWaiters.delete(askId)
      w(answer)
    } else post(s, { from: 'user', to: ask.from, kind: 'answer', text: `The user answered "${ask.question}": ${answer}` })
    changed(s)
    return true
  }
  return false
}

/** What the user's checkout is in the middle of (a merge, a rebase…), if anything. */
export async function unfinishedOperation(cwd: string): Promise<string | null> {
  const ops: [string, string][] = [
    ['MERGE_HEAD', 'a merge'],
    ['rebase-merge', 'a rebase'],
    ['rebase-apply', 'a rebase'],
    ['CHERRY_PICK_HEAD', 'a cherry-pick'],
    ['REVERT_HEAD', 'a revert']
  ]
  for (const [name, what] of ops) {
    const p = (await git(cwd, ['rev-parse', '--git-path', name])).out
    if (p && fs.existsSync(path.resolve(cwd, p))) return what
  }
  return null
}

/**
 * What a merge or an Undo that has failed was to write: each file in which `tree` differs from the last commit. `here`: there
 * is a file now. One that the last commit does not have, `isNew`, was not there before (uncommitted, ignoredInTheWay).
 */
async function toWrite(cwd: string, tree: string) {
  const top = workTree(cwd)
  const list = async (...args: string[]) => (await git(cwd, args)).out.split('\0').filter(Boolean)
  const had = new Set((await list('ls-tree', '-r', '-z', '--name-only', '--full-tree', 'HEAD')).map(same))
  const raw = await list('diff-tree', '-r', '-z', '--ignore-submodules=none', 'HEAD', tree)
  return raw.flatMap((e, i) => {
    if (i % 2) return []
    const [was, mode, , id] = e.slice(1).split(' ') as [string, string, string, string]
    const name = raw[i + 1]!
    let at: fs.Stats | null = null
    try {
      at = fs.lstatSync(path.join(top, name))
    } catch {} // nothing there
    const isNew = was === '000000'
    // a folder is no file, but for a submodule. And one whose name has only another case now is the one the last commit has
    return [{ name, isNew, id, entry: `${mode} ${id}\t${name}\0`, here: !!at && (was === '160000' || !at.isDirectory()) && !(isNew && had.has(same(name))) }]
  })
}

/** Those of `files` that are in the index as `tree` has them. */
async function inIndex(top: string, tree: string, files: Awaited<ReturnType<typeof toWrite>>): Promise<string[]> {
  const r = await git(top, ['diff', '--cached', '--name-only', '-z', '--ignore-submodules=none', tree])
  const others = new Set(r.out.split('\0'))
  return files.filter((f) => r.ok && !others.has(f.name)).map((f) => f.name)
}

/**
 * Puts back what a merge or an Undo that has failed has written: '', or what is not as it was. Where git cannot write a file,
 * as when another program has it open, an Undo leaves the others written. So does a merge that ends right there, over a folder
 * that a file takes the place of. Any other puts them back itself. The next try would be refused over them.
 *
 * Each file was as the last commit has it (uncommitted). So one that is as `tree` has it now, or gone, git has written, and
 * nobody else since. Those go into an index as if git had finished, and `reset --merge` takes back what is there. It does not
 * write over a file that is not as the index has it. The same where an Undo was all written and the commit could not be
 * made, as without a signature: git does not call that a revert in progress, and has no --abort for it.
 *
 * That index is a copy. `reset --merge` throws out all that is staged, and someone can have staged something since git
 * stopped. In the real one only what git has put there is put back.
 *
 * A file that an Undo has brought is taken away again. One that a merge has is named, for the user to move. `written`: git had
 * written it all, so what is not back is named also where nothing is left that is as git has made it.
 */
async function putBack(cwd: string, tree: string, undo = false, written = false): Promise<string> {
  const top = workTree(cwd)
  const files = await toWrite(top, tree)
  const its = await inIndex(top, tree, files)
  if (its.length) {
    const r = await git(top, ['reset', '-q', '--pathspec-from-file=-', '--pathspec-file-nul'], its.join('\0'), { env: { GIT_LITERAL_PATHSPECS: '1' } })
    if (!r.ok) return `what git had begun is still staged in your checkout: it could not be taken back (${r.err}). Run "git reset --merge" there yourself.`
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-index-'))
  const own = { env: { GIT_INDEX_FILE: path.join(dir, 'index') } }
  const asHead = async () => {
    const r = await git(top, ['read-tree', '--reset', 'HEAD'], undefined, own)
    if (!r.ok) throw new Error(r.err)
  }
  let left: typeof files
  try {
    fs.copyFileSync(path.resolve(top, (await git(top, ['rev-parse', '--git-path', 'index'])).out), own.env.GIT_INDEX_FILE)
    await asHead()
    const other = await git(top, ['diff', '--name-only', '-z', '--ignore-submodules=none', tree], undefined, own)
    const differs = new Set(other.out.split('\0'))
    const brought = files.filter((f) => f.isNew && f.here).map((f) => f.name)
    const ids = new Map<string, string>()
    for (let i = 0; undo && i < brought.length; i += 50) {
      const some = brought.slice(i, i + 50)
      const r = await git(top, ['hash-object', '--', ...some])
      if (r.ok) r.out.split('\n').forEach((id, n) => ids.set(some[n]!, id))
    }
    const done = files.filter((f) => (f.isNew ? ids.get(f.name) === f.id : !f.here || (other.ok && !differs.has(f.name))))
    if (!written && !its.length && !done.length && !brought.length) return ''
    await git(top, ['update-index', '-z', '--index-info'], done.map((f) => f.entry).join(''), own)
    // until git has looked at them, each counts as changed since
    await git(top, ['update-index', '-q', '--refresh'], undefined, own)
    if (!(await git(top, ['reset', '--merge'], undefined, own)).ok) await asHead()
    // a submodule stays at the commit it is at, whatever git merges or undoes around it
    const now = await git(top, ['diff', '--name-only', '-z', '--ignore-submodules=all', 'HEAD'], undefined, own)
    const changed = new Set(now.out.split('\0'))
    left = (await toWrite(top, tree)).filter((f) => (f.isNew ? f.here : !now.ok || changed.has(f.name)))
    await git(top, ['update-index', '-q', '--refresh'])
  } catch (e) {
    return `what git had begun could not be taken back (${(e as Error).message}). Look at what "git status" names in your checkout.`
  } finally {
    try {
      removeTree(dir)
    } catch {} // a copy that stays in the temp folder is no reason not to say what is left of the user's work
  }
  const say = (isNew: boolean, what: (them: string) => string) => {
    const names = left.filter((f) => f.isNew === isNew).map((f) => f.name)
    return names.length ? ` ${names.slice(0, 5).join(', ')}${andMore(names)} ${names.length === 1 ? 'is' : 'are'} ${what(names.length === 1 ? 'it' : 'them')}.` : ''
  }
  const all = say(false, (them) => `not as in the last commit: look at ${them}, and put ${them} back with "git restore"`) + say(true, (them) => `new: move ${them} aside before you try again`)
  return all && `git stopped while it was writing.${all}`
}

/**
 * Takes back a merge that this app started and git did not finish: a commit that could not be signed, or a conflict that
 * nobody saw coming (mergedTree). '', or what to say where that did not work. One that git refused to start left nothing to
 * take back, and `--abort` is not a command to run on a state that is someone else's.
 *
 * `tree` is what it was to make: see putBack, for one that failed while git was writing. And for any that is in no conflict:
 * it is all written and staged, but for the commit, and `--abort` throws out all that is staged. While a signature waits for
 * its password, that can be a lot more than the merge, and newer work in its own files.
 */
async function takeBack(cwd: string, tree: string, where: string): Promise<string> {
  if (await unfinishedOperation(cwd)) {
    const still = (why: string) => `${where} is still in the middle of the merge, which could not be undone (${why}). Run "git merge --abort" there yourself.`
    // from the top: in a folder below git names only what is in there
    const open = await git(workTree(cwd), ['ls-files', '-u'])
    if (tree && open.ok && !open.out) {
      // before anything is put back, or the next commit could count as this merge, without what it brings
      const r = await git(cwd, ['merge', '--quit'])
      // git says nothing where it could not remove its file
      return (await unfinishedOperation(cwd)) ? still(r.err || 'git gave no reason') : putBack(cwd, tree, true, true)
    }
    const r = await git(cwd, ['merge', '--abort'])
    return r.ok ? '' : still(r.err)
  }
  return tree && putBack(cwd, tree)
}

/** Takes back a merge that failed with `err`, and says what to tell the user. `tree`: what it was to make (mergedTree). */
export async function notMerged(cwd: string, err: string, tree = ''): Promise<string> {
  const left = await takeBack(cwd, tree, 'your checkout')
  return left ? `Not merged, and ${left} The merge failed with: ${err}` : `Not merged, and your checkout is as it was: ${err}`
}

const merging = new Set<string>()

/** Merge the Ready work into the user's checkout (whatever branch it is on now), then close the team. */
/**
 * Merge the team's work into the user's checkout. `head` is the commit of the Ready card the user
 * confirmed: a card replaced since (the Lead finished again) is refused rather than merged unseen.
 */
export async function mergeReady(projectId: string, head?: string): Promise<{ ok: boolean; into?: string; error?: string; commit?: string }> {
  const s = states.get(projectId)
  if (!s?.ready) return { ok: false, error: 'Nothing is ready.' }
  if (head !== undefined && s.ready.head && head !== s.ready.head) return { ok: false, error: 'The Ready card changed since you looked at it. Check it again, then merge.' }
  // The board offers no Merge once a PR is open (closeOnly), but the phone's /api/merge reaches this
  // too: merging here would delete the branch the open PR is built on, where Done keeps it.
  if (s.ready.prUrl) return { ok: false, error: `A pull request is open for this work (${s.ready.prUrl}); merge it there, or press Done to close the team.` }
  // the desktop and the phone can both press Merge
  if (merging.has(projectId)) return { ok: false, error: 'Already merging.' }
  merging.add(projectId)
  try {
    const lead = s.members[s.ready.leadId]
    if (!lead) return { ok: false, error: 'The team has no lead to merge from.' }
    if (lead.branch) {
      // The commit the card describes: the Lead stays on after finishing and may commit again, which
      // would otherwise be merged without being seen. It is also the one checked below.
      const at = s.ready.head ?? (await commitOf(s.projectPath, lead.branch))
      if (!at) return { ok: false, error: `The team's branch ${lead.branch} is not a commit git can find, so there is nothing to merge.` }
      const stray = await strayFolder(s.projectPath)
      if (stray) return { ok: false, error: `Not merged: ${stray} The work stays on ${lead.branch}.` }
      // What the user ruled out is enforced here rather than only on the card, because this is the
      // function every client reaches: the Ready card, and the phone's /api/merge. Checked against
      // what the merge would actually bring in, not the file list the card was drawn from, which the
      // Lead may have added to since.
      const d = await wouldTouch(s.projectPath, at)
      if (!d.ok) return { ok: false, error: `The team's changes could not be checked before merging: ${d.error}` }
      const refusal = excludedMergeRefusal(d.files, s.charter?.wontTouch, s.repoPrefix)
      if (refusal) return { ok: false, error: refusal }
      const link = await linkInTheWay(s.projectPath, d.files, d.tree || at)
      if (link) return { ok: false, error: `Not merged: ${link} The work stays on ${lead.branch}.` }
      const sub = await submoduleInTheWay(s.projectPath, d.files, d.tree || at)
      if (sub) return { ok: false, error: `Not merged: ${sub} The work stays on ${lead.branch}.` }
      const local = await ignoredInTheWay(s.projectPath, d.files, d.tree || at).catch((e: Error) => e)
      if (local instanceof Error) return { ok: false, error: `${local.message} The work stays on ${lead.branch}.` }
      if (local.length) {
        const list = `${local.slice(0, 5).join(', ')}${andMore(local)}`
        return { ok: false, error: `Not merged: the team's work would overwrite ${list}, which git does not track here, without asking. Move ${local.length === 1 ? 'it' : 'them'} aside, then merge again; the work stays on ${lead.branch}.` }
      }
      const current = await git(s.projectPath, ['symbolic-ref', '-q', '--short', 'HEAD'])
      if (!current.ok) return { ok: false, error: `Your checkout is not on a branch (detached HEAD). Check out the branch to merge into, then merge again; the work stays on ${lead.branch}.` }
      // The card shows what the team did since it started. On a branch without that starting point the
      // merge would also bring in every commit between the two, which the card never showed.
      if (lead.base && !(await git(s.projectPath, ['merge-base', '--is-ancestor', lead.base, 'HEAD'])).ok) {
        const extra = Number((await git(s.projectPath, ['rev-list', '--count', `HEAD..${lead.base}`])).out) || 0
        const more = extra ? ` ${extra} commit${extra === 1 ? '' : 's'} the team started from` : ' history the team started from'
        return { ok: false, error: `Not merged: ${current.out} does not have the commit the team started from, so merging would also bring in${more}, which the card does not show. Check out the branch the team started on, or merge ${lead.branch} yourself.` }
      }
      // git would refuse anyway, and to take that back would throw away the user's own conflict resolution
      const busy = await unfinishedOperation(s.projectPath)
      if (busy) return { ok: false, error: `Your checkout is in the middle of ${busy}. Finish or abort it, then merge again; the work stays on ${lead.branch}.` }
      const ends = await foretold(s.projectPath, at, d)
      if (ends.error) return { ok: false, error: `The team's changes could not be checked before merging: ${ends.error.slice(0, 300)}` }
      if (ends.conflicts) return { ok: false, error: `Not merged: ${inConflict(ends.conflicts)} Have the team merge ${current.out} into its branch, settle that there and finish again. The work stays on ${lead.branch}.` }
      // the card was made for the branch that was checked out then. Into another one the same work can bring in more.
      // ponytail: by file. More in a file that the card does show is not noticed; for that, compare the two patches
      const range = await cardRange(s, lead, at)
      if (s.ready.range && range !== s.ready.range) {
        // a range can go back further than the merge does: past a commit that the Lead has merged and the user has made
        // anew since (an amend, a squash). What is the same here already is not changed, and with an old git nobody knows
        const here = ends.tree ? [git(s.projectPath, ['diff-tree', '-r', '--name-only', '-z', '--ignore-submodules=none', 'HEAD', ends.tree])] : []
        const [now, does] = await Promise.all([git(s.projectPath, ['diff', '--name-only', '-z', '--ignore-submodules=none', range]), ...here])
        const failed = [now, does].find((r) => r && !r.ok)
        if (failed) return { ok: false, error: `The team's changes could not be checked before merging: ${failed.err.slice(0, 300)}` }
        const card = new Set(s.ready.files)
        const changes = does && new Set(does.out.split('\0'))
        const unseen = now!.out.split('\0').filter((f) => f && !card.has(f) && (!changes || changes.has(f)))
        if (unseen.length) return { ok: false, error: `Not merged: on ${current.out} it would also change ${unseen.slice(0, 5).join(', ')}${andMore(unseen)}, which the card does not show. Have the team finish again, and merge from its new card. The work stays on ${lead.branch}.` }
      }
      const here = ends.here ?? (await uncommitted(s.projectPath, { ...d, tree: ends.tree }))
      if (here) return { ok: false, error: `Not merged: ${here} The work stays on ${lead.branch}.` }
      const before = (await git(s.projectPath, ['rev-parse', 'HEAD'])).out
      const r = await git(s.projectPath, ['merge', '--no-ff', '-m', `Merge ${lead.branch}: ${lead.task?.slice(0, 60) ?? ''}`, at])
      if (!r.ok) return { ok: false, error: await notMerged(s.projectPath, r.err.slice(0, 600) || r.out.slice(0, 600), ends.tree) }
      // the merge commit, so the Ready card can offer to undo it while it is still the tip; none when
      // the work was already in ("Already up to date" makes no commit, and HEAD is then the user's
      // own, which an Undo would revert)
      const after = (await git(s.projectPath, ['rev-parse', 'HEAD'])).out.trim()
      const commit = after && after !== before ? after : ''
      const lines = s.ready?.stat?.reduce((sum, f) => ({ add: sum.add + f.add, del: sum.del + f.del }), { add: 0, del: 0 })
      journal({
        kind: 'fleet.merge',
        text: commit ? `the team's branch ${lead.branch} was merged into ${current.out}` : `the team's branch ${lead.branch} was already in ${current.out}`,
        project: s.projectPath,
        // which commit: the night log is where you look for a merge you did not watch, and that is
        // the one thing that identifies it afterwards
        // title and lines are for the digest (shared/digest.ts); a detail that is too long is dropped whole
        detail: { branch: lead.branch, into: current.out, commit, commits: s.ready?.commits, files: s.ready?.files.length, title: lead.task?.slice(0, 200), added: lines?.add, removed: lines?.del }
      })
      // what it took, for the next plan's estimate; not waited for, and only when there was something to merge
      if (commit) void recordTeam(s, lead)
      await dismissTeam(s, lead, 'merged')
      return { ok: true, into: current.out, ...(commit ? { commit } : {}) }
    }
    await dismissTeam(s, lead, 'keep')
    return { ok: true, into: '' }
  } finally {
    merging.delete(projectId)
  }
}

/**
 * Undo a merge this app just made, as a fresh revert commit.
 *
 * The sha arrives over IPC, so it is matched against a plain hex shape before it reaches git: a
 * `--flag`, a path or a `a..b` range is refused rather than passed through. It also only runs while
 * that merge is still HEAD — once anything is committed on top, reverting it here would quietly
 * undo a merge in the middle of the user's history, so they are told to do it themselves.
 */
export async function revertMerge(projectId: string, commit: string): Promise<{ ok: boolean; error?: string }> {
  if (!/^[0-9a-f]{7,64}$/.test(commit)) return { ok: false, error: 'That is not a commit id.' }
  const s = states.get(projectId)
  if (!s) return { ok: false, error: 'That project is not open.' }
  const stray = await strayFolder(s.projectPath)
  if (stray) return { ok: false, error: `Not undone: ${stray}` }
  const busy = await unfinishedOperation(s.projectPath)
  if (busy) return { ok: false, error: `Your checkout is in the middle of ${busy}. Finish or abort it, then undo the merge.` }
  const head = (await git(s.projectPath, ['rev-parse', 'HEAD'])).out.trim()
  // only a merge: "revert -m 1" of an ordinary commit would undo the user's own work
  const parents = (await git(s.projectPath, ['rev-list', '--parents', '-n', '1', commit])).out.split(' ').length - 1
  if (parents < 2) return { ok: false, error: 'That commit is not a merge, so there is no merge to undo.' }
  if (head !== commit) return { ok: false, error: 'Your checkout has moved on since that merge, so undoing it here would bury the commits made since. Revert it yourself.' }
  const d = await wouldTouch(s.projectPath, commit, true)
  if (!d.ok) return { ok: false, error: `Not undone: what that would change could not be read: ${d.error}` }
  if (!d.files.length) return { ok: false, error: 'Not undone: that merge changed no file, so there is nothing to undo.' }
  const link = await linkInTheWay(s.projectPath, d.files, d.tree)
  if (link) return { ok: false, error: `Not undone: ${link}` }
  const sub = await submoduleInTheWay(s.projectPath, d.files, d.tree)
  if (sub) return { ok: false, error: `Not undone: ${sub}` }
  const local = await ignoredInTheWay(s.projectPath, d.files, d.tree, 'Not undone').catch((e: Error) => e)
  if (local instanceof Error) return { ok: false, error: local.message }
  if (local.length) return { ok: false, error: `Not undone: ${wouldOverwrite(local)} undo the merge.` }
  // git would refuse too, but says to commit the work. Then this merge is no longer the last commit, and there is no Undo
  const here = await uncommitted(s.projectPath, d, true)
  if (here) return { ok: false, error: `Not undone: ${here}` }
  const r = await git(s.projectPath, ['revert', '-m', '1', '--no-edit', commit])
  if (!r.ok) {
    const why = r.err.slice(0, 600) || r.out.slice(0, 600)
    // git writes this once all the files are written, so the commit is what failed. A refusal before that leaves none
    const written = fs.existsSync(path.resolve(s.projectPath, (await git(s.projectPath, ['rev-parse', '--git-path', 'MERGE_MSG'])).out))
    const left = await putBack(s.projectPath, d.tree, true, written)
    return { ok: false, error: left ? `Not undone, and ${left} The Undo failed with: ${why}` : `Not undone, and your checkout is as it was: ${why}` }
  }
  // the log says that it was merged, so it has to say this too
  journal({ kind: 'fleet.undo', text: `the merge ${commit.slice(0, 7)} was undone`, project: s.projectPath, detail: { commit } })
  return { ok: true }
}

/** Stop the team timers. Called when the app quits. */
export function stopFleetTicks() {
  for (const controller of verifications.values()) controller.abort()
  verifications.clear()
  for (const t of ticks) clearInterval(t)
  ticks.length = 0
  stopLive()
}

/** A project's team state, if it has one. */
export const fleetState = (projectId: string): FleetState | undefined => states.get(projectId)

/**
 * Commits on the Lead's branch past where it started, counted now. The Ready card's count is from
 * fleet_finish: a Lead that finished with nothing and stayed on for follow-ups could merge work after
 * it, and Done on that card deleted the branch with -D on the strength of the old zero. Unknown
 * counts as some, which keeps the branch.
 */
export async function commitsSinceReady(s: FleetState, lead: FleetMember): Promise<number> {
  if (!lead.branch) return 0
  if (!lead.base) return 1
  const r = await git(s.projectPath, ['rev-list', '--count', `${lead.base}..refs/heads/${lead.branch}`])
  return r.ok ? Number(r.out) || 0 : 1
}

/** Leads whose team is closed or being closed: its card stays until the last console has ended, but nothing is pushed for it (openPr). */
const closing = new Set<string>()

async function dismissTeam(s: FleetState, lead: FleetMember, branch: 'merged' | 'force' | 'keep') {
  closing.add(lead.id)
  verifications.get(s.projectId)?.abort()
  verifications.delete(s.projectId)
  // its worktree is about to go: a check still running in it has nothing left to check
  stopCheck(s.projectId)
  await endUpload(lead.cwd)
  const crew = Object.values(s.members).filter((m) => m.leadId === lead.id && m.status !== 'closed')
  // A worker's branch is only safe to delete once the lead's branch actually contains its commits.
  // It used to be deleted with -D either way, so a worker that reported "blocked", or whose console
  // died before it reported, had its commits made unreachable — after the lead's own report had told
  // the user that work existed.
  // This answer is about the commits that exist now; a rescue commit made during the dismissal would
  // make it stale, which is why branchToDelete has the last word over it.
  for (const m of crew) await dismiss(s, m, (await containedIn(s.projectPath, m.branch, lead.branch)) ? 'force' : 'keep')
  await dismiss(s, lead, branch)
  s.ready = null
  s.tasks = []
  s.asks = s.asks.filter((a) => a.answer)
  changed(s)
}
