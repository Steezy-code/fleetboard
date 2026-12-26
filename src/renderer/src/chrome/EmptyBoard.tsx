import { useEffect, useState } from 'react'
import { CircleAlert, RefreshCw } from 'lucide-react'
import type { SessionSummary, Workspace } from '@shared/types'
import { readOnlyAgent } from '@shared/agents'
import { errorText, IS_WIN, request } from '../lib/api'
import { activeWs, allConsoles, useApp } from '../state/store'
import { agentLabel, sendToConsole } from '../engine/consoles'
import { draftInBar, startOne } from '../voice/bar'
import { askHelm, showHelm, useHelm } from '../voice/helm/helm'
import { useThread } from '../voice/thread'
import { sameFolder } from '../workbench/paths'
import { useGoalIdeas } from './goalIdeas'
import { Hint } from './Home'
import { agentTrouble, foundLine, lineFor, type Trouble } from './readiness'

export const isEmpty = (ws: Workspace) => !ws.nodes.length && !ws.groups.length && !ws.ink.length

const QUESTION = 'What can this do?'
const PROMPT = `${QUESTION} I am new here. Say in plain words what I can do on this board, and offer up to three panels or playbooks to look at first. Start no work.`

/** Oracle's answer, on its card; the help where there is no CLI to ask, or the one there cannot say. */
export async function whatCanThisDo() {
  const app = useApp.getState()
  const cli = app.agents.find((a) => a.id === readOnlyAgent(app.settings.plannerAgent))
  if (app.settings.helm === false || (cli && (!cli.path || cli.problem))) return app.openPanel('help')
  if (useHelm.getState().thinking) return
  useThread.getState().add('user', QUESTION, 'typed')
  const here = () => useApp.getState().project?.id === app.project?.id
  try {
    // not through the bar's own route (planner.ts): there, what Oracle cannot answer becomes a goal for a team
    const res = await askHelm(PROMPT)
    if (res && here()) showHelm({ ...res, auto: null }, QUESTION, 'typed')
  } catch (e) {
    if (!here()) return
    // by now the user may be at work, on the board or in a panel: then the help stays out of the way
    const ws = activeWs()
    const help = !!ws && isEmpty(ws) && !useApp.getState().panel
    app.toast(`Oracle could not answer (${errorText(e)})${help ? ', so here is the help' : ''}.`, 'warn')
    if (help) app.openPanel('help')
  }
}

/** A plain shell. The install line is typed in it once it waits for input, and only typed: Enter is the user's. */
export function openTerminal(install?: string) {
  const id = startOne(undefined, true, 'shell')
  if (!id || !install) return
  const stop = useApp.subscribe(({ statuses }) => {
    const status = statuses[id]
    const gone = !allConsoles().some((c) => c.id === id)
    if (!gone && (!status || status === 'starting' || status === 'working')) return
    stop()
    if (gone || status !== 'idle') return
    // Behind words of the user's own it would be one line with them.
    // ponytail: a key in the few milliseconds between this answer and the line still stands before it. Nothing
    // runs without the user's Enter; main would have to look and type in one go to close that.
    request('pty:info', id).then((info) => info && !info.typed && sendToConsole(id, install, false), () => {})
  })
}

/**
 * An empty board offers three things: up to three rows (the last conversation had in this folder, then goals
 * taken from the repo for the bar), a conversation with the agent that the bar starts, and an answer to "What
 * can this do?". While that agent is missing or does not run, a card says so in place of the rows, and the second
 * is a plain terminal to put that right in. The goals lead to that agent too; the last conversation can be one of
 * another, and stays in Sessions.
 */
