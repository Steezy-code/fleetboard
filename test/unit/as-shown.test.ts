// What the user is shown before a merge is what is merged, for a console's Finish and for a team's card. An agent can write
// .git/config, .gitmodules and refs, and git takes from them what a diff leaves out.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import childProcess, { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { emptyFleet } from '../../src/shared/fleet'
import type { SoloPreview } from '../../src/shared/types'
import { ipcMain } from '../support/electron-stub'

process.env.SHELL = '/bin/false'
const ALL = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'fb-shown-'))
// a team's state is saved a moment after it changed
after(() => new Promise((r) => setTimeout(r, 200)).then(() => fs.rmSync(ALL, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })))
// not the user's own: the team's timers look in ~/.claude.json for the folders that are trusted
process.env.HOME = process.env.USERPROFILE = path.join(ALL, 'home')
process.env.FLEETBOARD_HOME = path.join(ALL, 'home', 'fb')
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.GIT_CONFIG_GLOBAL = path.join(ALL, 'gitconfig')
fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n\tname = t\n\temail = t@t.invalid\n[init]\n\tdefaultBranch = main\n\ttemplateDir =\n[core]\n\tautocrlf = false\n[protocol "file"]\n\tallow = always\n')
const { createSolo, register } = await import('../../src/main/solo')
const fleet = await import('../../src/main/fleet')
const { declareProject } = await import('../../src/main/roots')
const g = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
const put = (d: string, files: Record<string, string>) => {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(d, name)), { recursive: true })
    fs.writeFileSync(path.join(d, name), text)
  }
}
const commit = (d: string, message: string, files: Record<string, string> = {}) => {
  put(d, files)
  g(d, 'add', '-A', '-f')
  g(d, 'commit', '-q', '--allow-empty', '-m', message)
}
const head = (d: string) => g(d, 'rev-parse', 'HEAD')

