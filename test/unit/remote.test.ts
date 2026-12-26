import { test } from 'node:test'
import assert from 'node:assert/strict'
process.env.FLEETBOARD_HOME = (await import('node:fs')).mkdtempSync((await import('node:path')).join((await import('node:os')).tmpdir(), 'fb-remote-'))
const { findAddresses, checkRequest } = await import('../../src/main/remote')

const iface = (address: string, internal = false) => [{ address, family: 'IPv4', internal, netmask: '', mac: '', cidr: null }] as any

test('picks the Tailscale address and a real LAN address, never a container bridge', () => {
  const found = findAddresses({ lo: iface('127.0.0.1', true), docker0: iface('172.17.0.1'), 'br-12ab': iface('172.18.0.1'), tailscale0: iface('100.101.102.103'), wlp2s0: iface('192.168.1.20') })
  assert.deepEqual(found, { tailscale: '100.101.102.103', lan: '192.168.1.20' })
  assert.deepEqual(findAddresses({ eth0: iface('8.8.8.8'), docker0: iface('172.17.0.1') }), { tailscale: undefined, lan: undefined }, 'a public address is not a LAN')
  assert.equal(findAddresses({ x: iface('100.63.0.1') }).tailscale, undefined, '100.63 is outside 100.64/10')
  // 100.64/10 is shared address space, not Tailscale's: a CGNAT ISP or a hotspot hands one out on a
  // real interface, and calling that "encrypted" in Settings is the dangerous way to be wrong
  assert.equal(findAddresses({ wlp2s0: iface('100.90.1.2') }).tailscale, undefined, 'a CGNAT Wi-Fi address is not Tailscale')
  assert.equal(findAddresses({ ppp0: iface('100.70.0.5') }).tailscale, undefined, 'nor a mobile broadband one')
  assert.equal(findAddresses({ eth0: iface('100.80.0.9') }).tailscale, undefined, 'nor a CGNAT ethernet link')
  // Windows names the adapter "Tailscale"; Linux calls it tailscale0
  assert.equal(findAddresses({ Tailscale: iface('100.101.102.103') }).tailscale, '100.101.102.103', 'Windows adapter name')
  assert.equal(findAddresses({ tailscale1: iface('100.101.102.104') }).tailscale, '100.101.102.104')
  // Windows names adapters in words, and lists WSL, Hyper-V, VirtualBox and VPN ones among the rest
  const windows = {
    'vEthernet (WSL (Hyper-V firewall))': iface('172.29.112.1'),
    'VirtualBox Host-Only Network': iface('192.168.56.1'),
    'Corporate VPN': iface('10.8.0.12'),
    'Wi-Fi': iface('192.168.1.23')
  }
  assert.equal(findAddresses(windows).lan, '192.168.1.23', 'the Wi-Fi, not a VM bridge or a VPN')
  assert.equal(findAddresses({ 'VMware Network Adapter VMnet8': iface('192.168.200.1'), Ethernet: iface('192.168.1.40') }).lan, '192.168.1.40')
  // the right name with the wrong range is not it either
  assert.equal(findAddresses({ tailscale0: iface('192.168.1.5') }).tailscale, undefined, 'a tailscale0 outside the range')
})

const HOST = '100.101.102.103:4321'
const TOKEN = 'a'.repeat(48)
const req = (headers: Record<string, string>, method = 'GET') => ({ method, headers: { host: HOST, ...headers } })

test('the page itself needs no secret, only the right Host', () => {
  assert.equal(checkRequest(req({}), HOST, TOKEN, false), null)
  assert.equal(checkRequest(req({ host: 'evil.example:4321' }), HOST, TOKEN, false), 421, 'DNS rebinding')
})

test('the API needs the secret, its own origin and JSON', () => {
  const auth = { authorization: `Bearer ${TOKEN}` }
  assert.equal(checkRequest(req(auth), HOST, TOKEN, true), null)
  assert.equal(checkRequest(req({ ...auth, origin: `http://${HOST}`, 'content-type': 'application/json' }, 'POST'), HOST, TOKEN, true), null)
  assert.equal(checkRequest(req({}), HOST, TOKEN, true), 401)
  assert.equal(checkRequest(req({ authorization: `Bearer ${'b'.repeat(48)}` }), HOST, TOKEN, true), 401)
  assert.equal(checkRequest(req({ ...auth, origin: 'https://evil.example' }), HOST, TOKEN, true), 403)
  assert.equal(checkRequest(req({ ...auth, 'content-type': 'text/plain' }, 'POST'), HOST, TOKEN, true), 415)
})

