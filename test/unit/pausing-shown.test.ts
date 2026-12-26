// What a console's status says while its freeze is still on its way: its tile, the Mission map, the orchestrator.
import { ipc } from '../support/renderer-env'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { PAUSE_TEXT, STATUS_TEXT, statusText } from '@/orchestration/fleet'
import { OrchestratorView } from '@/orchestration/OrchestratorView'
import MissionMapPanel from '@/panels/MissionMapPanel'
import { useApp } from '@/state/store'

test('a console is "pausing…" while it is, and only as long as it counts as paused', () => {
  assert.equal(statusText('paused', 'pausing'), 'pausing…')
  assert.equal(statusText('paused'), 'paused')
  // one that ended or was started again since: what its pause was has nothing to say any more
  for (const status of ['exited', 'starting', 'working', 'idle'] as const) assert.equal(statusText(status, 'pausing'), STATUS_TEXT[status])
})

test('the tile has a word for each pause that is not a whole one, and asks only of a paused console', () => {
  assert.deepEqual(PAUSE_TEXT, { pausing: 'pausing…', partial: 'paused in part', unconfirmed: 'pause not confirmed' })
  // the tile draws a terminal, which cannot be loaded here
  const tile = fs.readFileSync('src/renderer/src/nodes/ConsoleNode.tsx', 'utf8')
  assert.match(tile, /const doubt = useApp\(\(s\) => \(status === 'paused' \? s\.doubts\[node\.id\] : undefined\)\)/)
  assert.match(tile, /: doubt \? PAUSE_TEXT\[doubt\] : STATUS_TEXT\[status\]\}/)
  // nothing on a tile is read out when it changes: a stop would be heard twice for each console
  assert.doesNotMatch(tile, /aria-live|role=/)
})

test('a window that is loaded again while the freeze is on its way says so', async () => {
  ipc.handle('pty:list', () => [{ id: 'a', status: 'paused', doubt: 'pausing' }, { id: 'b', status: 'paused' }])
  await useApp.getState().init()
  const { statuses, doubts } = useApp.getState()
  assert.deepEqual(['a', 'b'].map((id) => statusText(statuses[id]!, doubts[id])), ['pausing…', 'paused'])
})

test('the Mission map and the orchestrator’s rows say it too', () => {
  const node = (id: string) => ({ id, type: 'console', x: 0, y: 0, w: 1, h: 1, z: 1, data: { name: id, agentId: 'claude' } })
  const project = { schema: 1, id: 'p', name: 'p', path: '/tmp/p', activeWorkspaceId: 'w', lastOpened: 0, extras: {}, workspaces: [{ id: 'w', name: 'w', nodes: ['a', 'b', 'c', 'd'].map(node), groups: [], wires: [], ink: [], camera: { x: 0, y: 0, zoom: 1 }, extras: {} }] }
  const board = { project, live: { a: true, b: true, c: true }, statuses: { a: 'paused', b: 'paused', c: 'paused', d: 'exited' }, doubts: { a: 'pausing', c: 'partial', d: 'pausing' } } as any
  ipc.handle('pty:list', () => [])
  useApp.setState(board)
  // rendered to a string, a component is given the state its store began with
  Object.assign(useApp.getInitialState(), board)
  const map = renderToStaticMarkup(createElement(MissionMapPanel, {}))
  assert.deepEqual([...map.matchAll(/mm-row-status">([^<]*)</g)].map((m) => m[1]), ['pausing…', 'paused', 'paused', 'exited'])
  // and counts them apart from the idle ones, which wait for a word
  const said = (html: string, what: RegExp) => [...html.matchAll(what)].map((m) => `${m[1]} ${m[2]}`)
  assert.deepEqual(said(map, /class="grow">([^<]*)<\/span><span class="mm-stat-n">(\d+)/g).slice(0, 5), ['Working 0', 'Needs you 0', 'Idle 0', 'Paused 3', 'Done 1'])
  assert.deepEqual(said(map, /<\/span>([^<]*)<span class="mm-chip-n">(\d+)/g), ['Working 0', 'Needs you 0', 'Idle 0', 'Paused 3', 'Done 1'])
  const only = renderToStaticMarkup(createElement(MissionMapPanel, { filter: 'paused' }))
  assert.deepEqual([...only.matchAll(/mm-row-status">([^<]*)</g)].map((m) => m[1]), ['pausing…', 'paused', 'paused'])
  const rows = renderToStaticMarkup(createElement(OrchestratorView, { scope: 'all' }))
  assert.deepEqual([...rows.matchAll(/class="status-dot"><\/span>([^<]*)</g)].map((m) => m[1]), ['pausing…', 'paused', 'paused', 'exited'])
  for (const html of [map, rows]) assert.doesNotMatch(html, /aria-live|role="status"/)
})
