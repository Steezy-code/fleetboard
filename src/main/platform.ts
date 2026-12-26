// What differs between Linux/macOS and Windows, in one place: which shell a console runs, how an
// executable is found and started (npm's .cmd wrappers on Windows), and how a process and everything it
// started is ended (process groups and signals on POSIX, the process tree on Windows).
import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const IS_WIN = process.platform === 'win32'

// ---------------------------------------------------------------- finding executables

/** Windows: the extensions a bare command name may have, in the order the shell tries them. */
export function pathExts(env: Record<string, string | undefined> = process.env): string[] {
  if (!IS_WIN) return ['']
  const raw = env.PATHEXT || '.COM;.EXE;.BAT;.CMD'
  return raw
    .split(';')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
}

/** The PATH value, whatever the variable's case (Windows spells it `Path`). */
export function pathOf(env: Record<string, string | undefined>): string {
  if (env.PATH !== undefined) return env.PATH
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH')
  return key ? (env[key] ?? '') : ''
}

/** One `PATH` key (Windows children get two otherwise: `Path` and `PATH`, and which one wins varies). */
export function normalizePathKey(env: Record<string, string>) {
  if (!IS_WIN) return env
  const keys = Object.keys(env).filter((k) => k.toUpperCase() === 'PATH')
  if (keys.length === 1 && keys[0] === 'PATH') return env
  const value = keys.map((k) => env[k]).find(Boolean) ?? ''
  for (const k of keys) delete env[k]
  env.PATH = value
  return env
}

