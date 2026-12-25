import { execFile, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { loginEnv } from './env'
import { dirs } from './paths'
import { GUARDED, launch, launchOptions, programFile } from './platform'

// One way to run a child process, and one answer to what git's environment and arguments must be.
//
// There were four copies of the never-reject exec wrapper (git, sweep, ci, fleet) with three result
// shapes, and their git hardening had drifted: the sweep blocked every prompt, the git drawer blocked
// four of them, and fleet blocked one — while parsing --numstat output that LC_ALL=C exists to keep
// stable. Worse, a repo's own .git/config can name commands for git to run, and only one of the three
// places that produce a patch passed --no-ext-diff. Both are the same mistake: a decision taken at
// each call site instead of once.

export interface RunOut {
  code: number
  stdout: string
  stderr: string
}

export interface RunOpts {
  cwd: string
  env: Record<string, string>
  timeout?: number
  maxBuffer?: number
  /** written to stdin and closed (a commit message, so it never reaches a command line) */
  input?: string
}

/**
 * Run a command and resolve with what it did. Never rejects: every caller here wants the exit code,
 * and a non-zero exit is an answer rather than an exception. A failure with nothing on stderr still
 * gets a sentence, because "it failed" with an empty message is what makes these undiagnosable.
 *
 * `bin` may be a bare name: it is looked up on PATH and never in `cwd` (programFile).
 */
export function run(bin: string, args: string[], opts: RunOpts): Promise<RunOut> {
  const { cwd, env, timeout = 20_000, maxBuffer = 16 * 1024 * 1024, input } = opts
  const name = path.basename(bin)
  const failed = (stderr: string): RunOut => ({ code: 1, stdout: '', stderr })
  return new Promise((resolve) => {
    const file = programFile(bin, env)
    if (!file) return resolve(failed(`${name} is not installed`))
    const done = (err: any, stdout: string, stderr: string) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0
      let se = String(stderr ?? '')
      if (err && !se.trim() && !String(stdout ?? '').trim()) {
        se = err.killed ? `${name} timed out` : err.code === 'ENOENT' ? `${name} is not installed` : String(err.message ?? err)
      }
      resolve({ code, stdout: String(stdout ?? ''), stderr: se })
    }
    let child: ChildProcess
    try {
      const l = launch(file, args, env)
      child = execFile(l.file, l.args, { cwd, env, timeout, maxBuffer, ...launchOptions(l) }, done)
    } catch (e: any) {
      return resolve(failed(String(e?.message ?? e)))
    }
    if (input != null) {
      child.stdin?.write(input)
      child.stdin?.end()
    }
  })
}

let gitCache: Record<string, string> | null = null
/**
 * git's environment. Nothing may prompt (a prompt in a child of the main process is a hang nobody
 * can see), nothing may localise its output (it is parsed), nothing may page it.
 */
export async function gitEnv(): Promise<Record<string, string>> {
  if (gitCache) return gitCache
  const env: Record<string, string> = {
    ...(await loginEnv()),
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C',
    GIT_PAGER: 'cat',
    GCM_INTERACTIVE: 'never',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
    ...GUARDED,
    ...HARDENED_CONFIG_ENV
  }
  // and ssh must not wait for a host key or a passphrase either
  if (!env.GIT_SSH_COMMAND) env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes -o ConnectTimeout=6'
  gitCache = env
  return env
}

let ghCache: Record<string, string> | null = null
/** gh's environment: no prompts, no update notice, no spinner, no colour. */
export async function ghEnv(): Promise<Record<string, string>> {
  ghCache ??= {
    ...(await loginEnv()),
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    GH_SPINNER_DISABLED: '1',
    NO_COLOR: '1',
    ...GUARDED,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    // gh runs git itself, without GIT_OPTS: the same switches reach it through the environment
    ...HARDENED_CONFIG_ENV
  }
  return ghCache
}

/**
 * Options given to git itself, before any subcommand.
 *
 * `core.fsmonitor` names a program that `git status` runs, and it is read from the repository's own
 * .git/config — so a repo can turn "git status" into "run this". The app runs git in repos the user
 * never vetted: the morning sweep walks whole directory trees, and an agent that may edit files but
 * not run commands can write .git/config. This is not the user's own shell, where their config is
 * their business; here it is input.
 *
 * `merge.autoStash` runs nothing, but with it on git takes a merge over uncommitted work: it stashes
 * that work, merges, and reports success also when putting it back ended in conflict markers in the
 * user's file. The app says "Merged" on that word, so here git refuses such a merge, as it does by default.
 */
export const GIT_OPTS = ['-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false', '-c', 'merge.autoStash=false']

