import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isFailing } from '@shared/ci'
import type { MainContext } from './context'
import { userEnv, which } from './env'
import { LFS_OFF, NO_HOOKS, ghEnv, git, programsInRepoConfig, run, type RunOut } from './run'
import { toRendererPath } from './platform'
import { dirs, readJson } from './paths'

// Morning sweep: a fast, read-only health report across all of the user's repos.
// Nothing here writes to a repo: no checkout, no index refresh (GIT_OPTIONAL_LOCKS=0), and the only
// network call into git is an opt-in `git fetch` when the user presses "Fetch remotes".
//
// IPC
//   sweep:repos            → { roots, repos: SweepCandidate[] }
//   sweep:run ({ fetch })  → SweepResult   (progress events: 'sweep:progress' { done, total, repo })
//   sweep:last             → SweepResult | null   (last result held in the main process)

export interface SweepCandidate {
  path: string
  name: string
  /** a Fleetboard project */
  known: boolean
}

export interface SweepFile {
  /** porcelain XY status, trimmed (e.g. "M", "??", "A", "RM") */
  code: string
  path: string
}

export interface SweepPr {
  number: number
  title: string
  isDraft: boolean
  /** APPROVED | CHANGES_REQUESTED | REVIEW_REQUIRED | '' */
  reviewDecision: string
  updatedAt: string
  headRefName: string
  author: string
  url: string
}

export interface SweepCi {
  /** success | failure | cancelled | skipped | timed_out | ... | '' while running */
  conclusion: string
  status: string
  workflowName: string
  createdAt: string
  url: string
}

export interface SweepRepo {
  name: string
  path: string
  known: boolean
  branch: string
  detached: boolean
  upstream: string | null
  ahead: number
  behind: number
  /** fetched this run */
  fetched: boolean
  fetchError?: string
  uncommitted: number
  untracked: number
  /** files in Git LFS that nobody compared, as it would take too long: they are not in `uncommitted` */
  unchecked?: number
  /** first 6 changed paths */
  files: SweepFile[]
  /** oldest mtime (ms) among the changed files, when known */
  dirtySince: number | null
  stashes: number
  lastCommit: { subject: string; relative: string; author: string; time: number } | null
  daysSinceCommit: number | null
  defaultBranch: string | null
  staleBranches: string[]
  staleCount: number
  slug: string | null
  remoteUrl: string | null
  /** gh ran for this repo */
  gh: boolean
  ghError?: string
  prs: SweepPr[]
  ci: SweepCi | null
  plan: { file: string; item: string } | null
  score: number
  attention: string[]
  error?: string
  ms: number
}

export interface SweepResult {
  at: number
  fetch: boolean
  roots: string[]
  ghAvailable: boolean
  repos: SweepRepo[]
  error?: string
}

const CMD_TIMEOUT = 8000
const FETCH_TIMEOUT = 20000

const CONCURRENCY = 6
const MAX_REPOS = 40
const DEFAULT_ROOTS = ['~/code', '~/Github', '~/projects', '~/src']
const SKIP_DIRS = new Set(['node_modules', 'vendor', 'target', 'dist', 'build', '__pycache__', 'venv'])

const exec = (bin: string, args: string[], cwd: string, env: Record<string, string>, timeout = CMD_TIMEOUT) =>
  run(bin, args, { cwd, env, timeout, maxBuffer: 16 * 1024 * 1024 })

const firstLine = (s: string) =>
  s
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('hint:'))
    .join(' · ')
    .replace(/^(fatal|error): /i, '')
    .slice(0, 240)

const expandHome = (p: string) => (p === '~' ? os.homedir() : /^~[\\/]/.test(p) ? path.join(os.homedir(), p.slice(2)) : p)

// ---------- candidates ----------

interface AppFileLite {
  projects?: { path: string; name?: string }[]
  global?: Record<string, unknown>
}

const readApp = () => readJson<AppFileLite>(path.join(dirs.root, 'app.json'), {})

