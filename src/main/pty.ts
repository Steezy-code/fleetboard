import fs from 'node:fs'
import * as pty from 'node-pty'
import type { WebContents } from 'electron'
import type { ConsoleStatus, PtyInfo, PtySpawnRequest, Settings } from '@shared/types'
import type { Doubt, Freeze } from '@shared/stop'
import { pasteText } from '@shared/ansi'
import { agentById, tuneArgs } from '@shared/agents'
import { loginEnv, shellPath, which } from './env'
import { findCodexSession, newSessionId, sessionState, validSessionId } from './sessions'
import { claudeHookArgs, hookEnv } from './hooks'
import { profileEnv } from './profiles'
import { fleetLaunch, isTeamConsole } from './fleet'
import { TermScreen, type ScreenView } from './screen'
import { ANSWERED_MS, StatusTracker, TERMINAL_REPLY, answerKeys, detectPrompt, antigravityInputReady, freebuffInputReady, type Prompt } from './status'
import { activityOf } from './activity'
import type { AnswerResult, PromptAnswer } from '@shared/prompt'
import { approvalFor, commandOf, seenOf } from '@shared/approvals'
import { RunRecord } from './orphans'
import { IS_WIN, killTree, killTreeSync, launch, shellArgs, shellCommandArgs } from './platform'
import { freezeTrees, holds, letAllGo, thawTrees, wake, type Tree } from './suspend'

/** Pause between keystrokes of an answer: TUIs read one key per input event. */
const KEY_GAP_MS = 70

const MAX_BUFFER = 400_000

interface Session {
  id: string
  agentId: string
  /** the folder it was started in */
  cwd: string
  proc: pty.IPty
  /** raw output, replayed into the board's terminal when its node mounts again */
  buffer: string
  /** what the terminal shows (status, Inbox, handoffs read this, not the raw stream) */
  screen: TermScreen
  tracker: StatusTracker
  startedAt: number
  /** the CLI turned on bracketed paste (ESC[?2004h) */
  bracketed: boolean
  /** started with its auto-approval flag: it keeps it whatever the setting says later */
  autoApproves: boolean
  /** the conversation the CLI runs under, when known (AgentDef.session, or Claude's SessionStart hook) */
  sessionId?: string
  /** a CLI that picks its own id (Codex): where to look for it after a turn */
  discover?: { since: number; cwd: string; env: Record<string, string | undefined>; tries: number; lastTry: number }
  /** when the CLI last printed something */
  outputAt: number
  /** what it is doing (activity.ts), and the output it was last read from */
  activity: string | null
  activityAt: number
  /**
   * an agent CLI: everything in its process group ends with the console. A shell's (the user's own
   * terminal) is left as a terminal leaves it: what the user started with nohup outlives it.
   */
  agentGroup: boolean
  /** counts pauses and resumes: a slow one that fails must not undo what was asked since */
  turn: number
  /** the pause in effect: what its freeze did */
  frozen?: Promise<Freeze>
  /** `pausing` until that is known, then set only if it is less than a whole freeze */
  doubt?: Doubt
  /** asked to end (kill), and perhaps waiting for its turn; false once that is known to have failed, until a tile shows it again (buffer) */
  ending?: boolean
  /** it had ended before it was asked to, and node-pty had yet to tell (Windows, programEnded) */
  endedFirst?: boolean
  /** its processes, and which of them are frozen */
  tree: Tree
}

export { stripAnsi } from '@shared/ansi'

/**
 * The newest MAX_BUFFER of a console's output, cut where a line starts.
 *
 * It was trimmed to exactly MAX_BUFFER on every chunk once full — a 400 KB copy per chunk from a
 * chatty console — and at whatever character fell there, which could be the middle of an escape
 * sequence, so a terminal replaying it drew garbage until the next reset. Trimmed once it is a
 * quarter over, and at a line break when there is one nearby.
 */
export function trimBuffer(buffer: string, max = MAX_BUFFER): string {
  let cut = buffer.length - max
  if (cut <= 0) return buffer
  const nl = buffer.indexOf('\n', cut)
  if (nl >= 0 && nl - cut < 16_384) cut = nl + 1
  return buffer.slice(cut)
}

/** Everything the console started: its process group (POSIX), its process tree (Windows). */
const killGroup = (pid: number) => killTree(pid, 'SIGKILL')

/**
 * Windows: end the thread node-pty reads a console's output on (30 to 40 MB each), once the console has
 * ended. node-pty (read in 1.1.0) does that only in its own kill(), and that is not for a console that has
 * ended: it starts process.execPath, which in the packaged app is Fleetboard again, and then ends whatever
 * has the console's old pid by now. So this reaches for the thread's own dispose(), which ends it a second
 * later and touches no process. A node-pty made differently is left as it is (test/unit/pty-release.test.ts
 * then says so).
 *
 * ponytail: the console's input pipe stays open, and with it a conhost.exe of about 1.4 MB, until the app
 * quits. Closing the pipe would end that too, and with it whatever the console left running in its terminal
 * (`start /b`), and there is no cheap way to know that nothing is.
 */
export function releaseReader(proc: pty.IPty) {
  const reader = (proc as { _agent?: { _conoutSocketWorker?: { dispose?: unknown } } | null })._agent?._conoutSocketWorker
  if (typeof reader?.dispose === 'function') reader.dispose()
}

/**
 * Windows: whether a console's program has ended. onExit says so a second later, and all that while its number
 * can be another program's. node-pty knows by its own handle, which no other program can come by; asking
 * Windows about the number would find whoever has it now. A node-pty made differently counts as running, as
 * it did before (test/unit/pty-close-many.test.ts then says so).
 *
 * The inner field, not `exitCode`: before Windows build 18309 node-pty uses winpty, and there `exitCode` does ask
 * Windows about the number, and gets 259 for whatever runs. The field is never set there, so every console counts
 * as running, and taskkill is sent for it.
 */