/**
 * GIT_OPTS again, as environment: config given this way ranks with -c, above a repository's own, and
 * it reaches every git process started under it — the ones gh starts, and the ones git starts for a
 * submodule — which -c on the app's own command line does not.
 */
export const HARDENED_CONFIG_ENV = configEnv(GIT_OPTS.filter((_, i) => i % 2 === 1), 0)

/**
 * Switches the filter of Git LFS off, on top of HARDENED_CONFIG_ENV: for the sweep, where nobody has vouched for the
 * repository. git-lfs reads its settings as lines of text, and some of those name a program. So a line break in any
 * value, or an equals sign in a name, was a program to git-lfs that programsInRepoConfig could not see. `required` too:
 * with that on, git takes a filter without a program for one that failed.
 */
export const LFS_OFF = configEnv(['filter.lfs.clean=', 'filter.lfs.smudge=', 'filter.lfs.process=', 'filter.lfs.required=false'], GIT_OPTS.length / 2)

/** Settings as environment, the first of them with the number `at`. */
function configEnv(settings: string[], at: number): Record<string, string> {
  const pairs = settings.flatMap((s, i) => [[`GIT_CONFIG_KEY_${at + i}`, s.slice(0, s.indexOf('='))], [`GIT_CONFIG_VALUE_${at + i}`, s.slice(s.indexOf('=') + 1)]])
  return { ...Object.fromEntries(pairs), GIT_CONFIG_COUNT: String(at + settings.length) }
}

/**
 * Config keys a repository can set to name a program that the sweep's own git calls (status, log,
 * an opt-in fetch) could run. core.fsmonitor and log.showSignature are switched off for every call
 * above, the pager is cat (gitEnv), and the sweep points hooks at an empty folder; these are the rest.
 * The part in the middle of a key may be empty and may hold any character, a line separator too.
 * The filter `lfs` does not count, as the sweep switches it off (LFS_OFF). filter.LFS is another one, and does.
 * An address can name one as well: for foo::x git runs git-remote-foo, or the repository's alias of that name. So the
 * sweep's fetch allows only the kinds of address that are git's own (GIT_ALLOW_PROTOCOL), unless the user has set that
 * list themselves: a shorter one stays short, and a longer one is how to allow a helper of their own.
 *
 * ponytail: a list of what is known to be dangerous, and it has missed some before. A new git (or git-lfs) can add a
 * key that is not in it, as 2.54 did with hook.<name>.command. After an upgrade, look through `git help config` for
 * values that are a command. A list of keys that are known to be harmless would not have this limit.
 */
const NAMES_A_PROGRAM = /^(filter\..*\.(clean|smudge|process)|hook\..*\.command|lfs\.(extension\..*\.(clean|smudge)|customtransfer\..*\.path|standalonetransferagent)|credential\.(.*\.)?helper|core\.(sshcommand|gitproxy|askpass|alternaterefscommand)|remote\..*\.(uploadpack|receivepack|vcs)|protocol\.(.*\.)?allow|uploadpack\.packobjectshook|gc\.recentobjectshook)$/is

/**
 * The one filter a repository may name without being suspect: git-crypt's, told to do what the key is for. Unlike git-lfs
 * it takes no program from the settings: for this it reads a key file, and asks git only where the repository is. The
 * whole command counts, as a shell runs it: nothing may come after the tool. Not "git crypt": where git-crypt is not
 * installed, git takes that for an alias, and the repository can name one.
 */
const GIT_CRYPT = /^(clean|smudge) "?git-crypt"? \1( [\w%./=-]+)*$/i

/** Whether git could find a repository from this folder: here or in one above it, a bare one too. What cannot be looked at may be one. */
function mayBeRepo(cwd: string): boolean {
  try {
    // from the real path, as git does: behind a link the folders above are others
    for (let dir = fs.realpathSync(cwd); ; dir = path.dirname(dir)) {
      // every repository has a HEAD, and a bare one has it in the folder itself
      if (['.git', 'HEAD'].some((f) => fs.lstatSync(path.join(dir, f), { throwIfNoEntry: false }))) return true
      if (path.dirname(dir) === dir) return false
    }
  } catch {
    return true
  }
}

/**
 * The keys in a repository's own config (with what it includes) that would have git run a program
 * the repository chose. Reading config runs nothing, so a repo the user never opened is read before
 * anything else is done in it. Its own is every scope but the user's (global) and the machine's
 * (system): .git/config, and .git/config.worktree, which git reads too once extensions.worktreeConfig
 * is set, and which `--local` leaves out.
 *
 * Throws when that config could not be read: nobody knows then what git would run there. Git's exit code
 * does not say whether there is a repository at all, so where it lists nothing the folders are looked at.
 */
