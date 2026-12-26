import type { FleetMember, FleetReady, FleetState, StartLeadRequest } from './fleet'
import type { GitBranch, GitCommit, GitPr, GitRemote, GitResult, GitStatus } from './git'
import type { Freeze, PauseResult, StopState } from './stop'
import type { AskReason, RuleBinding } from './approvals'
import type { SessionContext, SessionSummary, SoloPreview, PushPreview, Project, Settings, PtySpawnRequest, PtyInfo, CliRunRequest, AgentAvailability, FileStat, JournalEntry, JournalQuery, TreeEntry, WriteResult } from './types'
import type { PromptAnswer, AnswerResult, Prompt } from './prompt'
import type { BoardPreview, SnapshotInfo } from './recovery'

/** Typed contracts for state, process control, recovery, files, git and teams. Legacy channels migrate here incrementally. */
export interface IpcContract {
  'agents:detect': { args: [force?: boolean]; result: AgentAvailability[] }
  'store:settings': { args: []; result: Settings }
  'store:setSettings': { args: [patch: Partial<Settings>]; result: Settings }
  'store:projectId': { args: [path: string]; result: string }
  'store:loadProject': { args: [id: string]; result: Project | null }
  /** how long the save held main, in ms */
  'store:saveProject': { args: [project: Project]; result: number }
  /** null: closed before it had started */
  'pty:spawn': { args: [request: PtySpawnRequest]; result: PtyInfo | null }
  'pty:list': { args: []; result: PtyInfo[] }
  'pty:info': { args: [id: string]; result: PtyInfo | null }
  'pty:buffer': { args: [id: string]; result: string | null }
  'pty:tail': { args: [id: string, chars?: number]; result: string }
  'pty:prompt': { args: [id: string]; result: Prompt | null }
  'pty:answer': { args: [id: string, answer: PromptAnswer]; result: AnswerResult }
  'pty:kill': { args: [id: string]; result: unknown }
  'pty:pause': { args: [id: string]; result: Freeze }
  'pty:resume': { args: [id: string]; result: unknown }
  /** the panic stop of a board (main/stop.ts); known: its consoles as the window has them */
  'stop:pauseAll': { args: [projectId: string, known: string[]]; result: PauseResult }
  'stop:resume': { args: [projectId: string]; result: string[] }
  'stop:state': { args: [projectId: string]; result: StopState }
  'cli:run': { args: [request: CliRunRequest]; result: { code: number; text: string } }
  'cli:cancel': { args: [id: string]; result: void }
  'goal:check': { args: [cwd: string, command: string]; result: { code: number | null; tail: string; error?: string; timedOut?: boolean; withheld?: string[] } }
  'recovery:list': { args: []; result: SnapshotInfo[] }
  'recovery:preview': { args: [id: string]; result: BoardPreview }
  'recovery:import': { args: []; result: BoardPreview | null }
  'recovery:export': { args: []; result: string | null }
  'recovery:apply': { args: [token: string]; result: Project }
  'fs:tree': { args: [dir: string, depth?: number, ext?: string[]]; result: TreeEntry[] }
  'fs:read': { args: [file: string]; result: string }
  'fs:write': { args: [file: string, content: string, opts?: { base?: string | null }]; result: WriteResult }
  'fs:writeBase64': { args: [file: string, base64: string]; result: void }
  'fs:exists': { args: [path: string]; result: boolean }
  /** the first folder it had to make, undefined when they were all there */
  'fs:mkdir': { args: [path: string]; result: string | undefined }
  'fs:stat': { args: [path: string]; result: FileStat | null }
  'git:isRepo': { args: [cwd: string]; result: boolean }
  'git:init': { args: [cwd: string]; result: GitResult }
  'git:status': { args: [cwd: string]; result: GitResult<{ status: GitStatus }> }
  'git:log': { args: [cwd: string, n?: number]; result: GitResult<{ commits: GitCommit[] }> }
  'git:diff': { args: [cwd: string, file: string, opts?: { untracked?: boolean; staged?: boolean }]; result: GitResult<{ diff: string; binary?: boolean; truncated?: boolean }> }
  'git:show': { args: [cwd: string, hash: string]; result: GitResult<{ diff: string }> }
  /** files null commits everything, held to `shown`: the list that was on screen */
  'git:commit': { args: [cwd: string, message: string, files?: { path: string; from?: string }[] | null, shown?: string[], finishing?: boolean]; result: GitResult<{ hash: string; count: number }> }
  'git:push': { args: [cwd: string]; result: GitResult<{ output: string; setUpstream: boolean }> }
  'git:pull': { args: [cwd: string]; result: GitResult<{ output: string }> }
  'git:fetch': { args: [cwd: string]; result: GitResult<{ output: string }> }
  'git:branches': { args: [cwd: string, all?: boolean]; result: GitResult<{ branches: GitBranch[] }> }
  'git:checkout': { args: [cwd: string, branch: string, create?: boolean]; result: GitResult }
  'git:remote': { args: [cwd: string]; result: GitResult<{ remote: GitRemote }> }
  'git:prList': { args: [cwd: string]; result: GitResult<{ prs: GitPr[] }> }
  'fleet:verifyReady': { args: [projectId: string, head: string]; result: NonNullable<FleetReady['evidence']> }
  'fleet:state': { args: [projectId: string, projectPath?: string]; result: FleetState }
  'fleet:startLead': { args: [request: StartLeadRequest]; result: FleetMember }
  'fleet:isolation': { args: [folder: string]; result: 'worktrees' | 'no-commits' | 'no-repo' }
  'fleet:ack': { args: [reqId: string, answer: { name?: string }]; result: void }
  'fleet:userMessage': { args: [toId: string, text: string]; result: boolean }
  'fleet:fromGitHub': { args: [toId: string, text: string]; result: boolean }
  'fleet:answer': { args: [askId: string, answer: string]; result: boolean }
  'fleet:checkOff': { args: [projectId: string, off: boolean]; result: boolean }
  'fleet:runCheck': { args: [projectId: string]; result: boolean }
  /** the Ready card's diff: all of it, or one file's */
  'fleet:diff': { args: [projectId: string, file?: string, commit?: string]; result: string }
  'fleet:mergeReady': { args: [projectId: string, head?: string]; result: { ok: boolean; into?: string; error?: string; commit?: string } }
  'fleet:revertMerge': { args: [projectId: string, commit: string]; result: { ok: boolean; error?: string } }
  /** what the question before fleet:openPr says; `into` is the branch the pull request is for */
  'fleet:beforePr': { args: [projectId: string]; result: PushPreview & { into: string } }
  /** `head` and `into` as the user was shown them */
  'fleet:openPr': { args: [projectId: string, head: string | undefined, into: string]; result: { ok: boolean; url?: string; error?: string } }
  'fleet:done': { args: [projectId: string]; result: boolean }
  'fleet:discard': { args: [projectId: string, leadId?: string]; result: boolean }
  'pty:ruleFingerprint': { args: [id: string]; result: string | null }
  'pty:answerByRule': { args: [id: string, answer: PromptAnswer, command: string, who: string, fingerprint: string]; result: AnswerResult }
  /** the board's team rules, told to main whenever they change, so a card can say why it asks */
  'pty:teamRules': { args: [rules: RuleBinding[]]; result: void }
  'pty:say': { args: [id: string, text: string]; result: boolean }
  'pty:askReason': { args: [id: string, command: string]; result: AskReason | null }
  'journal:read': { args: [query?: JournalQuery]; result: JournalEntry[] }
  /** the Night log's folder, in the file manager; '' or why not */
  'journal:open': { args: []; result: string }
  'solo:create': { args: [projectPath: string, projectId: string, name: string]; result: { cwd: string; branch: string } }
  'solo:sweep': { args: [projectPath: string, projectId: string, inUse: string[]]; result: number }
  'solo:preview': { args: [projectPath: string, projectId: string, cwd: string]; result: SoloPreview }
  /** `branch`, `head` and `into` as the preview had them */
  'solo:merge': { args: [projectPath: string, projectId: string, cwd: string, branch: string, head: string, into: string, onto: string]; result: { into: string } }
  'solo:pr': { args: [projectPath: string, projectId: string, cwd: string, branch: string, head: string, into: string, onto: string, title: string, body: string]; result: { url: string } }
  'solo:remove': { args: [projectPath: string, projectId: string, cwd: string]; result: { removed: boolean; left: string } }
  'usage:sessions': { args: [sessionIds: string[]]; result: Record<string, number> }
  'sessions:list': { args: []; result: SessionSummary[] }
  'sessions:search': { args: [query: string]; result: SessionSummary[] }
  'sessions:context': { args: [id: string, profileId?: string]; result: SessionContext | null }
  'pdf:fromHtml': { args: [html: string, outPath: string]; result: string }
}