export const programEnded = (proc: pty.IPty) => (proc as { _agent?: { _exitCode?: number } | null })._agent?._exitCode !== undefined

/**
 * Windows: whether no program has this console's number. For where programEnded cannot say (winpty): another
 * program can have come by the number, so a no is not certain. One that may not be touched does have it (EPERM).
 */
const numberFree = (proc: pty.IPty) => {
  try {
    process.kill(proc.pid, 0)
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH'
  }
  return false
}

/**
 * Whether there is no folder at this path, links followed. A slow drive is waited for, and only a plain "not
 * there" counts: what cannot be looked at (no permission, a share that does not answer) is left to the start.
 */
export async function folderGone(dir: string): Promise<boolean> {
  try {
    return !(await fs.promises.stat(dir)).isDirectory()
  } catch (e) {
    return ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')
  }
}

/**
 * Windows: the longest the end of one console holds up the next (PtyManager.kill). Ending one takes about 0.3 s,
 * 0.5 s on a busy machine and now and then more: then two run at once, but still begun this far apart.
 */
const END_APART_MS = 500

/** Windows: how long after its turn to be ended a console must still be there for the user to hear of it (notEnded, outlived). */
const STILL_RUNS_MS = 2000

/** `closed`: it was ended from here (kill), by the user or by the app, so its exit code says nothing about how it went */
type ExitListener = (id: string, code: number | undefined, appClosing: boolean, closed: boolean) => void
type SpawnListener = (req: PtySpawnRequest) => void
/** One start in flight. `cancelled`: closed before it had a process, so it is not to get one (PtyManager.kill). */
type Starting = { cwd: string; cancelled: boolean; done: Promise<PtyInfo | null> }

export class PtyManager {
  private sessions = new Map<string, Session>()
  /** starts in flight, by console id (spawn) */
  private starting = new Map<string, Starting>()
  private exitListeners = new Set<ExitListener>()
  private spawnListeners = new Set<SpawnListener>()
  /** the app is quitting: consoles exit because of that, not on their own, and none starts any more */
  disposing = false
  /** Windows: until the last console asked to end has been, or has had its time (kill) */
  private ending = Promise.resolve()
  private tick: NodeJS.Timeout
  /** the consoles running, on disk: the next launch ends what a crash of this one leaves running */
  private record = new RunRecord()
  constructor(
    private wc: () => WebContents | null,
    private settings: () => Settings
  ) {
    this.tick = setInterval(() => this.refreshStatuses(), 700)
  }

  private emit(channel: string, ...args: unknown[]) {
    try {
      const wc = this.wc()
      if (wc && !wc.isDestroyed()) wc.send(channel, ...args)
    } catch {
      // window closing: drop the event
    }
  }

  /**
   * Start a console, or hand back the one already running (or starting) under that id.
   *
   * The check for a running one is not enough on its own: starting awaits the login shell's
   * environment and the CLI's path before the session is recorded, and a second request in that gap
   * (the tile remounting while a board reopens) started a second process under the same id. The first
   * was then tracked nowhere — not ended by close or quit, not in the orphan record — and kept
   * working, and spending, after the app was gone. So a start in flight is shared.
   *
   * Null: it was closed, or the app quit, before it had a process. That was asked for, so it is no error.
   */
  spawn(req: PtySpawnRequest): Promise<PtyInfo | null> {
    const existing = this.sessions.get(req.id)
    if (existing) return Promise.resolve(this.info(existing))
    const pending = this.starting.get(req.id)
    if (pending) return pending.done
    const own = { cwd: req.cwd, cancelled: false } as Starting
    this.starting.set(req.id, own)
    own.done = this.start(req, own).finally(() => {
      if (this.starting.get(req.id) === own) this.starting.delete(req.id)
    })
    return own.done
  }

