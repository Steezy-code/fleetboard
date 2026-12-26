import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { HEAVY_DIRS, LINKED_DIRS } from '@shared/fleet'
import { numstat } from '@shared/live'
import { RISKS_PARTIAL } from '@shared/mergeReview'
import type { MainContext } from './context'
import type { SoloPreview } from '@shared/types'
import { beforePush, comesIn, containedIn, createWorktree, foretold, ignoredInTheWay, inConflict, intoBranch, linkInTheWay, notMerged, openDraft, readyRisks, shownDiff, slugify, submoduleInTheWay, treesDir, uncommitted, unfinishedOperation, unlinkHeavyDirs, wouldOverwrite, wouldTouch } from './fleet'
import { append as journal } from './journal'
import { readRegularText } from './paths'
import { toRendererPath } from './platform'
import { allowedPath, outsideMessage, realPath, within } from './roots'
import { endUpload, git as runGit, strayFolder, uploadLfs } from './run'

// A worktree of its own for one console, without a team. Closing the console never removes it: a
// closed tile has an Undo, and the work in it may be all there is. What is left over is cleared when
// the project is next opened, and only when nothing at all would go with it (removable).

const PREFIX = 'solo-'
const git = async (cwd: string, args: string[]) => {
  const r = await runGit(cwd, args, { timeout: 120_000, maxBuffer: 32 * 1024 * 1024 })
  return { ok: r.code === 0, stdout: r.stdout, err: (r.stderr.trim() || r.stdout.trim()).slice(0, 600) }
}

export async function createSolo(projectPath: string, projectId: string, name: string): Promise<{ cwd: string; branch: string }> {
  // the project may be a folder inside its repository: the console works in the same folder of the copy
  const at = await git(projectPath, ['rev-parse', '--show-prefix'])
  if (!at.ok) throw new Error('A worktree needs a git repository.')
  if (!(await git(projectPath, ['rev-parse', '--verify', 'HEAD'])).ok) throw new Error('A worktree needs a repository with at least one commit.')
  const tag = `${slugify(name)}-${crypto.randomBytes(3).toString('hex')}`
  const dir = await createWorktree(projectPath, projectPath, projectId, PREFIX + tag, `solo/${tag}`)
  return { cwd: toRendererPath(path.join(dir, at.stdout.trim())), branch: `solo/${tag}` }
}

/** Nothing changed, nothing new, nothing ignored but dependency folders, and every commit already in the checkout. */
export async function removable(projectPath: string, dir: string): Promise<boolean> {
  const st = await git(dir, ['status', '--porcelain', '--ignored', '--untracked-files=normal', '-z'])
  if (!st.ok) return false
  for (const e of st.stdout.split('\0').filter(Boolean)) {
    const file = e.slice(3).replace(/\/$/, '')
    const link = (LINKED_DIRS as readonly string[]).includes(file) && fs.lstatSync(path.join(dir, file), { throwIfNoEntry: false })?.isSymbolicLink()
    if (!link && !(e.startsWith('!!') && (HEAVY_DIRS as readonly string[]).includes(file))) return false
  }
  // files git was told not to look at (skip-worktree is S, assume-unchanged a small letter): an edit to one is not in the
  // status. A sparse checkout marks every file it leaves out, and those are not on disk
  const files = await git(dir, ['ls-files', '-v', '-z'])
  const unseen = files.stdout.split('\0').filter((e) => /^[a-zS] /.test(e))
  if (!files.ok || unseen.some((e) => fs.lstatSync(path.join(dir, e.slice(2)), { throwIfNoEntry: false }))) return false
  const head = await git(dir, ['rev-parse', 'HEAD'])
  return head.ok && containedIn(projectPath, head.stdout.trim(), 'HEAD')
}

/**
 * Whether git has no worktree in this folder any more: the folder its `.git` file names, or the HEAD in that, is gone.
 * Told by the files, not by asking git: its words for this differ by version, and a git that is missing, slow or refuses
 * the folder has forgotten nothing. Nor has it where `.git` is anything else or cannot be read: git then says why.
 */
export function forgottenByGit(dir: string): boolean {
  try {
    const admin = /^gitdir: (.+?)[\r\n]*$/.exec(readRegularText(path.join(dir, '.git'), 1 << 20))?.[1]
    // under worktree.useRelativePaths it is relative to where the worktree really is: ~/.fleetboard may be a link
    return !!admin && !fs.lstatSync(path.resolve(realPath(dir), admin, 'HEAD'), { throwIfNoEntry: false })
  } catch (e: any) {
    return e.code === 'ENOENT'
  }
}