/**
 * Channels from before the typed contract, still reached through invoke<T>(). Frozen: a new channel
 * goes into IpcContract (test/unit/ipc-contract.test.ts holds both to it), and one that moves there
 * comes off this list.
 */
export const UNTYPED_CHANNELS: readonly string[] = [
  'app:crashRecovered',
  'app:idleSeconds',
  'app:paths',
  'app:quit',
  'ci:failedLog',
  'ci:prFeedback',
  'ci:status',
  'dialog:openFile',
  'dialog:openFolder',
  'dialog:saveFile',
  'journal:append',
  'knowledge:read',
  'profiles:create',
  'profiles:default',
  'profiles:delete',
  'profiles:list',
  'profiles:open',
  'profiles:rename',
  'profiles:saveCurrent',
  'pty:deliver',
  'remote:disable',
  'remote:enable',
  'remote:reset',
  'remote:status',
  'shell:openExternal',
  'shell:openPath',
  'shell:showItem',
  'skills:create',
  'skills:delete',
  'skills:list',
  'skills:open',
  'skills:read',
  'skills:save',
  'starter:goals',
  'store:forgetProject',
  'store:getGlobal',
  'store:projects',
  'store:recoveries',
  'store:setGlobal',
  'sweep:last',
  'sweep:repos',
  'sweep:run',
  'update:check',
  'usage:limits',
  'usage:spentIn',
  'usage:tokens',
  'webview:devtools',
  'win:close',
  'win:maximize',
  'win:minimize'
]
