import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { GitMerge, GitPullRequest } from 'lucide-react'
import type { SoloPreview } from '@shared/types'
import { LINKED_DIRS } from '@shared/fleet'
import { norm, patchFiles, shownName, turnedUp } from '@shared/mergeReview'
import { errorText, invoke, request } from '../lib/api'
import { allConsoles, useApp } from '../state/store'
import { killConsoles } from '../engine/consoles'
import { goesAlong, plural } from '../orchestration/fleet'
import { WorthALook } from '../fleet/WorthALook'
import { DiffLines, ReviewBar } from '../workbench/DiffView'
import { git, refreshGit, useGitStatus } from '../workbench/gitStore'
import { sameFolder } from '../workbench/paths'
import { shows, useOnScreen } from '../lib/onScreen'
import { AnswerButton } from '../ui/AnswerButton'
import { Modal, Switch } from '../ui/Modal'

/** After the panel's own commit: why `now` is not what was on screen with just that commit on top of it, or ''. */
export const movedOn = (seen: SoloPreview, now: SoloPreview, name: string) =>
  now.into !== seen.into
    ? `Your files were committed, but your checkout is now on ${now.into || 'no branch'}, not ${seen.into}. Look again, then retry.`
    : now.branch !== seen.branch
      ? `Your files were committed, but the worktree is now on ${now.branch}, not ${seen.branch}. Look again, then retry.`
      : now.parents.join() !== seen.head
        ? `Your files were committed, but ${name} committed something else meanwhile. Look at the changes again, then retry.`
        : now.onto !== seen.onto
          ? 'Your files were committed, but your checkout has moved to another commit meanwhile. Look at the changes again, then retry.'
          : ''

/** After the panel's own commit: what it brought that was not on screen, and how to go on, or ''. Where that button is off, the panel says why. */
export const waits = (seen: SoloPreview, now: SoloPreview, how: 'merge' | 'pr') => {
  const news = turnedUp(seen, now)
  const next = how === 'merge' ? ' Click Merge to go on.' : now.unread ? '' : ' Click Open draft PR to go on.'
  const names = `${news.slice(0, 6).map(shownName).join(', ')}${news.length > 6 ? ` and ${news.length - 6} more` : ''}`
  return news.length ? `Your files are committed, but nothing is ${how === 'merge' ? 'merged' : 'pushed'} yet. New under “Worth a look”: ${names}.${next}` : ''
}

/** Why there can be no pull request, if so. A merge goes on all the same, but only where there is a branch to merge into. */
export const noPull = (p: SoloPreview) => (p.unread && p.into ? `You can merge this, but not open a pull request. ${p.unread}` : p.unread ?? '')

/** Why nothing can go into the user's checkout as it is, in place of its branch, or ''. */
export const noInto = (p: SoloPreview) => (!p.into ? 'no branch: your checkout has a detached HEAD' : p.onto ? '' : `${p.into}, which has no commit yet`)

/** Which of the files in this diff that is, counted from 0. -1 for one it does not show: a long diff is cut. */
export const headerOf = (diff: string, file: string) => patchFiles(diff).findIndex((f) => [f.path, f.from ?? f.path].some((p) => norm(p) === file))

/** The line is at the top, and the user may be far down in the diff. */
const intoView = (e: HTMLElement | null) => e?.scrollIntoView()