const isFile = (p: string) => {
  try {
    if (!fs.statSync(p).isFile()) return false
    if (!IS_WIN) fs.accessSync(p, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Where an executable is, as a full path, searched like a shell does: PATH, plus PATHEXT on Windows. A PATH
 * entry that is not itself a full path (".", "bin") is skipped: it means whatever folder the caller is in.
 */
export function findExecutable(bin: string, env: Record<string, string | undefined>): string | null {
  const exts = pathExts(env)
  const hasExt = IS_WIN && exts.includes(path.extname(bin).toLowerCase())
  const candidates = (base: string) => (IS_WIN && !hasExt ? exts.map((e) => base + e) : [base])
  if (bin.includes('/') || (IS_WIN && bin.includes('\\'))) {
    for (const c of candidates(bin)) if (isFile(c)) return path.resolve(c)
    return null
  }
  for (const entry of pathOf(env).split(path.delimiter)) {
    // Windows allows an entry in quotes
    const dir = IS_WIN ? entry.replace(/"/g, '') : entry
    if (!path.isAbsolute(dir)) continue
    for (const c of candidates(path.resolve(dir, bin))) if (isFile(c)) return c
  }
  return null
}

const programs = new Map<string, string>()
/**
 * The file to start for a program named without a path. Given the bare name, Windows looks in the folder
 * the program is to run in before it looks on PATH, and the app runs git and gh in worktrees and strangers'
 * repositories: a git.exe there would run as Fleetboard. So the name is looked up here, on PATH alone.
 * Null when it is not there: the bare name is never a fallback. POSIX looks only on PATH, and gets the name.
 */
export function programFile(bin: string, env: Record<string, string | undefined>): string | null {
  if (!IS_WIN || /[\\/]/.test(bin)) return bin
  const key = [bin, env.PATHEXT, pathOf(env)].join('\n')
  const known = programs.get(key)
  if (known && isFile(known)) return known
  // what Windows can start itself first, wherever on PATH it is, as it does; then a .cmd (see launch)
  const file = findExecutable(bin, { ...env, PATHEXT: '.COM;.EXE' }) ?? findExecutable(bin, env)
  if (file) programs.set(key, file)
  return file
}

/** One of Windows' own programs, by full path (see programFile). */
export const systemProgram = (...rel: string[]) => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', ...rel)

/** The user's command processor. */
const commandShell = (env: Record<string, string | undefined>) => [env.ComSpec, env.COMSPEC].find((p) => p && path.isAbsolute(p)) ?? systemProgram('cmd.exe')

/**
 * Set, it stops Windows looking for a program in the current folder: for everything the app starts for
 * itself, in case one is ever started by its bare name. Not for the user's consoles and checks, where
 * typing the name of a tool in the current folder is expected to run it (withoutGuard, in loginEnv).
 */
const LOOKUP_GUARD = 'NoDefaultCurrentDirectoryInExePath'
/** For the environment of a program the app starts for itself. */
export const GUARDED: Record<string, string> = IS_WIN ? { [LOOKUP_GUARD]: '1' } : {}

let guarded = false
/** Called once, before anything is started (startup.ts). One the user has set already is theirs, for their consoles too. */
export function guardLookup() {
  if (!IS_WIN || process.env[LOOKUP_GUARD] !== undefined) return
  process.env[LOOKUP_GUARD] = '1'
  guarded = true
}

/** The app's environment as the user's own programs get it: without what guardLookup added. */
export function withoutGuard(env: Record<string, string>): Record<string, string> {
  if (guarded) for (const k of Object.keys(env)) if (k.toLowerCase() === LOOKUP_GUARD.toLowerCase()) delete env[k]
  return env
}

// ---------------------------------------------------------------- starting executables

export interface Launch {
  file: string
  args: string[]
  /** cmd.exe's arguments as the one line it must be given, with nothing quoted again. `args` is then this line alone. */
  line?: string
}

const SHIM_HEAD = ['@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0']
const SHIM_NODE = ['IF EXIST "%dp0%\\node.exe" (', 'SET "_prog=%dp0%\\node.exe"', ') ELSE (', 'SET "_prog=node"', 'SET PATHEXT=%PATHEXT:;.JS;=;%', ')']

/**
 * What npm's Windows wrapper runs, and whether with node. Its last line is one of
 *   "%_prog%"  "%dp0%\node_modules\…\cli.js" %*    a script, with or without .js
 *   "%dp0%\node_modules\…\claude.exe"   %*         a program
 * Null when the file is not such a wrapper, or what it names is not a file.
 *
 * A .js file is taken from any wrapper that names one this way (pnpm's does, by %~dp0), wherever the file
 * is: a project's node_modules\.bin and pnpm's global bin both name a script beside their own folder.
 * The other two only from a file that is npm's line for line, since a wrapper of someone's own may set
 * things up first, which starting the program skips; and only when the file is inside the wrapper's own
 * folder, where npm puts it.
 */
export function shimTarget(cmdFile: string): { file: string; node: boolean } | null {
  let text: string
  try {
    text = fs.readFileSync(cmdFile, 'utf8')
  } catch {
    return null
  }
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const last = lines.pop() ?? ''
  const npms = (...head: string[]) => lines.join('\n') === head.join('\n')
  const js = /"%~?dp0%?\\?([^"%]+\.(?:c?js|mjs))"\s+%\*/i.exec(text)?.[1]
  const exe = npms(...SHIM_HEAD) ? /^"%dp0%\\([^"%]+\.exe)"\s+%\*$/i.exec(last)?.[1] : undefined
  const bare = npms(...SHIM_HEAD, ...SHIM_NODE) ? /& "%_prog%"\s+"%dp0%\\([^"%]*?[^"%.\\/]+)"\s+%\*$/.exec(last)?.[1] : undefined
  const rel = js ?? exe ?? bare
  if (!rel) return null
  const dir = path.resolve(path.dirname(cmdFile))
  const file = path.join(dir, ...rel.split(/[\\/]+/))
  const inside = path.relative(dir, file)
  if (!js && (inside.split(path.sep)[0] === '..' || path.isAbsolute(inside))) return null
  if (!isFile(file)) return null
  return { file, node: rel !== exe }
}