test('the Inbox follows its network: it listens once Tailscale is up, says so when it goes away, and never churns', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const os = (await import('node:os')).default
  const { mock } = await import('node:test')
  const { register, followAddress, remoteStatus } = await import('../../src/main/remote')
  fs.writeFileSync(path.join(process.env.FLEETBOARD_HOME!, 'remote.json'), JSON.stringify({ enabled: true, network: 'tailscale', token: TOKEN, port: 0 }))
  let ifaces: Record<string, any> = { lo: iface('127.0.0.1', true) }
  mock.method(os, 'networkInterfaces', () => ifaces)
  const handlers = new Map<string, (...a: any[]) => any>()
  const events: string[] = []
  await register({ ipc: { handle: (ch: string, fn: any) => handlers.set(ch, fn) }, emit: (ch: string) => events.push(ch), ptys: {} } as any)

  // the app started at login, before Tailscale connected
  assert.equal(remoteStatus().running, false)
  assert.match(remoteStatus().error ?? '', /Tailscale is not running/)
  assert.equal(await followAddress(), false, 'nothing changed: nothing restarted')
  // Tailscale connects: it tries that address (this machine cannot really listen on it)
  ifaces = { ...ifaces, tailscale0: iface('100.101.102.103') }
  assert.equal(await followAddress(), true)
  assert.match(remoteStatus().error ?? '', /Could not listen on 100\.101\.102\.103/)
  assert.ok(events.includes('remote:changed'), 'the Settings panel hears of it')
  // and gone again
  ifaces = { lo: iface('127.0.0.1', true) }
  assert.equal(await followAddress(), true)
  assert.match(remoteStatus().error ?? '', /Tailscale is not running/)

  // a running Inbox whose address holds is left alone
  const st = await handlers.get('remote:enable')!({}, 'local')
  assert.equal(st.running, true)
  assert.equal(await followAddress(), false)
  assert.equal(remoteStatus().url, st.url, 'same address and port')
  const page = await fetch(new URL(st.url).origin + '/')
  assert.equal(page.status, 200)

  // turned on and straight off again: it ends off, whatever order the starts finish in
  const [, off] = await Promise.all([handlers.get('remote:enable')!({}, 'local'), handlers.get('remote:disable')!({})])
  assert.equal(off.running, false)
  assert.equal(remoteStatus().running, false)
  await assert.rejects(fetch(new URL(st.url).origin + '/'), 'nothing listens')
  mock.restoreAll()
})

test('a request body that is too big is refused, and the server keeps answering', async () => {
  const { register, remoteStatus } = await import('../../src/main/remote')
  const handlers = new Map<string, (...a: any[]) => any>()
  await register({ ipc: { handle: (ch: string, fn: any) => handlers.set(ch, fn) }, emit: () => {}, ptys: {} } as any)
  const st = await handlers.get('remote:enable')!({}, 'local')
  const u = new URL(st.url)
  const r = await fetch(`${u.origin}/api/ask`, { method: 'POST', headers: { Authorization: `Bearer ${u.hash.slice(1)}`, 'Content-Type': 'application/json' }, body: 'x'.repeat(200_000) }).catch((e) => e)
  assert.ok(r instanceof Error || r.status >= 400, 'refused')
  // the server still answers
  assert.equal((await fetch(`${u.origin}/`)).status, 200)
  await handlers.get('remote:disable')!({})
  assert.equal(remoteStatus().running, false)
})

test('one peer guessing the secret cannot lock the user out of their own Inbox', async () => {
  const { lockedOut, wrongSecret, authorized } = await import('../../src/main/remote')
  const attacker = '192.168.1.50'
  const phone = '192.168.1.9'

  for (let i = 0; i < 40; i++) wrongSecret(attacker)
  assert.equal(lockedOut(attacker), true, 'it still slows a guesser down')
  assert.equal(lockedOut(phone), false, "and says nothing about anyone else's requests")

  // a few wrong tries of its own (a stale link, a mistyped token) must not stick once it gets in
  for (let i = 0; i < 29; i++) wrongSecret(phone)
  assert.equal(lockedOut(phone), false)
  authorized(phone)
  for (let i = 0; i < 29; i++) wrongSecret(phone)
  assert.equal(lockedOut(phone), false, 'the earlier ones were forgotten, so 29 more are still 29')

  // and a flood of peers cannot grow the table without end
  for (let i = 0; i < 1500; i++) wrongSecret(`10.0.${Math.floor(i / 250)}.${i % 250}`)
  assert.equal(lockedOut(attacker), true, 'the peers already being counted still are')
})

