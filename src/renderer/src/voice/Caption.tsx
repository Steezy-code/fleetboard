import { useApp } from '../state/store'
import { useEffect, useLayoutEffect, useState } from 'react'
import { useVoice } from './thread'
import { cancelPending, confirmPending } from './planner'
import { useMotionReveal } from '../ui/motion'
import { AnswerButton } from '../ui/AnswerButton'

/** How far above the window's lower edge a box sits that is to be just above the command bar, also when that grows under it: the Inbox is on top of it. */
export function useAboveBar(up: boolean): number {
  const [bottom, setBottom] = useState(150)
  const board = useApp((s) => s.project?.id)
  useLayoutEffect(() => {
    const bar = document.querySelector('.bottombar')
    if (!up || !bar) return
    const measure = () => setBottom(Math.round(window.innerHeight - bar.getBoundingClientRect().top + 10))
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(bar)
    return () => ro.disconnect()
  }, [up, board])
  return bottom
}

/** Caption bubble above the command bar: live / final transcript, reply, and plans waiting for "confirm". */
export function Caption() {
  const plan = useMotionReveal({ preset: 'terminal' })
  const phase = useVoice((s) => s.phase)
  const transcript = useVoice((s) => s.transcript)
  const reply = useVoice((s) => s.reply)
  const until = useVoice((s) => s.captionUntil)
  const pending = useVoice((s) => s.pending)
  const [, tick] = useState(0)

  // hide once the reply has been shown long enough
  useEffect(() => {
    const ms = until - Date.now()
    if (ms <= 0) return
    const t = window.setTimeout(() => tick((n) => n + 1), ms + 20)
    return () => window.clearTimeout(t)
  }, [until])

  const visible = phase !== 'idle' || !!pending || Date.now() < until
  const bottom = useAboveBar(visible)

  if (!visible) return null
  const listening = phase === 'listening'

  return (
    <div className="voice-caption" style={{ bottom }} onPointerDown={(e) => e.stopPropagation()}>
      {transcript ? (
        <div className={`vc-user ${listening ? 'live' : ''}`}>“{transcript}”</div>
      ) : listening ? (
        <div className="vc-user placeholder">Listening… release to send</div>
      ) : null}
      {phase === 'thinking' && (
        <div className="vc-reply">
          <span className="orb sm thinking" />
          <span className="cb-shimmer">{useApp.getState().settings.helm !== false ? 'Oracle is reading the board…' : 'Planning with your CLI…'}</span>
        </div>
      )}
      {pending ? (
        <div className="vc-plan" ref={plan.ref}>
          <div className="vc-plan-title">Plan · waiting for confirm</div>
          {pending.steps.length > 0 && (
            <ol>
              {pending.steps.map((s, i) => (
                <li key={i}>{s}</li>
              ))}
            </ol>
          )}
          <div className="vc-prompt">{pending.prompt}</div>
          <div className="vc-actions">
            <AnswerButton className="btn primary" onClick={confirmPending}>
              Confirm
            </AnswerButton>
            <button className="btn" onClick={() => cancelPending()}>
              Cancel
            </button>
            <span className="muted" style={{ fontSize: 11.5 }}>
              or say “confirm” / “cancel”
            </span>
          </div>
        </div>
      ) : (
        reply &&
        phase !== 'listening' && (
          <div className="vc-reply">
            <span className="orb sm" />
            <span>{reply}</span>
          </div>
        )
      )}
    </div>
  )
}
