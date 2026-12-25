import { ShieldAlert } from 'lucide-react'
import { secretsFirst, shownName, type Risk } from '@shared/mergeReview'

/** enough to see the shape of it; the rest is a count, and the diff is a click away */
export const MAX_FLAGS = 4

/**
 * What the diff itself says deserves a second look, and what of it nobody could look at (`unread`), on a team's Ready card
 * and in a console's Finish. A row shows what changed in its file, where `open` knows a way to. Informs, never blocks.
 */
export function WorthALook({ risks: all, unread, open }: { risks: Risk[]; unread: string[]; open: (r: Risk) => (() => void) | null }) {
  if (!all.length && !unread.length) return null
  const risks = secretsFirst(all)
  const row = (r: Risk) => {
    const go = open(r)
    const line = (
      <>
        <ShieldAlert size={12} />
        <span className="it-claim-what mono">{shownName(r.file)}</span>
        <span className="it-claim-ev it-claim-why">{shownName(r.why)}</span>
      </>
    )
    const key = `${r.file} ${r.flag}`
    return go ? (
      <button key={key} className="it-claim risk it-risk" title={`See what changed in ${shownName(r.file)}`} onClick={go}>
        {line}
      </button>
    ) : (
      <div key={key} className="it-claim risk">
        {line}
      </div>
    )
  }
  const rest = risks.slice(MAX_FLAGS)
  return (
    <div className="it-review">
      <span className="it-meta">Worth a look</span>
      {unread.map((s) => (
        <div key={s} className="it-note">{shownName(s)}</div>
      ))}
      {risks.slice(0, MAX_FLAGS).map(row)}
      {rest.length > 0 && (
        <details>
          <summary className="it-meta">{rest.length} more</summary>
          {rest.map(row)}
        </details>
      )}
    </div>
  )
}