/** Scan roots from store global 'sweepRoots' (string[] or comma-separated string), else the defaults. */
export function sweepRoots(): string[] {
  const raw = readApp().global?.sweepRoots
  const list = Array.isArray(raw) ? raw.map(String) : typeof raw === 'string' ? raw.split(',') : DEFAULT_ROOTS
  const out = list.map((s) => s.trim()).filter(Boolean)
  return out.length ? out : DEFAULT_ROOTS
}

function realDir(p: string): string | null {
  try {
    const r = fs.realpathSync(p)
    return fs.statSync(r).isDirectory() ? r : null
  } catch {
    return null
  }
}

/** 'repo' for a normal repo, 'skip' for a linked worktree, null when not a repo. */
function gitKind(dir: string): 'repo' | 'skip' | null {
  const g = path.join(dir, '.git')
  let st: fs.Stats
  try {
    st = fs.statSync(g)
  } catch {
    return null
  }
  if (st.isDirectory()) return 'repo'
  if (st.isFile()) {
    // "gitdir: /x/.git/worktrees/name" is a linked worktree of another repo: the main repo covers it.
    try {
      const txt = fs.readFileSync(g, 'utf8')
      if (/[\\/]\.git[\\/]worktrees[\\/]/.test(txt)) return 'skip'
    } catch {
      return null
    }
    return 'repo'
  }
  return null
}

function activity(dir: string): number {
  let t = 0
  for (const f of ['.git/index', '.git/HEAD', '.git/FETCH_HEAD', '.git']) {
    try {
      t = Math.max(t, fs.statSync(path.join(dir, f)).mtimeMs)
    } catch {
      /* missing */
    }
  }
  return t
}

function subdirs(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => (d.isDirectory() || d.isSymbolicLink()) && !d.name.startsWith('.') && !SKIP_DIRS.has(d.name))
      .map((d) => path.join(dir, d.name))
  } catch {
    return []
  }
}

/** Fleetboard projects ∪ git repos up to 2 levels under the roots. Capped, most recently active first. */
export function listRepos(): { roots: string[]; repos: SweepCandidate[] } {
  const roots = sweepRoots()
  const fbRoot = realDir(dirs.root) ?? dirs.root
  const seen = new Set<string>()
  const known: SweepCandidate[] = []
  const found: (SweepCandidate & { t: number })[] = []

  const accept = (p: string): string | null => {
    const r = realDir(p)
    if (!r || seen.has(r)) return null
    if (r === fbRoot || r.startsWith(fbRoot + path.sep)) return null
    if (gitKind(r) !== 'repo') return null
    seen.add(r)
    return r
  }

  for (const p of readApp().projects ?? []) {
    if (!p?.path) continue
    const r = accept(p.path)
    if (r) known.push({ path: r, name: path.basename(r), known: true })
  }

  for (const root of roots) {
    const base = realDir(expandHome(root))
    if (!base) continue
    const visit = (dir: string, depth: number) => {
      const kind = gitKind(dir)
      if (kind === 'repo') {
        const r = accept(dir)
        if (r) found.push({ path: r, name: path.basename(r), known: false, t: activity(r) })
        return
      }
      if (kind === 'skip' || depth >= 2) return
      for (const d of subdirs(dir)) visit(d, depth + 1)
    }
    visit(base, 0)
  }

  found.sort((a, b) => b.t - a.t)
  const repos = [...known, ...found.map(({ t: _t, ...c }) => c)].slice(0, MAX_REPOS)
  return { roots, repos }
}

// ---------- per repo ----------

export function parseSlug(url: string | null): string | null {
  if (!url) return null
  const m = /github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(url.trim())
  return m ? `${m[1]}/${m[2]}` : null
}

/**
 * Parse `git status --porcelain=v2 -z`. `content` has the files of which only the content is changed, and only in the
 * work tree: path → the object that the index has for it.
 */
