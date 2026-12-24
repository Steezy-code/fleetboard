// "Sent" on the board is this handler's word that a message will reach the agent. A member that was
// dismissed, or whose console has stopped, has nobody to type it to: the answer is false and nothing
// is queued, so no message waits for a console that is gone.
import { after, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { FleetMember } from '../../src/shared/fleet'
import { emptyFleet } from '../../src/shared/fleet'

process.env.FLEETBOARD_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-delivery-'))
const { fleetState, register, stateFileFor, stopFleetTicks } = await import('../../src/main/fleet')
const { PtyManager } = await import('../../src/main/pty')
const { DEFAULT_SETTINGS } = await import('../../src/shared/types')

const member = (id: string, status: FleetMember['status']): FleetMember => ({ id, name: id, role: 'lead', agentId: 'claude', projectId: 'p', cwd: '/repo', status, createdAt: 0 })
const saved = emptyFleet('p', '/repo')
saved.members = Object.fromEntries([member('live', 'working'), member('paused', 'working'), member('stopped', 'working'), member('starting', 'working'), member('gone', 'closed')].map((m) => [m.id, m]))
fs.mkdirSync(path.dirname(stateFileFor('p')), { recursive: true })
fs.writeFileSync(stateFileFor('p'), JSON.stringify(saved))

// the team server register() starts is left running by the app's quit; it must not hold this process open
const createServer = http.createServer
mock.method(http, 'createServer', (...a: Parameters<typeof createServer>) => createServer(...a).unref())

const handlers = new Map<string, (...a: any[]) => any>()
// a dismissed member's console can still be shutting down, so it counts as running here
const running: Record<string, string> = { live: 'working', paused: 'paused', gone: 'idle' }
await register({
  ipc: { handle: (ch: string, fn: any) => handlers.set(ch, fn) },
  emit: () => {},
  settings: () => ({ names: [] }),
  ptys: { onExit: () => {}, onSpawn: () => {}, status: (id: string) => running[id] ?? null, isStarting: (id: string) => id === 'starting' || id === 'gone', readyForInput: () => false, lastOutput: () => null, screen: () => null }
} as any)
after(stopFleetTicks)

const queued = () => fleetState('p')!.messages.map((m) => [m.from, m.to, m.text])

for (const [channel, from] of [['fleet:userMessage', 'user'], ['fleet:fromGitHub', 'github']] as const) {
  const say = (to: string) => handlers.get(channel)!({}, to, 'hello')

  test(`${channel} queues for a member whose console is running, a paused one included`, () => {
    fleetState('p')!.messages = []
    assert.equal(say('live'), true)
    assert.equal(say('paused'), true, 'it is typed in once the console is resumed')
    assert.deepEqual(queued(), [[from, 'live', 'hello'], [from, 'paused', 'hello']])
  })

  test(`${channel} queues for a console that is still being started`, () => {
    fleetState('p')!.messages = []
    assert.equal(say('starting'), true, 'it has no status yet, and will take the message once it is up')
    assert.deepEqual(queued(), [[from, 'starting', 'hello']])
  })

  test(`${channel} says no, and queues nothing, when nobody would get it`, () => {
    fleetState('p')!.messages = []
    assert.equal(say('gone'), false, 'dismissed')
    assert.equal(say('stopped'), false, 'its console has stopped')
    assert.equal(say('nobody'), false, 'no such member')
    assert.deepEqual(queued(), [])
  })
}

test('a console counts as starting from the moment it is asked for until it runs or fails', async () => {
  // a CLI that is not installed: the start gets as far as looking for it, and nothing is launched
  const settings = { ...DEFAULT_SETTINGS, customAgents: [{ id: 'absent', name: 'Absent', bin: 'fb-no-such-cli', color: '#fff' }] } as any
  const ptys = new PtyManager(() => null, () => settings)
  try {
    assert.equal(ptys.isStarting('c'), false)
    const start = ptys.spawn({ id: 'c', agentId: 'absent', cwd: os.tmpdir(), cols: 80, rows: 24 })
    assert.equal(ptys.status('c'), null, 'no status in that gap')
    assert.equal(ptys.isStarting('c'), true)
    assert.deepEqual(ptys.folders(), [os.tmpdir()], 'and its folder is in use')
    await assert.rejects(start, /not installed/)
    assert.equal(ptys.isStarting('c'), false)
    assert.deepEqual(ptys.folders(), [])
  } finally {
    await ptys.dispose()
  }
})
