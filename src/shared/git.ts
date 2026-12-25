// What the git:* channels answer with: shared by the handlers (main/git.ts) and the Git card.

export type GitResult<T = {}> = ({ ok: true } & T) | { ok: false; error: string }

export interface GitFile {
  path: string
  /** previous path for renames / copies */
  from?: string
  /** display code: M A D R C U ? */
  code: string
  /** raw XY from porcelain v2 (index, worktree) */
  x: string
  y: string
  staged: boolean
  unstaged: boolean
  untracked: boolean
}

export interface GitStatus {
  branch: string
  detached: boolean
  oid: string | null
  upstream: string | null
  ahead: number
  behind: number
  files: GitFile[]
  /** repo top level */
  root: string
}

export interface GitCommit {
  hash: string
  short: string
  subject: string
  author: string
  date: string
  time: number
  pushed: boolean
}

export interface GitBranch {
  name: string
  current: boolean
  upstream: string | null
  date: string
  remote: boolean
}

export interface GitRemote {
  url: string | null
  owner: string | null
  repo: string | null
  /** owner/repo when it can be parsed, else the folder name */
  slug: string
  /** https page for the repo (GitHub, GitLab, ...) */
  web: string | null
}

export interface GitPr {
  number: number
  title: string
  headRefName: string
  url: string
  isDraft: boolean
  author: { login: string }
  updatedAt: string
}