export function parseStatus(out: string) {
  const parts = out.split('\0')
  const files: SweepFile[] = []
  const content = new Map<string, string>()
  let untracked = 0
  for (let i = 0; i < parts.length; i++) {
    const f = parts[i]!.split(' ')
    if (f[0] === '2') i++ // the original path follows as its own entry
    // how many fields there are before the path
    const at = { '?': 1, '1': 8, '2': 9, u: 10 }[f[0]!]
    if (!at) continue
    const p = f.slice(at).join(' ')
    if (at === 1) untracked++
    files.push({ code: at === 1 ? '??' : f[1]!.replace(/\./g, ''), path: p })
    // 4 and 5 are the mode in the index and in the work tree
    if (f[0] === '1' && f[1] === '.M' && f[4] === f[5]) content.set(p, f[7]!)
  }
  return { files, tracked: files.length - untracked, untracked, content }
}

/**
 * How many bytes the sweep reads in one repository to compare files in Git LFS: about a second's worth, at the 600 MB a
 * second measured. Opening a file takes as long as reading 512 KB, and counts as that. A fresh clone of 360 MB needs
 * some 220 MB of it, until the user's own git has looked at it.
 */
const LFS_LIMIT = 512 * 2 ** 20

/**
 * Without git-lfs (LFS_OFF) git has only the pointer to compare a file in Git LFS with. So it calls each one changed that
 * it reads again: some in a fresh clone, all in a copied folder. Here those are compared with what the pointer says.
 * `content` is parseStatus's. `same` are the files in it that are not changed, or that nobody compared (`unchecked`): they
 * are over the limit, or were not reached in time, as where a file grows while it is read.
 *
 * ponytail: the time limit ends the reading between two reads. One that never answers (a network folder that is gone) is
 * not ended by it, and the sweep waits for it. Reading in a process of its own, which can be ended, would not.
 */
async function compareLfs(cwd: string, content: Map<string, string>, objects: (how: string, ids: string[]) => Promise<string>) {
  const same = new Set<string>()
  let unchecked = 0
  let left = LFS_LIMIT
  // a pointer is under 1000 bytes: the sizes first, or git would hand over every changed file whole
  const small = [...(await objects('--batch-check', [...content.values()])).matchAll(/^(\w+) blob \d{1,3}$/gm)].map((m) => m[1]!)
  // one with more in it (an extension of git-lfs) does not say what the file itself is: that stays what git calls it
  const pointer = /^(\w+) blob \d+\nversion https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:(\w{64})\nsize (\d+)\n$/gm
  const text = await objects('--batch', small)
  // an object may hold what looks like the next one: with more of them than were asked for, none is believed
  const sure = text.match(/^\w+ blob \d+$/gm)?.length === small.length
  const pointers = new Map([...(sure ? text : '').matchAll(pointer)].map((m) => [m[1]!, { sha: m[2]!, size: Number(m[3]) }]))
  const files = [...content].flatMap(([p, id]) => (pointers.has(id) ? [{ p, file: path.join(cwd, p), ...pointers.get(id)! }] : []))
  const signal = AbortSignal.timeout(CMD_TIMEOUT)
  // the smallest first, so that as few as can be are over the limit
  for (const { p, file, sha, size } of files.sort((a, b) => a.size - b.size)) {
    try {
      const st = await fs.promises.lstat(file)
      if (!st.isFile() || st.size !== size) continue
      left -= size + 512 * 2 ** 10
      if (left < 0) unchecked++
      else {
        const hash = createHash('sha256')
        for await (const part of fs.createReadStream(file, { signal })) hash.update(part)
        if (hash.digest('hex') !== sha) continue
      }
    } catch {
      // it cannot be read: it stays what git calls it
      if (!signal.aborted) continue
      unchecked++
    }
    same.add(p)
  }
  return { same, unchecked }
}

function oldestMtime(root: string, files: SweepFile[]): number | null {
  let min: number | null = null
  for (const f of files.slice(0, 40)) {
    try {
      const t = fs.statSync(path.join(root, f.path)).mtimeMs
      if (min == null || t < min) min = t
    } catch {
      /* deleted files have no mtime */
    }
  }
  return min
}

const PLAN_FILES = ['PLAN.md', 'ROADMAP.md', 'TODO.md', 'docs/PLAN.md', 'docs/ROADMAP.md']