test('a full table of peers whose minute is over still counts a new guesser', async (t) => {
  const { lockedOut, wrongSecret } = await import('../../src/main/remote')
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  for (let i = 0; i < 1000; i++) wrongSecret(`10.1.${Math.floor(i / 250)}.${i % 250}`)
  t.mock.timers.tick(10 * 60_000)
  for (let i = 0; i < 40; i++) wrongSecret('192.168.7.7')
  assert.equal(lockedOut('192.168.7.7'), true)
})

test('a request with the secret is served though its address is locked out', async () => {
  // every client is 127.0.0.1 in "This PC" mode: a page sending wrong secrets must not lock the user out
  const { register, wrongSecret } = await import('../../src/main/remote')
  const handlers = new Map<string, (...a: any[]) => any>()
  await register({ ipc: { handle: (ch: string, fn: any) => handlers.set(ch, fn) }, emit: () => {}, ptys: {} } as any)
  const st = await handlers.get('remote:enable')!({}, 'local')
  const u = new URL(st.url)
  for (let i = 0; i < 40; i++) wrongSecret('127.0.0.1')
  // an empty answer: past the secret it is a 400, short of it a 401 or 429
  const as = (secret: string) => fetch(`${u.origin}/api/ask`, { method: 'POST', headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' }, body: '{}' })
  try {
    assert.equal((await as('f'.repeat(48))).status, 429, 'a wrong one is slowed')
    assert.equal((await as(u.hash.slice(1))).status, 400, 'the right one is served')
    const off = await handlers.get('remote:disable')!({})
    assert.equal(off.running, false)
    const again = await handlers.get('remote:enable')!({}, 'local')
    assert.notEqual(new URL(again.url).hash, u.hash, 'Off retires the link')
  } finally {
    await handlers.get('remote:disable')!({})
  }
})

test('on Wi-Fi a link lasts a day; on Tailscale it lasts until New link', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const { register, expireLanToken, LAN_TOKEN_MS, remoteStatus } = await import('../../src/main/remote')
  const file = path.join(process.env.FLEETBOARD_HOME!, 'remote.json')
  const old = 'c'.repeat(48)
  const ctx = { ipc: { handle: () => {} }, emit: () => {}, ptys: {} } as any
  // plain HTTP: whoever saw the link once could otherwise keep it for good
  fs.writeFileSync(file, JSON.stringify({ enabled: true, network: 'lan', token: old, tokenAt: Date.now() - LAN_TOKEN_MS - 1, port: 0 }))
  await register(ctx)
  const fresh = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.notEqual(fresh.token, old, 'a day-old Wi-Fi link is replaced')
  assert.equal(expireLanToken(), false, 'and the new one is good for its own day')
  assert.equal(expireLanToken(Date.now() + LAN_TOKEN_MS + 1), true)
  fs.writeFileSync(file, JSON.stringify({ enabled: true, network: 'tailscale', token: old, tokenAt: 0, port: 0 }))
  await register(ctx)
  assert.equal(expireLanToken(), false)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).token, old, 'Tailscale is encrypted: its link is kept')
  remoteStatus()
})

