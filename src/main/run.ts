import { execFile, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { loginEnv } from './env'
import { readRegularText } from './paths'
import { GUARDED, findExecutable, killTree, launch, launchOptions, programFile } from './platform'

// One way to run a child process, and one answer to what git's environment and arguments must be.
//
// There were four copies of the never-reject exec wrapper (git, sweep, ci, fleet) with three result
// shapes, and their git hardening had drifted: the sweep blocked every prompt, the git drawer blocked
// four of them, and fleet blocked one — while parsing --numstat output that LC_ALL=C exists to keep
// stable. Worse, a repo's own .git/config can name commands for git to run, and only one of the three
// places that produce a patch passed --no-ext-diff. Both are the same mistake: a decision taken at
// each call site instead of once.

export interface RunOut {
  /** the program's own, or -1 where it has none: it could not be started, or was ended. Some programs answer with a 1 */
  code: number
  stdout: string
  stderr: string
}

export interface RunOpts {
  cwd: string
  env: Record<string, string>
  timeout?: number
  /**
   * Ends it before its time is over. With this what it started is ended too, both times; without, only the program itself.
   * Off Windows it is only the program either way: execFile gives it no process group of its own.
   */
  stop?: AbortSignal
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
  const { cwd, env, timeout = 20_000, stop, maxBuffer = 16 * 1024 * 1024, input } = opts
  const name = path.basename(bin)
  const failed = (stderr: string): RunOut => ({ code: -1, stdout: '', stderr })
  return new Promise((resolve) => {
    const file = programFile(bin, env)
    if (!file) return resolve(failed(`${name} is not installed`))
    let late = false
    let timer: NodeJS.Timeout | undefined
    const done = (err: any, stdout: string, stderr: string) => {
      clearTimeout(timer)
      const code = err ? (typeof err.code === 'number' && !late ? err.code : -1) : 0
      let se = String(stderr ?? '')
      // ended from here: what it had said by then is no reason, and what it did say comes after this
      const ended = err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'gave more output than is read here' : err?.killed ? 'timed out' : ''
      if (late) se = `${name} timed out`
      else if (ended) se = se.trim() ? `${name} ${ended}\n${se}` : `${name} ${ended}`
      else if (err && !se.trim() && !String(stdout ?? '').trim()) {
        // the program was found above: this is what it says of a folder that is gone as well
        const lost = fs.existsSync(cwd) ? `${name} is not installed` : `The folder ${cwd} is not there`
        se = err.code === 'ENOENT' ? lost : String(err.message ?? err)
      }
      resolve({ code, stdout: String(stdout ?? ''), stderr: se })
    }
    let child: ChildProcess
    try {
      const l = launch(file, args, env)
      // with `stop` its own time limit is only for what the timer below could not end
      child = execFile(l.file, l.args, { cwd, env, timeout: stop ? timeout + 5000 : timeout, maxBuffer, ...launchOptions(l) }, done)
    } catch (e: any) {
      return resolve(failed(String(e?.message ?? e)))
    }
    if (stop) {
      const end = () => {
        late = true
        // once it has ended, its id may be another program's
        if (child.exitCode === null && child.signalCode === null) killTree(child.pid, 'SIGTERM')
      }
      timer = setTimeout(end, timeout)
      stop.addEventListener('abort', end, { once: true })
    }
    if (input != null) {
      // one that ends before it has read all of it has its answer in the exit code
      child.stdin?.on('error', () => {})
      child.stdin?.write(input)
      child.stdin?.end()
    }
  })
}

/**
 * History as it is, and not as a file in .git says to see it: a replace ref shows another commit or file in the place of
 * one, and info/grafts gives a commit other parents. A diff follows them, a push does not, so the user was shown one
 * change and another was pushed. The grafts file is one that cannot be: of any other git says each time that these are old.
 *
 * .git/shallow is not switched off, as a shallow clone cannot be read without it. It can make a list of commits too short.
 * A diff it does not make smaller: that shows more then, or says that it cannot be read.
 */
const TRUE_HISTORY = { GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: path.join(process.execPath, 'none') }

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
    ...TRUE_HISTORY,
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
    ...TRUE_HISTORY,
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
 *
 * `diff.submodule=diff` shows the changes in a submodule with a git of its own there, which has none of the options that
 * DIFFS adds: it would run the `diff.external` of the submodule's config.
 *
 * `diff.relative` names files from the folder git runs in and leaves out those outside it. Where the project is a folder in
 * its repository, the user was not shown them, and the check before a merge (wouldTouch, fleet.ts) did not know of them.
 */
export const GIT_OPTS = ['-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false', '-c', 'merge.autoStash=false', '-c', 'diff.submodule=short', '-c', 'diff.relative=false']

/**
 * GIT_OPTS again, as environment: config given this way ranks with -c, above a repository's own, and
 * it reaches every git process started under it — the ones gh starts, and the ones git starts for a
 * submodule — which -c on the app's own command line does not.
 */
export const HARDENED_CONFIG_ENV: Record<string, string> = (() => {
  const pairs = GIT_OPTS.filter((_, i) => i % 2 === 1).map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)])
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(pairs.length) }
  pairs.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = k!
    env[`GIT_CONFIG_VALUE_${i}`] = v!
  })
  return env
})()