  private async start(req: PtySpawnRequest, own: Starting): Promise<PtyInfo | null> {
    const gone = await folderGone(req.cwd)
    const settings = this.settings()
    const agent = agentById(req.agentId, settings.customAgents)
    // the hook token only where Claude Code's hooks use it: any other process holding it could report for this console
    const hooked = agent?.id === 'claude' && !req.command
    const env = { ...(await loginEnv()), ...(hooked ? hookEnv(req.id) : {}), ...profileEnv(req.agentId, req.profileId) }
    env.FB_CONSOLE_ID = req.id
    const cli = req.command || !agent || agent.id === 'shell' ? null : await which(agent.bin)

    // Nothing from here to the process waits, so this is the one place to look: a wait added below needs it
    // after it. Before anything is written for the console too, which a team member's dismissal has cleared.
    if (own.cancelled || this.disposing) return null
    // Windows would say "Cannot create process, error code: 267"; elsewhere the console would open and end at once
    if (gone)
      throw new Error(`The folder ${req.cwd} could not be found. It may have been moved, renamed or deleted, or its drive may not be connected. Once it is back, start this console again.`)

    let file: string
    let args: string[] = []
    let sessionId: string | undefined
    let notice = ''
    let lost = false
    let autoApproves = false
    if (req.command) {
      // a console started for one command (dev server, watcher); drop into a shell when it ends
      file = shellPath()
      args = shellCommandArgs(file, req.command)
    } else if (!agent || agent.id === 'shell') {
      file = shellPath()
      args = shellArgs(file)
    } else {
      // say what is wrong and how to fix it, rather than "execvp(3) failed: No such file or directory"
      if (!cli) throw new Error(`${agent.name} is not installed: "${agent.bin}" was not found on your PATH.${agent.install ? ` Install it with: ${agent.install}` : agent.homepage ? ` See ${agent.homepage}` : ''}`)
      file = cli
      args = [...(agent.args ?? [])]
      if (agent.session) {
        // this console's own conversation: resume it if the CLI saved it, else start it under its id
        const known = validSessionId(req.sessionId) ? req.sessionId : undefined
        const state = known ? sessionState(agent.id, known, env, req.cwd) : 'free'
        if (req.forkFrom && agent.session.fork) {
          if (!validSessionId(req.forkFrom) || sessionState(agent.id, req.forkFrom, env, req.cwd) !== 'resumable') throw new Error('The conversation to fork is no longer there.')
          sessionId = newSessionId()
          args.push(...agent.session.fork(req.forkFrom, sessionId))
        } else if (req.resume && known && state === 'resumable') {
          sessionId = known
          args.push(...agent.session.resume(known))
        } else if (req.resume && !known && agent.resumeArgs) {
          // a console saved before conversations had ids: the CLI picks (Claude's hook reports which)
          args.push(...agent.resumeArgs)
        } else if (agent.session.start) {
          // nothing said yet: start again under the same id, unless the CLI already holds it
          sessionId = req.resume && known && state === 'free' ? known : newSessionId()
          args.push(...agent.session.start(sessionId))
        }
        if (req.resume && known && state !== 'resumable') notice = `\x1b[2mNo saved conversation to pick up: starting a new one.\x1b[0m\r\n`
        if (req.resume && known && state === 'lost') lost = true
        // else a new conversation whose id the CLI picks: found after its first turn
      } else if (req.resume && agent.resumeArgs && !isTeamConsole(req.id)) args.push(...agent.resumeArgs)
      // A team without a tracked conversation id is re-briefed, never attached to a sibling's latest chat.
      if (isTeamConsole(req.id) && !agent.session) req = { ...req, resume: false }
      const yolo = (req.autoApprove ?? settings.autoApprove) && agent.yoloArgs
      autoApproves = !!yolo
      if (yolo) args.push(...agent.yoloArgs!)
      else if (req.acceptEdits && agent.editsArgs && !isTeamConsole(req.id)) args.push(...agent.editsArgs)
      const mode = yolo || req.acceptEdits || isTeamConsole(req.id) ? undefined : req.mode
      args.push(...tuneArgs(agent, { model: req.model, effort: req.effort, mode }))
      // auto mode answers its own prompts too, so whatever must not feed such a console counts it
      if (mode === 'auto' && agent.tune) autoApproves = true
      if (agent.id === 'claude') args.push(...claudeHookArgs(req.id))
      // team consoles: MCP connection to the fleet, role prompt and role permissions
      const fleet = fleetLaunch(req, env)
      if (fleet) {
        args.push(...fleet.args)
        Object.assign(env, fleet.env)
      }
      if (req.extraArgs?.length) {
        args.push(...req.extraArgs)
        // the auto-approval flag typed into a console's own arguments counts as much as the setting
        if (agent.yoloArgs?.length && agent.yoloArgs.every((f) => req.extraArgs!.includes(f))) autoApproves = true
      }
    }

    // Windows: an npm wrapper (claude.cmd) runs its script with node instead
    const start = launch(file, args, env)
    // node-pty would escape the quotes of a cmd.exe line in a way cmd does not read; a string goes in as it is
    // ponytail: on Windows a start that fails here still keeps its reader thread (releaseReader): node-pty throws
    // and hands back nothing to release it by. A folder that is gone was caught above; what is left is rare: a
    // file that is no program, a command line that is too long, a share that does not answer
    const proc = pty.spawn(start.file, start.line ?? start.args, {
      name: 'xterm-256color',
      cols: Math.max(20, req.cols | 0),
      rows: Math.max(5, req.rows | 0),
      cwd: req.cwd,
      env
    })

    const startedAt = Date.now()
    const s: Session = {
      id: req.id,
      agentId: req.agentId,
      cwd: req.cwd,
      proc,
      buffer: '',
      screen: new TermScreen(Math.max(20, req.cols | 0), Math.max(5, req.rows | 0)),
      // Claude Code reports through hooks when the hook server is up (claudeHookArgs is non-empty)
      tracker: new StatusTracker(startedAt, agent?.id === 'claude' && !req.command && claudeHookArgs(req.id).length > 0),
      startedAt,
      bracketed: false,
      autoApproves,
      sessionId,
      discover:
        agent?.session && !agent.session.start && !sessionId && !req.command
          ? { since: startedAt, cwd: req.cwd, env: { HOME: env.HOME, CODEX_HOME: env.CODEX_HOME }, tries: 0, lastTry: startedAt }
          : undefined,
      outputAt: startedAt,
      activity: null,
      activityAt: 0,
      agentGroup: !req.command && !!agent && agent.id !== 'shell',
      turn: 0,
      tree: { root: proc.pid, held: [] }
    }
    this.sessions.set(req.id, s)
    // only a change is sent from here on, and the board does not start every console itself (a Lead's
    // workers, in a workspace that is not on screen): this is how it knows one is running
    this.emit('pty:status', req.id, s.tracker.status)
    // the one that ran under this id before may have ended half paused
    this.emit('pty:doubt', req.id, null)
    this.record.add(req.id, proc.pid, s.agentGroup)
    if (notice) {
      s.buffer += notice
      this.emit('pty:data', req.id, notice)
    }
    if (lost) this.emit('pty:lostSession', req.id)
    // '' forgets the conversation a console had: it was started fresh, its new id is not known yet
    if (agent?.session && !req.command) this.emit('pty:session', req.id, sessionId ?? '')
    for (const l of this.spawnListeners) {
      try {
        l(req)
      } catch (e) {
        console.error('spawn listener failed', e)
      }
    }

    proc.onData((data) => {
      s.buffer += data
      if (data.includes('\x1b[?2004')) s.bracketed = data.lastIndexOf('\x1b[?2004h') > data.lastIndexOf('\x1b[?2004l')
      if (s.buffer.length > MAX_BUFFER * 1.25) s.buffer = trimBuffer(s.buffer)
      s.screen.write(data)
      s.outputAt = Date.now()
      s.tracker.output(s.outputAt)
      this.emit('pty:data', req.id, data)
    })
    proc.onExit(({ exitCode }) => {
      this.record.remove(req.id, proc.pid)
      s.screen.dispose()
      this.letGo(s)
      // A respawn under the same id may already have replaced this session: then this exit is the old
      // process's, and the console on the board is the new one, still running. Saying it exited would
      // mark a live console dead.
      const current = this.sessions.get(req.id)
      if (current && current !== s) return
      this.sessions.delete(req.id)
      this.emit('pty:exit', req.id, exitCode)
      this.emit('pty:status', req.id, 'exited')
      for (const l of this.exitListeners) {
        try {
          l(req.id, exitCode, this.disposing, !!s.ending && !s.endedFirst)
        } catch (e) {
          console.error('exit listener failed', e)
        }
      }
    })
    // node-pty reports the exit only after it has closed the console's output: nothing can still arrive
    if (IS_WIN) proc.onExit(() => releaseReader(proc))
    return this.info(s)
  }

