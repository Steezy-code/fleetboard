import { useEffect, useMemo, useState } from 'react'
import { Circle, CircleCheck, CircleDashed, CircleDot, Pause, Play, RotateCw, TerminalSquare, TriangleAlert } from 'lucide-react'
import type { NodeProps } from './types'
import { useFleet } from '../engine/fleet'
import { useApp } from '../state/store'
import { fb, request } from '../lib/api'
import { useNow } from '../lib/useNow'
import { checkTrend, commandLike, diffLabel, elapsedLabel, overEstimate, withheldLine, type Timed } from '@shared/live'
import { estimate, estimateLabel, estimateNote, pastTeams, type PastTeam } from '@shared/estimate'
import { overlapLines, overlaps, planClaims, type FleetState } from '@shared/fleet'
import { LOG_CUT } from '@shared/types'

const ICON = {
  todo: <Circle size={13} className="pl-todo" />,
  doing: <CircleDashed size={13} className="pl-doing spin-slow" />,
  review: <CircleDot size={13} className="pl-review" />,
  done: <CircleCheck size={13} className="pl-done" />,
  blocked: <TriangleAlert size={13} className="pl-blocked" />
}

/** "12 min, est 5", coloured once it is past the estimate: the estimate colours the figure and does nothing else. */
function Elapsed({ t, now }: { t: Timed; now: number }) {
  const label = elapsedLabel(t, now)
  if (!label) return null
  return <span className={`plan-time ${overEstimate(t, now) ? 'over' : ''}`}>{label}</span>
}

/**
 * The charter's done-when as it runs in the Lead's worktree: the command verbatim, always — it is
 * what runs in the user's shell, so it is never out of sight — then how it is going, and the switch.
 */
function DoneWhen({ fleet }: { fleet: FleetState }) {
  const cmd = fleet.charter?.doneWhen
  if (!cmd) return null
  const runs = commandLike(cmd)
  const trend = checkTrend(fleet.check, cmd)
  const last = fleet.check?.runs[fleet.check.runs.length - 1]
  const tone = !runs || fleet.check?.off || !last ? '' : last.code === 0 ? 'ok' : 'bad'
  const off = !!fleet.check?.off
  // merged work never runs on its own (mayRun): it waits for this button
  const waiting = !off && !fleet.check?.running && !!fleet.check?.unchecked && fleet.check.unchecked !== last?.head
  return (
    <div className={`plan-check ${tone}`}>
      <TerminalSquare size={12} />
      <span className="plan-check-cmd" title={cmd}>
        {cmd}
      </span>
      <span className="plan-check-trend">{trend}</span>
      {runs && waiting && (
        <button
          className="icon-btn sm"
          title="Run this check now, on the work merged so far (it runs the code the agents wrote)"
          onClick={(e) => {
            e.stopPropagation()
            request('fleet:runCheck', fleet.projectId)
          }}
        >
          <RotateCw size={12} />
        </button>
      )}
      {runs && (
        <button
          className="icon-btn sm"
          title={off ? 'Check again (merged work waits for you to run it)' : 'Stop running this check'}
          onClick={(e) => {
            e.stopPropagation()
            request('fleet:checkOff', fleet.projectId, !off)
          }}
        >
          {off ? <Play size={12} /> : <Pause size={12} />}
        </button>
      )}
    </div>
  )
}

/**
 * What a plan this size is likely to take, from the teams merged in the days the Night log keeps
 * (main/teamrecord.ts). Only words: nothing waits on it, and until there are enough teams to go on it
 * is not there. When part of the log could not be read, that is said too.
 */