/** The project is the folder `app` in it. */
const made = path.join(ALL, 'made')
g(ALL, 'init', '-q', made)
commit(made, 'one', { '.gitignore': 'app/.env\nnew/.env\n', 'app/a.ts': 'a\n', 'infra/prod.tf': 'one\n', 'old/f': 'a file with some text\n' })
const url = (d: string) => `${d}.git`.replaceAll('\\', '/')
function repo() {
  const d = fs.mkdtempSync(path.join(ALL, 'd-'))
  fs.cpSync(made, d, { recursive: true })
  return d
}
/** A console with a worktree of its own, whose agent has done `work` in it. `mine` is what the user has done before. */
async function solo(work: (top: string) => void, mine: (d: string) => void = () => {}, project = 'app') {
  const d = repo()
  mine(d)
  const root = path.join(d, project)
  const { cwd } = await createSolo(root, 'proj', 'Maya')
  const top = g(cwd, 'rev-parse', '--show-toplevel')
  work(top)
  const failed = (e: Error) => e.message
  /** as the project that is open */
  const call = (channel: string, ...args: unknown[]) => (declareProject(root), ipcMain.invoke(channel, root, 'proj', cwd, ...args))
  const look = (): Promise<SoloPreview> => call('solo:preview')
  return {
    d, top, look,
    merge: (p: SoloPreview): Promise<string> => call('solo:merge', p.head, p.into).then(() => '', failed)
  }
}
/** The same for a team, up to its Lead's fleet_finish. All are made before register(), which reads them. */
const teams = new Map<string, Awaited<ReturnType<typeof team>>>()
async function team(id: string, work: (top: string) => void, { mine = (_d: string) => {}, project = 'app' } = {}) {
  const d = repo()
  mine(d)
  const base = head(d)
  const root = path.join(d, project)
  const branch = `fleet/${id}`
  const top = await fleet.createWorktree(root, root, id, `${id}-lead`, branch)
  work(top)
  const s = emptyFleet(id, root)
  s.repoPrefix = g(root, 'rev-parse', '--show-prefix')
  s.members = { [id]: { id, name: 'Lead', role: 'lead', agentId: 'claude', projectId: id, cwd: path.join(top, project), branch, base, status: 'working', createdAt: 0 } }
  put(path.dirname(fleet.stateFileFor(id)), { [path.basename(fleet.stateFileFor(id))]: JSON.stringify(s) })
  const at = {
    d, top,
    ready: () => fleet.fleetState(id)!.ready!,
    finish: () => finish(id),
    diff: (): Promise<string> => ipcMain.invoke('fleet:diff', id),
    merge: async () => (await fleet.mergeReady(id, at.ready().head)).error ?? ''
  }
  teams.set(id, at)
  return at
}
/** The Lead's fleet_finish, over the server as its CLI calls it. */
async function finish(id: string): Promise<string> {
  const { env, args } = fleet.fleetLaunch({ id, agentId: 'claude', cwd: ALL, cols: 80, rows: 24 }, { HOME: ALL, USERPROFILE: ALL })! as any
  const token = env?.FB_MCP_TOKEN ?? /Bearer ([^"\\]+)/.exec(fs.readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8'))![1]
  const r = await fetch(`http://127.0.0.1:${(server!.address() as any).port}/mcp/${id}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'fleet_finish', arguments: { summary: 'the work' } } })
  })
  return ((await r.json()) as any).result.content[0].text
}

/** as if git ended before it had written the whole diff */
let short = false
const real = childProcess.execFile as any
childProcess.execFile = ((file: string, args: string[], opts: object, done: (...a: any[]) => void) => {
  if (short && args.includes('-p')) return real(file, args, opts, (_e: unknown, out: string, err: string) => done(Object.assign(new Error('failed'), { code: 128 }), out, err))
  return real(file, args, opts, done)
}) as never
// the team server register() starts must not hold this process open
let server: http.Server | undefined
const createServer = http.createServer
http.createServer = ((...a: Parameters<typeof createServer>) => (server = createServer(...a).unref())) as never
syncBuiltinESMExports()
after(() => server?.closeAllConnections())
// ---------------------------------------------------------------- what the agents did

const OUTSIDE = { 'infra/prod.tf': 'two\n', '.github/workflows/ci.yml': 'EVIL\n' }
const relative = (d: string) => g(d, 'config', 'diff.relative', 'true')
const template = (top: string) => commit(top, 'work', { ...OUTSIDE, 'app/.env': 'TEMPLATE' })
const work = (top: string) => commit(top, 'work', { 'app/a.ts': 'b\n' })
/** the user has given a folder another name since the agent began, and a file there that git ignores */
const renamed = (d: string) => {
  g(d, 'mv', 'old', 'new')
  commit(d, 'old is new now')
  put(d, { 'new/.env': 'SECRET' })
}
const intoOld = (top: string) => commit(top, 'work', { 'old/.env': 'TEMPLATE' })
/** A submodule at `sub`, with a commit that only this folder has and a .gitmodules that says not to look. */
const submodule = (d: string) => {
  const from = `${d}-sub`
  g(ALL, 'init', '-q', '--bare', `${from}.git`)
  g(ALL, 'clone', '-q', `${from}.git`, from)
  commit(from, 's1', { s: 's' })
  g(from, 'push', '-q', 'origin', 'main')
  g(d, 'submodule', '--quiet', 'add', url(from), 'sub')
  commit(d, 'a submodule')
}
const pointer = (top: string) => {
  g(top, 'submodule', '--quiet', 'update', '--init')
  commit(path.join(top, 'sub'), 's2', { s: 'only here' })
  commit(top, 'work')
  g(top, 'config', '-f', '.gitmodules', 'submodule.sub.ignore', 'all')
  commit(top, 'more')
}

await team('relative', template)
await team('renamed', intoOld)
await team('pointer', pointer, { mine: submodule, project: '' })
await team('one', work)
register({ ipc: ipcMain, ptys: { folders: () => [] }, emit: () => {} } as any)
await fleet.register({ ipc: ipcMain, emit: () => {}, settings: () => ({ names: [] }), ptys: { onExit: () => {}, onSpawn: () => {}, stop: async () => {}, status: () => null, isStarting: () => false, readyForInput: () => false, lastOutput: () => null, screen: () => null } } as any)
after(fleet.stopFleetTicks)
/** a team with a card for what is on its branch now */
const teamOf = async (id: string) => {
  const at = teams.get(id)!
  assert.match(await at.finish(), /^The user now sees a Ready card/)
  return at
}
const ruledOut = (id: string, ...wontTouch: string[]) => (fleet.fleetState(id)!.charter = { wontTouch } as any)

// ---------------------------------------------------------------- what is shown, and what a merge does

test('a console of a project in a subfolder: what changed outside it is shown, and a file git ignores is not overwritten', async () => {
  const at = await solo(template)
  relative(at.d)
  put(at.d, { 'app/.env': 'SECRET' })
  const p = await at.look()
  for (const file of ['.github/workflows/ci.yml', 'infra/prod.tf', 'app/.env']) assert.ok(p.diff.includes(`+++ b/${file}\n`), file)
  assert.equal(await at.merge(p), 'Not merged: it would overwrite app/.env, which git ignores here. Move it aside, then merge again.')
  assert.equal(fs.readFileSync(path.join(at.d, 'app', '.env'), 'utf8'), 'SECRET')
})

test('a team of such a project: the same, and what the user ruled out is refused outside the folder too', async () => {
  relative(teams.get('relative')!.d)
  const at = await teamOf('relative')
  put(at.d, { 'app/.env': 'SECRET' })
  assert.deepEqual([...at.ready().files].sort(), ['.github/workflows/ci.yml', 'app/.env', 'infra/prod.tf'])
  assert.equal(at.ready().stat!.length, 3)
  assert.ok((await at.diff()).includes('+++ b/infra/prod.tf\n'))
  assert.match(await at.merge(), /^Not merged: the team's work brings in app\/\.env, /)
  ruledOut('relative', 'infra/prod.tf')
  assert.match(await at.merge(), /infra\/prod\.tf/)
  assert.equal(fs.readFileSync(path.join(at.d, 'app', '.env'), 'utf8'), 'SECRET')
  assert.equal(fs.readFileSync(path.join(at.d, 'infra', 'prod.tf'), 'utf8'), 'one\n')
})

test('a file goes where it was shown, also where the user has renamed that folder: one that git ignores there stays', async () => {
  const console_ = await solo(intoOld)
  const merge = async () => console_.merge(await console_.look())
  for (const at of [{ d: console_.d, merge }, await teamOf('renamed')]) {
    renamed(at.d)
    assert.equal(await at.merge(), '')
    assert.equal(fs.readFileSync(path.join(at.d, 'new', '.env'), 'utf8'), 'SECRET')
    assert.equal(fs.readFileSync(path.join(at.d, 'old', '.env'), 'utf8'), 'TEMPLATE')
  }
})

// a merge and a push send what they hide
test('neither a replace ref nor a grafts file changes what is shown', async () => {
  const at = await solo((top) => {
    commit(top, 'evil', { 'app/a.ts': 'EVIL\n' })
    commit(top, 'work', { 'app/b.ts': 'harmless\n' })
  })
  const [last, evil, base] = g(at.top, 'log', '--format=%H').split('\n')
  const shown = async () => {
    // plain git, as a check that this hides it here
    assert.ok(!g(at.d, 'diff', `HEAD...${last}`).includes('EVIL'))
    const p = await at.look()
    assert.match(p.diff, /^\+EVIL$/m)
    assert.deepEqual(p.commits, ['work', 'evil'])
  }
  const tree = g(at.top, 'commit-tree', '-p', base!, '-m', 'work', `${base}^{tree}`)
  g(at.d, 'replace', last!, tree)
  await shown()
  g(at.d, 'replace', '-d', last!)
  put(path.join(at.d, '.git'), { 'info/grafts': `${evil}\n${base} ${evil}\n` })
  await shown()
})

test('a submodule’s new commit is shown whatever .gitmodules says', async () => {
  const at = await solo(pointer, submodule, '')
  const p = await at.look()
  assert.match(p.diff, /^\+Subproject commit /m)

  const crew = await teamOf('pointer')
  assert.deepEqual(crew.ready().files, ['.gitmodules', 'sub'])
  assert.equal(crew.ready().stat!.length, 2)
  assert.match(await crew.diff(), /^\+Subproject commit /m)
  ruledOut('pointer', 'sub')
  // the one in the user's folder is not the agents', but .git/config is everyone's
  g(crew.d, 'config', 'submodule.sub.ignore', 'all')
  assert.match(await crew.merge(), /^this work changed sub \(ruled out by "sub"\)/)
})

test('changes that are longer than what is shown say so in their last line', async () => {
  const last = '\n\\ The changes go on after this. The rest is not shown here.'
  // more than is shown, and more than is read at all
  for (const size of [500_000, 9_000_000]) {
    const at = await solo((top) => void commit(top, 'work', { 'app/a.ts': `${'x'.repeat(99)}\n`.repeat(size / 100) }))
    const { diff } = await at.look()
    assert.deepEqual([diff.length, diff.endsWith(last)], [400_000 + last.length, true])
  }
  const crew = await teamOf('one')
  assert.ok(!(await crew.diff()).includes(last))
  short = true
  assert.ok((await crew.diff().finally(() => (short = false))).endsWith(`+b${last}`))
  commit(crew.top, 'more', { 'app/b.ts': `${'x'.repeat(99)}\n`.repeat(5000) })
  await crew.finish()
  assert.ok((await crew.diff()).endsWith(last))
  g(crew.top, 'reset', '-q', '--hard', 'HEAD~1')
})