  private info(s: Session): PtyInfo {
    return { id: s.id, pid: s.proc.pid, agentId: s.agentId, status: s.tracker.status, startedAt: s.startedAt, sessionId: s.sessionId, autoApproves: s.autoApproves, typed: s.tracker.lastInput > 0, doubt: s.doubt, ending: s.ending }
  }

  write(id: string, data: string) {
    const s = this.sessions.get(id)
    if (!s) return
    // Freebuff disables its keyboard handler on blur. Keep its logical terminal input
    // available for background delivery; this does not focus the app or the OS window.
    if (s.agentId === 'freebuff' && data === '\x1b[O') data = '\x1b[I'
    // xterm answers terminal queries (device attributes, cursor position, colors, focus) through the
    // same channel; those replies are not the user typing and must not clear "needs you".
    if (!TERMINAL_REPLY.test(data)) s.tracker.input(Date.now())
    s.proc.write(data)
  }

  resize(id: string, cols: number, rows: number) {
    const s = this.sessions.get(id)
    if (!s || cols <= 0 || rows <= 0) return
    const c = Math.max(20, cols | 0)
    const r = Math.max(5, rows | 0)
    // Told the size it has, a CLI draws itself anew all the same. The screen has the last one the process was
    // given; node-pty's own is behind while a process starts on Windows.
    if (c === s.screen.cols && r === s.screen.rows) return
    s.tracker.resized(detectPrompt(s.screen.view()), Date.now())
    try {
      s.proc.resize(c, r)
      s.screen.resize(c, r)
    } catch {
      /* process may be exiting */
    }
  }

  /** Close a console and wait until its processes have ended (at most the SIGKILL fallback, ~2.5 s). */
  stop(id: string): Promise<void> {
    const s = this.sessions.get(id)
    if (!s) return Promise.resolve(this.kill(id))
    return new Promise<void>((resolve) => {
      const off = this.onExit((exited) => {
        if (exited === id && this.sessions.get(id) !== s) (off(), resolve())
      })
      this.kill(id)
      // whatever happens, not for ever: from when it was ended, which others closed before it can hold up
      void this.ending.then(() => setTimeout(() => (off(), resolve()), 4000).unref?.())
    })
  }

  kill(id: string) {
    const s = this.sessions.get(id)
    if (!s) {
      // still starting: this start ends without a process, and the next under the same id is one of its own
      const own = this.starting.get(id)
      if (own) (own.cancelled = true), this.starting.delete(id)
      return
    }
    // asked once is enough: its number may be free by now, and then another's
    if (s.ending) return
    s.ending = true
    s.endedFirst = programEnded(s.proc)
    if (IS_WIN) {
      // no hangup to send: end the console's process tree. taskkill /F ends a frozen tree as well, so
      // a paused console needs no thaw first
      //
      // One after another. node-pty (read in 1.1.0) forgets each console on a thread of its own, from one list
      // without a lock, and two that end within some millionths of a second can crash the app, with every agent
      // on every board. The tile is gone at once either way; the last of ten ends after 2 s instead of
      // 0.5, on a busy machine 5 instead of 1.
      // ponytail: consoles that end by themselves at the same moment are still exposed. Only a node-pty with a
      // lock closes that (1.2.0, in beta), and then this can go.
      this.ending = this.ending
        .then(() => {
          // the app is quitting, which ends them all, or it ended by itself while it waited
          if (this.disposing || this.sessions.get(id) !== s) return
          if (programEnded(s.proc)) return this.outlived(s)
          // ponytail: it can still end, and its number go to another, before taskkill has started and looked it
          // up, 0.2 to 0.7 s. Only a kill by handle closes that, which neither Node nor node-pty offers.
          return new Promise<void>((next) => {
            killTree(s.proc.pid, 'SIGKILL', (failed) => {
              if (failed) this.notEnded(s)
              else this.outlived(s)
              next()
            })
            setTimeout(next, END_APART_MS)
          })
        })
        // one that goes wrong must not keep every later one from its turn
        .catch(() => this.notEnded(s))
      return
    }
    // a stopped process cannot act on a hangup until it runs again
    wake(s.tree)
    // like closing a terminal: the whole group hangs up
    this.signal(s, 'SIGHUP')
    // then whatever ignored that: an agent CLI's group whether or not the CLI has ended (Gemini CLI; a
    // child it started), a shell's only while the shell itself runs on
    setTimeout(() => {
      if (s.agentGroup || this.sessions.get(id) === s) killGroup(s.proc.pid)
    }, 2500)
  }

