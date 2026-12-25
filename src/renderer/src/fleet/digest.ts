import { digestMarkdown, loggedOn } from '@shared/digest'
import { billed } from '@shared/spend'
import { dayKey } from '@shared/time'
import type { Workspace } from '@shared/types'
import type { UsageReport } from '../continuity/types'
import { USAGE_AGENT_IDS, USAGE_AGENT_META } from '../continuity/usageStore'
import { errorText, invoke, request } from '../lib/api'
import { useApp } from '../state/store'
import { headOf, useInbox, type InboxItem } from './inboxModel'

// The end-of-day digest (shared/digest.ts), as a document tile on the board. Not a file: the project's folder is
// the user's repository, and an agent's next commit could take a file there along, token figures and all.

const KINDS = ['fleet.merge', 'fleet.undo', 'check', 'notice.shown']

/** The cards that only tell something and wait for nothing: what happened while you were away, and the merge you can still undo. */
const TELLS = /^(away|merged):/

function waitingLine(i: InboxItem): string {
  // not what a console asks: that can be the command itself, with a secret in it, and the tile stays
  const what = i.kind === 'ask' ? i.ask.question : i.kind === 'approval' ? '' : i.sub
  return `${i.who} ${headOf(i)}${what ? `: ${what}` : ''}`
}

/** Put today's digest on the board, or bring the tile it has up to date, and show it. False, and said, when it could not be made. */
export async function writeDigest(): Promise<boolean> {
  const asked = useApp.getState().project
  if (!asked) return false
  try {
    const [usage, logs] = await Promise.all([
      invoke<UsageReport>('usage:tokens'),
      // kind by kind: it reads the last 5000 entries at most, and a busy day can have more than that of all kinds
      Promise.all(KINDS.map((kind) => request('journal:read', { days: 1, limit: 5000, kind, strict: true })))
    ])
    const app = useApp.getState()
    if (app.project?.id !== asked.id) return false
    // taken after the reading, which gives the day it is by then
    const date = dayKey(Date.now())
    const spent = usage.days.find((d) => d.date === date)
    const markdown = digestMarkdown({
      date,
      ...loggedOn(logs.flat(), app.project.path, date),
      waiting: useInbox.getState().items.filter((i) => !TELLS.test(i.key)).map(waitingLine),
      spend: spent ? USAGE_AGENT_IDS.map((a) => ({ agent: USAGE_AGENT_META[a].label, tokens: billed(spent[a]) })) : []
    })
    // one tile for each day, in whichever workspace it is
    const todays = (w: Workspace) => w.nodes.find((n) => n.data?.digest === date)
    const ws = app.project.workspaces.find(todays)
    let id = ws && todays(ws)?.id
    if (ws && id) {
      app.updateNodeData(id, { markdown })
      if (ws.id !== app.project.activeWorkspaceId) app.switchWorkspace(ws.id)
    } else {
      const title = `Digest ${date}`
      id = app.addNode({ type: 'doc', title, w: 520, h: 640, data: { markdown, title, digest: date } })
    }
    const tile = id
    window.setTimeout(() => {
      const now = useApp.getState()
      // a tile that fills the screen would stay in front of it
      if (now.focusedNode) now.exitFocus()
      now.focusItem(tile)
    }, 60)
    return true
  } catch (e) {
    useApp.getState().toast(`The digest could not be written: ${errorText(e)}`, 'error')
    return false
  }
}
