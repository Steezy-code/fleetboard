// CI watcher: GitHub Actions runs for the current branch and check results for open PRs, through `gh`.
// The renderer polls ci:status (faster while something is running) and asks for ci:failedLog when an
// agent is sent to fix a failure. ci:prFeedback reads reviewers' comments on open PRs (one GraphQL
// call), so new ones can go back to the agent that made the PR.
import fs from 'node:fs'
import type { MainContext } from './context'
import { which } from './env'
import { allowedPath } from './roots'
import { ghEnv, git, run } from './run'
import { stripAnsi } from '@shared/ansi'
import { isFailing } from '@shared/ci'

export type CiState = 'passing' | 'failing' | 'running' | 'none'

export interface CiRun {
  id: number
  workflow: string
  title: string
  branch: string
  sha: string
  event: string
  state: CiState
  /** GitHub's own words: success, failure, cancelled, in_progress, queued… */
  detail: string
  createdAt: string
  url: string
}

export interface CiCheck {
  name: string
  workflow: string
  state: CiState
  /** the Actions run behind this check, when it is one (for its log) */
  runId: number | null
  url: string
}

export interface CiPr {
  number: number
  title: string
  branch: string
  url: string
  /**
   * From a fork: anyone can open one, and its title, check names and logs are theirs. A PR whose
   * branch is in this repo was pushed by someone with write access. Only those are fixed without
   * asking or handed to an agent that works on a branch of the same name.
   */
  fork: boolean
  isDraft: boolean
  state: CiState
  checks: CiCheck[]
}

export type CiStatus =
  | { ok: true; at: number; branch: string; /** the repository's, where a red build is everybody's */ defaultBranch?: string; slug: string; runs: CiRun[]; prs: CiPr[] }
  | { ok: false; at: number; error: string; reason: 'no-gh' | 'no-auth' | 'no-remote' | 'not-repo' | 'error' }

const exec = (bin: string, args: string[], cwd: string, env: Record<string, string>, timeout = 20000) =>
  run(bin, args, { cwd, env, timeout, maxBuffer: 32 * 1024 * 1024 })

const firstLine = (s: string) => s.trim().split('\n')[0] ?? ''

/** A run's status + conclusion as one state. Cancelled and skipped runs don't count as failures. */
export function runState(status: string, conclusion: string | null | undefined): CiState {
  const s = (status || '').toLowerCase()
  if (s && s !== 'completed') return 'running'
  const c = (conclusion || '').toLowerCase()
  if (isFailing(c)) return 'failing'
  if (['success', 'neutral'].includes(c)) return 'passing'
  return 'none'
}

/** One entry per check name (GitHub lists reruns too); the latest wins. */
export function summarizeChecks(rollup: any[]): CiCheck[] {
  const latest = new Map<string, { at: string; check: CiCheck }>()
  for (const c of rollup ?? []) {
    let check: CiCheck
    let at: string
    if (c.__typename === 'StatusContext') {
      const st = String(c.state || '').toUpperCase()
      check = {
        name: c.context || 'status',
        workflow: '',
        state: st === 'SUCCESS' ? 'passing' : st === 'PENDING' || st === 'EXPECTED' ? 'running' : st ? 'failing' : 'none',
        runId: null,
        url: c.targetUrl || ''
      }
      at = c.startedAt || c.createdAt || ''
    } else {
      const url = c.detailsUrl || ''
      const m = /\/actions\/runs\/(\d+)/.exec(url)
      check = { name: c.name || 'check', workflow: c.workflowName || '', state: runState(c.status, c.conclusion), runId: m ? Number(m[1]) : null, url }
      at = c.startedAt || c.completedAt || ''
    }
    const key = `${check.workflow}/${check.name}`
    const prev = latest.get(key)
    if (!prev || at >= prev.at) latest.set(key, { at, check })
  }
  return [...latest.values()].map((v) => v.check)
}

export function overall(states: CiState[]): CiState {
  if (states.includes('failing')) return 'failing'
  if (states.includes('running')) return 'running'
  if (states.includes('passing')) return 'passing'
  return 'none'
}