  /**
   * Windows: taskkill failed. The console can have ended all the same, with only a child refused, or by itself
   * just before, and node-pty may not have told yet. The exit code does not say which (128 is "not found", but
   * also two that were refused), so node-pty and Windows are asked a moment later. One that does run on is not
   * closed: Close tries again, a quit asks about it, and the user hears of it, since its tile is usually gone.
   *
   * Nothing is promised: whatever refuses taskkill refuses the one at quit too, and can refuse the pause.
   */
  private notEnded(s: Session) {
    setTimeout(() => {
      if (this.disposing || this.sessions.get(s.id) !== s) return
      if (programEnded(s.proc)) return this.outlived(s)
      if (numberFree(s.proc)) return
      s.ending = false
      this.emit('app:notice', `A console (${this.agentName(s)}) could not be ended and still runs. Press Ctrl+Shift+. to pause it with the rest of the board. Quitting Fleetboard tries again to end it.`)
    }, STILL_RUNS_MS)
  }

  /**
   * Windows: node-pty tells the end of a console a second after its last output, and something it started
   * (`start /b`) can go on printing for as long as it likes. So the console is not read any more, and node-pty
   * tells a second or two later: a tile that waits for that can start again, and no list or count has it any more.
   * What prints on does not notice, and nothing here reaches it, which the user is told.
   *
   * The short wait after the long one: when main was held up, both this and the end that node-pty has to tell are
   * overdue, and node-pty tells it only after the timers have run.
   */
  private outlived(s: Session) {
    setTimeout(() => setTimeout(() => {
      if (this.disposing || this.sessions.get(s.id) !== s || !programEnded(s.proc)) return
      releaseReader(s.proc)
      this.emit('app:notice', `A console (${this.agentName(s)}) has ended, but something it started still runs. It cannot be paused or ended from here. Quitting Fleetboard ends it.`)
    }, 100), STILL_RUNS_MS)
  }

  private agentName = (s: Session) => agentById(s.agentId, this.settings().customAgents)?.name ?? s.agentId

  private signal(s: Session, sig: NodeJS.Signals) {
    if (IS_WIN) return // no signals; kill() ends the tree instead
    try {
      process.kill(-s.proc.pid, sig) // whole process group: the CLI and its children
    } catch {
      try {
        process.kill(s.proc.pid, sig)
      } catch {
        /* gone */
      }
    }
  }

  /** What is still frozen of a console that has ended has no Resume any more: it runs on, as it would have. */
  private letGo(s: Session) {
    if (holds(s.tree) && !this.disposing) this.thaw([s])
  }

  // the whole tree, so a shell's children stop with it (suspend.ts)
  private freeze = (ss: Session[]): Promise<Freeze>[] => freezeTrees(ss.map((s) => s.tree))
  private thaw = (ss: Session[]): Promise<boolean>[] => thawTrees(ss.map((s) => s.tree))

  /**
   * Pause these consoles at once; what became of each. They count as paused straight away, so that nothing
   * types into one meanwhile, and the tile says "pausing…" until the freeze is confirmed. When it turns out
   * not to have worked that is taken back, so that Pause can be pressed again. One already paused, or still
   * pausing, is waited for and answers for itself; one paused in part, or not for sure, is tried again.
   */
  pauseMany(ids: string[]): Promise<Freeze[]> {
    const all = ids.map((id) => this.sessions.get(id))
    const go = all.filter((s) => s && (!s.tracker.paused || (s.doubt && s.doubt !== 'pausing'))) as Session[]
    const froze = this.freeze(go)
    go.forEach((s, i) => {
      const turn = ++s.turn
      this.setPaused(s, true, 'pausing')
      s.frozen = froze[i]!.then((did) => {
        if (this.sessions.get(s.id) !== s) {
          this.letGo(s)
          return 'ended'
        }
        if (s.turn !== turn) return did
        if (did === 'failed' || did === 'ended') this.setPaused(s, false)
        else this.setPaused(s, true, did === 'ok' ? undefined : did)
        return did
      })
    })
    return Promise.all(all.map((s) => s?.frozen ?? 'ended'))
  }

  /** Resume these consoles at once; the ones that may still be frozen, in whole or in part. One that has ended is not. */
  async resumeMany(ids: string[]): Promise<string[]> {
    const held = ids.map((id) => this.sessions.get(id)).filter((s) => s?.tracker.paused) as Session[]
    const thawed = this.thaw(held)
    const turns = held.map((s) => ++s.turn)
    for (const s of held) this.setPaused(s, false)
    const did = await Promise.all(thawed)
    const still = held.filter((s, i) => {
      if (did[i] || s.turn !== turns[i] || this.sessions.get(s.id) !== s) return false
      // not "still paused": some of it may have been thawed before it went wrong, the agent included
      s.frozen = Promise.resolve('unconfirmed')
      this.setPaused(s, true, 'unconfirmed')
      return true
    })
    return still.map((s) => s.id)
  }