/**
 * The folder of a worktree createSolo made, or null when there is none of that name, or only what is left
 * of a removed one. A link there is none: what it leads to could be a worktree the user made, which git
 * would remove as readily.
 */
function madeHere(projectId: string, name: string): string | null {
  const root = path.join(treesDir, projectId)
  const dir = path.join(root, name)
  const real = (p: string) => !!fs.lstatSync(p, { throwIfNoEntry: false })?.isDirectory()
  return name.startsWith(PREFIX) && real(root) && real(dir) && !forgottenByGit(dir) ? dir : null
}

/** One of these folders is the worktree or in it: where they really are, since ~/.fleetboard may be a link. */
const usedBy = (folders: string[], dir: string) => folders.some((f) => within(realPath(path.resolve(f)), realPath(dir)))

/** Remove this project's leftover solo worktrees that no console uses and that hold no work. Returns how many went. */
export async function sweepSolo(projectPath: string, projectId: string, inUse: () => string[]): Promise<number> {
  const root = path.join(treesDir, projectId)
  let gone = 0
  for (const name of fs.existsSync(root) ? fs.readdirSync(root) : []) {
    const dir = madeHere(projectId, name)
    if (dir && !usedBy(inUse(), dir) && (await removeOne(projectPath, dir, inUse)).removed) gone++
  }
  return gone
}

/** Take one worktree away with its branch, if nothing at all goes with it. `left` tells the user what is still there. */
async function removeOne(projectPath: string, dir: string, inUse: () => string[]): Promise<{ removed: boolean; left: string }> {
  const kept = (left: string) => ({ removed: false, left })
  // a team's worktree is in the same folder, under a name made from its goal, which can start the same
  const branch = (await git(dir, ['branch', '--show-current'])).stdout.trim()
  if (!branch.startsWith('solo/')) return kept(`The worktree is on ${branch || 'no branch'} now, not the one made for it, so it stays in ${dir}.`)
  if (!(await removable(projectPath, dir))) return kept(`The worktree has something else in it, so it stays in ${dir}.`)
  // asked last, for one started since: on Windows git empties a folder in use before it fails on it
  if (usedBy(inUse(), dir)) return kept(`A console is running in the worktree, so it stays in ${dir}.`)
  await endUpload(dir)
  // the link to the user's own node_modules goes first, so removing the folder cannot reach through it
  if (!unlinkHeavyDirs(dir)) return kept(`Its link to node_modules could not be removed, so the worktree stays in ${dir}.`)
  // never --force: git refuses, and the folder stays, if something changed since the check
  const r = await git(projectPath, ['worktree', 'remove', dir])
  // stopped by a program in one of its folders, git has forgotten the worktree all the same, and what it did not get to is
  // left, at times its .git too
  if (!r.ok && !forgottenByGit(dir)) return kept(`Git could not remove the worktree, so it stays in ${dir}: ${r.err}`)
  // -d, not -D: a branch with a commit made since the check stays
  const merged = (await git(projectPath, ['branch', '-d', branch])).ok
  // it is no worktree any more, but some program is in the folder. Only ever an empty one goes here
  let stuck = ''
  try {
    if (!r.ok && fs.existsSync(dir)) fs.rmdirSync(dir)
  } catch {
    stuck = `, but its folder ${dir} could not be deleted. Another program may be using it`
  }
  if (merged && !stuck) return { removed: true, left: '' }
  return { removed: true, left: `The worktree is removed${stuck}. ${merged ? 'Everything that was in it is merged.' : `Its branch ${branch} is kept: git did not delete it, so it may have work that is not merged.`}` }
}

// ---------------------------------------------------------------- finishing one: merge it here, or open a pull request