async function status(cwd: string): Promise<CiStatus> {
  const at = Date.now()
  if (typeof cwd !== 'string' || !fs.existsSync(cwd)) return { ok: false, at, error: 'Folder not found', reason: 'not-repo' }
  const gh = await which('gh')
  if (!gh) return { ok: false, at, error: 'Install the GitHub CLI (gh) to watch CI.', reason: 'no-gh' }
  const env = await ghEnv()
  const b = await git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 5000 })
  if (b.code !== 0) return { ok: false, at, error: 'Not a git repository', reason: 'not-repo' }
  const branch = b.stdout.trim()
  // (a line for each of the two)
  const repo = await exec(gh, ['repo', 'view', '--json', 'nameWithOwner,defaultBranchRef', '-q', '.nameWithOwner,.defaultBranchRef.name'], cwd, env)
  if (repo.code !== 0) {
    const msg = firstLine(repo.stderr)
    if (/auth login|not logged/i.test(msg)) return { ok: false, at, error: 'Sign in with `gh auth login` to watch CI.', reason: 'no-auth' }
    return { ok: false, at, error: /no git remote|none of the git remotes|not a git/i.test(msg) ? 'This repo has no GitHub remote.' : msg || 'gh failed', reason: 'no-remote' }
  }
  const [slug = '', defaultBranch] = repo.stdout.trim().split(/\r?\n/)
  const [runsOut, prsOut] = await Promise.all([
    branch === 'HEAD'
      ? Promise.resolve({ code: 0, stdout: '[]', stderr: '' })
      : exec(gh, ['run', 'list', '--branch', branch, '--limit', '20', '--json', 'databaseId,status,conclusion,workflowName,displayTitle,headBranch,headSha,event,createdAt,url'], cwd, env),
    exec(gh, ['pr', 'list', '--state', 'open', '--limit', '20', '--json', 'number,title,headRefName,url,isDraft,isCrossRepository,statusCheckRollup'], cwd, env)
  ])
  if (runsOut.code !== 0) return { ok: false, at, error: firstLine(runsOut.stderr) || 'gh run list failed', reason: 'error' }
  if (prsOut.code !== 0) return { ok: false, at, error: firstLine(prsOut.stderr) || 'gh pr list failed', reason: 'error' }
  let rawRuns: any[]
  let rawPrs: any[]
  try {
    rawRuns = JSON.parse(runsOut.stdout || '[]')
    rawPrs = JSON.parse(prsOut.stdout || '[]')
  } catch {
    return { ok: false, at, error: 'Unexpected gh output', reason: 'error' }
  }
  // the latest run of each workflow on this branch
  const byWorkflow = new Map<string, CiRun>()
  for (const r of rawRuns.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))) {
    // a pull request's runs are its checks, listed with the PR below; and `run list --branch` also
    // matches a fork's PR whose branch happens to have this name, which is not this branch's CI
    if (r.event === 'pull_request' || r.event === 'pull_request_target') continue
    if (byWorkflow.has(r.workflowName)) continue
    byWorkflow.set(r.workflowName, {
      id: r.databaseId,
      workflow: r.workflowName,
      title: r.displayTitle,
      branch: r.headBranch,
      sha: r.headSha,
      event: r.event,
      state: runState(r.status, r.conclusion),
      detail: r.status === 'completed' ? r.conclusion || 'completed' : r.status,
      createdAt: r.createdAt,
      url: r.url
    })
  }
  const prs: CiPr[] = rawPrs.map((p) => {
    const checks = summarizeChecks(p.statusCheckRollup)
    return { number: p.number, title: p.title, branch: p.headRefName, url: p.url, fork: p.isCrossRepository !== false, isDraft: !!p.isDraft, checks, state: overall(checks.map((c) => c.state)) }
  })
  return { ok: true, at, branch, defaultBranch, slug, runs: [...byWorkflow.values()], prs }
}

/** Agents start their replies on a PR with this, so their own words are never sent back to them. */
export const AGENT_MARK = '🤖'

export interface PrComment {
  /** stable across polls: kind + GitHub's id */
  id: string
  kind: 'comment' | 'review' | 'inline'
  author: string
  body: string
  createdAt: string
  url: string
  /** a review's verdict: CHANGES_REQUESTED, COMMENTED, APPROVED */
  state?: string
  /**
   * How GitHub says the author relates to the repository: OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR,
   * FIRST_TIME_CONTRIBUTOR, FIRST_TIMER, MANNEQUIN or NONE. Comments are routed straight into an
   * agent working in the user's checkout, so on a public repo this decides whose words get to do
   * that (see trustedAuthor in renderer/src/workbench/prFeedback.ts).
   */
  association?: string
  /**
   * The author can push to the repository (admin, maintain or write), asked of GitHub for a MEMBER or
   * COLLABORATOR: an organization member or a collaborator may have read access only.
   */
  canWrite?: boolean
  path?: string
  line?: number | null
}

export interface PrFeedback {
  number: number
  title: string
  branch: string
  url: string
  author: string
  /** from a fork (see CiPr.fork): never "made by an agent of ours", whatever its branch is called */
  fork: boolean
  comments: PrComment[]
}