test('Pause all from the phone pauses the open board, needs the secret and its own origin, and is in the Night log', async () => {
  const { register } = await import('../../src/main/remote')
  const { saveProject } = await import('../../src/main/store')
  const { read } = await import('../../src/main/journal')
  const node = (id: string) => ({ id, type: 'console', x: 0, y: 0, w: 1, h: 1, z: 1, data: { name: id, agentId: 'claude' } })
  const ws = (id: string, ids: string[]) => ({ id, name: id, nodes: ids.map(node), groups: [], wires: [], ink: [], camera: { x: 0, y: 0, zoom: 1 }, extras: {} })
  saveProject({ schema: 1, id: 'pause-all', name: 'p', path: process.env.FLEETBOARD_HOME!, activeWorkspaceId: 'w1', lastOpened: 0, extras: {}, workspaces: [ws('w1', ['a', 'mine', 'stuck', 'half']), ws('w2', ['b'])] } as any)
  const status = new Map([['a', 'working'], ['mine', 'paused'], ['stuck', 'idle'], ['b', 'needs-you'], ['half', 'working'], ['elsewhere', 'working']])
  const ptys = {
    startingIds: () => [],
    list: () => [...status.keys()].map((id) => ({ id })),
    status: (id: string) => status.get(id) ?? null,
    // the answer waits for the freezes: they take a second or more, and may fail
    pauseMany: async (ids: string[]) => {
      await new Promise((r) => setTimeout(r, 20))
      for (const id of ids) if (id !== 'stuck') status.set(id, 'paused')
      return ids.map((id) => (id === 'stuck' ? 'failed' : id === 'half' ? 'partial' : 'ok'))
    }
  }
  const handlers = new Map<string, (...a: any[]) => any>()
  const events: unknown[][] = []
  await register({ ipc: { handle: (ch: string, fn: any) => handlers.set(ch, fn) }, emit: (...e: unknown[]) => events.push(e), ptys } as any)
  const u = new URL((await handlers.get('remote:enable')!({}, 'local')).url)
  const post = (secret: string, more: Record<string, string> = {}) =>
    fetch(`${u.origin}/api/pause-all`, { method: 'POST', headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json', ...more }, body: '{}' })
  try {
    assert.equal((await post('f'.repeat(48))).status, 401)
    assert.equal((await post(u.hash.slice(1), { Origin: 'http://evil.example' })).status, 403)
    assert.equal(status.get('a'), 'working', 'refused means nothing was paused')

    const r = await post(u.hash.slice(1))
    assert.equal(r.status, 200)
    assert.deepEqual(await r.json(), { ok: false, paused: 3, notes: ['stuck could not be paused', 'half only in part: something it started is still running'], others: 1 })
    assert.equal(status.get('a'), 'paused')
    assert.equal(status.get('b'), 'paused', 'the other workspace too')
    assert.equal(status.get('elsewhere'), 'working', 'not another project’s')
    assert.deepEqual(events.filter(([ch]) => ch === 'stop:changed').at(-1), ['stop:changed', 'pause-all', { paused: ['a', 'b', 'half'], failed: ['stuck'], pausing: false }], 'the board is told which, for its Resume')
    assert.deepEqual(events.at(-1), ['remote:paused', 'pause-all'])
    const logged = read().filter((e) => e.kind === 'console.pause')
    assert.deepEqual(logged.map((e) => e.text), ['your phone paused 3 consoles; stuck could not be paused; half only in part: something it started is still running'])
  } finally {
    await handlers.get('remote:disable')!({})
  }
})

/** a CLI asking to run `npm test` */
const command = {
  reason: 'test',
  kind: 'menu',
  question: 'Would you like to run the following command?',
  lines: ['Would you like to run the following command?', '$ npm test', '1. Yes, proceed (y)', '2. No (esc)'],
  options: [{ label: 'Yes, proceed (y)', selected: true }, { label: 'No (esc)', selected: false }]
}

test('the phone is told which consoles are still pausing; to it a pause in part or not confirmed is a pause, as before', async () => {
  const { register, remoteState } = await import('../../src/main/remote')
  const doubts: Record<string, string | undefined> = { a: 'pausing', b: undefined, c: 'partial', d: 'unconfirmed' }
  const ptys = { list: () => Object.entries(doubts).map(([id, doubt]) => ({ id, agentId: 'codex', doubt })), status: () => 'paused' }
  await register({ ipc: { handle: () => {} }, emit: () => {}, ptys } as any)
  assert.deepEqual(remoteState().consoles.map((c) => [c.id, c.status, c.pausing]), [['a', 'paused', true], ['b', 'paused', false], ['c', 'paused', false], ['d', 'paused', false]])
})

test('the phone is told why a command needs the user, and nothing for a prompt that is no command', async () => {
  const { register, remoteState } = await import('../../src/main/remote')
  const prompts: Record<string, unknown> = { a: command, b: { reason: 'test', kind: 'yes-no', question: 'Continue?', lines: ['Continue?'] } }
  const ptys = { list: () => Object.keys(prompts).map((id) => ({ id, agentId: 'codex' })), status: () => 'needs-you', screen: (id: string) => ({ prompt: prompts[id] }), cwdOf: () => null, silent: () => false }
  await register({ ipc: { handle: () => {} }, emit: () => {}, ptys } as any)
  const [a, b] = remoteState().approvals
  assert.match(a!.detail ?? '', /npm test/)
  assert.equal(a!.why, 'This console is not in a team.')
  assert.equal(b!.why, undefined)
})

test("a team member's card on the phone is judged by its own team's rules, in its own folder", async (t) => {
  const fs = await import('node:fs')
  const http = (await import('node:http')).default
  const os = await import('node:os')
  const path = await import('node:path')
  const fleet = await import('../../src/main/fleet')
  const { dirs } = await import('../../src/main/paths')
  const { saveProject } = await import('../../src/main/store')
  const { definitionFingerprint, setTeamRules } = await import('../../src/main/teamrules')
  const { register, remoteState } = await import('../../src/main/remote')
  const { emptyFleet } = await import('../../src/shared/fleet')
  const folder = (script: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-remote-wt-'))
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: script } }))
    return dir
  }
  const cwds: Record<string, string> = { same: folder('node --test'), other: folder('node --test && node extra.js'), stranger: folder('node --test') }

  // teams as the app finds them on disk
  const s = emptyFleet('p', cwds.same!)
  const member = (id: string, leadId: string) => ({ id, name: id, role: 'worker' as const, leadId, agentId: 'codex', projectId: 'p', cwd: cwds[id]!, status: 'working' as const, createdAt: 0 })
  s.members = { same: member('same', 'lead'), other: member('other', 'lead'), stranger: member('stranger', 'lead-2') }
  const moved = 'x/\u202egnp.yml'
  s.ready = { leadId: 'lead', branch: 'b', summary: '', commits: 1, files: [moved], at: 0, risks: [{ flag: 'large-deletion', file: moved, why: 'removes 201 lines and adds 0' }, { flag: 'ci-config-changed', file: '.github/workflows/ci.yml', why: `moves a workflow to ${moved}, where CI does not run it` }], risksUnread: ['Not read, because git gives no text for it: x/\u202enib.a.'] }
  fs.mkdirSync(path.join(dirs.root, 'fleet'), { recursive: true })
  fs.writeFileSync(path.join(dirs.root, 'fleet', 'p.json'), JSON.stringify(s))

  let silent = false
  const ptys = { list: () => Object.keys(cwds).map((id) => ({ id, agentId: 'codex' })), status: () => 'needs-you', screen: () => ({ prompt: command }), cwdOf: (id: string) => cwds[id] ?? null, silent: () => silent, onExit: () => {}, onSpawn: () => {} }
  const ctx = { ipc: { handle: () => {}, on: () => {} }, emit: () => {}, ptys } as any
  // the fleet's own server would hold this process open: nothing here talks to it
  const create = http.createServer.bind(http) as (...a: any[]) => import('node:http').Server
  t.mock.method(http, 'createServer', (...a: any[]) => create(...a).unref())
  await fleet.register(ctx)
  fleet.stopFleetTicks()
  await register(ctx)

  setTeamRules([{ leadId: 'lead', command: 'npm test', fingerprint: definitionFingerprint(cwds.same!)! }])
  const why = Object.fromEntries(remoteState().approvals.map((a) => [a.consoleId, a.why]))
  assert.deepEqual(why, {
    same: undefined,
    other: 'The files that define this command differ from the ones you allowed it with.',
    stranger: 'No team rule covers this command.'
  })
  silent = true
  assert.equal(remoteState().approvals[0]!.why, 'Your rule for the team would allow this, but no reaction to the last answer has been seen.')

  // and the names on the team's Ready card are written there as on the computer
  saveProject({ schema: 1, id: 'p', name: 'p', path: cwds.same!, activeWorkspaceId: 'w', lastOpened: 0, extras: {}, workspaces: [{ id: 'w', name: 'W', nodes: [], groups: [], wires: [], ink: [], camera: { x: 0, y: 0, zoom: 1 }, extras: {} }] } as any)
  assert.deepEqual(remoteState().ready?.risks.map((r) => [r.file, r.why]), [['x/\\u{202e}gnp.yml', 'removes 201 lines and adds 0'], ['.github/workflows/ci.yml', 'moves a workflow to x/\\u{202e}gnp.yml, where CI does not run it']])
  assert.deepEqual(remoteState().ready?.risksUnread, ['Not read, because git gives no text for it: x/\\u{202e}nib.a.'])
})