/** The worktree a console's folder is in, and the branch it is on. Only ever one of this project's solo worktrees. With `shown`, only if it is still on that branch. */
async function soloOf(projectId: string, cwd: string, shown?: string): Promise<{ dir: string; branch: string }> {
  const dir = madeHere(projectId, path.relative(path.join(treesDir, projectId), cwd).split(path.sep)[0] ?? '')
  const on = dir ? await git(dir, ['branch', '--show-current']) : null
  const branch = on?.stdout.trim() ?? ''
  if (on && !on.ok) throw new Error(`Git could not read the worktree: ${on.err}`)
  // on a team's branch it is a team's worktree (removeOne); on any other, one whose agent changed branches
  if (!dir || branch.startsWith('fleet/')) throw new Error('That console has no worktree of its own.')
  if (!branch) throw new Error('The worktree is not on a branch (detached HEAD). Put its work on a branch first.')
  if (shown !== undefined && branch !== shown) throw new Error(`The worktree is on ${branch} now, not ${shown}. Look again, then retry.`)
  return { dir, branch }
}

/** The commit the user looked at, if the branch still has it: what they saw is what is merged or pushed, not a commit made since. */
async function seen(dir: string, branch: string, head: string) {
  if (!/^[0-9a-f]{40,64}$/.test(head) || !(await containedIn(dir, head, `refs/heads/${branch}`))) throw new Error('The branch changed since you looked at it. Look again, then retry.')
}

export async function previewSolo(projectPath: string, projectId: string, cwd: string): Promise<SoloPreview> {
  const { dir, branch } = await soloOf(projectId, cwd)
  const [head = '', ...parents] = (await git(dir, ['log', '-1', '--format=%H %P', `refs/heads/${branch}`])).stdout.trim().split(' ')
  const at = await git(projectPath, ['rev-parse', 'HEAD'])
  const mine = at.stdout.trim()
  const brings = comesIn(projectPath, mine, head)
  /** what is worth a look in the diff below. Where the two have no commit in common, there is nothing to merge */
  const look = async () => {
    const range = await brings
    if (!(await git(projectPath, ['merge-base', mine, head])).ok) return { risks: [], risksUnread: [RISKS_PARTIAL] }
    const lines = await git(projectPath, ['-c', 'core.quotepath=off', 'diff', '--numstat', '--ignore-submodules=none', range])
    const [from, to] = range.split('..') as [string, string]
    return readyRisks(projectPath, from, head, numstat(lines.stdout), to)
  }
  const [into, log, diff, found, push] = await Promise.all([
    git(projectPath, ['symbolic-ref', '-q', '--short', 'HEAD']),
    git(projectPath, ['log', '--format=%s', `${mine}..${head}`]),
    brings.then((range) => shownDiff(projectPath, range)),
    look(),
    // asked in the worktree, where it would be pushed from: a worktree can have settings of its own
    beforePush(dir, mine, head).catch((e: Error) => ({ to: [], own: 0, unread: e.message }))
  ])
  return { branch, head, parents, into: into.stdout.trim(), onto: at.ok ? mine : '', commits: log.stdout.split('\n').filter(Boolean), diff, ...found, ...push }
}

/** Merge the worktree's branch into whatever branch the user's checkout is on. The same refusals as a team's merge (fleet.ts mergeReady). `board`: the project's folder as the board names it. */
export async function mergeSolo(projectPath: string, projectId: string, cwd: string, on: string, head: string, shown: string, onto: string, board = projectPath): Promise<{ into: string }> {
  const { dir, branch } = await soloOf(projectId, cwd, on)
  await seen(dir, branch, head)
  const stray = await strayFolder(projectPath)
  if (stray) throw new Error(`Not merged: ${stray}`)
  const into = await intoBranch(projectPath, shown, onto)
  const busy = await unfinishedOperation(projectPath)
  if (busy) throw new Error(`Your checkout is in the middle of ${busy}. Finish or abort it, then merge again.`)
  const d = await wouldTouch(projectPath, head)
  if (!d.ok) throw new Error(`The changes could not be checked before merging: ${d.error}`)
  const link = await linkInTheWay(projectPath, d.files, d.tree || head)
  if (link) throw new Error(`Not merged: ${link}`)
  const sub = await submoduleInTheWay(projectPath, d.files, d.tree || head)
  if (sub) throw new Error(`Not merged: ${sub}`)
  const local = await ignoredInTheWay(projectPath, d.files, d.tree || head)
  if (local.length) throw new Error(`Not merged: ${wouldOverwrite(local)} merge again.`)
  const ends = await foretold(projectPath, head, d)
  if (ends.error) throw new Error(`The changes could not be checked before merging: ${ends.error.slice(0, 300)}`)
  if (ends.conflicts) throw new Error(`Not merged: ${inConflict(ends.conflicts)} Have the agent merge ${into} into its branch and settle that there, then look again.`)
  const here = ends.here ?? (await uncommitted(projectPath, { ...d, tree: ends.tree }))
  if (here) throw new Error(`Not merged, and your checkout is as it was: ${here}`)
  // again: the merge drivers can have taken their time, and all of this was looked at for that commit
  await intoBranch(projectPath, shown, onto)
  const r = await git(projectPath, ['merge', '--no-ff', '-m', `Merge ${branch}`, head])
  if (!r.ok) throw new Error(await notMerged(projectPath, r.err, ends.tree))
  await logMerge(projectPath, branch, into, head, onto, board)
  return { into }
}