export type PrFeedbackResult = { ok: true; at: number; viewer: string; prs: PrFeedback[] } | { ok: false; at: number; error: string }

const FEEDBACK_QUERY = `query($owner:String!,$name:String!){ viewer{login} repository(owner:$owner,name:$name){ pullRequests(states:OPEN, first:20, orderBy:{field:UPDATED_AT,direction:DESC}){ nodes{
  number title headRefName url author{login} isCrossRepository
  comments(last:30){nodes{databaseId author{login __typename} authorAssociation body createdAt url}}
  reviews(last:30){nodes{databaseId author{login __typename} authorAssociation body state submittedAt url}}
  reviewThreads(last:50){nodes{isResolved isOutdated path line comments(first:20){nodes{databaseId author{login __typename} authorAssociation body createdAt url}}}}
} } } }`

/**
 * What a reviewer asked for, from one PR's GraphQL node: issue comments, review summaries and inline
 * comments on unresolved threads. Left out: empty bodies (a bare approval), bots' plain comments
 * (deploy previews, coverage) but not their reviews, and what an agent wrote (AGENT_MARK). Agents
 * post as the signed-in user, so the mark is honoured from `viewer` alone: from anyone else it would
 * hide a comment from the user.
 */
export function feedbackOf(pr: any, viewer = ''): PrComment[] {
  const out: PrComment[] = []
  const keep = (body: string, author: any, isReview: boolean) => {
    const b = String(body ?? '').trim()
    if (!b) return false
    if (b.startsWith(AGENT_MARK) && !!viewer && String(author?.login ?? '').toLowerCase() === viewer.toLowerCase()) return false
    if (author?.__typename === 'Bot' && !isReview) return false
    return true
  }
  for (const c of pr.comments?.nodes ?? [])
    if (keep(c.body, c.author, false)) out.push({ id: `c${c.databaseId}`, kind: 'comment', author: c.author?.login ?? 'someone', body: c.body.trim(), createdAt: c.createdAt, url: c.url, association: c.authorAssociation })
  for (const r of pr.reviews?.nodes ?? [])
    if (keep(r.body, r.author, true)) out.push({ id: `r${r.databaseId}`, kind: 'review', author: r.author?.login ?? 'someone', body: r.body.trim(), createdAt: r.submittedAt, url: r.url, state: r.state, association: r.authorAssociation })
  for (const t of pr.reviewThreads?.nodes ?? []) {
    if (t.isResolved) continue
    for (const c of t.comments?.nodes ?? [])
      if (keep(c.body, c.author, true))
        out.push({ id: `i${c.databaseId}`, kind: 'inline', author: c.author?.login ?? 'someone', body: c.body.trim(), createdAt: c.createdAt, url: c.url, path: t.path, line: t.line ?? null, association: c.authorAssociation })
  }
  return out.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
}