  private setPaused(s: Session, paused: boolean, doubt?: Doubt) {
    s.tracker.paused = paused
    if (!paused) s.frozen = undefined
    const changed = s.doubt !== doubt
    s.doubt = doubt
    if (this.sessions.get(s.id) !== s) return
    // The tile asks for the doubt of a paused console only. So it is told first, and last when the console
    // is no longer paused: the other way round the tile could say "paused" between the two.
    if (!paused) this.evaluate(s)
    if (changed) this.emit('pty:doubt', s.id, doubt ?? null)
    if (paused) this.evaluate(s)
  }

  /** Pause one console; how far it went. One that ended before the freeze is no failure: its tile says so. */
  async pause(id: string): Promise<Freeze> {
    const did = this.sessions.has(id) ? (await this.pauseMany([id]))[0]! : 'failed'
    if (did === 'failed') throw new Error('The console could not be paused. It may still be running.')
    return did
  }

  /**
   * Type text as one paste (bracketed when the CLI asked for it) and optionally submit it.
   * Without the paste markers a TUI guesses where a fast burst of text ends, and the Enter that
   * follows can end up inside the paste as a newline instead of submitting it.
   */
  async paste(id: string, text: string, submit = true) {
    const s = this.sessions.get(id)
    if (!s) return
    const clean = pasteText(text)
    if (s.agentId === 'freebuff') {
      // Freebuff turns pastes over 2,000 characters into attachments. Keep role/goal text
      // in its composer, and let each paste event update the native UI before the next.
      this.write(id, '\x1b[I')
      const points = [...clean]
      for (let i = 0; i < points.length; i += 1000) {
        if (this.sessions.get(id) !== s) return
        this.write(id, '\x1b[200~' + points.slice(i, i + 1000).join('') + '\x1b[201~')
        await new Promise((r) => setTimeout(r, 100))
      }
    } else this.write(id, s.bracketed ? `\x1b[200~${clean}\x1b[201~` : clean)
    if (submit) setTimeout(() => void this.enter(id), s.bracketed ? 150 : 350)
  }

  /**
   * Enter after text the board typed, pressed only while no question is on screen. A permission dialog
   * that appeared between the paste and this Enter would take it as its answer (Enter picks the
   * highlighted option, usually "Yes"); then the text stays typed and is submitted once the question
   * has been answered.
   */
  private async enter(id: string) {
    const s = this.sessions.get(id)
    if (!s) return
    await s.screen.flush()
    if (this.asking(s) && !(await this.whenNoQuestion(id))) return
    if (s.agentId === 'freebuff') {
      // Its native keyboard handler ignores Enter after a terminal focus-out report.
      // This reports terminal input focus; it never focuses an OS window.
      this.write(id, '\x1b[I')
      await new Promise((r) => setTimeout(r, 100))
      if (this.sessions.get(id) !== s) return
      await s.screen.flush()
      if (this.asking(s)) return
    }
    if (this.sessions.has(id)) this.write(id, '\r')
  }

  /**
   * A message from the board (a command, the Orchestrator, a loop, a handoff). When the console is
   * asking a question, typing would answer it (Enter picks the highlighted option, often "Yes"), so the
   * message is held until the question is answered and the console is ready. One that cannot be read (cut off
   * by a small size, not drawn yet) takes a digit just as well: there it waits until that is over.
   */
  send(id: string, text: string, submit = true) {
    const s = this.sessions.get(id)
    if (!s) return
    if (!this.asking(s)) return this.paste(id, text, submit)
    const drawn = !!detectPrompt(s.screen.view())
    // (right after an answer there may be none, and nothing for the user to answer)
    if (drawn || s.tracker.status === 'needs-you') this.emit('pty:held', id)
    if (drawn && submit) void this.deliver(id, text)
    else void this.whenNoQuestion(id).then((ok) => { if (ok) return this.paste(id, text, submit) })
  }

  /**
   * Type a message and press Enter now, or say that the console cannot take it: it has ended, is paused
   * or is asking something. Unlike send, nothing is held for later, so a true is a message that was
   * typed. Only one still starting is waited for, no longer than starting takes.
   */
  async say(id: string, text: string): Promise<boolean> {
    const s = this.sessions.get(id)
    if (!s || s.tracker.paused || this.asking(s)) return false
    if (s.tracker.status === 'starting') return this.deliver(id, text, 20_000)
    if (s.tracker.status !== 'idle' && s.tracker.status !== 'working') return false
    this.typeAndSubmit(id, text)
    return true
  }

  /** It asks something, or may be about to: right after an answer the next question can take the text that is typed. */
  private asking(s: Session): boolean {
    return !!detectPrompt(s.screen.view()) || s.tracker.status === 'needs-you' || s.tracker.justAnswered(Date.now())
  }

  private async whenNoQuestion(id: string, timeoutMs = 30 * 60_000): Promise<boolean> {
    const until = Date.now() + timeoutMs
    let paused = -Infinity
    while (Date.now() < until) {
      const s = this.sessions.get(id)
      if (!s) return false
      // (when it goes on it may have an answer to read first, and the next question to draw)
      if (s.tracker.paused) paused = Date.now()
      else if (Date.now() - paused > ANSWERED_MS && !this.asking(s)) return true
      await new Promise((r) => setTimeout(r, 300))
    }
    return false
  }

  /**
   * Type a message and press Enter, then make sure it was taken: right after startup a CLI can swallow
   * the first Enter while it settles, leaving the message in its input box. Retries a couple of times.
   */
  typeAndSubmit(id: string, text: string) {
    const session = this.sessions.get(id)
    void this.paste(id, text, false).then(() => {
      if (session && this.sessions.get(id) === session) this.submitTyped(id, text, 0)
    })
  }

