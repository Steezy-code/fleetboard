import { AppWindow, Pause, Send, Sparkles, X } from 'lucide-react'
import { notNow, pick, useNotice } from './notice'

/**
 * What Oracle noticed by itself, at the upper right: nobody asked for it, so it lies on no input line and
 * takes nothing over. Not the keyboard either: a click on it leaves the focus in the terminal it was in.
 */
export function NoticeCard() {
  const up = useNotice((s) => s.up)
  if (!up) return null
  return (
    <section className="notice-card" aria-label="Oracle noticed" onPointerDown={(e) => e.stopPropagation()} onMouseDown={(e) => e.preventDefault()}>
      <div className="helm-head">
        <span className="helm-mark">
          <Sparkles size={13} />
        </span>
        <span className="helm-req">Oracle noticed</span>
        <button className="icon-btn helm-x" title="Not now" onClick={notNow}>
          <X size={13} />
        </button>
      </div>
      <div className="helm-reply" role="status">
        {up.signal.detail}
      </div>
      {up.signal.said && <code className="notice-said">{up.signal.said}</code>}
      <div className="helm-options">
        {up.routes.map((r, i) => {
          const Icon = r.says ? Send : r.label.startsWith('Pause') ? Pause : AppWindow
          return (
            <div key={r.label} className="helm-opt">
              <button className="helm-opt-main" onClick={() => void pick(i)}>
                <span className="helm-opt-icon">
                  <Icon size={14} />
                </span>
                <span className="helm-opt-text">
                  <span className="helm-opt-label">{r.label}</span>
                  <span className="helm-opt-detail">{r.detail}</span>
                </span>
              </button>
            </div>
          )
        })}
      </div>
      <div className="helm-foot">
        <button className="helm-link" onClick={notNow}>
          Not now
        </button>
      </div>
    </section>
  )
}