export function EmptyBoard() {
  const app = useApp.getState()
  const ideas = useGoalIdeas()
  const root = useApp((s) => s.project?.path)
  const agents = useApp((s) => s.agents)
  const bar = useApp((s) => s.settings.defaultAgent)
  const trouble = agentTrouble(agents, bar)
  const install = trouble && trouble.kind !== 'other' ? lineFor(trouble.agent, IS_WIN) : undefined
  const [last, setLast] = useState<SessionSummary | null>(null)
  useEffect(() => {
    let alive = true
    setLast(null)
    if (root) request('sessions:list').then((all) => alive && setLast(all.filter((s) => sameFolder(s.cwd, root)).sort((a, b) => b.at - a.at)[0] ?? null), () => {})
    return () => {
      alive = false
    }
  }, [root])
  return (
    <div className="empty-board">
      <div className="empty-title">
        What do you want to <em>work on?</em>
      </div>
      {trouble && <AgentTrouble t={trouble} install={install} />}
      {!trouble && (last || ideas.length > 0) && (
        <div className="eb-ideas">
          {last && (
            // through Sessions, which says when it may still be open somewhere else, and has the others
            <button className="eb-idea" title={`Open Sessions to resume “${last.title}”`} onClick={() => app.openPanel('sessions')}>
              <span className="eb-idea-text" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>Continue “{last.title}”</span>
              <span className="eb-idea-why">your last conversation here</span>
            </button>
          )}
          {ideas.slice(0, last ? 2 : 3).map((g) => (
            <button key={g.text} className="eb-idea" title="Put it in the bar" onClick={() => draftInBar(g.text)}>
              <span className="eb-idea-text">{g.text}</span>
              <span className="eb-idea-why">{g.why}</span>
            </button>
          ))}
          <div className="dim eb-note">Pick a goal to put it in the bar below, or type your own there, then press Enter.</div>
        </div>
      )}
      <div className="row" style={{ justifyContent: 'center', gap: 8 }}>
        {trouble ? (
          <button className={install ? 'btn primary' : 'btn'} title={`A plain terminal in this folder${install ? ', with the install line typed for you to run' : ''}`} onClick={() => openTerminal(install)}>
            Open a terminal
          </button>
        ) : (
          <button className="btn primary" title="A new conversation in this folder" onClick={() => startOne(undefined, true)}>
            Start {agentLabel(bar)}
          </button>
        )}
        <button className="btn" title="Ask Oracle, or open the help when no agent can answer" onClick={whatCanThisDo}>
          {QUESTION}
        </button>
      </div>
    </div>
  )
}

/** What is missing or broken, and the one step that helps. */
function AgentTrouble({ t, install }: { t: Trouble; install?: string }) {
  const [busy, setBusy] = useState(false)
  const again = async () => {
    // not disabled meanwhile: that would take the keyboard focus away from it
    if (busy) return
    setBusy(true)
    try {
      await useApp.getState().refreshAgents(true)
      const { agents, settings, toast } = useApp.getState()
      toast(foundLine(agents, settings.defaultAgent))
    } catch (e) {
      useApp.getState().toast(`Could not check again (${errorText(e)}).`, 'warn')
    } finally {
      setBusy(false)
    }
  }
  const { name } = t.agent
  return (
    <div className="eb-ideas">
      <div className={`ar-row eb-trouble ${t.kind}`}>
        <CircleAlert size={14} className="ar-icon" />
        <div className="grow" style={{ minWidth: 0 }}>
          {t.kind === 'missing' && `${name} is not installed.`}
          {t.kind === 'broken' && `${name} is installed, but it does not run: ${t.why.replace(/\.$/, '')}.`}
          {t.kind === 'other' && `The bar starts ${name}, which is not installed. ${t.instead.name} is installed.`}
          {install && (
            <>
              <Hint text={`${t.kind === 'broken' ? 'Installing it again often helps. ' : ''}“Open a terminal” types this for you:`} command={install} />
              <div className="ar-hint">
                {t.kind === 'broken' ? (
                  'Press Enter there to run it.'
                ) : (
                  <span>
                    Press Enter there to install it, then start it once with <code className="mono">{t.agent.bin}</code> and sign in if it asks.
                  </span>
                )}
              </div>
            </>
          )}
        </div>
        {t.kind === 'other' ? (
          <button className="btn sm" onClick={() => useApp.getState().setSettings({ defaultAgent: t.instead.id })}>
            Use {t.instead.name}
          </button>
        ) : (
          <button className="btn sm" onClick={again}>
            <RefreshCw size={12} className={busy ? 'spin' : undefined} /> Check again
          </button>
        )}
      </div>
    </div>
  )
}