/**
 * Switches the filter of Git LFS off: for the sweep, where nobody has vouched for the repository. git-lfs reads its
 * settings as lines of text, and some of those name a program. So a line break in any value, or an equals sign in a
 * name, was a program to git-lfs that programsInRepoConfig could not see. `required` too: with that on, git takes a
 * filter without a program for one that failed. Not as environment, which a git before 2.31 does not look at.
 */
export const LFS_OFF = ['-c', 'filter.lfs.clean=', '-c', 'filter.lfs.smudge=', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false']

/**
 * Config keys a repository can set to name a program that the sweep's own git calls (status, log,
 * an opt-in fetch) could run. core.fsmonitor and log.showSignature are switched off for every call
 * above, the pager is cat (gitEnv), and hooks do not run (NO_HOOKS); these are the rest.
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
 * On the git calls the app makes by itself no hook runs: hooks are programs, and with husky or lefthook
 * they live in tracked files that an agent allowed to edit files (but not to run commands) can change.
 * `--no-verify` covers only the commit hooks and not post-checkout, post-merge or reference-transaction.
 *
 * Hooks in a folder: git is pointed to one that cannot be. The app's own program is a file, so nothing is in it and
 * nothing can be put there. An empty folder does not stay empty: git-lfs installs its hooks wherever this points.
 *
 * Hooks in a config (git 2.54 and later) have no switch for all, only one for each name, so git is asked for the names
 * first (hooksOff).
 *
 * After a merge, a commit or a fetch git may clean up (maintenance.auto), in a process of its own that reads the config
 * again. A tracked file that the config includes can have come in with that very merge, and name a hook that nobody was
 * asked about. The clean-up also runs gc.recentObjectsHook, which is no hook by name. The user's own git still cleans up.
 *
 * What this does not cover:
 * - other programs a config names: filters (git-lfs needs them), merge drivers, gpg.program, and on a push
 *   credential.helper, remote.<name>.receivepack and the hooks of a remote that is a folder on this disk;
 * - the programs that connect to a remote: core.gitProxy, the command in an `ext::` address where protocol.ext.allow lets
 *   it, and remote.<name>.uploadpack. Not only on a fetch: a merge fetches too, for an object that a partial clone lacks;
 * - what git-lfs starts when it uploads before a push (uploadLfs): lfs.customtransfer.<name>.path, credential.helper, and
 *   remote.<name>.uploadpack, as it asks origin for its branches;
 * - a config that changes between the question and the call. Where git writes the files is not asked but said (workTree);
 * - a config that is another one in the folder or on the branch git goes on to (includeIf). `worktree add` is the one call
 *   here that does, to write the files, so createWorktree (fleet.ts) does that in a call of its own.
 */
const NO_HOOKS = [['core.hooksPath', process.execPath], ['maintenance.auto', 'false']] as const

/** Nor does such a call go on into submodules, which have hooks of their own: with this on, `merge --abort` did. */
const STAY = ['-c', 'submodule.recurse=false']

/**
 * A merge that the app makes by itself, and undoing one, brings in what the user was shown, or fails. A config can have it
 * otherwise, and git reports success all the same:
 * - `merge.directoryRenames`: where the user has renamed a folder, git puts what the other branch adds under the old name
 *   into the new one, also when it then calls that a conflict. No diff shows it there, and a file in the way that git
 *   ignores is overwritten without a word, as nobody looked for one in that folder. Off, a file goes where it was shown;
 * - `merge.default=union` takes both sides of a conflict. An attribute that says so for a file still counts;
 * - `branch.<name>.mergeOptions` and `pull.twohead` are not here, but in HOW_TO_MERGE.
 * What the user merges in the Git card goes by their own settings.
 */
const AS_SHOWN = ['-c', 'merge.directoryRenames=false', '-c', 'merge.default=text']

/**
 * `branch.<name>.mergeOptions`, for every merge into that branch: with `-X theirs` a conflict is settled for the other side,
 * `-s ours` leaves the work out, and `--no-commit` leaves it uncommitted. An empty one resets it. And `pull.twohead`, which
 * in spite of its name says how any merge is made: `ours` does the same there. Git refuses an empty one. `ort` is the default
 * since 2.34, and what `git merge-tree` goes by (mergedTree, fleet.ts). It is in every git that looks at this environment. So
 * it is said only where the config has one.
 */
const HOW_TO_MERGE = /^(branch\..*\.mergeoptions|pull\.twohead)$/s

/**
 * `git merge-tree` works out a merge without touching a file, and for that it starts the merge drivers a config names. With
 * `merge.renormalize` it starts the content filters too. The app asks it only to show changes, and an agent can write
 * .git/config. So there each driver is one that fails, and git calls that file a conflict: what is shown is then not what
 * the merge makes, but the branch as it is. Right before a merge that the user has decided on, they run (GitOpts.drivers).
 *
 * The one that fails says which file it was for (DRIVEN), and nobody else would. Git also merges the commits that two branches
 * have in common, where those are more than one, and says nothing where a driver fails in that. And a file that one side has
 * given another name can go to the driver by its old one. `true` is no program: it keeps the user's version, and may run.
 */
const DRIVER = /^merge\..*\.driver$/s
export const DRIVEN = /for a merge driver: ([^\0]*)\0/g

/**
 * A push that the app makes by itself sends the one commit that the user was shown, whatever the config would add: tags
 * that an agent made (push.followTags; a release may start from one), options for the server, or commits of a submodule.
 * Whether a remote has the submodule's commit is not asked: git's own check for that (`check`) knows only of branches, and
 * refuses the release of a library that only a tag has. The Git card's Push is the user's own, and goes by their settings.
 */
const ONE_COMMIT = ['-c', 'push.followTags=false', '-c', 'push.pushOption=', '-c', 'push.recurseSubmodules=no']

/**
 * Calls that only look at refs, commits, trees, the index or the config. Git runs no hook on them, so it need not be asked,
 * which would double their cost. It would run one if it had to fetch an object that a partial clone lacks, so on these it
 * may not (a git that does not know the variable has no hooks in its config either). A call that is not in this list is
 * asked about. `diff` is not in it: it writes the index again when only the time of a file has changed. Nor is `status`:
 * to tell a renamed file it compares contents, and in a partial clone it has to fetch them.
 */
const LOOKS = /^(rev-parse|rev-list|merge-base|log|ls-files|ls-tree|for-each-ref|config --type=bool \S+$|stash list|remote get-url|branch --show-current|remote$|branch --format=\S+ --merged \S+$|symbolic-ref (-q |--short )+\S+$)/

/**
 * The environment that switches off each hook the config names, whoever set it: the repository, the user, or a file one
 * of them includes. And what it says of how to merge (HOW_TO_MERGE). As environment and not as -c, which would end a name
 * at the first "=" in it. A git before 2.31 does not look at this environment: it has no such hooks, but its merges still go by that.
 *
 * With `looking`, the merge drivers as well (DRIVER).
 *
 * Throws where the names cannot be had. Git is not run then: nobody knows what it would run. Next to nothing is refused
 * that would have worked, as a config git cannot read stops the call itself too: only a hook whose name is not UTF-8,
 * and a question that took over 20 seconds.
 *
 * ponytail: asked before every such call, also of a git too old for these hooks: one more git, some 35 ms on Windows. An
 * answer kept for the next call would save that, and miss what an agent wrote in between.
 */
async function hooksOff(cwd: string, env: Record<string, string>, first: string[], looking: boolean): Promise<Record<string, string>> {
  const r = await run('git', [...first, 'config', '--list', '-z'], { cwd, env })
  if (r.code !== 0) throw new Error(`its settings could not be read, and they may name hooks (${r.stderr.trim().split('\n')[0]})`)
  // an entry is key LF value; the name is all between the first dot and the last, and may be missing
  const config = new Map(r.stdout.split('\0').map((e) => [e.split('\n')[0]!, e.slice(e.indexOf('\n') + 1)]))
  const keys = [...config.keys()]
  const hooks = [...new Set(keys.filter((k) => k.startsWith('hook.')).map((k) => k.slice(0, k.lastIndexOf('.'))))]
  // bytes that are not UTF-8 arrive as this character, and would not be the same name on the way back
  const drivers = looking ? [...new Set(keys.filter((k) => DRIVER.test(k)))] : []
  const lost = [...hooks, ...drivers].find((h) => h.includes('\ufffd'))
  if (lost) throw new Error(`its settings name a ${lost.startsWith('hook.') ? 'hook' : 'merge driver'} that cannot be switched off (${lost}). Give it a name of plain letters`)
  const at = Number(env.GIT_CONFIG_COUNT)
  const merging = [...new Set(keys.filter((k) => HOW_TO_MERGE.test(k)))]
  // NO_HOOKS again, for a git that the app does not start itself (uploadLfs)
  // not echo, which some shells have take a backslash in a name for more. Git makes one % of two, and quotes the name itself
  const names = "printf 'for a merge driver: %%s\\0' %P >&2; exit 1"
  const off = [...NO_HOOKS, ...hooks.map((h) => [`${h}.enabled`, 'false']), ...merging.map((k) => [k, k === 'pull.twohead' ? 'ort' : '']), ...drivers.map((k) => [k, config.get(k)!.trim() === 'true' ? 'true' : names]), ...(looking ? [['merge.renormalize', 'false']] : [])]
  return { ...Object.fromEntries(off.flatMap(([k, v], i) => [[`GIT_CONFIG_KEY_${at + i}`, k], [`GIT_CONFIG_VALUE_${at + i}`, v]])), GIT_CONFIG_COUNT: String(at + off.length) }
}

/** What is no folder, and so none that git can go into: a call that needs files then fails, as it does in any bare repository. */
const NO_FILES = process.execPath

/**
 * The folder with the files of the repository that git finds from `cwd`: the nearest one with a `.git` in it. Git is given it
 * (GIT_WORK_TREE) and does not look at `core.worktree` then. An agent can set that at any moment, also after the app has asked
 * (strayFolder), and git wrote a merge or a whole new worktree into the folder it named, over what was there, or took files
 * for a commit from it. A bare repository has no files, and that is said too.
 *
 * Which repository it is, is left to git. To name that as well (GIT_DIR) would skip its check of who owns it (safe.directory),
 * and keep nobody out: who can write the config can also have the entry of a worktree in .git lead to another repository.
 *
 * What git starts gets the variable too, as it gets GIT_DIR: a filter, git-lfs, a credential helper. In a submodule or for
 * a remote on this disk git takes it away again.
 *
 * ponytail: git looks for `.git` again by itself. Who takes it away for just this moment, in a project that lies in another
 * repository (a submodule does), has the folder of that one named. To know, git would have to say what it found in the
 * same call that writes.
 */
export function workTree(cwd: string): string {
  const has = (dir: string, f: string) => !!fs.lstatSync(path.join(dir, f), { throwIfNoEntry: false })
  // as git tells one, which looks for the other two where a `commondir` says. That they are any good is not asked: at one
  // that git goes past for that, this stops, as an outer one must not be named for it
  const isRepo = (dir: string) => has(dir, 'HEAD') && (has(dir, 'commondir') || (has(dir, 'objects') && has(dir, 'refs')))
  try {
    // the real path, as git has it: a folder behind a link would be beside its own repository
    for (let dir = fs.realpathSync.native(cwd); ; dir = path.dirname(dir)) {
      const git = path.join(dir, '.git')
      const at = fs.lstatSync(git, { throwIfNoEntry: false })
      // git goes on past a folder of that name with no repository in it
      if (at && (!at.isDirectory() || isRepo(git))) return dir
      if (isRepo(dir) || path.dirname(dir) === dir) return NO_FILES
    }
  } catch {
    return NO_FILES
  }
}

/** Options for a git call. `gitOpts` go before the subcommand, where git wants them. */
export interface GitOpts {
  timeout?: number
  input?: string
  maxBuffer?: number
  gitOpts?: string[]
  /** let the hooks run: for what the user does by hand, as it would be in their own shell */
  hooks?: boolean
  /**
   * let `core.worktree` say where the files are, as in the user's own shell: for what the Git card shows and does, which have
   * to agree, and for the sweep, which only looks. Everything else goes by workTree
   */
  byConfig?: boolean
  /** let `merge-tree` start the merge drivers that a config names, as the merge itself does (DRIVER) */
  drivers?: boolean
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
export async function git(cwd: string, args: string[], opts: GitOpts = {}): Promise<RunOut> {
  const { gitOpts = [], env: more, hooks, byConfig, drivers, ...rest } = opts
  // a call may set config of its own first (`-c core.quotepath=off diff …`): the subcommand is what follows
  let at = 0
  while (args[at] === '-c') at += 2
  const hardened = DIFFS.has(args[at] ?? '') ? [...args.slice(0, at + 1), '--no-ext-diff', '--no-textconv', ...args.slice(at + 1)] : args
  const own = hooks ? [] : [...NO_HOOKS.flatMap(([k, v]) => ['-c', `${k}=${v}`]), ...(args[at] === 'push' ? ONE_COMMIT : [...STAY, ...AS_SHOWN])]
  const first = [...GIT_OPTS, ...own, ...gitOpts]
  const env: Record<string, string> = { ...(await gitEnv()), ...more }
  const looks = !hooks && LOOKS.test(args.slice(at).join(' '))
  const files = byConfig ? '' : workTree(cwd)
  // asked which folder it is (--show-toplevel), git has to say that there is none, and not to name this one
  if (files && !(looks && files === NO_FILES)) env.GIT_WORK_TREE = files
  if (!hooks) {
    if (looks) env.GIT_NO_LAZY_FETCH = '1'
    else
      try {
        Object.assign(env, await hooksOff(cwd, env, first, args[at] === 'merge-tree' && !drivers))
      } catch (e: any) {
        return { code: 128, stdout: '', stderr: `git was not run: ${e.message}` }
      }
  }
  // what a merge starts, as a driver, could write into the checkout after the merge has been given up: it ends with git
  const stop = drivers || args[at] === 'merge' ? new AbortController().signal : undefined
  return run('git', [...first, ...hardened], { cwd, env, stop, ...rest })
}

/**
 * Why files that git writes for a merge in `cwd` would land elsewhere, or ''. `core.worktree` in .git/config names the folder
 * they go to. An agent can point it above the project, or at another repository, and git writes there and reports success.
 * The app's own merge does not go by it (workTree). But who has their files elsewhere on purpose would get these in the
 * wrong folder, so it is refused; and the Git card's Pull and Checkout do go by it.
 * That there is such a key says nothing: git sets one in each submodule. So git itself is asked, twice. `cwd` must be inside
 * the folder it would write to, which a folder beside is not, or one in the project. And from there it must find the same
 * repository again, which it does not in a folder above, or in another repository. Git answers with real paths, whatever
 * link or casing the folder was opened by.
 *
 * ponytail: a `.git` file in the folder above that names this repository would pass, and the Git card then writes there. Who
 * can write that file can write there.
 */
export async function strayFolder(cwd: string): Promise<string> {
  const unknown = (r: RunOut) => `git did not say which folder it would write to (${r.stderr.trim().split('\n')[0]}).`
  const here = await git(cwd, ['rev-parse', '--is-inside-work-tree', '--absolute-git-dir', '--show-toplevel'], { byConfig: true })
  const [inside, repo, top = ''] = here.stdout.trim().split('\n')
  if (here.code !== 0) return unknown(here)
  const there = await git(top, ['rev-parse', '--absolute-git-dir'])
  if (there.code < 0) return unknown(there)
  if (inside === 'true' && there.stdout.trim() === repo) return ''
  return `git would write to ${top}, which is not the folder of this repository. The setting core.worktree in ${repo} says so. Take it out, then try again.`
}

/**
 * How long an upload may take: the largest file GitHub takes on a free plan (2 GB) needs most of an hour at 5 Mbit/s. It is
 * not for a server that stops answering, which git-lfs gives up on by itself.
 */
const LFS_LIMIT = 60 * 60_000
/** The uploads that run now, by their folder. */
const uploads = new Map<string, { stop: AbortController; over: Promise<string> }>()

/** Before a folder is removed: ends the upload that runs in it. Windows does not remove a folder that a program works in. */
export async function endUpload(cwd: string): Promise<void> {
  const u = uploads.get(path.resolve(cwd))
  if (!u) return
  u.stop.abort()
  // ponytail: one that cannot be ended is not waited for. Windows then keeps the folder, and whoever removes it says so
  await Promise.race([u.over.catch(() => {}), new Promise((r) => setTimeout(r, 5000).unref())])
}

/** What git-lfs says went wrong: its first line that is not progress or advice, with the next where it only announces that. */
function lfsReason({ stdout, stderr }: RunOut): string {
  // stdout first: of a file that someone has locked stderr says only that there is one
  const lines = `${stdout}\n${stderr}`.split(/[\r\n]+/).filter((l) => l.trim() && !/^(Uploading LFS objects|hint:|Remote ".*" does not support|Locking support|\s+\$ git)/.test(l))
  return (lines[0]?.endsWith(':') ? lines.slice(0, 2) : lines.slice(0, 1)).map((l) => l.trim()).join(' ').slice(0, 300) || 'it gave no reason'
}

/**
 * Why git-lfs would not go by the commit's own settings, or ''. They name the server that the files go to (lfs.url), and it
 * reads them from .lfsconfig in the folder; where there is none, from the index, and then from HEAD. So a change that the
 * user did not see would send their files elsewhere, and the push would look like any other. The file itself is compared:
 * git says nothing of an edit that it was told not to look for (update-index --skip-worktree, --assume-unchanged). Throws
 * where git gives no answer, which is not the same as no such file.
 */
async function otherLfsConfig(cwd: string, commit: string, again: string): Promise<string> {
  const it = 'Nothing was pushed: .lfsconfig, which can say what server Git LFS files go to,'
  const other = `${it} is not the one in the commit you looked at. Undo that change, or ${again}.`
  const ask = async (...args: string[]) => {
    const r = await git(cwd, args)
    if (r.code < 0) throw new Error(r.stderr)
    return r
  }
  const own = await ask('cat-file', 'blob', `${commit}:.lfsconfig`)
  // git-lfs calls this one unsafe and says that it ignores it, but reads that file too. Anywhere but in a comment: a
  // section may start behind another one in the same line
  if (/^(?!\s*[#;]).*\[include/im.test(own.stdout)) return `${it} takes settings from another file. Push the branch yourself in a terminal.`
  const file = path.join((await ask('rev-parse', '--show-toplevel')).stdout.trim(), '.lfsconfig')
  if (fs.existsSync(file)) {
    const lines = (s: string) => s.replaceAll('\r\n', '\n')
    try {
      return own.code === 0 && lines(own.stdout) === lines(readRegularText(file, 1024 * 1024)) ? '' : other
    } catch {
      return other
    }
  }
  const [seen, index, head] = await Promise.all([commit, '', 'HEAD'].map((at) => ask('rev-parse', '-q', '--verify', `${at}:.lfsconfig`)))
  return index!.stdout === seen!.stdout && head!.stdout === seen!.stdout ? '' : other
}

/**
 * Before the app pushes `commit` to origin: upload its files that are in Git LFS. Git does not push those, git-lfs does,
 * from a pre-push hook, and on the app's own push no hook runs. Without them the push succeeds, and whoever takes the
 * branch gets no files. Returns why nothing may be pushed, for the user, or '' when the push can go on. An upload can take
 * long, so the user is told (`say`) before it starts; what the caller knew before may not hold after it. `again` is how a
 * changed .lfsconfig gets into a commit that the user has looked at.
 *
 * git-lfs is started by its own name. For `git lfs`, where it is not installed, git looks for an alias, and the
 * repository can name one. It asks for nothing, as git does not (gitEnv): it leaves passwords to git and ssh.
 *
 * ponytail: where git-lfs is not on the PATH the push goes on without a word. No console could have put a file into LFS
 * there, but a program with a git-lfs of its own (GitHub Desktop) could have. Nor is this for a file whose line in
 * .gitattributes the commit no longer has or never had (.git/info/attributes, core.attributesFile), or for one in a
 * submodule. Should one of these turn up: look for the pointers themselves in what is pushed. A file that an earlier push
 * left behind stays so: git-lfs takes what is on a branch of origin to be there. And .lfsconfig is looked at once: what
 * changes it while git-lfs starts gets past.
 */
export async function uploadLfs(cwd: string, commit: string, say: (message: string) => void, again = 'commit it and look at the work again'): Promise<string> {
  const at = path.resolve(cwd)
  if (uploads.has(at)) return 'Nothing was pushed a second time: this branch is already being pushed.'
  const stop = new AbortController()
  const over = upload(cwd, commit, say, again, stop.signal)
  uploads.set(at, { stop, over })
  try {
    return await over
  } finally {
    uploads.delete(at)
  }
}

/**
 * Whether a .gitattributes in the commit puts anything into Git LFS. In a partial clone one that is not here does not
 * count: it is in a folder that was never checked out, so nobody has put a file into LFS there. Nor is it fetched. Git does
 * that for whatever it is told to read, and before 2.45 it cannot be told not to. From 2.55 on `git grep` in a commit wants
 * them all before it looks, and ends where it may not have them. So git is asked first which of them are here: with
 * `--missing=print` rev-list stops fetching by itself, and does so before it reads the ids (in the source of 2.31 as well).
 * Throws where git gives no answer.
 */
async function namesLfs(cwd: string, commit: string): Promise<boolean> {
  const ask = async (args: string[], input?: string) => {
    // ponytail: a line for each file of the commit, some 100 MB for a million. One of over two million is not pushed
    const r = await git(cwd, args, { input, maxBuffer: 1 << 28 })
    if (r.code !== 0) throw new Error(r.stderr)
    return r.stdout
  }
  const files = await ask(['ls-tree', '-r', '-z', '--full-tree', commit])
  const ids = [...files.matchAll(/(?<=^|\0)100\d+ blob (\w+)\t([^\0]*\/)?\.gitattributes\0/g)].map((m) => m[1])
  if (!ids.length) return false
  const here = (await ask(['rev-list', '--objects', '--ignore-missing', '--missing=print', '--stdin'], `${ids.join('\n')}\n`)).match(/^\w+/gm)
  return !!here && (await ask(['cat-file', '--batch', '--buffer'], `${here.join('\n')}\n`)).includes('filter=lfs')
}

async function upload(cwd: string, commit: string, say: (message: string) => void, again: string, stop: AbortSignal): Promise<string> {
  // git-lfs reads .lfsconfig in the folder that git tells it: the one that is looked at below
  const env = { ...(await gitEnv()), GIT_WORK_TREE: workTree(cwd) }
  if (!findExecutable('git-lfs', env)) return ''
  const unknown = (why: string) => `Nothing was pushed: whether the commit has files in Git LFS could not be checked (${why.trim().replace(/^(warning: .*\n)+/, '').split('\n')[0]}).`
  let off: Record<string, string>
  try {
    if (!(await namesLfs(cwd, commit))) return ''
    const other = await otherLfsConfig(cwd, commit, again)
    if (other) return other
    off = await hooksOff(cwd, env, GIT_OPTS, false)
    // with this on, a file that is not there is only a remark to git-lfs, and the upload is done
    const at = Number(off.GIT_CONFIG_COUNT)
    Object.assign(off, { [`GIT_CONFIG_KEY_${at}`]: 'lfs.allowincompletepush', [`GIT_CONFIG_VALUE_${at}`]: 'false', GIT_CONFIG_COUNT: String(at + 1) })
  } catch (e: any) {
    return unknown(e.message)
  }
  const stopped = 'Nothing was pushed: the folder of this work is being removed, so the upload of its Git LFS files was stopped.'
  // Git for Windows puts a small program in front of git-lfs, and ending that one alone would leave the upload going (stop)
  const lfs = (args: string[], timeout: number) => run('git-lfs', ['push', ...args, 'origin', commit], { cwd, env: { ...env, ...off }, timeout, stop })
  if (stop.aborted) return stopped
  // names each file that would go up. Where it fails, so does the upload, and that one says why
  const waiting = await lfs(['--dry-run'], 60_000)
  if (stop.aborted) return stopped
  if (waiting.code === 0 && !waiting.stdout.trim()) return ''
  say("Uploading this branch's Git LFS files before the push. That can take a while.")
  const r = await lfs([], LFS_LIMIT)
  if (stop.aborted) return stopped
  if (r.code === 0) return ''
  if (r.stderr === 'git-lfs timed out') return 'Nothing was pushed: after an hour the files in Git LFS were still being uploaded, so that was stopped. Try again, and only those that are not there yet are uploaded. Where one file alone takes longer, push the branch yourself in a terminal.'
  return `Nothing was pushed, because the files in Git LFS could not be uploaded first. git-lfs says: ${lfsReason(r)}`
}