  private submitTyped(id: string, text: string, attempt: number) {
    setTimeout(
      () => {
        if (!this.sessions.has(id)) return
        // on a retry, report focus first: that unsticks an input box that ignored the first Enter
        if (attempt) this.write(id, '\x1b[I')
        void this.enter(id)
        setTimeout(() => {
          if (attempt >= 2 || this.status(id) !== 'idle') return
          const probe = text.slice(0, 40).replace(/\s+/g, ' ')
          const screen = this.tail(id, 1200).replace(/\s+/g, ' ')
          // still at the bottom of the screen and the CLI never started working: Enter again
          if (screen.lastIndexOf(probe) > screen.length - text.length - 400) this.submitTyped(id, text, attempt + 1)
        }, 1500)
      },
      attempt ? 200 : this.sessions.get(id)?.bracketed ? 150 : 350
    )
  }

  /**
   * Type a message once the console can take it (it may still be starting: Claude Code drops input
   * typed while it draws its startup notices), then make sure it was submitted. False if the console
   * ended or never became ready.
   */
  async deliver(id: string, text: string, timeoutMs = 30 * 60_000): Promise<boolean> {
    const until = Date.now() + timeoutMs
    let seen = false
    while (Date.now() < until) {
      if (this.sessions.has(id)) seen = true
      else if (seen) return false
      if (this.readyForInput(id)) {
        this.typeAndSubmit(id, text)
        return true
      }
      await new Promise((r) => setTimeout(r, 200))
    }
    return false
  }

  /**
   * Safe to type a message into this console: idle, and the CLI is past its startup screens.
   * Claude Code says so through its SessionStart hook; other CLIs get a quiet period after launch.
   */
  readyForInput(id: string): boolean {
    const s = this.sessions.get(id)
    if (!s || s.tracker.paused) return false
    if (s.agentId === 'freebuff') return Date.now() - s.startedAt > 6000 && !s.screen.busy && freebuffInputReady(s.screen.view()) && !detectPrompt(s.screen.view())
    if (s.tracker.status !== 'idle') return false
    if (s.agentId === 'antigravity' && (s.screen.busy || !antigravityInputReady(s.screen.view()))) return false
    return s.tracker.settled(Date.now())
  }

  /** Asked to start, and not running yet: it has no status in that gap (see spawn). */
  isStarting(id: string): boolean {
    return this.starting.has(id)
  }

  /** The consoles asked to start and not running yet: `list` does not have them. */
  startingIds(): string[] {
    return [...this.starting.keys()]
  }

  /** Once a start in flight is over: whether the console runs. */
  async started(id: string): Promise<boolean> {
    await this.starting.get(id)?.done.catch(() => {})
    return this.sessions.has(id)
  }

  status(id: string): ConsoleStatus | null {
    return this.sessions.get(id)?.tracker.status ?? null
  }

  /** Asked for by the tile that shows the console: one that could not be ended and was brought back by Undo is an open one again. */
  buffer(id: string) {
    const s = this.sessions.get(id)
    if (s?.ending === false) s.ending = undefined
    return s?.buffer ?? null
  }

  /** Plain text of what the terminal showed, scrollback included: the last N characters. */
  tail(id: string, chars = 12000) {
    return this.sessions.get(id)?.screen.text(chars) ?? ''
  }

  /**
   * Answer the prompt on screen. Re-read from the live screen first, so a stale Inbox card never
   * types into a console whose question was already answered in its terminal. `command`: answer only
   * while the prompt still asks to run exactly this command (a team rule's yes is for nothing else).
   */
  async answer(id: string, answer: PromptAnswer, command?: string): Promise<AnswerResult> {
    const s = this.sessions.get(id)
    if (!s) return { ok: false, reason: 'not-live' }
    await s.screen.flush()
    const drawn = detectPrompt(s.screen.view())
    // answered a moment ago, on the phone perhaps: a second answer would be for the question that comes next
    const prompt = drawn && s.tracker.wasAnswered(drawn, Date.now()) ? null : drawn
    s.tracker.look(drawn, Date.now())
    // (a team rule's yes waits until the question has been seen to go, however long that is and whatever its CLI reports)
    if (prompt && s.tracker.silent(command === undefined ? Date.now() : undefined)) return { ok: false, reason: 'silent' }
    if (command !== undefined && commandOf(prompt) !== command) return { ok: false, reason: prompt ? 'changed' : 'gone' }
    if (answer.seen !== undefined) {
      // given on a card: the screen must still make that card, and the option must be one it offered
      // (a card leaves out options such as "switch to auto mode"; the CLI's menu still has them)
      const card = approvalFor(prompt)
      if (!card) return { ok: false, reason: prompt ? 'changed' : 'gone' }
      if (seenOf(card) !== answer.seen) return { ok: false, reason: 'changed' }
      if ('option' in answer && !card.options.some((o) => 'option' in o.answer && o.answer.option === answer.option)) return { ok: false, reason: 'changed' }
    }
    const keys = answerKeys(prompt, answer, s.screen.appCursorKeys)
    if (!Array.isArray(keys)) return keys
    for (const [i, k] of keys.entries()) {
      if (i) await new Promise((r) => setTimeout(r, KEY_GAP_MS))
      if (!this.sessions.has(id)) return { ok: false, reason: 'not-live' }
      // from the last key on: a selection that moves is no reaction to the Enter behind it
      s.tracker.answered(prompt!, Date.now())
      this.write(id, k)
    }
    // said here and not by the window: another question right behind this one is a change of status then
    this.evaluate(s)
    return { ok: true }
  }

  /** Whether a team rule's yes would be refused there, since no reaction to the last answer has been seen. */
  silent(id: string): boolean {
    const s = this.sessions.get(id)
    s?.tracker.look(detectPrompt(s.screen.view()), Date.now())
    return !!s?.tracker.silent()
  }

