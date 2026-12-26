import { activeWs, useApp } from '../state/store'
import { GAP, findFreeSpot, occupied } from './place'

/**
 * Fold a group down to its header, or open it again. Folded, its consoles keep running at their size
 * (NodeFrame hides them without unmounting, so no terminal is resized to nothing) and the header still
 * counts who is working and who needs you. Opened, if whatever took its space meanwhile would now be
 * covered, the whole group moves to the nearest free spot instead of landing on top of it.
 */
export function toggleCollapsed(id: string) {
  const app = useApp.getState()
  const ws = activeWs()
  const g = ws?.groups.find((x) => x.id === id)
  if (!ws || !g) return
  const members = ws.nodes.filter((n) => n.groupId === id).map((n) => n.id)
  if (!g.collapsed) {
    if (app.focusedNode && members.includes(app.focusedNode)) app.exitFocus()
    app.setSelection(app.selection.filter((sid) => !members.includes(sid)))
    return app.updateGroup(id, { collapsed: true })
  }
  const own = new Set([id, ...members])
  const others = occupied({ ...ws, nodes: ws.nodes.filter((n) => !own.has(n.id)), groups: ws.groups.filter((x) => x.id !== id) })
  const full = { w: g.w, h: g.h }
  const clear = findFreeSpot(others, full, { x: g.x, y: g.y }, 0)
  const spot = clear.x === Math.round(g.x) && clear.y === Math.round(g.y) ? null : findFreeSpot(others, full, { x: g.x, y: g.y }, GAP)
  app.updateGroup(id, { collapsed: false })
  if (spot) app.moveNodes([id, ...members], spot.x - g.x, spot.y - g.y)
}