export function nextPlanItem(root: string): { file: string; item: string } | null {
  for (const file of PLAN_FILES) {
    let txt: string
    try {
      const fp = path.join(root, file)
      const st = fs.statSync(fp)
      if (!st.isFile() || st.size > 2 * 1024 * 1024) continue
      txt = fs.readFileSync(fp, 'utf8')
    } catch {
      continue
    }
    const lines = txt.split(/\r?\n/)
    const clean = (s: string) =>
      s
        .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[ \]\s+)?/, '')
        .replace(/\*\*|__|`/g, '')
        .trim()
        .slice(0, 200)
    const box = lines.find((l) => /^\s*[-*+]\s+\[ \]\s+\S/.test(l))
    if (box) return { file, item: clean(box) }
    let inSection = false
    for (const l of lines) {
      const h = /^\s{0,3}#{1,6}\s+(.*)$/.exec(l)
      if (h) {
        inSection = /known gaps|\bnext\b/i.test(h[1] ?? '')
        continue
      }
      if (inSection && /^\s*(?:[-*+]|\d+[.)])\s+\S/.test(l) && !/^\s*[-*+]\s+\[[xX]\]/.test(l)) return { file, item: clean(l) }
    }
  }
  return null
}

export function score(r: SweepRepo): void {
  let s = 0
  const a: string[] = []
  const now = Date.now()
  if (r.error) {
    s += 4
    a.push(`Couldn't read the repo: ${r.error}`)
  }
  if (r.ci && isFailing(r.ci.conclusion)) {
    s += 40
    a.push(`CI failing on ${r.defaultBranch ?? 'the default branch'} (${r.ci.workflowName || 'workflow'})`)
  }
  const changes = r.prs.filter((p) => p.reviewDecision === 'CHANGES_REQUESTED')
  const waiting = r.prs.filter((p) => !p.isDraft && p.reviewDecision !== 'CHANGES_REQUESTED' && p.reviewDecision !== 'APPROVED')
  const approved = r.prs.filter((p) => !p.isDraft && p.reviewDecision === 'APPROVED')
  if (changes.length) {
    s += 18 * changes.length
    a.push(changes.length === 1 ? `PR #${changes[0]?.number} has changes requested` : `${changes.length} PRs have changes requested`)
  }
  if (waiting.length) {
    s += 10 * Math.min(waiting.length, 4)
    a.push(waiting.length === 1 ? `PR #${waiting[0]?.number} is waiting on review` : `${waiting.length} PRs waiting on review`)
  }
  if (approved.length) {
    s += 6 * approved.length
    a.push(approved.length === 1 ? `PR #${approved[0]?.number} is approved and ready to merge` : `${approved.length} approved PRs ready to merge`)
  }
  const dirty = r.uncommitted + r.untracked
  if (dirty) {
    const age = r.dirtySince ? now - r.dirtySince : 0
    if (age > 86_400_000) {
      const d = Math.floor(age / 86_400_000)
      s += 15 + Math.min(d, 10)
      a.push(`${dirty} uncommitted file${dirty === 1 ? '' : 's'}, untouched for ${d}d`)
    } else s += 3
  }
  if (r.behind > 0) {
    s += 10 + Math.min(r.behind, 10)
    a.push(`Behind ${r.upstream ?? 'upstream'} by ${r.behind} commit${r.behind === 1 ? '' : 's'}`)
  }
  if (r.ahead > 0) {
    s += 6 + Math.min(r.ahead, 6)
    a.push(`${r.ahead} commit${r.ahead === 1 ? '' : 's'} not pushed`)
  }
  if (!r.upstream && !r.detached && r.branch && r.defaultBranch && r.branch !== r.defaultBranch && r.remoteUrl) {
    s += 4
    a.push(`Branch ${r.branch} has no upstream`)
  }
  if (r.detached) {
    s += 4
    a.push('Detached HEAD')
  }
  if (r.staleCount) {
    s += Math.min(r.staleCount * 2, 10)
    a.push(`${r.staleCount} stale branch${r.staleCount === 1 ? '' : 'es'} (merged or 30d+ old)`)
  }
  if (r.stashes) {
    s += Math.min(r.stashes, 4)
    if (r.stashes >= 2) a.push(`${r.stashes} stashes`)
  }
  if (r.unchecked) a.push(`${r.unchecked} Git LFS file${r.unchecked === 1 ? '' : 's'} not checked for changes: too much to read in a sweep`)
  if (r.fetchError) a.push(`Fetch failed: ${r.fetchError}`)
  r.score = s
  r.attention = a
}