export async function programsInRepoConfig(cwd: string): Promise<string[]> {
  const env = await gitEnv()
  const config = (args: string[]) => run('git', [...GIT_OPTS, 'config', '--includes', '--list', '-z', ...args], { cwd, env, timeout: 5000 })
  // -z entries are key LF value; with --show-scope each is preceded by its scope
  let entries: string[] = []
  let failed: RunOut | undefined
  const scoped = await config(['--show-scope'])
  if (scoped.code === 0) {
    const parts = scoped.stdout.split('\0')
    for (let i = 0; i + 1 < parts.length; i += 2) if (/^(local|worktree)$/.test(parts[i]!)) entries.push(parts[i + 1]!)
  } else {
    // git before 2.26 has no --show-scope: read the two scopes one by one rather than call the repo clean.
    // --worktree reads .git/config again where the extension is off, which only repeats a key.
    const [local, worktree] = await Promise.all([config(['--local']), config(['--worktree'])])
    entries = [local, worktree].flatMap((r) => (r.code === 0 ? r.stdout.split('\0') : []))
    // --worktree also fails where git has no such file or does not read it, which is where the extension is off
    if (local.code !== 0) failed = local
    else if (worktree.code !== 0 && entries.some((e) => /^extensions\.worktreeconfig(\n|$)/i.test(e))) failed = worktree
  }
  // a repository always has settings of its own, but git does not list those of another user's
  if (failed || !entries.length) {
    if (!mayBeRepo(cwd)) return []
    // only finds the repository, and says what is wrong with it: nothing, where the config is there and empty
    const { stderr } = failed ?? (await run('git', [...GIT_OPTS, 'rev-parse', '--git-dir'], { cwd, env, timeout: 5000 }))
    const wrong = stderr.trim().split('\n')[0]!.replace(/^(fatal|error|warning): /, '')
    throw new Error(`its git config ${wrong ? `could not be read (${wrong})` : 'is empty or missing'}, so it was left alone`)
  }
  const found = new Set<string>()
  for (const entry of entries) {
    const nl = entry.indexOf('\n')
    const key = nl < 0 ? entry : entry.slice(0, nl)
    const value = nl < 0 ? '' : entry.slice(nl + 1)
    if (!key || !value.trim() || !NAMES_A_PROGRAM.test(key) || /^filter\.lfs\.\w+$/.test(key)) continue
    if (/^filter\./i.test(key) && GIT_CRYPT.test(`${key.slice(key.lastIndexOf('.') + 1)} ${value.trim()}`)) continue
    found.add(key)
  }
  return [...found]
}

/**
 * For git calls the app makes on its own behalf, where a repository's hooks must not run: hooks are
 * programs, and with husky or lefthook they live in tracked files that an agent allowed to edit files
 * (but not to run commands) can change. An empty folder as the hooks path, since `--no-verify` covers
 * only the commit hooks and not post-checkout, post-merge or reference-transaction.
 */
export const NO_HOOKS = ['-c', `core.hooksPath=${dirs.noHooks}`]

/** Options for a git call. `gitOpts` go before the subcommand, where git wants them. */
export interface GitOpts {
  timeout?: number
  input?: string
  maxBuffer?: number
  gitOpts?: string[]
  /** on top of gitEnv */
  env?: Record<string, string>
}

/**
 * Subcommands that take diff options — the ones where a repository's own diff drivers would run.
 *
 * `diff.external` and a textconv driver are commands named in the repository's config, and git runs
 * them once per changed file while building a patch. So viewing a commit or a team's diff was enough
 * to execute them. --no-ext-diff and --no-textconv are what refuses that, and they are added here
 * rather than at each call site because the call site forgot: of the three places that produced a
 * patch, one passed --no-ext-diff and two did not.
 */
const DIFFS = new Set(['diff', 'show', 'log', 'format-patch', 'diff-tree', 'diff-index', 'diff-files', 'range-diff', 'whatchanged'])

/** The only way this app runs git. */
export function git(cwd: string, args: string[], opts: GitOpts = {}): Promise<RunOut> {
  const { gitOpts = [], env: more, ...rest } = opts
  // a call may set config of its own first (`-c core.quotepath=off diff …`): the subcommand is what follows
  let at = 0
  while (args[at] === '-c') at += 2
  const hardened = DIFFS.has(args[at] ?? '') ? [...args.slice(0, at + 1), '--no-ext-diff', '--no-textconv', ...args.slice(at + 1)] : args
  return gitEnv().then((env) => run('git', [...GIT_OPTS, ...gitOpts, ...hardened], { cwd, env: { ...env, ...more }, ...rest }))
}