function Likely({ tasks }: { tasks: number }) {
  const [past, setPast] = useState<{ teams: PastTeam[]; cut?: string }>({ teams: [] })
  useEffect(() => {
    let alive = true
    // ponytail: main reads up to 30 days of journal files synchronously, at most once a minute and 16 MB
    // for each day; keep the team records in a file of their own if that is ever felt
    request('journal:read', { days: 30, limit: 5000, kind: 'team' }).then(
      (entries) => alive && setPast({ teams: pastTeams(entries), cut: entries.find((e) => e.kind === LOG_CUT)?.text }),
      () => undefined
    )
    return () => void (alive = false)
  }, [])
  const e = estimate(past.teams, tasks)
  return (
    <>
      {e && (
        <div className="plan-meta" title={estimateNote(e)}>
          <span className="plan-est">Estimate</span>
          <span>{estimateLabel(e)}</span>
        </div>
      )}
      {past.cut && <div className="plan-meta">{past.cut}</div>}
    </>
  )
}

/** The lead's live plan: goal, tasks with owners and how long each has taken, the charter's check, and who is on the team. */
export default function PlanNode({ node }: NodeProps<{ leadId: string }>) {
  const fleet = useFleet((s) => s.state)
  const statuses = useApp((s) => s.statuses)
  const lead = fleet?.members[node.data.leadId]
  const crew = Object.values(fleet?.members ?? {}).filter((m) => m.leadId === node.data.leadId && m.status !== 'closed')
  const tasks = fleet?.tasks ?? []
  const done = tasks.filter((t) => t.status === 'done').length
  const now = useNow()
  // the job's own clock runs from the Lead's start to the Ready card, against the charter's estimate
  const job: Timed | null = lead ? { startedAt: lead.createdAt, endedAt: fleet?.ready?.leadId === lead.id ? fleet.ready.at : undefined, estimate: fleet?.charter?.estimate } : null
  // every fleet update brings a whole new copy of the state, so what is claimed is compared by its content
  const claims = JSON.stringify(planClaims(tasks, fleet?.members ?? {}))
  const shared = useMemo(() => overlapLines(overlaps(JSON.parse(claims), fb.platform)), [claims])
  const ranWithout = withheldLine(fleet?.check?.runs.at(-1))
  return (
    <div className="plan-body scrollable">
      {lead?.task && <div className="plan-goal">{lead.task}</div>}
      {job && (
        <div className="plan-meta">
          <Elapsed t={job} now={now} />
        </div>
      )}
      {tasks.length > 0 && <Likely tasks={tasks.length} />}
      {fleet && <DoneWhen fleet={fleet} />}
      {ranWithout && <div className="plan-meta">{ranWithout}</div>}
      {tasks.length > 0 && (
        <div className="plan-progress">
          <div style={{ width: `${(done / tasks.length) * 100}%` }} />
        </div>
      )}
      {shared.length > 0 && (
        <div className="plan-overlap" title="Work on the same file can conflict when it is merged">
          <TriangleAlert size={12} />
          <div>
            {shared.map((line, i) => (
              <div key={i}>{line}</div>
            ))}
          </div>
        </div>
      )}
      <div className="plan-list">
        {tasks.map((t) => (
          <div key={t.id} className={`plan-task ${t.status}`}>
            {ICON[t.status]}
            <span className="grow">{t.title}</span>
            <Elapsed t={t} now={now} />
            {t.owner && <span className="plan-owner">{fleet?.members[t.owner]?.name ?? ''}</span>}
          </div>
        ))}
        {!tasks.length && <div className="muted small">{lead?.name ?? 'The lead'} is reading the repo and planning…</div>}
      </div>
      {crew.length > 0 && (
        <div className="plan-crew">
          {crew.map((m) => (
            <span key={m.id} className={`plan-member st-${statuses[m.id] ?? 'exited'}`} title={m.task}>
              <span className="status-dot" />
              {m.name}
              <span className="dim">{m.role === 'reviewer' ? 'review' : m.status}</span>
              {m.diff?.files && m.status === 'working' ? <span className="plan-diff">{diffLabel(m.diff)}</span> : null}
            </span>
          ))}
        </div>
      )}
    </div>
  )
}