async function inspect(c: SweepCandidate, opts: { fetch: boolean; gh: string | null }): Promise<SweepRepo> {
  const t0 = Date.now()
  const ghenv = await ghEnv()
  const cwd = c.path
  // These are repos found by walking the user's folders, not ones they opened, so nothing they name is
  // run: through run.ts (no fsmonitor, no signature program), hooks pointed at an empty folder (husky
  // and the like set a hooks path in the repo's own config), and a repo whose config names any other
  // program for git to run is left alone below. Nor does git fetch by itself what a partial clone lacks, as it would
  // for a status: only the fetch the user asked for uses the network, and that one may need such an object. A git from
  // before GIT_NO_LAZY_FETCH (2.45) tries, but no kind of address is allowed.
  const g = (args: string[], timeout?: number, input?: string) =>
    git(cwd, args, { timeout: timeout ?? CMD_TIMEOUT, maxBuffer: 16 * 1024 * 1024, input, gitOpts: [...NO_HOOKS, ...LFS_OFF], env: args[0] === 'fetch' ? { GIT_ALLOW_PROTOCOL: userEnv().GIT_ALLOW_PROTOCOL ?? 'file:git:http:https:ssh' } : { GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1' } })
  const r: SweepRepo = {
    name: c.name,
    path: toRendererPath(c.path),
    known: c.known,
    branch: '',
    detached: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    fetched: false,
    uncommitted: 0,
    untracked: 0,
    files: [],
    dirtySince: null,
    stashes: 0,
    lastCommit: null,
    daysSinceCommit: null,
    defaultBranch: null,
    staleBranches: [],
    staleCount: 0,
    slug: null,
    remoteUrl: null,
    gh: false,
    prs: [],
    ci: null,
    plan: null,
    score: 0,
    attention: [],
    ms: 0
  }
  try {
    if (!fs.existsSync(cwd)) throw new Error('Folder not found')
    const programs = await programsInRepoConfig(cwd)
    if (programs.length) throw new Error(`its git config names programs for git to run (${programs.slice(0, 3).join(', ')}), so the sweep left it alone`)

    // remote first: an opt-in fetch needs it, and gh needs the slug
    const remotes = await g(['remote'])
    const remoteNames = remotes.stdout.split('\n').map((s) => s.trim()).filter(Boolean)
    const remote = remoteNames.includes('origin') ? 'origin' : remoteNames[0]
    if (remote) {
      const u = await g(['remote', 'get-url', remote])
      r.remoteUrl = u.code === 0 ? u.stdout.trim() || null : null
      r.slug = parseSlug(r.remoteUrl)
    }
    if (opts.fetch && remote) {
      const f = await g(['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', remote], FETCH_TIMEOUT)
      if (f.code === 0) r.fetched = true
      else r.fetchError = firstLine(f.stderr) || 'fetch failed'
    }

    // git would run in each submodule too, whose own config was not read: a filter named there ran. So uncommitted
    // work in a submodule is no change of this repository's here; another commit checked out in it still is.
    const [head, up, status, stash, last, branches, originHead] = await Promise.all([
      g(['symbolic-ref', '--short', '-q', 'HEAD']),
      g(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']),
      g(['status', '--porcelain=v2', '-z', '--untracked-files=normal', '--ignore-submodules=dirty']),
      g(['stash', 'list', '--format=%gd']),
      g(['log', '-1', '--format=%s%x1f%cr%x1f%an%x1f%ct']),
      g(['for-each-ref', '--format=%(refname:short)%1f%(committerdate:unix)', 'refs/heads']),
      remote ? g(['symbolic-ref', '--short', '-q', `refs/remotes/${remote}/HEAD`]) : Promise.resolve<RunOut>({ code: 1, stdout: '', stderr: '' })
    ])

    if (status.code !== 0) throw new Error(firstLine(status.stderr) || 'git status failed')

    if (head.code === 0 && head.stdout.trim()) r.branch = head.stdout.trim()
    else {
      r.detached = true
      const sha = await g(['rev-parse', '--short', 'HEAD'])
      r.branch = sha.code === 0 ? sha.stdout.trim() : 'HEAD'
    }

    if (up.code === 0 && up.stdout.trim()) {
      r.upstream = up.stdout.trim()
      const ab = await g(['rev-list', '--left-right', '--count', '@{u}...HEAD'])
      const m = /^(\d+)\s+(\d+)/.exec(ab.stdout.trim())
      if (m) {
        r.behind = Number(m[1])
        r.ahead = Number(m[2])
      }
    }

    const st = parseStatus(status.stdout)
    const { same, unchecked } = await compareLfs(cwd, st.content, async (how, ids) => {
      const o = ids.length ? await g(['cat-file', how], undefined, ids.join('\n') + '\n') : null
      // git stops at a damaged object, and then not all of them are there
      return o?.code === 0 ? o.stdout : ''
    })
    const files = st.files.filter((f) => !same.has(f.path))
    r.uncommitted = st.tracked - same.size
    r.untracked = st.untracked
    r.unchecked = unchecked
    r.files = files.slice(0, 6)
    if (files.length) r.dirtySince = oldestMtime(cwd, files)

    r.stashes = stash.code === 0 ? stash.stdout.split('\n').filter((l) => l.trim()).length : 0

    if (last.code === 0 && last.stdout.trim()) {
      const [subject, relative, author, ct] = last.stdout.trim().split('\x1f')
      const time = Number(ct) * 1000
      r.lastCommit = { subject: subject ?? '', relative: relative ?? '', author: author ?? '', time }
      r.daysSinceCommit = time ? Math.floor((Date.now() - time) / 86_400_000) : null
    }

    // default branch: origin/HEAD, else main/master if they exist, else the current branch
    const local = branches.stdout
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const [name = '', t] = l.split('\x1f')
        return { name, time: Number(t) * 1000 }
      })
    const names = new Set(local.map((b) => b.name))
    if (originHead.code === 0 && originHead.stdout.trim()) {
      const ref = originHead.stdout.trim()
      r.defaultBranch = ref.startsWith(`${remote}/`) ? ref.slice(remote!.length + 1) : ref
    }
    else r.defaultBranch = ['main', 'master', 'trunk', 'develop'].find((n) => names.has(n)) ?? (r.detached ? null : r.branch || null)

    if (r.defaultBranch && local.length > 1) {
      const base = names.has(r.defaultBranch) ? r.defaultBranch : remote ? `${remote}/${r.defaultBranch}` : r.defaultBranch
      const merged = await g(['branch', '--format=%(refname:short)', '--merged', base])
      const mergedSet = new Set(merged.code === 0 ? merged.stdout.split('\n').map((s) => s.trim()).filter(Boolean) : [])
      const cutoff = Date.now() - 30 * 86_400_000
      const stale = local
        .filter((b) => b.name !== r.defaultBranch && b.name !== r.branch && (mergedSet.has(b.name) || (b.time && b.time < cutoff)))
        .sort((a, b) => a.time - b.time)
      r.staleCount = stale.length
      r.staleBranches = stale.slice(0, 8).map((b) => b.name)
    }

    r.plan = nextPlanItem(cwd)

    if (opts.gh && r.slug) {
      r.gh = true
      // gh runs git too, so not in the repository: --repo tells it all it needs
      const [prs, runs] = await Promise.all([
        exec(opts.gh, ['pr', 'list', '--repo', r.slug, '--state', 'open', '--json', 'number,title,isDraft,reviewDecision,updatedAt,headRefName,author', '--limit', '10'], dirs.root, ghenv),
        r.defaultBranch
          ? exec(opts.gh, ['run', 'list', '--repo', r.slug, '--branch', r.defaultBranch, '--limit', '1', '--json', 'conclusion,status,workflowName,createdAt,url'], dirs.root, ghenv)
          : Promise.resolve<RunOut>({ code: 0, stdout: '[]', stderr: '' })
      ])
      const errs: string[] = []
      if (prs.code === 0) {
        try {
          const list = JSON.parse(prs.stdout || '[]') as any[]
          r.prs = list.map((p) => ({
            number: p.number,
            title: String(p.title ?? ''),
            isDraft: !!p.isDraft,
            reviewDecision: String(p.reviewDecision ?? ''),
            updatedAt: String(p.updatedAt ?? ''),
            headRefName: String(p.headRefName ?? ''),
            author: String(p.author?.login ?? ''),
            url: `https://github.com/${r.slug}/pull/${p.number}`
          }))
        } catch {
          errs.push('unreadable gh pr output')
        }
      } else errs.push(firstLine(prs.stderr))
      if (runs.code === 0) {
        try {
          const list = JSON.parse(runs.stdout || '[]') as any[]
          const x = list[0]
          if (x) r.ci = { conclusion: String(x.conclusion ?? ''), status: String(x.status ?? ''), workflowName: String(x.workflowName ?? ''), createdAt: String(x.createdAt ?? ''), url: String(x.url ?? '') }
        } catch {
          errs.push('unreadable gh run output')
        }
      } else errs.push(firstLine(runs.stderr))
      const e = errs.filter(Boolean)
      if (e.length) r.ghError = [...new Set(e)].join(' · ').slice(0, 240)
    }
  } catch (e: any) {
    r.error = String(e?.message ?? e).slice(0, 240)
  }
  score(r)
  r.ms = Date.now() - t0
  return r
}

async function pool<T, R>(items: T[], n: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      const item = items[i]
      if (item !== undefined) out[i] = await fn(item, i)
    }
  }
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker))
  return out
}