/** The merge's line in the Night log, of the same kind as a team's (fleet.ts mergeReady). None when the work was in already: that makes no commit. */
async function logMerge(projectPath: string, branch: string, into: string, head: string, before: string, board: string) {
  const commit = (await git(projectPath, ['rev-parse', 'HEAD'])).stdout.trim()
  if (!commit || commit === before) return
  const title = (await git(projectPath, ['log', '-1', '--format=%s', head])).stdout.trim().slice(0, 200)
  const d = await git(projectPath, ['diff', '--numstat', '--ignore-submodules=none', before, commit])
  const files = d.ok ? numstat(d.stdout) : null
  journal({
    kind: 'fleet.merge',
    text: `the branch ${branch} was merged into ${into}`,
    // what reads the log compares this with the board's own path, which can have other slashes than ours
    project: board,
    detail: { branch, into, commit, title, files: files?.length, added: files?.reduce((n, f) => n + f.add, 0), removed: files?.reduce((n, f) => n + f.del, 0) }
  })
}

/** Push the branch and open a draft pull request into the branch the user's checkout is on; one it already has gets the new commits. */
export async function prSolo(projectPath: string, projectId: string, cwd: string, on: string, head: string, shown: string, onto: string, title: string, body: string, say: (message: string) => void): Promise<{ url: string }> {
  const { dir, branch } = await soloOf(projectId, cwd, on)
  await seen(dir, branch, head)
  const into = await intoBranch(projectPath, shown, onto)
  const held = await uploadLfs(dir, head, say)
  if (held) throw new Error(held)
  const r = await openDraft(dir, head, branch, into, title, body)
  if ('error' in r) throw new Error(r.error)
  return r
}

export function register({ ipc, ptys, emit }: MainContext) {
  /** The folder as it was checked. A relative one is refused: a project and a worktree are never named that way. */
  const folder = (p: string, what: string): string => {
    const abs = path.isAbsolute(p) ? allowedPath(p, what) : null
    if (!abs) throw new Error(outsideMessage(p))
    return abs
  }
  ipc.handle('solo:create', (_e, projectPath: string, projectId: string, name: string) => createSolo(folder(projectPath, 'solo:create'), projectId, name))
  ipc.handle('solo:sweep', (_e, projectPath: string, projectId: string, inUse: string[]) => sweepSolo(folder(projectPath, 'solo:sweep'), projectId, () => [...inUse, ...ptys.folders()]))
  ipc.handle('solo:preview', (_e, projectPath: string, projectId: string, cwd: string) => previewSolo(folder(projectPath, 'solo:preview'), projectId, folder(cwd, 'solo:preview')))
  ipc.handle('solo:merge', (_e, projectPath: string, projectId: string, cwd: string, branch: string, head: string, into: string, onto: string) => mergeSolo(folder(projectPath, 'solo:merge'), projectId, folder(cwd, 'solo:merge'), branch, head, into, onto, projectPath))
  ipc.handle('solo:pr', (_e, projectPath: string, projectId: string, cwd: string, branch: string, head: string, into: string, onto: string, title: string, body: string) => prSolo(folder(projectPath, 'solo:pr'), projectId, folder(cwd, 'solo:pr'), branch, head, into, onto, title, body, (message) => emit('fleet:trouble', { projectId, message, tone: 'info' })))
  ipc.handle('solo:remove', async (_e, projectPath: string, projectId: string, cwd: string) => {
    const project = folder(projectPath, 'solo:remove')
    const { dir } = await soloOf(projectId, folder(cwd, 'solo:remove'))
    const inUse = () => ptys.folders()
    // its own console was closed just before this, and takes a moment to end (pty.ts kill)
    for (let i = 0; i < 40 && usedBy(inUse(), dir); i++) await new Promise((r) => setTimeout(r, 100))
    return removeOne(project, dir, inUse)
  })
}
