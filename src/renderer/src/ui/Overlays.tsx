import { useEffect, useId } from 'react'
import { SETTLE_MS } from '../lib/onScreen'
import { AnswerButton } from './AnswerButton'
import { useDialog } from './useDialog'
import { useApp } from '../state/store'

/** Toasts and confirmation dialogs. */
export function Overlays() {
  const toasts = useApp((s) => s.toasts)
  const confirms = useApp((s) => s.confirms)
  const c = confirms[0]
  return (
    <>
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.tone ?? ''} ${t.action ? 'with-action' : ''}`}>
            {t.text}
            {t.action && (
              <button
                className="btn sm"
                onClick={() => {
                  t.action!.run()
                  useApp.setState((s) => ({ toasts: s.toasts.filter((x) => x.id !== t.id) }))
                }}
              >
                {t.action.label}
              </button>
            )}
          </div>
        ))}
      </div>
      {c && <Confirmation c={c} />}
    </>
  )
}

/** When the last one was answered. The one right behind it takes nothing in its first moment: a double click is for the first. */
let answered = -Infinity

function Confirmation({ c }: { c: ReturnType<typeof useApp.getState>['confirms'][number] }) {
  const since = answered
  const answer = (ok: boolean) => {
    answered = performance.now()
    c.resolve(ok)
  }
  const dismiss = () => performance.now() - since > SETTLE_MS && answer(false)
  const ref = useDialog(dismiss)
  // on Cancel, also for the next one, which has the same frame
  useEffect(() => ref.current?.querySelector('button')?.focus(), [ref, c.id])
  const titleId = useId()
  return (
    <div className="scrim" style={{ zIndex: 1100 }} onPointerDown={(e) => e.target === e.currentTarget && dismiss()}>
      <div ref={ref} role="alertdialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} className="modal confirm" style={{ width: 380 }}>
        <div className="modal-head">
          <div className="grow">
            <div id={titleId} className="modal-title">{c.title}</div>
            {c.body && <div className="modal-sub">{c.body}</div>}
          </div>
        </div>
        <div className="modal-foot" style={{ justifyContent: 'flex-end' }}>
          <AnswerButton className="btn" since={since} onClick={() => answer(false)}>
            Cancel
          </AnswerButton>
          <AnswerButton className={`btn ${c.danger ? 'danger' : 'primary'}`} since={since} onClick={() => answer(true)}>
            {c.confirm ?? 'Confirm'}
          </AnswerButton>
        </div>
      </div>
    </div>
  )
}
