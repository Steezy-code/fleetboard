import { useEffect, useState } from 'react'
import { Modal } from '../ui/Modal'
import { request, errorText } from '../lib/api'
import { useApp } from '../state/store'
import { AsciiReveal, AsciiSkeleton } from 'ascii-reveal'

// The Inbox itself lives on the command bar now (InboxTray.tsx, inboxModel.ts).

/** Diff of the team's branch, or of one file on it, for the Ready card. */
export function FleetDiffPanel({ projectId, file }: { projectId?: string; file?: string }) {
  const currentId = useApp((s) => s.project?.id)
  const id = projectId ?? currentId
  const [diff, setDiff] = useState<string | null>(null)
  useEffect(() => {
    if (!id) { setDiff('Open a board to review team changes.'); return }
    let active = true
    setDiff(null)
    request('fleet:diff', id, file).then((text) => { if (active) setDiff(text || 'No changes to show.') }, (e) => { if (active) setDiff(errorText(e)) })
    return () => { active = false }
  }, [id, file])
  return (
    <Modal title={file ?? 'Team changes'} sub={file ? 'What the team changed in this file.' : 'Everything the team will merge into your branch.'} width="min(1100px, 94vw)" height="84vh" bare>
        <AsciiReveal as="pre" className="fleet-diff scrollable" preset="terminal" loading={diff === null}>
          {diff === null
            ? <AsciiSkeleton variant="terminal" lines={14} animate={false} />
            : diff.split('\n').map((l, i) => (
                <span key={i} className={l.startsWith('+') && !l.startsWith('+++') ? 'add' : l.startsWith('-') && !l.startsWith('---') ? 'del' : l.startsWith('@@') ? 'hunk' : l.startsWith('diff ') ? 'file' : ''}>
                  {l + '\n'}
                </span>
              ))}
        </AsciiReveal>
    </Modal>
  )
}