export async function runSweep(opts: { fetch?: boolean } = {}, onProgress?: (p: { done: number; total: number; repo: string }) => void): Promise<SweepResult> {
  const { roots, repos } = listRepos()
  const gh = await which('gh')
  let done = 0
  const total = repos.length
  onProgress?.({ done: 0, total, repo: '' })
  const results = await pool(repos, CONCURRENCY, async (c) => {
    const r = await inspect(c, { fetch: !!opts.fetch, gh })
    done++
    onProgress?.({ done, total, repo: r.name })
    return r
  })
  results.sort((a, b) => b.score - a.score || (b.lastCommit?.time ?? 0) - (a.lastCommit?.time ?? 0))
  return { at: Date.now(), fetch: !!opts.fetch, roots, ghAvailable: !!gh, repos: results }
}

let last: SweepResult | null = null
let inflight: { fetch: boolean; promise: Promise<SweepResult> } | null = null

export function register(ctx: MainContext) {
  ctx.ipc.handle('sweep:repos', () => {
    try {
      return listRepos()
    } catch (e: any) {
      return { roots: sweepRoots(), repos: [], error: String(e?.message ?? e) }
    }
  })
  ctx.ipc.handle('sweep:last', () => last)
  ctx.ipc.handle('sweep:run', async (_e, opts: { fetch?: boolean } = {}) => {
    const fetch = !!opts?.fetch
    // a second caller (background refresh, reopened panel) joins the running sweep
    if (inflight && (inflight.fetch || !fetch)) return inflight.promise
    const promise = runSweep({ fetch }, (p) => ctx.emit('sweep:progress', p))
      .then((res) => {
        last = res
        return res
      })
      .catch((e: any): SweepResult => ({ at: Date.now(), fetch, roots: sweepRoots(), ghAvailable: false, repos: [], error: String(e?.message ?? e) }))
      .finally(() => {
        if (inflight?.promise === promise) inflight = null
      })
    inflight = { fetch, promise }
    return promise
  })
}
