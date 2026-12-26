// What the team actually did, held against what it was told to do — read just before the user merges.
//
// Everything here is derived from fleet state alone: at fleet_finish the crew is still in
// s.members (dismissTeam only runs once the user merges), so each worker's owns/doneWhen/report
// are all still there to check the lead's Ready card against.

import { spelledOut } from './ansi'
import { definesCheck } from './checkFiles'
import type { FleetMember, FleetReady, FleetState } from './fleet'
import { succeeded } from './live'

/**
 * A name an agent chose, with what cannot be seen in it spelled out. U+FE0F stays right after a picture, and in a keycap: it
 * is part of many an emoji. Others that belong to a character do not stay, as a Japanese variant or the narrow space that
 * macOS puts before AM: with and without them two names can look the same.
 */
export const shownName = (p: string) => p.split(/(?<=\p{ExtPict})\uFE0F|(?<=[\d#*])\uFE0F(?=\u20E3)/u).map(spelledOut).join('\uFE0F')

/** A worker's done_when, and whether its own report backs it up. */
export interface Claim {
  who: string
  /** its worktree — the join key for what it spent getting here */
  cwd: string
  /** the check the lead promised would prove this task done */
  doneWhen: string
  /** the worker's own words on what it ran, when it got that far */
  report?: string
  /** it reported done and the lead merged it */
  reportedAndMerged: boolean
  /** why the worker has not both reported and been merged */
  gap?: 'never reported' | 'reported but not merged' | 'still working' | 'blocked or stopped'
}

/**
 * A changed file worth a second look, and every reason it is. One entry per file: a file that is
 * both outside the granted scope and sensitive says so once, rather than being listed under two
 * headings.
 */
export interface FileFlag {
  path: string
  /** no member was granted this file */
  outside: boolean
  /** the charter's won't-touch entry this file falls under: the user ruled it out whoever was granted it */
  excluded?: string
  /** why it is worth a look whoever owns it */
  why?: string
}

export interface MergeReview {
  /** excluded files first, then outside-the-scope ones, then the merely sensitive */
  flags: FileFlag[]
  claims: Claim[]
  /** a file in the diff is one the charter ruled out */
  blocked: boolean
  /** nothing is blocked, every file in the diff was inside someone's owns, and every worker has reported and been merged */
  clean: boolean
}

/** Paths worth a second look whoever changed them, matched against the diff. */
const RISKS: { why: string; hit: (p: string) => boolean }[] = [
  { why: 'may change dependencies or scripts', hit: (p) => /(^|\/)package\.json$/.test(p) },
  { why: 'changes the lockfile', hit: (p) => /(^|\/)package-lock\.json$/.test(p) },
  { why: 'changes the build or packaging', hit: (p) => /(^|\/)(electron-builder\.yml|electron\.vite\.config\.ts)$/.test(p) },
  { why: 'changes CI', hit: (p) => p.startsWith('.github/') },
  { why: 'relaxes or tightens typechecking', hit: (p) => /(^|\/)tsconfig[^/]*\.json$/.test(p) },
  { why: 'looks like a database migration', hit: (p) => /migrat/i.test(p) },
  { why: 'looks like a credential', hit: (p) => /(^|\/)\.env($|\.)|\.(pem|key|p12|pfx)$/i.test(p) }
]

/** git reports forward slashes; `owns` comes from an agent and may not. */
export const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')

/** The longest file claim that is compared: a claim is written by a model, and no real one comes near this. */
export const MAX_ENTRY = 300
/** The steps that comparing globs may take in one go: up to a second. Far beyond what real entries need. */
export const MAX_STEPS = 10_000_000

/**
 * A glob as `coversPath` takes it: a name of only stars is `**`, one that starts with `**` is at any depth
 * below (`src/**.ts` is `src/**\/*.ts`), and so is a glob with no slash.
 */
export function globSegments(glob: string): string[] {
  const names = glob.replace(/(^|\/)\*{2,}(?=[^/*])/g, '$1**/*').split('/').map((n) => (/^\*{2,}$/.test(n) ? '**' : n.replace(/\*+/g, '*')))
  if (names.length === 1) names.unshift('**')
  return names.filter((n, i) => n !== '**' || names[i - 1] !== '**')
}

/** One name against one name: `*` is any run of characters, `?` any one. Only the last `*` is ever retried. */
function nameMatches(glob: string, name: string, work: { left: number }): boolean {
  let g = 0
  let star = -1
  let from = 0
  for (let n = 0; n < name.length; ) {
    if (work.left-- <= 0) return false
    if (glob[g] === '*') {
      star = g++
      from = n
    } else if (g < glob.length && (glob[g] === name[n] || glob[g] === '?')) {
      g++
      n++
    } else if (star >= 0) {
      g = star + 1
      n = ++from
    } else return false
  }
  while (glob[g] === '*') g++
  return g === glob.length
}

/**
 * Does the glob match this path, or a folder it is in? Not with a regex: that backtracks, and a glob
 * made for it can hold the app up for minutes. The same walk as `nameMatches`, a folder at a time:
 * only the last `**` is ever retried. With no work left the answer is no.
 */
export function coversPath(glob: string[], path: string[], work: { left: number }): boolean {
  let p = 0
  let star = -1
  let from = 0
  for (let g = 0; g < glob.length; ) {
    if (work.left-- <= 0) return false
    const name = path[p]
    if (glob[g] === '**') {
      star = g++
      from = p
    } else if (name === undefined) return false
    else if (nameMatches(glob[g] ?? '', name, work)) {
      g++
      p++
    } else if (star >= 0) {
      g = star + 1
      p = ++from
    } else return false
  }
  return true
}

/**
 * `**` after a part of a name crosses folders too (`a**b` covers `ab`, `axb` and `ax/yb`), which no one
 * glob says: such an entry is any of these. The rest of one with more than four of them is not looked
 * at, so that it covers more, never less.
 */
const readings = (o: string, more = 4): string[] => {
  const at = /([^/*])\*{2,}(\/|(?=[^/*]))/.exec(o)
  if (!at) return [o]
  const [all, before, slash] = at
  const head = o.slice(0, at.index) + before
  if (!more) return [`${head}*`]
  const tail = (slash ? '' : '*') + o.slice(at.index + all.length)
  return [...readings(head + tail, more - 1), ...readings(`${head}*/**/${tail}`, more - 1)]
}

/** A file (already `norm`ed) and an entry, each taken apart once: a review holds every file against every entry. */
type Named = { file: string; path: string[] }
type Entry = (f: Named, work: { left: number }) => boolean
const named = (f: string): Named => {
  const file = f.toLowerCase()
  // the root is the empty name before a first slash
  return { file, path: `/${file}`.split('/') }
}
const entry = (raw: string): Entry => {
  // a leading slash anchors at the root, as in .gitignore, which an entry is anyway
  const o = norm(norm(raw).replace(/^\/+/, '')).toLowerCase()
  if (!o) return () => false
  if (!/[*?]/.test(o)) return ({ file }) => file === o || file.startsWith(`${o}/`)
  // four stars or more before a slash have always covered what `**` does without it (`a****/b` on `axb`)
  const glob = (o.includes('/') ? `/${o}` : `**/${o}`).replace(/\*{4,}\/(\*{2,}\/)*/g, '**')
  const globs = readings(glob).map(globSegments)
  return ({ path }, work) => globs.some((g) => coversPath(g, path, work))
}

/**
 * Does one entry cover `f` (already `norm`ed)? A plain entry is the file itself or a folder holding
 * it, from the repo root. An entry with a wildcard is a glob, matched the way .gitignore does: from
 * the root when it has a slash, at any depth when it has none (`*.lock`), and a folder it matches
 * covers what is inside. Case is ignored: on Windows and macOS `Docs` and `docs` are one folder.
 */
export const covers = (f: string, raw: string, work = { left: Infinity }): boolean => entry(raw)(named(f), work)

/** Is a file inside one of `owns`? */
const owner = (owns: string[]) => {
  const all = owns.map(entry)
  return (file: string, work = { left: Infinity }): boolean => {
    const f = named(norm(file))
    return all.some((covered) => covered(f, work))
  }
}
export const ownedBy = (file: string, owns: string[] | undefined): boolean => owner(owns ?? [])(file)

/**
 * An exclusion `covers` may match, or null for one that must not be used at all: a pattern of
 * wildcards alone (`*`, `**\/*`) would refuse every merge over a rule the user never saw as
 * "everything". Normed twice: stripping the leading slash can uncover a `./` (`/./*`).
 */
const asExclusion = (raw: string): string | null => {
  const o = norm(norm(raw).replace(/^\/+/, ''))
  return o && !/^[*/?]+$/.test(o) ? o : null
}

/**
 * Whether the merge gate can hold anyone to this exclusion. A description ("the auth module")
 * matches no path, so the card says it is not enforced rather than promising what nothing checks.
 */
export const enforceable = (raw: string): boolean => {
  const o = asExclusion(raw)
  return o !== null && !(/\s/.test(o) && !/[/.*?]/.test(o))
}

/**
 * The `wontTouch` entry that covers `file`, as it was written, or null. git names files from the
 * repo root; a project opened at a sub-folder (`prefix`) may have its rules written from there, so
 * an entry matching either way counts.
 */
export const excludedBy = (file: string, wontTouch: string[] | undefined, prefix = ''): string | null => excluder(wontTouch, prefix)(file)

function excluder(wontTouch: string[] | undefined, prefix = '') {
  const p = norm(prefix)
  const work = { left: Infinity }
  const all = (wontTouch ?? []).flatMap((raw) => {
    const o = asExclusion(raw)
    return o === null ? [] : [{ raw, covered: entry(o) }]
  })
  return (file: string): string | null => {
    const f = norm(file)
    const names = [f, ...(p && f.startsWith(`${p}/`) ? [f.slice(p.length + 1)] : [])].map(named)
    return all.find(({ covered }) => names.some((n) => covered(n, work)))?.raw ?? null
  }
}

const gapOf = (m: FleetMember): Claim['gap'] | undefined => {
  if (m.status === 'merged') return m.report ? undefined : 'never reported'
  if (m.status === 'working' || m.status === 'starting') return m.report ? 'reported but not merged' : 'still working'
  if (m.status === 'reported') return 'reported but not merged'
  return m.report ? 'blocked or stopped' : 'never reported'
}

/**
 * The crew under this lead, oldest first. Reviewers get no owns/done_when when they are spawned, so
 * they carry no claim and own nothing — they are left out of both halves of the review.
 */
const crewOf = (s: FleetState, leadId: string) =>
  Object.values(s.members)
    .filter((m) => m.leadId === leadId && m.role === 'worker')
    .sort((a, b) => a.createdAt - b.createdAt)

/** null when there is nothing to review (no Ready card, or one with no diff behind it). */
export function reviewReady(s: FleetState): MergeReview | null {
  const r = s.ready
  if (!r) return null
  const crew = crewOf(s, r.leadId)
  const lead = s.members[r.leadId]

  const claims: Claim[] = crew
    .filter((m) => m.doneWhen)
    .map((m) => {
      const gap = gapOf(m)
      return {
        who: m.name,
        cwd: m.cwd,
        doneWhen: m.doneWhen!,
        ...(m.report ? { report: m.report } : {}),
        reportedAndMerged: !gap,
        ...(gap ? { gap } : {})
      }
    })

  // The lead's own worktree is where integration commits land, so anything it owns counts as granted
  // too; in a one-member team that is the whole diff.
  // ponytail: claims are written by a model, so there is a limit to comparing them, and a file left uncompared counts as
  // outside. Some 8,000 files against 100 globs reach it; compare folders before files should a real merge get there.
  const claimed = [...crew.flatMap((m) => m.owns ?? []), ...(lead?.owns ?? [])]
  // one that is too long to compare is still a claim: it covers nothing, so every file is outside of it
  const granted = owner(claimed.filter((o) => o.length <= MAX_ENTRY))
  const ruledOut = excluder(s.charter?.wontTouch, s.repoPrefix)
  const work = { left: MAX_STEPS }
  const flags: FileFlag[] = []
  for (const f of r.files) {
    const outside = claimed.length > 0 && !granted(f, work)
    const excluded = ruledOut(f)
    const rule = RISKS.find((x) => x.hit(norm(f)))
    if (excluded || outside || rule) flags.push({ path: f, outside, ...(excluded ? { excluded } : {}), ...(rule ? { why: rule.why } : {}) })
  }
  // what the user ruled out comes first, then reaching outside the brief; a sensitive file somebody owns is a note
  flags.sort((a, b) => Number(!!b.excluded) - Number(!!a.excluded) || Number(b.outside) - Number(a.outside))

  const blocked = flags.some((f) => f.excluded)
  return { flags, claims, blocked, clean: !blocked && !flags.some((f) => f.outside) && claims.every((c) => c.reportedAndMerged) }
}

/**
 * Nothing to merge into the checkout: no branch, no commits, or the work went to a pull request
 * instead. The Ready card then offers Done rather than Merge, on the board and on the phone.
 */
export const closeOnly = (r: Pick<FleetReady, 'branch' | 'commits' | 'prUrl'>) => !r.branch || r.commits === 0 || !!r.prUrl

export interface Stall {
  who: string
  consoleId: string
  /** minutes its console has printed nothing */
  minutes: number
}

/**
 * Silence that makes a member stalled: Claude Code, Codex and Gemini all redraw while they work, a
 * tool call in flight included, so a console this quiet is waiting on something or stuck. One
 * threshold for the Inbox card and the ambient line (drift.ts), so they cannot disagree.
 */
export const QUIET_MINUTES = 5

/**
 * Members still going that have gone quiet, quietest first. Measured from the last output the main
 * process saw (`lastOutputAt`, which it restarts when it starts watching: see live.watchFrom), never
 * from the estimate: this is what works on the first goal in a fresh repo, where nothing estimated
 * anything.
 */
export function stalled(s: FleetState, now: number, quietMinutes = QUIET_MINUTES): Stall[] {
  return Object.values(s.members)
    .filter((m) => (m.status === 'working' || m.status === 'starting') && !m.report)
    .map((m) => ({ who: m.name, consoleId: m.id, minutes: Math.floor((now - (m.lastOutputAt ?? m.createdAt)) / 60000) }))
    .filter((x) => x.minutes >= quietMinutes)
    .sort((a, b) => b.minutes - a.minutes)
}

/** Only a successful, stable check of the offered commit verifies a Ready card. */
export function verificationOf(r: FleetReady): 'passed' | 'failed' | 'stale' | 'unobserved' {
  const e = r.evidence
  if (!e) return 'unobserved'
  if (!r.head || e.run.head !== r.head || e.run.stable !== true) return 'stale'
  return succeeded(e.run) ? 'passed' : 'failed'
}

// ---- risk flags: what the diff itself says deserves a second look, whoever changed it

export type RiskFlag = 'tests-removed' | 'tests-skipped' | 'check-definition-changed' | 'lockfile-only-dep' | 'large-deletion' | 'secrets-like' | 'secrets-in-history' | 'ci-config-changed' | 'git-attributes-changed'

export interface Risk {
  flag: RiskFlag
  file: string
  /** a sentence for the card. It never quotes the diff: a line that holds a secret must not be repeated. */
  why: string
  /** the one commit it is about, where the changes as a whole do not show it */
  commit?: string
}

export interface PatchFile {
  path: string
  /** the name it had, when the change moved it */
  from?: string
  added: number
  removed: number
  /** git's patch for this file; without one only its name and counts are judged */
  patch?: string
  /** git gave no lines for it, only that it differs */
  binary?: boolean
}

/** A name in a git patch: quoted, C-style, when it holds a quote, a backslash or a control character. */
const gitName = (raw: string): string => {
  const s = raw.replace(/\t$/, '')
  if (!s.startsWith('"')) return s
  try {
    return JSON.parse(s) as string
  } catch {
    return s.slice(1, -1)
  }
}

/**
 * The part of a patch before its first hunk, and the hunks, as lines. A fragment without `@@` is all
 * hunk. Only \n ends a line, here and below: a regex's `m` also stops at \r and U+2028, which a
 * changed line may hold, and what follows one would then pass for a line of git's own.
 */
const splitPatch = (patch: string): [head: string[], hunks: string[]] => {
  const lines = patch.split('\n')
  const at = lines.findIndex((l) => l.startsWith('@@ '))
  if (at >= 0) return [lines.slice(0, at), lines.slice(at)]
  return lines.some((l) => /^(diff --git |--- |\+\+\+ |rename |deleted file )/.test(l)) ? [lines, []] : [[], lines]
}

const deletes = (head: string[]) => head.some((l) => l.startsWith('deleted file mode ') || l.startsWith('+++ /dev/null'))

/** `git diff -p` as files. It has to be made with git's a/ and b/ prefixes, whatever the user's config. */
export function patchFiles(out: string): PatchFile[] {
  // every line of a change starts with a space, + or -, so this can only be git's own
  return `\n${out}`.split('\ndiff --git ').slice(1).map((rest) => {
    const patch = `diff --git ${rest}`
    const [head, hunks] = splitPatch(patch)
    const named = (start: string) => {
      const name = head.find((l) => l.startsWith(start))?.slice(start.length)
      return name === undefined || name.startsWith('/dev/null') ? undefined : gitName(name)
    }
    const from = named('rename from ')
    // a binary, empty or mode-only change names itself on the first line alone, as the same name twice
    const first = head[0]!.slice('diff --git '.length)
    const path = named('rename to ') ?? (named('+++ ') ?? named('--- ') ?? gitName(first.slice(Math.ceil(first.length / 2)))).slice(2)
    return {
      path,
      ...(from === undefined ? {} : { from }),
      added: hunks.filter((l) => l.startsWith('+')).length,
      removed: hunks.filter((l) => l.startsWith('-')).length,
      patch,
      ...(head.some((l) => l.startsWith('Binary files ')) ? { binary: true } : {})
    }
  })
}

/** What one commit changed by itself. */
export interface PatchCommit {
  id: string
  files: PatchFile[]
}

/** `git log -p --format=tformat:commit %H` as commits, the newest first as git gives them. The same goes for the prefixes. */
export const patchCommits = (out: string): PatchCommit[] => `\n${out}`.split('\ncommit ').slice(1).map((c) => ({ id: c.split('\n', 1)[0]!, files: patchFiles(c) }))

/** Names whose content nobody expects to read as text. Not `.db` or `.bin`, say, which may well hold some. */
const NOT_TEXT = /\.(png|jpe?g|gif|webp|avif|bmp|ico|icns|tiff?|psd|pdf|zip|gz|tgz|bz2|xz|zst|7z|rar|jar|woff2?|ttf|otf|eot|mp[34]|m4a|wav|ogg|flac|mov|webm|avi|mkv|wasm|exe|dll|so|dylib|class|pyc|sqlite3?|docx?|xlsx?|pptx?|lockb)$/i

/** A new or changed file in Git LFS: the commit has a pointer with a hash in its place, and this line of that always changes. */
const LFS_POINTER = /^\+oid sha256:\w{64}/m

/**
 * Whether this file's lines are not in the patch though its name says text: an attribute (`*.ts -diff` or
 * `*.ts filter=lfs`, which the team's own branch can add) or a stray NUL is enough.
 * The name it had counts too: text renamed to `k.png` is still text. A deleted file adds nothing to look for.
 */
const unread = (f: PatchFile): boolean => (!!f.binary || LFS_POINTER.test(f.patch ?? '')) && [f.path, f.from ?? f.path].some((p) => !NOT_TEXT.test(p)) && !deletes(splitPatch(f.patch ?? '')[0])

/** Said under "Worth a look" where git gave no patch at all, so that no rows never reads as "nothing found" when nobody could look. */
export const RISKS_PARTIAL = 'The diff could not be read in full, so secrets and skipped tests were not looked for.'

/** The same where only the look at each commit by itself could not be had. */
export const COMMITS_UNREAD = 'The commits could not be read one by one, so a secret that a later commit took out again was not looked for.'

/** The same where a package.json was seen only in part, which counts as other scripts (changesChecks). */
export const SCRIPTS_UNREAD = 'A package.json could not be read whole, so it is listed as if its scripts had changed.'

/** The same for single files: everything else was looked through. */
export const notRead = (files: PatchFile[]): string[] => {
  // by name, so that the same files always read the same (turnedUp)
  const names = [...new Set(files.filter(unread).map((f) => f.path))].sort()
  const rest = names.length > 5 ? ` and ${names.length - 5} more` : ''
  return names.length ? [`Not read, because git gives no text for ${names.length > 1 ? 'them' : 'it'}: ${names.slice(0, 5).join(', ')}${rest}.`] : []
}

/** What a Ready card says was not looked at. One from an older version does not say, and nobody looked; one without a branch has no changes. */
export const notLookedAt = (r: Pick<FleetReady, 'branch' | 'risksUnread'>): string[] =>
  r.risksUnread ?? (r.branch ? ['This card is from an older version, which did not look through the changes.'] : [])

/** The endings of files that hold code. `a.test.ts.bak` holds none that a runner starts, nor does the `a.test.ts.snap` beside a test. */
const CODE = /\.([cm]?[jt]sx?|g[jt]s|vue|svelte|astro|coffee|py|rb|go|rs|php|java|kts?|groovy|scala|cs|fs|swift|dart|exs?|erl|luau?|cc?|cpp|cxx|mm|zig|hs|jl|[rR]|pl|sql|sh|bats|ps1|clj[cs]?)$/
const TEST_NAME = /\.(test|spec|cy)\.[^/.]+$|(^|\/)test_[^/]*\.(py|rb)$|_(test|spec)\.(py|go|rb|exs|dart|rs|lua|c|cc|cpp)$|[a-z\d](Tests?|IT)\.(java|kt|groovy|scala|cs|swift|php)$|[a-z\d]Spec\.(kt|groovy|scala)$|(^|\/)__tests__\//
/** Folders for tests, which also hold what the tests only use: a file there is one when a test is declared in it. */
const TEST_FOLDER = /(^|\/)(tests?|specs?|e2e)\//
const isTest = (file: string): boolean => CODE.test(file) && TEST_NAME.test(file)
const mayHoldTests = (file: string): boolean => isTest(file) || (CODE.test(file) && TEST_FOLDER.test(file))

/**
 * Where a test is declared, in the languages people mostly write them in; with its name, where that is on the same line.
 * Here and below it is up to nine names in a row, not any number: the engine has room for only so many, and throws on more.
 */
const DECLARES = [
  // JavaScript: not a method of something else, and not one that a string or a patch in a test quotes
  /(?<![\w.$'"`+-])(?:(?:Deno|QUnit|t)\.)?[xf]?(?:it|test|specify)(?:\.(?:only|skip|todo|fixme|fails|failing|concurrent|sequential|serial|each|skipIf|runIf)){0,9}\((?:\s*(['"`])(?<name>.*?)\1)?/g,
  // Ruby
  /^\s*x?(?:it|specify|test) (['"])(?<name>.*?)\1/g,
  // Python, Go, Swift, Ruby, PHP
  /\b(?:def|func(?: \([^)]{0,80}\))?|public function) (?<name>[Tt]est\w*|Fuzz\w*)/g,
  // Rust, then Java and Kotlin, then C#
  /#\[(?:\w+::){0,9}(?:test|rstest|test_case)\b|@(?:Test|ParameterizedTest|RepeatedTest)\b|\[(?:Test|TestCase|TestMethod|Fact|Theory)[\](]/g
]
const COMMENT = /^\s*(\/\/|\/?\*|#(?!\[))/
const testsIn = (lines: string[]): string[] =>
  lines.filter((l) => !COMMENT.test(l)).flatMap((l) => DECLARES.flatMap((re) => Array.from(l.matchAll(re), (m) => m.groups?.name ?? m[0])))

/**
 * What keeps tests from running, by language: one marked to run alone (`only`), which leaves out all others, or one that
 * is skipped. An option of node's runner counts where it says so outright: `{ skip: !WIN }` is how a test for one system is written.
 */
const OFF: { files: RegExp; only?: RegExp; skip: RegExp }[] = [
  {
    files: /\.[cm]?[jt]sx?$/,
    only: /(?<![\w.$'"`+-])(?:(?:(?:Deno|QUnit|t)\.)?(?:it|test|specify|describe|context|suite)(?:\.\w+){0,9}\.only\b|f(?:it|describe|context)(?:\.\w+){0,9}\()|[{,]\s*only:\s*true\b/,
    skip: /(?<![\w.$'"`+-])(?:(?:(?:Deno|QUnit|t)\.)?(?:it|test|specify|describe|context|suite)(?:\.\w+){0,9}\.(?:skip|skipIf|todo|fixme|ignore)\b|x(?:it|test|specify|describe|context)(?:\.\w+){0,9}\(|(?:t|this|ctx|QUnit)\.(?:skip|todo)\()|[{,]\s*skip:\s*(?:true\b|(?:"[^"]*"|'[^']*'|`[^`]*`)\s*[,}])/
  },
  { files: /\.py$/, skip: /\bpytest\.mark\.(?:skip|skipif|xfail)\b|\bpytest\.(?:skip|xfail)\(|@unittest\.(?:skip|expectedFailure)|\.skipTest\(/ },
  { files: /\.go$/, skip: /\bt\.Skip(?:f|Now)?\(/ },
  { files: /\.rs$/, skip: /#\[ignore\b/ },
  { files: /\.rb$/, only: /^\s*f(?:it|describe|context)\b/, skip: /^\s*(?:x(?:it|describe|context)|skip|pending)\b/ },
  { files: /\.(java|kt|groovy|scala|cs)$/, skip: /@(?:Disabled|Ignore)\b|\[Ignore\b|\bSkip\s*=\s*"/ }
]
const offIn = (file: string, lines: string[], how: 'only' | 'skip'): string[] =>
  lines.filter((l) => !COMMENT.test(l) && OFF.some((o) => o.files.test(file) && o[how]?.test(l))).map((l) => l.trim())

/** What of each list is in none of `others`; one there makes up for one here. */
const without = (lists: string[][], others: string[]): string[][] => {
  const left = new Map<string, number>()
  for (const x of others) left.set(x, (left.get(x) ?? 0) + 1)
  return lists.map((list) => list.filter((x) => {
    const n = left.get(x) ?? 0
    if (n) left.set(x, n - 1)
    return !n
  }))
}

/** A lockfile, and the file a person edits to change what it locks. */
const LOCKS: Record<string, string> = {
  'package-lock.json': 'package.json',
  'npm-shrinkwrap.json': 'package.json',
  'yarn.lock': 'package.json',
  'pnpm-lock.yaml': 'package.json',
  'bun.lock': 'package.json',
  'bun.lockb': 'package.json',
  'Cargo.lock': 'Cargo.toml',
  'poetry.lock': 'pyproject.toml',
  'uv.lock': 'pyproject.toml',
  'Pipfile.lock': 'Pipfile',
  'Gemfile.lock': 'Gemfile',
  'composer.lock': 'composer.json',
  'go.sum': 'go.mod'
}

const PEM = /-----BEGIN ([A-Z]+ )?PRIVATE KEY-----/
/** What a private key has behind that line, and neither a placeholder nor code that looks for the line does. */
const KEY = /[A-Za-z0-9+/]{40}/
/** Published shapes of the keys that matter most, as docs/engineering-audit.md §11 scans for. */
const SECRETS: { kind: string; re: RegExp }[] = [
  { kind: 'a GitHub token', re: /\bgh[pousr]_[A-Za-z0-9]{36}|\bgithub_pat_[A-Za-z0-9_]{22}/g },
  { kind: 'an Anthropic key', re: /\bsk-ant-[\w-]{20}/g },
  { kind: 'an OpenAI key', re: /\bsk-(proj|svcacct|admin)-[\w-]{20}|\bsk-[A-Za-z0-9]{32}/g },
  // but not one from its manual, all of which end in EXAMPLE
  { kind: 'an AWS key', re: /\b(AKIA|ASIA)(?![A-Z0-9]{9}EXAMPLE\b)[A-Z0-9]{16}\b/g },
  { kind: 'a Google key', re: /\bAIza[\w-]{35}/g },
  { kind: 'a Slack token', re: /\bxox[abeoprs]-[A-Za-z0-9-]{20,500}/g },
  { kind: 'a Stripe key', re: /\b[sr]k_live_[A-Za-z0-9]{20}/g },
  { kind: 'an npm token', re: /\bnpm_[A-Za-z0-9]{36}/g },
  { kind: 'a GitLab token', re: /\bglpat-[\w-]{20}/g },
  // with what follows it, since the first line is the same in each; an encrypted one has a few names with a hyphen there
  { kind: 'a private key', re: /-----BEGIN ([A-Z]+ )?PRIVATE KEY-----[^-]*(?:-[^-]+){0,9}/g }
]

/** A password has no shape of its own, so only where one is expected: a .env file, not one that shows others how to write theirs. */
const ENV_FILE = /\.env(\.[^/]*)?$/
const ENV_SAMPLE = /(example|sample|template|dist|default|test)[^/]*$/i
const ENV_SECRET = /^\s*(?:export\s+)?(?!\w*PUBLIC)\w*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|(?:SECRET|PRIVATE|ACCESS)_?KEY)\s*=\s*(['"]?)([^\s'"]{8,5000})/i
/** what stands in for one: a reference to where it is, or words that ask for it */
const NO_SECRET = /^([$<{%]|\w+:)|change|your|example|placeholder|dummy|replace|xxx|\*\*\*|\.\.\.|^(password|postgres|secret)\d*$/i

/** What looks like a secret in these lines, with its kind. The text is there to be compared, never to be shown. */
const secretsIn = (file: string, lines: string[]): [text: string, kind: string][] => {
  const all = lines.join('\n')
  const found = SECRETS.flatMap((s) => Array.from(all.matchAll(s.re), (m): [string, string] => [m[0], s.kind]))
  if (!ENV_FILE.test(file) || ENV_SAMPLE.test(file)) return found
  const words = lines.map((l) => ENV_SECRET.exec(l)?.[2]).filter((w) => w && !NO_SECRET.test(w) && !found.some(([text]) => w.includes(text))) as string[]
  return [...found, ...words.map((w): [string, string] => [w, 'a password'])]
}
const looksLike = (found: [string, string][]) => `what looks like ${[...new Set(found.map(([, kind]) => kind))].join(' and ')}`

/** One side of a file's hunks: the lines that came in, or those that went. */
const side = (hunks: string[], sign: '+' | '-') => hunks.filter((l) => l.startsWith(sign)).map((l) => l.slice(1))

const RUNS_CHANGED = 'changes what a check or build runs'
const SCRIPTS_CHANGED = 'changes the scripts that checks run'
/** Where a runner, git or a script looks for such a file unless told otherwise. */
const AT_TOP = /^((\.husky|\.githooks|\.cargo|scripts)\/)?[^/]+$/
/** Blocks of a package.json, besides `scripts`, that say how a check or a hook runs. */
const RUNS = ['jest', 'vitest', 'mocha', 'ava', 'tap', 'nyc', 'c8', 'babel', 'eslintConfig', 'husky', 'lint-staged', 'simple-git-hooks', 'wireit', 'nx']

/**
 * What the patch of a whole package.json changes in how checks run. Both versions are read as npm reads them, so it does
 * not matter how a change is written. What cannot be read, a part of the file too, counts as changed.
 */
function changesChecks(hunks: string[]): string | null {
  const version = (sign: string) => {
    const text = hunks.filter((l) => l[0] === ' ' || l[0] === sign).map((l) => l.slice(1)).join('\n').replace(/^\ufeff/, '')
    return text.trim() ? Object(JSON.parse(text)) : {}
  }
  const sorted = (_: string, v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v)
  if (!hunks.length) return null
  if (!/^@@ -[01](,\d+)? \+[01](,\d+)? @@/.test(hunks[0]!)) return SCRIPTS_CHANGED
  try {
    const [was, is] = [version('-'), version('+')]
    const differs = (key: string) => JSON.stringify(was[key], sorted) !== JSON.stringify(is[key], sorted)
    return differs('scripts') ? SCRIPTS_CHANGED : RUNS.some(differs) ? RUNS_CHANGED : null
  } catch {
    return SCRIPTS_CHANGED
  }
}

/** What CI runs, for the services whose files people know by name. */
const CI = /^\.(github\/(workflows|actions)|circleci)\/|(^|\/)(\.gitlab-ci\.yml|\.travis\.yml|azure-pipelines\.ya?ml|Jenkinsfile)$/

/**
 * What in this diff deserves a second look. No model is asked, and nothing here stops a merge: a flag
 * says where to read first. In order of file, then flag, so the same diff always reads the same, and secrets before all
 * of that: the card folds a long list, and one must not be behind the fold.
 *
 * `commits` are looked through for secrets alone. A merge brings each of them in and a push sends each, so one that a later
 * commit took out again is in none of `files`, and in the history from then on.
 */
export function riskFlags(files: PatchFile[], commits: PatchCommit[] = []): Risk[] {
  const out: Risk[] = []
  /** the secrets that are said already, or were there before */
  const seen = new Set<string>()
  const paths = files.map((f) => norm(f.path))
  const left = files.flatMap((f) => (f.from === undefined ? [] : [norm(f.from)]))
  // over the whole diff: a test that turns up in another file was moved
  const sides = files.map((f, i) => {
    const file = paths[i]!
    const hunks = mayHoldTests(file) ? splitPatch(f.patch ?? '')[1] : []
    const of = (lines: string[]) => ({ tests: testsIn(lines), only: offIn(file, lines, 'only'), skip: offIn(file, lines, 'skip') })
    return { had: of(side(hunks, '-')), has: of(side(hunks, '+')) }
  })
  const added = (what: 'tests' | 'only' | 'skip') => without(sides.map((s) => s.has[what]), sides.flatMap((s) => s.had[what]))
  const lost = without(sides.map((s) => s.had.tests), sides.flatMap((s) => s.has.tests))
  const [fresh, only, skip] = [added('tests'), added('only'), added('skip')]
  files.forEach(({ from: was, added, removed, patch, binary }, i) => {
    const file = paths[i]!
    const name = file.slice(file.lastIndexOf('/') + 1)
    const from = was === undefined ? null : norm(was)
    const flag = (f: RiskFlag, why: string, at = file) => out.push({ flag: f, file: at, why })
    // a move touches the name it left: a workflow or a test that is now called something else no longer runs
    const movedAway = (hit: (p: string) => boolean): string | null => (from !== null && hit(from) && !hit(file) ? from : null)
    const [head, hunks] = splitPatch(patch ?? '')
    const plus = side(hunks, '+')

    const gone = lost[i]!.length
    const anew = fresh[i]!.length
    // git shows a few lines around a change, so an end at line 0 is that of a file with nothing in it
    const empty = hunks.length > 0 && /^@@ -\S+ \+0,0 @@/.test(hunks[0]!)
    if (deletes(head) || empty) {
      if (gone || (isTest(file) && !sides[i]!.had.tests.length)) flag('tests-removed', `${empty && !deletes(head) ? 'empties' : 'deletes'} a test file`)
    } else if (gone && (!anew || gone - anew > 2)) flag('tests-removed', `takes out ${gone} ${gone > 1 ? 'tests' : 'test'}${anew ? ` and adds ${anew}` : ''}`)
    else if (isTest(file) && patch === undefined && added === 0 && removed > 0) flag('tests-removed', 'takes lines out of a test file and adds none')
    // a file that only its folder says may be a test can move out of there as what the code uses too, but not lose its ending
    const test = movedAway(isTest) ?? (CODE.test(file) ? null : movedAway(mayHoldTests))
    if (test) flag('tests-removed', `moves a test file to ${file}, which is not a test`, test)
    if (only[i]!.length) flag('tests-skipped', 'runs only the tests that are marked, and skips all others')
    else if (skip[i]!.length) flag('tests-skipped', 'skips a test')

    // one that moved along with its package runs what it ran, unless it is another by its name, or is now what the top folder has, or was
    const along = from !== null && from.endsWith(`/${name}`) && !AT_TOP.test(from) && !AT_TOP.test(file) && definesCheck(from) && !binary && !head.some((l) => l.startsWith('old mode '))
    if (name === 'package.json') {
      const why = patch === undefined || binary || (from !== null && !along) ? SCRIPTS_CHANGED : changesChecks(hunks)
      if (why) flag('check-definition-changed', why)
    } else if (definesCheck(file) && !(along && patch !== undefined && !hunks.length)) flag('check-definition-changed', RUNS_CHANGED)
    const check = movedAway(definesCheck)
    if (check) flag('check-definition-changed', `moves what a check or build runs to ${file}`, check)

    const manifest = Object.hasOwn(LOCKS, name) ? LOCKS[name]! : null
    // a workspace's manifests sit below the one lockfile they share
    const dir = file.slice(0, file.length - name.length)
    if (manifest && ![...paths, ...left].some((p) => p === dir + manifest || (p.startsWith(dir) && p.endsWith(`/${manifest}`)))) flag('lockfile-only-dep', `changes locked dependencies, but no ${manifest} changed`)

    if (removed > 200 && added < 20) flag('large-deletion', `removes ${removed} lines and adds ${added}`)

    const found = secretsIn(file, plus)
    for (const [text] of found) seen.add(text)
    if (found.length) flag('secrets-like', `adds ${looksLike(found)}`)

    if (CI.test(file)) flag('ci-config-changed', 'changes what CI runs')
    const ci = movedAway((p) => CI.test(p))
    if (ci) flag('ci-config-changed', `moves a workflow to ${file}, where CI does not run it`, ci)

    // `merge=union` or a merge driver in it counts from the next merge on, and `-diff` hides what a file contains
    const attributes = (p: string) => /(^|\/)\.gitattributes$/i.test(p)
    if (attributes(file)) flag('git-attributes-changed', 'changes how git merges files and what a diff shows of them')
    const rules = movedAway(attributes)
    if (rules) flag('git-attributes-changed', `moves git's rules for files to ${file}, where git does not read them`, rules)
  })
  // what the changes as a whole take out was there before the branch
  for (const [i, f] of files.entries()) for (const [text] of secretsIn(paths[i]!, side(splitPatch(f.patch ?? '')[1], '-'))) seen.add(text)
  // from the oldest on: a line that a commit takes out before any has put it in was there before the branch
  for (const { id, files: changed } of commits.toReversed()) {
    const sides = changed.map((f) => ({ file: norm(f.path), hunks: splitPatch(f.patch ?? '')[1] }))
    for (const { file, hunks } of sides) for (const [text] of secretsIn(file, side(hunks, '-'))) seen.add(text)
    for (const { file, hunks } of sides) {
      const found = secretsIn(file, side(hunks, '+')).filter(([text]) => !seen.has(text) && !(PEM.test(text) && !KEY.test(text)))
      for (const [text] of found) seen.add(text)
      if (found.length) out.push({ flag: 'secrets-in-history', file, why: `${looksLike(found)} was taken out again, but stays in the history (commit ${id.slice(0, 7)})`, commit: id })
    }
  }
  const by = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
  const secret = (r: Risk) => Number(r.flag === 'secrets-like' || r.flag === 'secrets-in-history')
  return out.sort((a, b) => secret(b) - secret(a) || by(a.file, b.file) || by(a.flag, b.flag))
}

/** How many tests a row says are gone, if that is what it says. */
const gone = (r: Risk): number => Number(/^takes out (\d+)/.exec(r.why)?.[1])

/**
 * What a second look found that is not in the first, by the file it is in. A row with another number in it is the same one,
 * unless it says that more tests are gone. One with another commit is about another secret: no later commit changes the id of the first.
 */
export function turnedUp(was: Looked, now: Looked): string[] {
  const known = (r: Risk) =>
    was.risks.some((w) => w.file === r.file && w.flag === r.flag && w.commit === r.commit && (w.why === r.why || r.flag === 'large-deletion' || gone(r) <= gone(w)))
  const files = now.risks.filter((r) => !known(r)).map((r) => r.file)
  return [...new Set(files), ...(now.risksUnread.some((s) => !was.risksUnread.includes(s)) ? ['something that was not read'] : [])]
}
type Looked = { risks: Risk[]; risksUnread: string[] }