/**
 * cmd.exe quoting for one argument (inside `cmd /d /s /c "…"`).
 *
 * A double quote is doubled (""), not backslash-escaped. \" is a C-runtime convention that cmd.exe
 * does not honour: cmd counts raw quote characters, so \" ends the quoted run as far as its own
 * metacharacter scan is concerned, and whatever follows — &, |, another quote — is read as shell
 * syntax. That is the BatBadBut class of bug, and it is reachable here because cli.ts sends
 * model-written prompts to a CLI installed as a .cmd that is not an npm shim. "" is read as a
 * literal quote both by cmd and by the C runtime that parses argv on the other side.
 *
 * Not neutralised: % and ! inside quotes, a line break, and what a codepage makes of anything outside
 * ASCII, which no quoting protects on a command line. launch() refuses text that has one (PLAIN), and
 * a batch file whose own path has one (PLAIN_PATH).
 */
export function cmdQuote(arg: string): string {
  if (arg && !/[^\x21-\x7e]|["&|<>^%(),;=!]/.test(arg)) return arg
  // backslashes mean something to the C runtime only right before a quote: a run of them there is
  // doubled (it reads 2n as n, then the quote), as is a run before the closing quote. Left single, a
  // \" in a prompt read as an escaped quote, the next one closed the argument early, and the rest of
  // the prompt arrived as arguments of its own: flags included.
  return `"${arg.replace(/(\\*)"/g, '$1$1""').replace(/(\\+)$/, '$1$1')}"`
}

/**
 * `l`, or a refusal with the code E2BIG where Windows does not take that much on one command line, the program's own path
 * included. Started all the same, it is "spawn ENAMETOOLONG", or cmd.exe says that the line is too long as if `name` had.
 * ponytail: a batch file that adds much to what it hands on can still go over it, and then cmd.exe says so.
 */
function fits(name: string, l: Launch): Launch {
  // what is quoted is as long as cmdQuote makes it, whoever starts it
  const line = l.line ?? l.args.map((a) => (/^[^\t "]+$/.test(a) ? a : cmdQuote(a))).join(' ')
  const length = l.file.length + (/[\t ]/.test(l.file) && l.line === undefined ? 2 : 0) + 1 + line.length
  const most = l.line === undefined ? 32_766 : 8191
  if (length <= most) return l
  const n = (x: number) => x.toLocaleString('en-US')
  throw Object.assign(new Error(`${name} was not started: its command line would have ${n(length)} characters, and Windows takes no more than ${n(most)}. Pass it less text.`), { code: 'E2BIG' })
}

/**
 * How to start `file` with `args`. On Windows a .cmd/.bat can't be started directly (Node refuses since
 * 20.12, and quoting through cmd.exe mangles multi-line prompts), so for an npm wrapper what it runs is
 * started instead, with node if it is a script; any other batch file goes through cmd.exe.
 */
export function launch(file: string, args: string[], env: Record<string, string | undefined>): Launch {
  if (!IS_WIN) return { file, args }
  const name = path.basename(file, path.extname(file))
  if (!/\.(cmd|bat)$/i.test(file)) return fits(name, { file, args })
  const target = shimTarget(file)
  if (target && !target.node) return fits(name, { file: target.file, args })
  if (target) {
    const local = path.join(path.dirname(file), 'node.exe')
    const node = fs.existsSync(local) ? local : programFile('node', env)
    if (!node) throw Object.assign(new Error(`${name} runs with Node, and node was not found on your PATH.`), { code: 'ENOENT' })
    return fits(name, { file: node, args: [target.file, ...args] })
  }
  const ext = path.extname(file).toLowerCase()
  if (!PLAIN_PATH.test(file))
    throw new Error(`${name} starts through a ${ext} file whose path has a character Windows could change on the way. Move or reinstall ${name} into a folder named with plain letters and digits to run it from here.`)
  if (!args.every((a) => PLAIN.test(a)))
    throw new Error(`${name} starts through a ${ext} file, and the text passed to it has a character Windows could change on the way (anything other than plain English letters, digits and punctuation, or a % or !). Install a version of ${name} that is a .exe or a Node script to run it from here.`)
  const line = `/d /s /c "${[file, ...args].map(cmdQuote).join(' ')}"`
  return fits(name, { file: commandShell(env), args: [line], line })
}

/**
 * An argument cmd.exe, and any batch file it runs, hands on as it was: printable ASCII and tabs, without
 * % and !. Everything else is refused rather than searched for harm:
 *
 * %NAME% and, with delayed expansion, !NAME! become a variable's value, so a prompt quoting a PR comment
 * that says %GITHUB_TOKEN% would reach the model as the token. How often a line is expanded, and what is
 * dropped from it in between, is up to the batch file. A line break ends the command line, and every
 * argument after it is lost. And text a batch file prints and reads back goes through the console's
 * codepage, which turns many characters into ones cmd acts on: a curly quote into a double quote, which
 * ends the quoting, and what follows can run as a command.
 */
const PLAIN = /^[\t\x20\x22-\x24\x26-\x7e]*$/

/**
 * The batch file's own path may be in any language, so that a user folder like C:\Users\José does not stop
 * even --version: printable ASCII without % and !, and outside ASCII only letters and digits (Unicode's
 * Lu, Ll, Lt, Lo and Nd).
 *
 * The rest is refused because a batch file can print its own path and read it back (`for /f` over
 * `echo "%~f0"` or `dir /b /s`), and that goes through the console's codepage like any other text: a
 * folder named `a‟ & ver›x.txt & rem` came back as `a" & ver>x.txt & rem` and ran. Punctuation, symbols,
 * spaces and controls outside ASCII are where the codepages put such characters; combining marks and
 * modifier letters hold more of them (U+0308 and U+02BA become a double quote), so a letter written with
 * a separate accent is refused too. Two letters are refused by name: U+01C0 becomes | and U+01C3 becomes !.
 * One that does is accepted: U+0161 (š) becomes | under codepage 860, the Portuguese DOS one, and nowhere
 * else, and it is an everyday letter of Czech, Slovak, Slovenian, Croatian and other names.
 */
const PLAIN_PATH = /^(?:(?![%!\u01C0\u01C3])[\x20-\x7e\p{Lu}\p{Ll}\p{Lt}\p{Lo}\p{Nd}])*$/u

/** child_process options a launch needs (cmd.exe's own quoting must reach it as written). */
export const launchOptions = (l: Launch) => (IS_WIN && (l.line !== undefined || path.win32.basename(l.file).toLowerCase() === 'cmd.exe') ? { windowsVerbatimArguments: true, windowsHide: true } : { windowsHide: true })

/**
 * The user's home as agent CLIs see it: $HOME on POSIX; on Windows the profile folder (USERPROFILE),
 * which is where Claude Code, Codex and Gemini keep their files even when Git Bash sets HOME.
 */
export const homeOf = (env: Record<string, string | undefined>) => (IS_WIN ? env.USERPROFILE : env.HOME) || os.homedir()

/** Paths the renderer sees use forward slashes on Windows too (C:/dir/file): one form to compare. */
export const toRendererPath = (p: string) => (IS_WIN ? p.replace(/\\/g, '/') : p)

// ---------------------------------------------------------------- shells

let winShell: string | null = null
/** The shell a console runs: $SHELL on POSIX; PowerShell 7 if installed, else Windows PowerShell. */
export function defaultShell(env: Record<string, string | undefined> = process.env): string {
  if (!IS_WIN) return process.env.SHELL || '/bin/bash'
  winShell ??= findExecutable('pwsh', env) ?? findExecutable('powershell', env) ?? commandShell(env)
  return winShell
}

const isPowerShell = (shell: string) => /(pwsh|powershell)(\.exe)?$/i.test(shell)

/** Arguments for an interactive shell console. */
export function shellArgs(shell: string): string[] {
  if (!IS_WIN) return ['-l']
  return isPowerShell(shell) ? ['-NoLogo'] : []
}

/** A console that runs one command, then stays in the shell (a dev server, a watcher). */
export function shellCommandArgs(shell: string, command: string): string[] {
  if (!IS_WIN) return ['-lc', `${command}; exec ${shell} -l`]
  return isPowerShell(shell) ? ['-NoLogo', '-NoExit', '-Command', command] : ['/k', command]
}

/** Run a command line and exit (goal checks): [file, args]. */
export function oneShot(command: string, env: Record<string, string | undefined> = process.env): Launch {
  if (!IS_WIN) return { file: defaultShell(env), args: ['-lc', command] }
  return { file: commandShell(env), args: ['/d', '/s', '/c', `"${command}"`] }
}

// ---------------------------------------------------------------- ending processes

/**
 * End a process and everything it started. POSIX: its process group (it must lead one: detached, or a
 * pty's session). Windows: the process tree, forcefully (there are no signals to ask nicely with);
 * `done` is called there once taskkill has finished, with whether it failed.
 */
export function killTree(pid: number | undefined, signal: NodeJS.Signals = 'SIGKILL', done?: (failed: boolean) => void) {
  if (!pid) return
  if (IS_WIN) {
    try {
      execFile(systemProgram('taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, (e) => done?.(!!e))
    } catch {
      done?.(true)
    }
    return
  }
  try {
    process.kill(-pid, signal)
  } catch {
    try {
      process.kill(pid, signal)
    } catch {
      /* gone */
    }
  }
}

/** Same, but waits for taskkill (app quit: nothing may outlive the window). */
export function killTreeSync(pid: number | undefined) {
  if (!pid) return
  if (!IS_WIN) return killTree(pid)
  try {
    execFileSync(systemProgram('taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 })
  } catch {
    /* gone */
  }
}

/**
 * Link `link` to `target` without needing admin rights on Windows: a directory becomes a junction; a
 * file a symlink, or a copy where Windows refuses symlinks (no Developer Mode).
 */
export function linkPath(target: string, link: string) {
  const isDir = fs.statSync(target).isDirectory()
  if (isDir) return fs.symlinkSync(target, link, IS_WIN ? 'junction' : 'dir')
  try {
    fs.symlinkSync(target, link, 'file')
  } catch (e) {
    if (!IS_WIN) throw e
    fs.copyFileSync(target, link)
  }
}

/**
 * Delete a folder with everything in it, and nothing outside it: a link, in it or `dir` itself, is taken
 * out and never entered. For every folder the app deletes, in place of Node's own recursive deletes: in
 * Electron 44 on Windows fs.rmSync goes through a junction and empties the folder behind it, which can be
 * the user's own (linkPath), without an error. In plain Node it does not, so a test there does not see it.
 *
 * Nothing there is no error. What another program holds for a moment is tried again, five times. What still
 * cannot be removed stays, the rest goes, and it is an error at the end.
 */
export function removeTree(dir: string) {
  // resolved, because a link's path with a separator at its end means the folder behind it
  const top = path.resolve(dir)
  for (let tries = 1; ; tries++) {
    const error = removeOnce(top)
    if (!error) return
    if (tries > 5) throw error
    const until = Date.now() + 100 * tries
    while (Date.now() < until) {
      /* a short synchronous wait, as in renameRetrying: the callers are synchronous */
    }
  }
}

/**
 * Whether this is a folder and no link. On Windows the folder it is in says so, because lstat calls a
 * mounted volume, and a junction by volume id, a folder. What is not found there is not entered.
 */
function isFolder(at: string): boolean {
  if (!IS_WIN) return fs.lstatSync(at).isDirectory()
  // the name may be in another case than on disk
  const name = path.basename(at).toLowerCase()
  const found = fs.readdirSync(path.dirname(at), { withFileTypes: true }).filter((e) => e.name.toLowerCase() === name)
  return found.length > 0 && found.every((e) => e.isDirectory())
}

/** One go at it. What could not be removed is returned, not thrown, so that the rest still goes. */
function removeOnce(at: string, isDir?: boolean): unknown {
  let error: unknown
  try {
    if (isDir ?? isFolder(at)) {
      // a link is no directory here, whatever it leads to
      for (const e of fs.readdirSync(at, { withFileTypes: true })) error = removeOnce(path.join(at, e.name), e.isDirectory()) ?? error
      if (!error) fs.rmdirSync(at)
    } else fs.unlinkSync(at)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') error = e
  }
  return error
}