async function prFeedback(cwd: string): Promise<PrFeedbackResult> {
  const at = Date.now()
  if (typeof cwd !== 'string' || !fs.existsSync(cwd)) return { ok: false, at, error: 'Folder not found' }
  const gh = await which('gh')
  if (!gh) return { ok: false, at, error: 'GitHub CLI (gh) is not installed' }
  const env = await ghEnv()
  const repo = await exec(gh, ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'], cwd, env)
  if (repo.code !== 0) return { ok: false, at, error: firstLine(repo.stderr) || 'gh failed' }
  const [owner, name] = repo.stdout.trim().split('/')
  const r = await exec(gh, ['api', 'graphql', '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `query=${FEEDBACK_QUERY}`], cwd, env, 30000)
  if (r.code !== 0) return { ok: false, at, error: firstLine(r.stderr) || 'gh api failed' }
  try {
    const d = JSON.parse(r.stdout).data
    const viewer: string = d.viewer?.login ?? ''
    const prs: PrFeedback[] = (d.repository?.pullRequests?.nodes ?? []).map((p: any) => ({
      number: p.number,
      title: p.title,
      branch: p.headRefName,
      url: p.url,
      author: p.author?.login ?? '',
      fork: p.isCrossRepository !== false,
      comments: feedbackOf(p, viewer)
    }))
    await markWriters(prs.flatMap((p) => p.comments), `${owner}/${name}`, gh, cwd, env)
    return { ok: true, at, viewer, prs }
  } catch {
    return { ok: false, at, error: 'Unexpected gh output' }
  }
}

const WRITES = new Set(['admin', 'maintain', 'write'])
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
/** login → can push, per repository, for an hour: a poll every two minutes asks once */
const writers = new Map<string, { can: boolean; at: number }>()
const WRITER_YES_MS = 10 * 60_000
const WRITER_NO_MS = 60 * 60_000

/** Ask GitHub whether each MEMBER or COLLABORATOR author can push; their association alone does not say. */
async function markWriters(comments: PrComment[], repo: string, gh: string, cwd: string, env: Record<string, string>) {
  const logins = [...new Set(comments.filter((c) => /^(MEMBER|COLLABORATOR)$/i.test(c.association ?? '') && LOGIN.test(c.author)).map((c) => c.author))]
  for (const login of logins.slice(0, 20)) {
    const key = `${repo}:${login.toLowerCase()}`
    const hit = writers.get(key)
    // a yes is what lets a comment instruct an agent, so it is asked again soon: access taken away is
    // honoured within minutes, not an hour. A no only keeps comments from being routed, and may last.
    if (hit && Date.now() - hit.at < (hit.can ? WRITER_YES_MS : WRITER_NO_MS)) continue
    const r = await exec(gh, ['api', `repos/${repo}/collaborators/${login}/permission`, '--jq', '.permission'], cwd, env)
    // a failed lookup is not write access: the comment is shown to the user rather than routed
    writers.set(key, { can: r.code === 0 && WRITES.has(r.stdout.trim()), at: Date.now() })
  }
  for (const c of comments) if (/^(MEMBER|COLLABORATOR)$/i.test(c.association ?? '')) c.canWrite = writers.get(`${repo}:${c.author.toLowerCase()}`)?.can === true
}

/** The failed steps' log, cleaned up and cut to where it failed (the cleanup steps after it are noise). */
export function cleanLog(raw: string, maxLines = 160): string {
  // the failure is at the end, and the whole log can be tens of megabytes: read its last megabyte
  let lines = stripAnsi(raw.length > 1_000_000 ? raw.slice(-1_000_000) : raw)
    .split('\n')
    .map((l) => {
      // "job<TAB>step<TAB>2026-10-19T22:01:01.1234567Z text"
      const parts = l.split('\t')
      const text = parts.length >= 3 ? parts.slice(2).join('\t') : l
      return text.replace(/^﻿?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, '').replace(/^##\[(group|endgroup)\]/, '')
    })
    .filter((l) => l.trim())
  // gh can't always name the steps, but the runner marks the failure itself
  const lastError = lines.findLastIndex((l) => l.startsWith('##[error]'))
  if (lastError >= 0) lines = lines.slice(0, lastError + 1)
  const tail = lines.slice(-maxLines)
  return (lines.length > maxLines ? `… (${lines.length - maxLines} earlier lines cut)\n` : '') + tail.join('\n')
}

async function failedLog(cwd: string, runId: number): Promise<{ ok: true; log: string } | { ok: false; error: string }> {
  if (!Number.isInteger(runId) || runId <= 0) return { ok: false, error: 'Bad run id' }
  const gh = await which('gh')
  if (!gh) return { ok: false, error: 'GitHub CLI (gh) is not installed' }
  const r = await exec(gh, ['run', 'view', String(runId), '--log-failed'], cwd, await ghEnv(), 45000)
  if (r.code !== 0) return { ok: false, error: firstLine(r.stderr) || 'gh run view failed' }
  return { ok: true, log: cleanLog(r.stdout) }
}

export function register(ctx: MainContext) {
  // gh carries the user's sign-in and reads the repository it is started in, so its folder is held to
  // the ones Fleetboard may use, and refused in the words git.ts uses (roots.ts logs which it was)
  ctx.ipc.handle('ci:status', async (_e, cwd: string) => {
    const abs = allowedPath(cwd, 'ci:status')
    if (!abs) return { ok: false, at: Date.now(), error: 'Folder not found', reason: 'not-repo' } satisfies CiStatus
    try {
      return await status(abs)
    } catch (e: any) {
      return { ok: false, at: Date.now(), error: e?.message ?? String(e), reason: 'error' } satisfies CiStatus
    }
  })
  ctx.ipc.handle('ci:prFeedback', async (_e, cwd: string) => {
    const abs = allowedPath(cwd, 'ci:prFeedback')
    if (!abs) return { ok: false, at: Date.now(), error: 'Folder not found' } satisfies PrFeedbackResult
    try {
      return await prFeedback(abs)
    } catch (e: any) {
      return { ok: false, at: Date.now(), error: e?.message ?? String(e) } satisfies PrFeedbackResult
    }
  })
  ctx.ipc.handle('ci:failedLog', async (_e, cwd: string, runId: number) => {
    const abs = allowedPath(cwd, 'ci:failedLog')
    if (!abs) return { ok: false, error: 'Folder not found' }
    try {
      return await failedLog(abs, runId)
    } catch (e: any) {
      return { ok: false, error: e?.message ?? String(e) }
    }
  })
}
