import { useEffect, useState } from 'react'
import { shownName } from '@shared/mergeReview'
import { Modal } from '../ui/Modal'
import { errorText, request } from '../lib/api'
import { useApp } from '../state/store'
import { useFleet } from '../engine/fleet'
import { DiffLines, ReviewBar } from '../workbench/DiffView'
import { AsciiReveal, AsciiSkeleton } from 'ascii-reveal'

// The Inbox itself lives on the command bar now (InboxTray.tsx, inboxModel.ts).

/** Diff of the team's branch, or of one file on it, for the Ready card. With `commit`, what that one did to the file. */
export function FleetDiffPanel({ projectId, file, commit }: { projectId?: string; file?: string; commit?: string }) {
  const currentId = useApp((s) => s.project?.id)
  const id = projectId ?? currentId
  const [diff, setDiff] = useState<string | null>(null)
  const now = useFleet((s) => (s.state?.ready && s.state.projectId === id ? s.state.members[s.state.ready.leadId] : undefined))
  // whose work the diff is: a team that comes after it does not get the comments
  const [first] = useState(now)
  const lead = first ?? now
  const review = `team:${lead?.id ?? id}`
  useEffect(() => {
    if (!id) { setDiff('Open a board to review team changes.'); return }
    let active = true
    setDiff(null)
    request('fleet:diff', id, file, commit).then((text) => { if (active) setDiff(text || 'No changes to show.') }, (e) => { if (active) setDiff(errorText(e)) })
    return () => { active = false }
  }, [id, file, commit])
  const short = commit?.slice(0, 7)
  const what = short ? `What commit ${short} changed in this file.` : file ? 'What the team changed in this file.' : 'Everything the team will merge into your branch.'
  return (
    <Modal title={file ? shownName(file) : 'Team changes'} sub={`${what} Comment on a line to send it back to the Lead.`} width="min(1100px, 94vw)" height="84vh" bare>
      {diff === null ? (
        <AsciiReveal as="pre" className="fleet-diff scrollable" preset="terminal" loading>
          <AsciiSkeleton variant="terminal" lines={14} animate={false} />
        </AsciiReveal>
      ) : (
        <div className="diff-full">
          <div className="scrollable">
            <DiffLines text={diff} review={review} commit={short} />
          </div>
          <ReviewBar review={review} to={lead && { id: lead.id, name: lead.name, send: (text) => request('fleet:userMessage', lead.id, text) }} />
        </div>
      )}
    </Modal>
  )
}
