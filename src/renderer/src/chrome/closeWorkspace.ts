import { killConsoles } from '../engine/consoles'
import { useApp } from '../state/store'

// Closing a workspace tab. It used to delete the workspace at once whenever none of its consoles was
// running: notes, kanban cards, drawings and groups gone on one small ×, with no question and no way
// back. Running consoles are still asked about (closing them ends their sessions); everything else
// is closed straight away with an Undo on the toast, which puts the workspace back where it was.

export async function closeWorkspaceAsking(id: string): Promise<void> {
  const app = useApp.getState()
  const projectId = app.project?.id
  const find = () => {
    const p = useApp.getState().project
    const index = p?.id === projectId ? (p?.workspaces.findIndex((w) => w.id === id) ?? -1) : -1
    return { index, ws: p?.workspaces[index] }
  }
  const asked = find().ws
  if (!asked) return
  const consoles = asked.nodes.filter((n) => n.type === 'console' && app.live[n.id])
  if (
    consoles.length &&
    !(await app.confirm({
      title: `Close ${asked.name}?`,
      body: consoles.length === 1 ? 'Its running console is closed with it.' : `Its ${consoles.length} running consoles are closed with it.`,
      confirm: 'Close workspace',
      danger: true
    }))
  )
    return
  // Read again: while the question was up a worker can have joined, which would run on without a tile, and
  // the workspace can have gone, or another board have been opened.
  const { index, ws } = find()
  if (!ws) return
  // the ones still starting too: closing keeps them from it
  void killConsoles(ws.nodes.filter((n) => n.type === 'console').map((n) => n.id), { confirm: false, remove: false })
  app.closeWorkspace(id)
  if (!ws.nodes.length && !ws.ink.length && !ws.groups.length) return
  app.toast(`Closed ${ws.name}.`, 'info', {
    label: 'Undo',
    run: () => {
      if (useApp.getState().project?.id !== projectId) return
      // a console comes back offering to resume its conversation, never as a new session
      const back = { ...ws, nodes: ws.nodes.map((n) => (n.type === 'console' ? { ...n, data: { ...n.data, launch: 'ask' } } : n)) }
      useApp.getState().restoreWorkspace(back, index)
    }
  })
}