  /** The visible screen and the prompt on it, if the CLI is asking something. */
  screen(id: string): { view: ScreenView; prompt: Prompt | null } | null {
    const s = this.sessions.get(id)
    if (!s) return null
    const view = s.screen.view()
    return { view, prompt: detectPrompt(view) }
  }

  list(): PtyInfo[] {
    return [...this.sessions.values()].map((s) => this.info(s))
  }

  /** The folder a live console was started in, or null. */
  cwdOf(id: string): string | null {
    return this.sessions.get(id)?.cwd ?? null
  }

  /** The folders consoles run in, the ones still starting included. */
  folders(): string[] {
    return [...this.sessions.values(), ...this.starting.values()].map((s) => s.cwd)
  }

  infoOf(id: string): PtyInfo | null {
    const s = this.sessions.get(id)
    return s ? this.info(s) : null
  }

  /** An event from Claude Code's hooks (see hooks.ts). */
  hook(id: string, event: string, payload: unknown) {
    const s = this.sessions.get(id)
    if (!s) return
    // Claude Code says which conversation it is in: after /clear or a resume without an id it changes
    const sid = event === 'SessionStart' ? (payload as { session_id?: unknown } | null)?.session_id : undefined
    if (validSessionId(sid) && sid !== s.sessionId) {
      s.sessionId = sid
      this.emit('pty:session', id, sid)
    }
    s.tracker.hookEvent(event, payload, Date.now())
    this.evaluate(s)
  }

  private evaluate(s: Session) {
    const prev = s.tracker.status
    const view = s.screen.view()
    const prompt = detectPrompt(view)
    let next = s.tracker.evaluate(Date.now(), prompt)
    if (s.agentId === 'freebuff' && !s.tracker.paused && !prompt && freebuffInputReady(view)) next = s.tracker.status = 'idle'
    if (next !== prev) this.emit('pty:status', s.id, next)
    this.readActivity(s, next)
    // after a turn (idle, with new output since the last look): find which saved session is this console's
    const d = s.discover
    if (d && next === 'idle' && s.outputAt > d.lastTry && Date.now() - d.lastTry > 2000) this.discoverSession(s)
  }

  /**
   * What the console is doing, read only while it works and only when it printed something since the
   * last read: on this tick, an idle board costs nothing. A permission prompt keeps the step it is
   * asking about ("running `npm test`"), which is what the Inbox card is about too.
   */
  private readActivity(s: Session, status: ConsoleStatus) {
    const busy = status === 'working' || status === 'needs-you'
    const was = s.activity
    if (!busy) s.activity = null
    else if (s.outputAt > s.activityAt) {
      s.activityAt = s.outputAt
      s.activity = activityOf(s.agentId, s.screen.text(6000))
    }
    if (s.activity !== was) this.emit('pty:activity', s.id, s.activity)
  }

  /** When a console last printed anything, or null when it is not running. */
  lastOutput(id: string): number | null {
    return this.sessions.get(id)?.outputAt ?? null
  }

  /** Which of the CLI's saved sessions is this console's (see findCodexSession). */
  private discoverSession(s: Session) {
    const d = s.discover!
    d.lastTry = Date.now()
    if (++d.tries > 100) return (s.discover = undefined)
    const claimed = new Set([...this.sessions.values()].map((x) => x.sessionId).filter((x): x is string => !!x))
    const found = findCodexSession(d.env, { cwd: d.cwd, since: d.since, claimed, screen: s.screen.text(20000) })
    if (!found || this.sessions.get(s.id) !== s) return
    s.sessionId = found
    s.discover = undefined
    this.emit('pty:session', s.id, found)
  }

  private refreshStatuses() {
    for (const s of this.sessions.values()) this.evaluate(s)
  }

  /** Called when a console's process has started. */
  onSpawn(listener: SpawnListener) {
    this.spawnListeners.add(listener)
    return () => this.spawnListeners.delete(listener)
  }

  /** Called when a console's process ends, with its exit code. */
  onExit(listener: ExitListener) {
    this.exitListeners.add(listener)
    return () => this.exitListeners.delete(listener)
  }

  /**
   * End every console (the app is quitting). Like closing a terminal: SIGHUP to each console's process
   * group; then SIGKILL for whatever is still running, since some CLIs ignore SIGHUP (Gemini CLI does)
   * and would outlive the app.
   */
  async dispose(graceMs = 600): Promise<void> {
    this.disposing = true
    clearInterval(this.tick)
    const live = [...this.sessions.values()]
    if (IS_WIN) {
      // the window is going: end every console's tree before it does
      for (const s of live) if (!programEnded(s.proc)) killTreeSync(s.proc.pid)
      return letAllGo()
    }
    for (const s of live) wake(s.tree)
    void letAllGo()
    for (const s of live) this.signal(s, 'SIGHUP')
    const running = () => live.filter((s) => this.sessions.get(s.id) === s)
    const until = Date.now() + graceMs
    while (running().length && Date.now() < until) await new Promise((r) => setTimeout(r, 50))
    // an agent CLI's group even when the CLI has ended: a child it started may ignore the hangup the CLI
    // took (a group's id is not given to another process while the group exists)
    for (const s of live) if (s.agentGroup || this.sessions.get(s.id) === s) killGroup(s.proc.pid)
  }

  get size() {
    return this.sessions.size
  }

  /** How many a quit would take from the user: not what they closed, which only waits for its turn to be ended. */
  get open() {
    return [...this.sessions.values()].filter((s) => !s.ending).length
  }
}