/** Finish a console's own worktree: look at what it did, then merge it into your branch or open a pull request. */
export default function FinishPanel({ id }: { id?: string }) {
  const project = useApp((s) => s.project)
  const working = useApp((s) => !!id && s.statuses[id] === 'working')
  const node = allConsoles().find((c) => c.id === id)
  const cwd = node?.data.soloBranch ? node.data.cwd : ''
  const status = useGitStatus(cwd)
  /** the checkout it is merged into: a commit there, or another branch, makes what is shown another one */
  const { status: mine } = useGitStatus(project?.path)
  // the link to the project's own node_modules is not work
  const files = (status.status?.files ?? []).filter((f) => !(LINKED_DIRS as readonly string[]).includes(f.path.replace(/\/$/, '')))
  const [seen, setSeen] = useState<SoloPreview | null>(null)
  /** what the two buttons do: with which commit, from where to where and onto which one there, and whether they commit first. A click for what was there before does not count */
  const takes = seen ? [seen.head, seen.branch, seen.into, seen.onto, files.length > 0].join('\n') : ''
  useLayoutEffect(() => shows('finish', takes), [takes])
  const since = useOnScreen((s) => s.finish)
  /** committed, and nobody has looked since */
  const [stale, setStale] = useState(false)
  const [again, setAgain] = useState(0)
  const [error, setError] = useState('')
  const [title, setTitle] = useState('')
  const [tidy, setTidy] = useState(true)
  const [busy, setBusy] = useState(false)
  const changes = useRef<HTMLDivElement>(null)
  /** what was on screen at the click that committed, until what the commit brought is said */
  const before = useRef<SoloPreview | null>(null)
  const looks = useRef({ last: 0, shown: 0 })
  /** what is said because a look failed: the next one that works takes it away */
  const failed = useRef('')
  const open = useRef(true)
  useEffect(() => {
    open.current = true
    return () => void (open.current = false)
  }, [])
  const at = project && cwd ? ([project.path, project.id, cwd] as const) : null

  const look = useCallback(async () => (at ? request('solo:preview', ...at) : null), [project?.path, project?.id, cwd]) // eslint-disable-line react-hooks/exhaustive-deps
  /** Look, and show it, unless one that was started later is on screen already. */
  const read = useCallback(async () => {
    const n = ++looks.current.last
    const p = await look()
    if (n > looks.current.shown) {
      looks.current.shown = n
      setSeen(p)
      setStale(false)
      const mine = failed.current
      failed.current = ''
      setError((was) => (was === mine ? '' : was))
    }
    return p
  }, [look])
  useEffect(() => {
    let alive = true
    let timer = 0
    const go = () =>
      void read().catch((e) => {
        if (!alive) return
        const mine = errorText(e)
        // a click may have said more than this
        failed.current ||= mine
        setError((was) => was || mine)
        timer = window.setTimeout(go, 4000)
      })
    go()
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [read, status.version, mine?.branch, mine?.oid, again])

  if (!at || !node) return <Modal title="Finish worktree"><div className="empty">Open this from a console that has its own worktree.</div></Modal>

  const name = node.data.name
  const subject = title.trim() || seen?.commits.at(-1) || `Work from ${name}`

  /** Commit what is listed, then hand on exactly the commit on screen plus that one. */
  const settle = async (): Promise<SoloPreview> => {
    if (!seen) throw new Error('Still reading the branch.')
    if (!files.length) return seen
    const c = await git('commit', cwd, subject, files.map((f) => ({ path: f.path, from: f.from })), undefined, true)
    void refreshGit(cwd)
    if (!c.ok) throw new Error(c.error)
    before.current ??= seen
    setStale(true)
    // one that was started before the commit does not have it
    looks.current.shown = looks.current.last
    const now = await read().catch((e) => {
      failed.current = `Your files are committed, but nothing is merged or pushed yet, because the branch could not be read again: ${errorText(e)}`
      throw new Error(failed.current)
    })
    if (!now) throw new Error('The project was closed.')
    const why = movedOn(seen, now, name)
    if (why) {
      before.current = null
      throw new Error(why)
    }
    return now
  }

  const finish = async (how: 'merge' | 'pr') => {
    if (busy) return
    const app = useApp.getState()
    setBusy(true)
    setError('')
    failed.current = ''
    try {
      const p = await settle()
      // no question: what the commit brought is on screen from here on, so it is said once
      const was = before.current ?? seen
      before.current = null
      const wait = was && waits(was, p, how)
      if (wait) throw new Error(wait)
      if (how === 'pr' && p.unread) throw new Error(p.unread)
      if (how === 'pr') {
        const { url } = await request('solo:pr', ...at, p.branch, p.head, p.into, p.onto, subject, p.commits.map((c) => `- ${c}`).join('\n'))
        app.toast('The branch is pushed and has its pull request. The worktree stays, for review changes.', 'ok', { label: 'Open', run: () => void invoke('shell:openExternal', url) })
        if (open.current) app.closePanel()
        return
      }
      const { into } = await request('solo:merge', ...at, p.branch, p.head, p.into, p.onto)
      void refreshGit(at[0])
      // only itself: closed meanwhile, another panel can be open by now, with text in it
      if (open.current) app.closePanel()
      // merged: from here on nothing may read as "not merged"
      const shared = allConsoles().some((c) => c.id !== node.id && sameFolder(c.data.cwd, cwd))
      let left = ''
      if (tidy && shared) left = ' Another console uses the worktree, so it stays.'
      else if (tidy) {
        await killConsoles([node.id], { confirm: false })
        // it says itself what is left, and why
        const r = await request('solo:remove', ...at).catch((e) => ({ left: `The worktree could not be removed: ${errorText(e)}` }))
        if (r.left) left = ` ${r.left}`
      }
      app.toast(`Merged ${p.branch} into ${into}.${left}`, 'ok')
    } catch (e) {
      if (open.current) setError(errorText(e))
      else app.toast(`Finish ${name}’s worktree: ${errorText(e)}`, 'warn')
      // the next click must not commit the same files again. Twice: one that was running may have looked before the commit
      await refreshGit(cwd)
      await refreshGit(cwd)
      // git may have nothing new to say by now, though what is on screen is not what there is
      setAgain((n) => n + 1)
    } finally {
      setBusy(false)
    }
  }

  const nothing = !!seen && !!status.status && !seen.commits.length && !files.length
  // not before the status is in: until then uncommitted files are not known, and would be left behind
  const blocked = busy || !seen || stale || !status.status || nothing || !!noInto(seen)
  return (
    <Modal
      title={`Finish ${name}’s worktree`}
      sub={seen ? `${seen.branch} into ${noInto(seen) || seen.into}` : 'Reading the branch…'}
      icon={<GitMerge size={17} />}
      width="min(1000px, 94vw)"
      height="84vh"
      bodyStyle={{ flex: 1 }}
      footer={
        <>
          <label className="row small" style={{ gap: 8 }}>
            <Switch title="After merging, close the console and delete the worktree" on={tidy} onChange={setTidy} /> After merging, close the console and delete the worktree
          </label>
          <span className="spacer" />
          <AnswerButton className="btn" since={since} disabled={blocked || !!seen?.unread} onClick={() => finish('pr')}>
            <GitPullRequest size={13} /> {files.length ? 'Commit and open draft PR' : 'Open draft PR'}
          </AnswerButton>
          <AnswerButton className="btn primary" since={since} disabled={blocked} onClick={() => finish('merge')}>
            <GitMerge size={13} /> {files.length ? 'Commit and merge' : 'Merge'}
          </AnswerButton>
        </>
      }
    >
      {error && <div ref={intoView} className="hint-box" role="alert">{error}</div>}
      {working && <div className="hint-box">{name} is still working. Only what is shown here is taken.</div>}
      {!nothing && seen?.unread && <div className="hint-box">{noPull(seen)}</div>}
      {nothing && <div className="empty">Nothing to finish: no commits and no changes of its own yet.</div>}
      {!nothing && seen && (
        <div className="settings-row">
          <div className="grow">
            <div>{files.length ? 'Commit message' : 'Pull request title'}</div>
            <div className="muted small">
              {plural(seen.commits.length, 'commit')}
              {files.length > 0 && `, and ${plural(files.length, 'file')} to commit first: ${files.slice(0, 6).map((f) => shownName(f.path)).join(', ')}${files.length > 6 ? ` and ${files.length - 6} more` : ''}`}
            </div>
            {seen.to.length > 0 && <div className="muted small">{`Open draft PR pushes ${seen.branch} to ${seen.to.join(' and ')}.${goesAlong(seen.own)}`}</div>}
          </div>
          {files.length > 0 && (
            <button className="btn sm" onClick={() => (useApp.getState().closePanel(), useApp.getState().openDrawer('git', { path: cwd }))}>
              Look at them
            </button>
          )}
          <input className="input" style={{ width: 340 }} aria-label={files.length ? 'Commit message' : 'Pull request title'} placeholder={subject} value={title} onChange={(e) => setTitle(e.target.value)} />
        </div>
      )}
      {!nothing && seen && (
        <WorthALook
          risks={seen.risks}
          unread={[...(files.length ? ['Files that are not committed yet are looked through right after the commit. If something turns up, the merge or pull request waits for you.'] : []), ...seen.risksUnread]}
          // to where the file starts below, or to the last line, which says that there is more. What is only in the history is not there
          open={(r) => (r.commit ? null : () => (changes.current?.querySelectorAll('.gdl.file')[headerOf(seen.diff, r.file)] ?? changes.current?.querySelector('.gdiff-pre')?.lastElementChild)?.scrollIntoView())}
        />
      )}
      <ReviewBar review={`solo:${cwd}`} cwd={cwd} />
      <div ref={changes}>{seen?.diff && <DiffLines text={seen.diff} review={`solo:${cwd}`} />}</div>
    </Modal>
  )
}
