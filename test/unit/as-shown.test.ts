// What is merged or pushed is what the user was shown, for a console's Finish and for a team's card. An agent can write
// .git/config, .gitmodules and refs, and git takes from them what a diff leaves out, what a push adds and where it goes.
import { after, test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import childProcess, { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { emptyFleet } from '../../src/shared/fleet'
import { reviewReady, RISKS_PARTIAL } from '../../src/shared/mergeReview'
import type { SoloPreview } from '../../src/shared/types'
import { ipcMain } from '../support/electron-stub'

process.env.SHELL = '/bin/false'
const ALL = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'fb-shown-'))
// the team server that register() starts keeps a connection for ten minutes, and this process with it. Closed before the
// clean-up, as no hook runs after one that has failed
let server: http.Server | undefined
after(() => server?.closeAllConnections())
// a team's state is saved a moment after it changed
after(() => new Promise((r) => setTimeout(r, 200)).then(() => fs.rmSync(ALL, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })))
// not the user's own: the team's timers look in ~/.claude.json for the folders that are trusted
process.env.HOME = process.env.USERPROFILE = path.join(ALL, 'home')
process.env.FLEETBOARD_HOME = path.join(ALL, 'home', 'fb')
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.GIT_CONFIG_GLOBAL = path.join(ALL, 'gitconfig')
fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n\tname = t\n\temail = t@t.invalid\n[init]\n\tdefaultBranch = main\n\ttemplateDir =\n[core]\n\tautocrlf = false\n[protocol "file"]\n\tallow = always\n')
// something for the app to find where gh is not installed; it is never started
const bin = path.join(ALL, 'bin')
fs.mkdirSync(bin)
fs.writeFileSync(path.join(bin, process.platform === 'win32' ? 'gh.exe' : 'gh'), '', { mode: 0o755 })
process.env.PATH = bin + path.delimiter + process.env.PATH

const { createSolo, register } = await import('../../src/main/solo')
const fleet = await import('../../src/main/fleet')
const { linkInTheWay, submoduleInTheWay } = fleet
const { systemProgram } = await import('../../src/main/platform')
const { read } = await import('../../src/main/journal')
const { declareProject } = await import('../../src/main/roots')
const { git, strayFolder, workTree } = await import('../../src/main/run')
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

/** A repository whose first commit is on origin. The project is the folder `app` in it. */
const made = path.join(ALL, 'made')
g(ALL, 'init', '-q', made)
g(ALL, 'init', '-q', '--bare', `${made}.git`)
commit(made, 'one', { '.gitignore': 'app/.env\nnew/.env\n', 'app/a.ts': 'a\n', 'infra/prod.tf': 'one\n', 'old/f': 'a file with some text\n' })
const url = (d: string) => `${d}.git`.replaceAll('\\', '/')
g(made, 'remote', 'add', 'origin', url(made))
g(made, 'push', '-q', 'origin', 'main')
function repo() {
  const d = fs.mkdtempSync(path.join(ALL, 'd-'))
  const remote = `${d}.git`
  fs.cpSync(made, d, { recursive: true })
  fs.cpSync(`${made}.git`, remote, { recursive: true })
  const config = path.join(d, '.git', 'config')
  fs.writeFileSync(config, fs.readFileSync(config, 'utf8').replace(url(made), url(d)))
  return { d, remote }
}
const branches = (remote: string) => g(remote, 'for-each-ref', '--format=%(refname:short)').split('\n').filter((b) => b !== 'main')

/** A console with a worktree of its own, whose agent has done `work` in it. `mine` is what the user has done before. */
async function solo(work: (top: string) => void, mine: (d: string) => void = () => {}, project = 'app') {
  const { d, remote } = repo()
  mine(d)
  const root = path.join(d, project)
  const { cwd, branch } = await createSolo(root, 'proj', 'Maya')
  const top = g(cwd, 'rev-parse', '--show-toplevel')
  work(top)
  const failed = (e: Error) => e.message
  /** as the project that is open */
  const call = (channel: string, ...args: unknown[]) => (declareProject(root), ipcMain.invoke(channel, root, 'proj', cwd, ...args))
  const look = (): Promise<SoloPreview> => call('solo:preview')
  return {
    d, remote, top, branch, look,
    merge: (p: SoloPreview): Promise<string> => call('solo:merge', p.branch, p.head, p.into, p.onto).then(() => '', failed),
    push: (p: SoloPreview): Promise<string> => call('solo:pr', p.branch, p.head, p.into, p.onto, 'title', 'body').then((r) => r.url, failed)
  }
}
/** The same for a team, up to its Lead's fleet_finish. All are made before register(), which reads them. */
const teams = new Map<string, Awaited<ReturnType<typeof team>>>()
async function team(id: string, work: (top: string) => void, { mine = (_d: string) => {}, project = 'app' } = {}) {
  const { d, remote } = repo()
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
    d, remote, top, branch, id,
    ready: () => fleet.fleetState(id)!.ready!,
    finish: () => tool(id, 'fleet_finish', { summary: 'the work' }),
    diff: (): Promise<string> => ipcMain.invoke('fleet:diff', id),
    merge: async () => (await fleet.mergeReady(id, at.ready().head)).error ?? '',
    ask: () => ipcMain.invoke('fleet:beforePr', id),
    push: async (card = at.ready().head, into = 'main'): Promise<string> => {
      const r = await ipcMain.invoke('fleet:openPr', id, card, into)
      return r.error ?? r.url
    }
  }
  teams.set(id, at)
  return at
}
/** A tool that the Lead calls, over the server as its CLI does. */
async function tool(id: string, name: string, args: object): Promise<string> {
  const { env, args: argv } = fleet.fleetLaunch({ id, agentId: 'claude', cwd: ALL, cols: 80, rows: 24 }, { HOME: ALL, USERPROFILE: ALL })! as any
  const token = env?.FB_MCP_TOKEN ?? /Bearer ([^"\\]+)/.exec(fs.readFileSync(argv[argv.indexOf('--mcp-config') + 1], 'utf8'))![1]
  const r = await fetch(`http://127.0.0.1:${(server!.address() as any).port}/mcp/${id}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  })
  return ((await r.json()) as any).result.content[0].text
}

/** What gh answers, which is not started: it would ask GitHub. What it was asked is in `asked`. */
let asked: string[][] = []
type Answer = [code: number, stdout: string, stderr: string]
const OPENED: Answer = [0, 'https://example.invalid/pull/1\n', '']
let gh = OPENED
/** as if git ended before it had written the whole diff */
let short = false
/** what an agent that watches does right before git is started with these arguments, in that folder */
let watching: ((args: string[], cwd: string) => void) | null = null
/** and once, right after its merge or revert has ended. The next call can be too soon: the app asks git things about other folders at any time */
let ended: (() => void) | null = null
const real = childProcess.execFile as any
childProcess.execFile = ((file: string, args: string[], opts: { cwd: string }, then: (...a: any[]) => void) => {
  watching?.(args, opts.cwd)
  const done = (...a: any[]) => {
    const now = args.includes('--no-ff') || args.includes('revert') ? ended : null
    if (now) ended = null
    now?.()
    then(...a)
  }
  if (short && args.includes('-p')) return real(file, args, opts, (_e: unknown, out: string, err: string) => done(Object.assign(new Error('failed'), { code: 128 }), out, err))
  if (!/^gh(\.exe)?$/.test(path.basename(file))) return real(file, args, opts, done)
  asked.push(args)
  const [code, out, err] = gh
  return setImmediate(done, code ? Object.assign(new Error('failed'), { code }) : null, out, err)
}) as never
// the team server register() starts must not hold this process open
const createServer = http.createServer
http.createServer = ((...a: Parameters<typeof createServer>) => (server = createServer(...a).unref())) as never
syncBuiltinESMExports()
const saysGh = (t: TestContext, answer: Answer) => {
  asked = []
  gh = answer
  t.after(() => void (gh = OPENED))
}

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
  g(d, 'push', '-q', 'origin', 'main')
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
for (const id of ['one', 'two', 'waits']) await team(id, work)
const release = (d: string) => void g(d, 'checkout', '-q', '-b', 'release/1.2')
await team('merges', work, { mine: release })
const anew = (top: string) => commit(top, 'work', { 'other/new.txt': 'by an agent' })
await team('stray', anew)
for (const id of ['undoes', 'elsewhere']) await team(id, (top) => commit(top, 'work', { 'app/b.ts': 'b\n' }))
await team('names', (top) => commit(top, 'work', { ' first.md': 'a\n', 'Entwürfe/Größe.md': 'a\n', 'app/b.ts': 'b\n' }))
/** a key in one commit, and out of the files again in the next */
const leaked = (top: string) => {
  commit(top, 'a key', { 'app/a.ts': `const k = "${'AKIA' + 'A1B2'.repeat(4)}"\n` })
  commit(top, 'cleaned up', { 'app/a.ts': 'const k = process.env.KEY\n' })
}
await team('history', leaked)
await team('twice', work)
for (const id of ['old', 'back', 'reports']) await team(id, work)
const fileForSub = (top: string) => {
  g(top, 'rm', '-q', '--cached', 'sub')
  fs.rmSync(path.join(top, 'sub'), { recursive: true, force: true })
  commit(top, 'work', { sub: 'by an agent' })
}
await team('sub', fileForSub, { mine: submodule, project: '' })
/** What this work and the user's change both, with git writing neither: one is gone here, and one has another name in each. */
const clashing = (d: string) => commit(d, 'before', { 'gone.txt': 'one\ntwo\nthree\nfour\n', 'moved.txt': 'a\nb\nc\nd\ne\n' })
const clash = (top: string) => {
  g(top, 'rm', '-q', 'gone.txt')
  g(top, 'mv', 'moved.txt', 'theirs.txt')
  commit(top, 'work')
}
await team('clash', clash, { mine: clashing, project: '' })
await team('halves', (top) => {
  g(top, 'rm', '-q', '-r', 'x')
  commit(top, 'work', { 'a.txt': 'theirs\n', x: 'theirs\n' })
}, { mine: (d) => commit(d, 'before', { 'a.txt': 'a\n', 'x/gone.txt': 'g\n', 'x/held/m.txt': 'm\n', 'x/z.txt': 'z\n' }), project: '' })
/** A file that a merge driver mends, as a lock file is: the user has changed it since, and so has the work. */
const LOCK = 'app/deps.lock'
const locked = (d: string) => commit(d, 'before', { [LOCK]: 'base\n' })
await team('locks', (top) => commit(top, 'work', { [LOCK]: 'theirs\n' }), { mine: locked, project: '' })
await team('amid', work, { mine: submodule, project: '' })
for (const id of ['drives', 'squashed', 'late']) await team(id, (top) => commit(top, 'work', { 'app/b.ts': 'b\n' }))
/** the worktree of a worker in that team */
const ada = await fleet.createWorktree(teams.get('reports')!.top, ALL, 'reports', 'reports-ada', 'fleet/reports-ada')
{
  const file = fleet.stateFileFor('reports')
  const s = JSON.parse(fs.readFileSync(file, 'utf8'))
  s.members.ada = { ...s.members.reports, id: 'ada', name: 'Ada', role: 'worker', leadId: 'reports', cwd: ada, branch: 'fleet/reports-ada' }
  fs.writeFileSync(file, JSON.stringify(s))
}
/** a console for the tests that leave it as it was */
const plain = await solo(work)
/** how long it takes to end a console */
let stopping = Promise.resolve()
register({ ipc: ipcMain, ptys: { folders: () => [] }, emit: () => {} } as any)
await fleet.register({ ipc: ipcMain, emit: () => {}, settings: () => ({ names: [] }), ptys: { onExit: () => {}, onSpawn: () => {}, stop: () => stopping, status: () => null, isStarting: () => false, readyForInput: () => false, lastOutput: () => null, screen: () => null } } as any)
after(fleet.stopFleetTicks)
;(await import('../../src/main/git')).register({ ipc: ipcMain as any, win: () => null, ptys: null as any, settings: () => ({}) as any, emit: () => {} })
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
  assert.equal(await at.merge(p), 'Not merged: it would overwrite app/.env, which git does not track here. Move it aside, then merge again.')
  assert.equal(fs.readFileSync(path.join(at.d, 'app', '.env'), 'utf8'), 'SECRET')
})

test('a team of such a project: the same, and what the user ruled out is refused outside the folder too', async () => {
  relative(teams.get('relative')!.d)
  const at = await teamOf('relative')
  put(at.d, { 'app/.env': 'SECRET' })
  assert.deepEqual([...at.ready().files].sort(), ['.github/workflows/ci.yml', 'app/.env', 'infra/prod.tf'])
  assert.equal(at.ready().stat!.length, 3)
  assert.ok((await at.diff()).includes('+++ b/infra/prod.tf\n'))
  // and in what the card says is worth a look, each with its own part of the diff
  assert.deepEqual(at.ready().risks!.map((r) => [r.flag, r.file]), [['ci-config-changed', '.github/workflows/ci.yml']])
  const one: string = await ipcMain.invoke('fleet:diff', at.id, at.ready().risks![0]!.file)
  assert.match(one, /^\+EVIL$/m)
  assert.ok(!one.includes('infra/prod.tf'))
  assert.match(await at.merge(), /^Not merged: the team's work would overwrite app\/\.env, which git does not track here, /)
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

// a push does not know of either, and sends what they hide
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

test('a team’s card names a file with an umlaut, or a space at its start, as it is, and marks it where the user ruled it out', async () => {
  const at = await teamOf('names')
  assert.deepEqual([at.ready().files, at.ready().stat!.map((f) => f.path)], [[' first.md', 'Entwürfe/Größe.md', 'app/b.ts'], [' first.md', 'Entwürfe/Größe.md', 'app/b.ts']])
  ruledOut('names', 'Entwürfe')
  assert.deepEqual(reviewReady(fleet.fleetState('names')!)!.flags, [{ path: 'Entwürfe/Größe.md', outside: false, excluded: 'Entwürfe' }])
})

test('a secret that a later commit of the team took out is on the card, and its row shows the commit that has it', async () => {
  const at = await teamOf('history')
  const [risk, ...rest] = at.ready().risks!
  assert.deepEqual([risk!.flag, risk!.file, rest.length], ['secrets-in-history', 'app/a.ts', 0])
  const shown = (commit?: string): Promise<string> => ipcMain.invoke('fleet:diff', at.id, risk!.file, commit)
  assert.doesNotMatch(await shown(), /AKIA/)
  assert.match(await shown(risk!.commit), /^\+const k = "AKIA/m)
  // only a commit that the card names
  assert.equal(await shown(head(at.top)), '')
  assert.equal(await at.merge(), '', 'it says where to look, and stops nothing')
})

test('and so it is where the two have more than one commit in common, and what is shown is what the merge makes: for a console and on a card', async () => {
  const at = await solo(work)
  const crew = teams.get('twice')!
  for (const { d, top } of [at, crew]) {
    eachOther(d, top)
    leaked(top)
    // newer than the work, and none of it
    commit(d, 'mine', { '.github/workflows/ci.yml': 'mine\n' })
  }
  await teamOf('twice')
  const { range, risks, risksUnread } = crew.ready()
  // the files alone, which have no history
  assert.equal(g(crew.d, 'cat-file', '-t', range!.split('..')[1]!), 'tree')
  const p = await at.look()
  for (const [what, { top }] of [[{ risks, risksUnread }, crew], [p, at]] as const)
    assert.deepEqual([what.risks!.map((r) => [r.flag, r.file, r.commit]), what.risksUnread], [[['secrets-in-history', 'app/a.ts', g(top, 'rev-parse', 'HEAD~1')]], []])
  assert.equal(await at.merge(p), '')
  assert.equal(await crew.merge(), '')
})

test('a submodule’s new commit is shown whatever .gitmodules says, and a push takes along nothing of the submodule', async () => {
  const at = await solo((top) => {
    pointer(top)
    // on no branch there, as the release of a library can be
    g(path.join(top, 'sub'), 'tag', 'v1')
    g(path.join(top, 'sub'), 'push', '-q', 'origin', 'v1')
    commit(path.join(top, 'sub'), 'more of it')
  }, submodule, '')
  // as a user has it who wants a push to bring the submodules along
  g(at.d, 'config', 'submodule.recurse', 'true')
  g(at.d, 'config', 'push.recurseSubmodules', 'on-demand')
  const p = await at.look()
  assert.match(p.diff, /^\+Subproject commit /m)
  assert.equal(await at.push(p), OPENED[1].trim())
  assert.deepEqual([branches(at.remote), g(`${at.d}-sub.git`, 'log', '--all', '--topo-order', '--format=%s').split('\n')], [[at.branch], ['s2', 's1']])

  const crew = await teamOf('pointer')
  assert.deepEqual(crew.ready().files, ['.gitmodules', 'sub'])
  assert.equal(crew.ready().stat!.length, 2)
  assert.match(await crew.diff(), /^\+Subproject commit /m)
  ruledOut('pointer', 'sub')
  // the one in the user's folder is not the agents', but .git/config is everyone's
  g(crew.d, 'config', 'submodule.sub.ignore', 'all')
  assert.match(await crew.merge(), /^this work changed sub \(ruled out by "sub"\)/)
  // one that no remote has is not pushed either, and the changes say which it is
  g(crew.d, 'config', 'push.recurseSubmodules', 'on-demand')
  assert.equal(await crew.push(), OPENED[1].trim())
  assert.deepEqual([branches(crew.remote), g(`${crew.d}-sub.git`, 'log', '--all', '--format=%s')], [[crew.branch], 's1'])
})

/** A merge in `top`, into a branch for which .git/config says how: a conflict stays one, and else the work comes in. */
async function plainMerge(top: string, merge: () => Promise<string>, conflict: RegExp) {
  const own = `branch.${g(top, 'symbolic-ref', '--short', 'HEAD')}.mergeOptions`
  const ways = [[own, '-X theirs'], [own, '-s ours'], ['pull.twohead', 'ours'], ['merge.default', 'union']] as const
  const before = head(top)
  commit(top, 'mine', { 'app/a.ts': 'mine\n' })
  const mine = head(top)
  for (const [key, value] of ways) {
    g(top, 'config', key, value)
    assert.match(await merge(), conflict, `${key} = ${value}`)
    assert.deepEqual([head(top), g(top, 'status', '--porcelain'), fs.readFileSync(path.join(top, 'app', 'a.ts'), 'utf8')], [mine, '', 'mine\n'])
    g(top, 'config', '--unset', key)
  }
  g(top, 'reset', '-q', '--hard', before)
  // with `-s ours`, the last of its two, for this branch
  for (const [key, value] of ways) g(top, 'config', key, value)
  const said = await merge()
  assert.equal(fs.readFileSync(path.join(top, 'app', 'a.ts'), 'utf8'), 'b\n')
  assert.equal(g(top, 'log', '-1', '--format=%P').split(' ').length, 2)
  return said
}

test('a merge goes by no option in a config that settles a conflict without a word, or leaves the work out', async () => {
  const at = await solo(work, release)
  assert.equal(await plainMerge(at.d, async () => at.merge(await at.look()), /^Not merged: it would end in a conflict in app\/a\.ts\. /), '')

  // a worker's branch into the Lead's
  const crew = teams.get('merges')!
  g(crew.top, 'branch', 'worker')
  g(crew.top, 'reset', '-q', '--hard', 'HEAD~1')
  const { members } = fleet.fleetState('merges')!
  members.w = { ...members.merges!, id: 'w', name: 'Worker', role: 'worker', leadId: 'merges', cwd: ALL, branch: 'worker' }
  assert.match(await plainMerge(crew.top, () => tool('merges', 'fleet_merge', { worker: 'Worker' }), /^Merge failed; conflicts in: app\/a\.ts\./), /^Merged Worker's work into fleet\/merges: /)
  // and the Lead's into the user's
  await teamOf('merges')
  assert.equal(await plainMerge(crew.d, crew.merge, /^Not merged: it would end in a conflict in app\/a\.ts\. /), '')
})

// git started it, and to take it back put each file in a conflict back as the last commit has it
test('a merge that would end in a conflict is not started: an edit that is not committed stays, for the user and for a Lead', async () => {
  const edits = { 'gone.txt': 'one\ntwo\nthree\nfour\nmine\nan edit\n', 'mine.txt': 'a\nb\nc\nd\ne\nan edit\n' }
  const refused = async (d: string, merge: () => Promise<string>, says: string) => {
    put(d, { 'gone.txt': 'one\ntwo\nthree\nfour\nmine\n' })
    g(d, 'mv', 'moved.txt', 'mine.txt')
    commit(d, 'mine')
    put(d, edits)
    const mine = head(d)
    assert.equal(await merge(), says)
    assert.deepEqual([head(d), g(d, 'status', '--porcelain')], [mine, 'M gone.txt\n M mine.txt'])
    for (const [name, text] of Object.entries(edits)) assert.equal(fs.readFileSync(path.join(d, name), 'utf8'), text, name)
    g(d, 'reset', '-q', '--hard', 'HEAD~1')
  }
  const names = 'gone.txt, mine.txt, moved.txt, theirs.txt'
  const at = await solo(clash, clashing, '')
  const p = await at.look()
  await refused(at.d, async () => at.merge(await at.look()), `Not merged: it would end in a conflict in ${names}. Your checkout is as it was. Have the agent merge main into its branch and settle that there, then look again.`)
  assert.equal(await at.merge(p), '')

  const crew = teams.get('clash')!
  g(crew.top, 'branch', 'worker')
  g(crew.top, 'reset', '-q', '--hard', 'HEAD~1')
  const { members } = fleet.fleetState('clash')!
  members.w = { ...members.clash!, id: 'w', name: 'Worker', role: 'worker', leadId: 'clash', cwd: ALL, branch: 'worker' }
  const lead = () => tool('clash', 'fleet_merge', { worker: 'Worker' })
  await refused(crew.top, lead, `Merge failed; conflicts in: ${names}. Ask Worker to fix it with fleet_send.`)
  // a merge that the Lead has begun itself, and settled for its own files: git refuses another, and nobody takes this one back
  g(crew.top, 'merge', '-q', '--no-ff', '--no-commit', '-s', 'ours', 'worker')
  assert.equal(await lead(), 'Not merged: your worktree is in the middle of a merge. Finish or abort it, then merge again.')
  g(crew.top, 'rev-parse', '--verify', 'MERGE_HEAD')
  g(crew.top, 'merge', '--abort')
  // nor does git write over a file there that it ignores
  put(crew.d, { '.git/info/exclude': 'theirs.txt\n' })
  put(crew.top, { 'theirs.txt': 'mine' })
  assert.equal(await lead(), 'Not merged: it would overwrite theirs.txt, which git does not track here. Move it aside, then merge again.')
  assert.equal(fs.readFileSync(path.join(crew.top, 'theirs.txt'), 'utf8'), 'mine')
  fs.rmSync(path.join(crew.top, 'theirs.txt'))
  assert.match(await lead(), /^Merged Worker's work /)
  await teamOf('clash')
  await refused(crew.d, crew.merge, `Not merged: it would end in a conflict in ${names}. Your checkout is as it was. Have the team merge main into its branch, settle that there and finish again. The work stays on ${crew.branch}.`)
  assert.equal(await crew.merge(), '')
})

test('a merge that git could not finish after all is taken back, and it is said where that did not work', async (t) => {
  t.after(() => (watching = null))
  const crew = teams.get('late')!
  g(crew.top, 'branch', 'lates')
  const { members } = fleet.fleetState('late')!
  members.w = { ...members.late!, id: 'w', name: 'Worker', role: 'worker', leadId: 'late', cwd: ALL, branch: 'lates' }
  await teamOf('late')
  g(crew.top, 'reset', '-q', '--hard', 'HEAD~1')
  /** someone commits right before the merge, after every question, and with `held` another git is at work as it is taken back */
  const meanwhile = async (top: string, merge: () => Promise<string>, held: boolean) => {
    const was = head(top)
    const lock = path.resolve(top, g(top, 'rev-parse', '--git-path', 'index.lock'))
    watching = (args) => {
      if (args.includes('--no-ff')) commit(top, 'meanwhile', { 'app/b.ts': 'mine\n' })
      if (held && args.includes('--abort')) fs.writeFileSync(lock, '')
    }
    const said = await merge()
    watching = null
    fs.rmSync(lock, { force: true })
    assert.equal(g(top, 'status', '--porcelain'), held ? 'AA app/b.ts' : '')
    if (held) g(top, 'merge', '--abort')
    g(top, 'reset', '-q', '--hard', was)
    return said
  }
  const lead = () => tool('late', 'fleet_merge', { worker: 'Worker' })
  assert.equal(await meanwhile(crew.top, lead, false), 'Merge failed; conflicts in: app/b.ts. Ask Worker to fix it with fleet_send.')
  assert.match(await meanwhile(crew.top, lead, true), /^Merge failed; conflicts in: app\/b\.ts\. Ask Worker to fix it with fleet_send\. Your worktree is still in the middle of the merge, which could not be undone \([\s\S]*index\.lock[\s\S]*\)\. Run "git merge --abort" there yourself\.$/)
  assert.match(await meanwhile(crew.d, crew.merge, false), /^Not merged, and your checkout is as it was: [\s\S]*CONFLICT \(add\/add\)/)
  assert.match(await meanwhile(crew.d, crew.merge, true), /^Not merged, and your checkout is still in the middle of the merge, which could not be undone \([\s\S]*index\.lock[\s\S]*\)\. Run "git merge --abort" there yourself\. The merge failed with: [\s\S]*CONFLICT/)
  // a merge or an Undo that cannot be committed: a signature is asked for, and nothing makes one
  g(crew.d, 'config', 'gpg.program', 'no-such-program')
  g(crew.d, 'config', 'commit.gpgsign', 'true')
  put(crew.d, { 'app/a.ts': 'an edit\n' })
  assert.match(await crew.merge(), /^Not merged, and your checkout is as it was: [\s\S]*sign/)
  assert.deepEqual([g(crew.d, 'status', '--porcelain'), fs.readFileSync(path.join(crew.d, 'app', 'a.ts'), 'utf8')], ['M app/a.ts', 'an edit\n'])
  g(crew.d, 'checkout', '-q', 'app/a.ts')
  g(crew.d, 'config', '--unset', 'commit.gpgsign')
  assert.equal(await crew.merge(), '')
  const merged = head(crew.d)
  const undo = async () => (await fleet.revertMerge('late', merged)).error ?? ''
  g(crew.d, 'config', 'commit.gpgsign', 'true')
  assert.match(await undo(), /^Not undone, and your checkout is as it was: /)
  assert.deepEqual([head(crew.d), g(crew.d, 'status', '--porcelain')], [merged, ''])
  const lock = path.join(crew.d, '.git', 'index.lock')
  ended = () => fs.writeFileSync(lock, '')
  assert.match(await undo(), /^Not undone, and what git had begun is still staged in your checkout: it could not be taken back \([\s\S]*index\.lock[\s\S]*\)\. Run "git reset --merge" there yourself\. The Undo failed with: /)
  fs.rmSync(lock)
  g(crew.d, 'reset', '--merge')
  // what the user has staged is theirs, and git starts nothing over it
  put(crew.d, { 'own.txt': 'own' })
  g(crew.d, 'add', 'own.txt')
  assert.equal(await undo(), overWork('own.txt', true))
  assert.equal(g(crew.d, 'status', '--porcelain'), 'A  own.txt')
  g(crew.d, 'rm', '-q', '-f', 'own.txt')
  g(crew.d, 'config', '--unset', 'commit.gpgsign')
  assert.equal(await undo(), '')
})

/** The work and the user's branch have two commits in common now. */
const eachOther = (d: string, top: string) => {
  fixed(d)
  const fix = head(d)
  g(d, 'merge', '-q', '--no-ff', '-m', 'early', head(top))
  g(top, 'merge', '-q', '--no-ff', '-m', 'yours', fix)
  assert.equal(g(d, 'merge-base', '--all', 'HEAD', head(top)).split('\n').length, 2)
}
/** The same, and each has the file `app/a.ts` in its own way. */
const crossed = (d: string, top: string) => {
  eachOther(d, top)
  commit(d, 'mine', { 'app/a.ts': 'mine\n', 'own.txt': 'newer\n' })
  commit(top, 'theirs', { 'app/a.ts': 'theirs\n' })
}

test('looking at changes runs no program that the config names for a merge. Merging does, and goes by what it says', async () => {
  const at = await solo(work)
  const crew = teams.get('drives')!
  const ran = path.join(ALL, 'ran')
  const mark = `echo ran >> '${ran.replaceAll('\\', '/')}'`
  const quiet = (what: string) => assert.ok(!fs.existsSync(ran), what)
  for (const { d, top } of [at, crew]) {
    crossed(d, top)
    // git has the files as the filter makes them, before it merges them
    g(d, 'config', 'merge.renormalize', 'true')
    g(d, 'config', 'filter.f.clean', `${mark}; cat`)
    g(d, 'config', 'merge.other=name.driver', `${mark}; cp %B %A`)
    g(d, 'config', 'merge.fails.driver', `${mark}; exit 1`)
    g(d, 'config', 'merge.ours.driver', 'true')
  }
  const file = (d: string) => fs.readFileSync(path.join(d, 'app', 'a.ts'), 'utf8')
  const by = (d: string, attribute: string) => put(d, { '.git/info/attributes': `app/a.ts ${attribute}\n` })
  by(at.d, 'filter=f')
  assert.match((await at.look()).diff, /^\+theirs$/m)
  by(crew.d, 'filter=f')
  await teamOf('drives')
  quiet('a filter')
  by(at.d, 'merge=fails')
  by(crew.d, 'merge=fails')
  const p = await at.look()
  await crew.finish()
  ruledOut('drives', 'app/b.ts')
  assert.match(await crew.merge(), /^this work changed app\/b\.ts /)
  ruledOut('drives')
  quiet('a driver')
  // a file of the user's that is newer than the card, and has nothing to do with it
  commit(crew.d, 'newest', { 'newest.txt': 'newest\n' })

  // nor does one run over an edit: it can write into the file itself
  put(at.d, { 'app/a.ts': 'an edit\n' })
  assert.equal(await at.merge(p), `Not merged, and your checkout is as it was: ${notCommitted('app/a.ts')}`)
  assert.equal(file(at.d), 'an edit\n')
  quiet('a driver over an edit')
  // one that fails has the merge end in a conflict, and that is seen first
  put(at.d, { 'app/a.ts': 'mine\n' })
  assert.match(await at.merge(p), /^Not merged: it would end in a conflict in app\/a\.ts\. /)
  assert.ok(fs.existsSync(ran))
  put(at.d, { 'app/a.ts': 'an edit\n' })
  assert.match(await crew.merge(), /^Not merged: it would end in a conflict in app\/a\.ts\. /)
  // one that keeps the user's file leaves an edit in it alone, and one that takes the other's is as good as any merge
  by(at.d, 'merge=ours')
  assert.equal(await at.merge(p), '')
  assert.deepEqual([file(at.d), g(at.d, 'show', 'HEAD:app/a.ts')], ['an edit\n', 'mine'])
  by(crew.d, 'merge=other=name')
  put(crew.d, { 'app/a.ts': 'an edit\n' })
  assert.match(await crew.merge(), /^Not merged: you have work in app\/a\.ts that is not committed, /)
  assert.equal(file(crew.d), 'an edit\n')
  put(crew.d, { 'app/a.ts': 'mine\n' })
  assert.equal(await crew.merge(), '')
  assert.deepEqual([file(crew.d), fs.readFileSync(path.join(crew.d, 'own.txt'), 'utf8')], ['theirs\n', 'newer\n'])
})

const mends = 'cat %B > %P && echo mended >> %P && cp %P %A'

test('a merge driver that works in the file itself leaves nothing there before the merge, and takes no edit: for a console, a team and a Lead', async () => {
  const drive = (d: string, how: string) => g(d, 'config', 'merge.lock.driver', how)
  const mend = async (d: string, top: string, merge: () => Promise<string>, says: { conflict: string; edit: string; done: RegExp }) => {
    // named for the folder: within one second the Lead's and the user's would be the same commit, with nothing left to merge
    commit(top, `mine in ${top}`, { [LOCK]: 'mine\n' })
    put(d, { '.git/info/attributes': '*.lock merge=lock\n' })
    const before = files(top)
    const is = () => [files(top), g(top, 'status', '--porcelain')]
    drive(d, 'cat %B > %P; exit 1')
    assert.equal(await merge(), says.conflict)
    assert.deepEqual(is(), [before, ''])
    drive(d, 'rm %P; exit 1')
    assert.equal(await merge(), says.conflict)
    assert.deepEqual(is(), [before, ''])
    // an edit that git was told not to look for
    put(top, { [LOCK]: 'an edit\n' })
    g(top, 'update-index', '--assume-unchanged', LOCK)
    assert.equal(await merge(), says.conflict)
    g(top, 'update-index', '--no-assume-unchanged', LOCK)
    assert.deepEqual(is(), [{ ...before, [LOCK]: 'an edit\n' }, `M ${LOCK}`])
    drive(d, mends)
    assert.equal(await merge(), says.edit)
    assert.deepEqual(is(), [{ ...before, [LOCK]: 'an edit\n' }, `M ${LOCK}`])
    put(top, { [LOCK]: 'mine\n' })
    assert.match(await merge(), says.done)
    assert.match(g(top, 'show', `HEAD:${LOCK}`), /^theirs(\nmended)+$/)
    assert.equal(g(top, 'status', '--porcelain'), '')
  }
  const at = await solo((top) => commit(top, 'work', { [LOCK]: 'theirs\n' }), locked, '')
  await mend(at.d, at.d, async () => at.merge(await at.look()), {
    conflict: `Not merged: it would end in a conflict in ${LOCK}. Your checkout is as it was. Have the agent merge main into its branch and settle that there, then look again.`,
    edit: `Not merged, and your checkout is as it was: ${notCommitted(LOCK)}`,
    done: /^$/
  })

  const crew = teams.get('locks')!
  g(crew.top, 'branch', 'worker')
  g(crew.top, 'reset', '-q', '--hard', 'HEAD~1')
  const { members } = fleet.fleetState('locks')!
  members.w = { ...members.locks!, id: 'w', name: 'Worker', role: 'worker', leadId: 'locks', cwd: ALL, branch: 'worker' }
  await mend(crew.d, crew.top, () => tool('locks', 'fleet_merge', { worker: 'Worker' }), {
    conflict: `Merge failed; conflicts in: ${LOCK}. Ask Worker to fix it with fleet_send.`,
    edit: `Not merged: ${notCommitted(LOCK)}`,
    done: /^Merged Worker's work /
  })
  await teamOf('locks')
  await mend(crew.d, crew.d, crew.merge, {
    conflict: `Not merged: it would end in a conflict in ${LOCK}. Your checkout is as it was. Have the team merge main into its branch, settle that there and finish again. The work stays on ${crew.branch}.`,
    edit: `Not merged: ${notCommitted(LOCK)} The work stays on ${crew.branch}.`,
    done: /^$/
  })
})

test('nor where only the work has a file of that name, or where the file is merged for two commits that both have', async () => {
  // the driver gets the name that the file has then
  const lines = '1\n2\n3\n4\n5\n'
  const at = await solo(
    (top) => (g(top, 'mv', LOCK, 'app/Größe  1%A.lock'), commit(top, 'work', { 'app/Größe  1%A.lock': `${lines}theirs\n` })),
    (d) => commit(d, 'before', { [LOCK]: lines }),
    ''
  )
  commit(at.d, 'mine', { [LOCK]: `mine\n${lines}` })
  put(at.d, { '.git/info/attributes': '*.lock merge=lock\n' })
  g(at.d, 'config', 'merge.lock.driver', 'cat %B > %P; exit 1')
  const before = files(at.d)
  assert.match(await at.merge(await at.look()), /^Not merged: it would end in a conflict in app\/Größe {2}1%A\.lock\. /)
  assert.deepEqual(files(at.d), before)

  // or one that no file of the merge has: the user has given it another name, which the work has for a file of its own
  const own = await solo((top) => commit(top, 'work', { [LOCK]: `${lines}theirs\n`, 'app/own.txt': 'by an agent\n' }), (d) => commit(d, 'before', { [LOCK]: lines }), '')
  g(own.d, 'mv', LOCK, 'app/own.txt')
  commit(own.d, 'mine', { 'app/own.txt': `mine\n${lines}` })
  put(own.d, { '.git/info/attributes': '*.lock merge=lock\n' })
  g(own.d, 'config', 'merge.lock.driver', mends)
  const o = await own.look()
  put(own.d, { [LOCK]: 'an edit\n' })
  assert.equal(await own.merge(o), `Not merged, and your checkout is as it was: ${notCommitted(LOCK)}`)
  assert.equal(fs.readFileSync(path.join(own.d, LOCK), 'utf8'), 'an edit\n')
  fs.rmSync(path.join(own.d, LOCK))
  assert.match(await own.merge(o), /^Not merged: it would end in a conflict in app\/own\.txt\. /)
  assert.equal(g(own.d, 'status', '--porcelain'), '')

  // both are at the same now, and each has the other's from before: git merges those two first
  const two = await solo((top) => commit(top, 'theirs', { [LOCK]: 'theirs\n' }), locked, '')
  const theirs = head(two.top)
  commit(two.d, 'mine', { [LOCK]: 'mine\n' })
  const mine = head(two.d)
  for (const [d, other] of [[two.d, theirs], [two.top, mine]] as const) {
    g(d, 'merge', '-q', '--no-ff', '-s', 'ours', '-m', 'the other', other)
    commit(d, 'the same', { [LOCK]: 'same\n', [`${d === two.d ? 'mine' : 'theirs'}.txt`]: 'more\n' })
  }
  put(two.d, { '.git/info/attributes': '*.lock merge=lock\n' })
  g(two.d, 'config', 'merge.lock.driver', mends)
  const p = await two.look()
  put(two.d, { [LOCK]: 'an edit\n' })
  assert.equal(await two.merge(p), `Not merged, and your checkout is as it was: ${notCommitted(LOCK)}`)
  assert.equal(fs.readFileSync(path.join(two.d, LOCK), 'utf8'), 'an edit\n')
  put(two.d, { [LOCK]: 'same\n' })
  assert.equal(await two.merge(p), '')
  assert.equal(g(two.d, 'show', `HEAD:${LOCK}`), 'same')
})

// where the driver may not run, git takes one side of those two without a word, and which one goes by their time
test('a change that only a merge driver brings in is shown, whichever of two common commits is the older one', async (t) => {
  t.after(() => void delete process.env.GIT_COMMITTER_DATE)
  for (const when of ['2001-01-01T00:00:00Z', '2030-01-01T00:00:00Z']) {
    const at = await solo((top) => commit(top, 'theirs', { list: 'a\ntheirs\n' }), (d) => commit(d, 'before', { list: 'a\n' }), '')
    const theirs = head(at.top)
    process.env.GIT_COMMITTER_DATE = when
    commit(at.d, 'mine', { list: 'a\nmine\n' })
    delete process.env.GIT_COMMITTER_DATE
    const mine = head(at.d)
    for (const [d, other] of [[at.d, theirs], [at.top, mine]] as const) {
      g(d, 'merge', '-q', '--no-ff', '--no-commit', '-s', 'ours', other)
      commit(d, 'both', { list: 'a\nmine\ntheirs\n' })
    }
    commit(at.top, 'out with it', { list: 'a\ntheirs\n', 'more.txt': 'more\n' })
    put(at.d, { '.git/info/attributes': 'list merge=lines\n' })
    g(at.d, 'config', 'merge.lines.driver', '/usr/bin/sort -u -o %A %A %B')
    const p = await at.look()
    assert.match(p.diff, /^-mine$/m, when)
    assert.equal(await at.merge(p), '')
    assert.equal(fs.readFileSync(path.join(at.d, 'list'), 'utf8'), 'a\ntheirs\n')
  }
})

test('two branches with no commit in common are said to be that', async () => {
  const at = await solo(work)
  g(at.top, 'reset', '-q', '--hard', g(at.top, 'commit-tree', '-m', 'of its own', 'HEAD^{tree}'))
  assert.equal(await at.merge(await at.look()), 'The changes could not be checked before merging: the two branches have no commit in common.')
})

// git writes over them there without a word, and takes away a folder with nothing else in it
test('in a sparse checkout a file that git does not know of stops a merge and an Undo that would write over it', async () => {
  const at = await solo(
    (top) => {
      // a folder for a file that is tracked, and one whose name has another case now
      g(top, 'rm', '-q', 'swap')
      g(top, 'mv', '-f', 'case.txt', 'Case.txt')
      commit(top, 'work', { 'app/new.txt': 'theirs', 'app/f/a': 'theirs', top: 'theirs', 'swap/a': 'theirs' })
    },
    (d) => commit(d, 'before', { swap: 'a file', 'case.txt': 'c' }),
    ''
  )
  g(at.d, 'sparse-checkout', 'set', 'app')
  const mine = { 'app/new.txt': 'mine', 'app/f': 'mine', 'top/own.txt': 'mine', 'app/other.txt': 'mine' }
  put(at.d, mine)
  const p = await at.look()
  const says = await at.merge(p)
  assert.match(says, /^Not merged: it would overwrite .+, which git does not track here\. Move them aside, then merge again\.$/)
  assert.deepEqual(/overwrite (.+), which/.exec(says)![1]!.split(', ').sort(), ['app/f', 'app/new.txt', 'top/own.txt'])
  for (const [name, text] of Object.entries(mine)) assert.equal(fs.readFileSync(path.join(at.d, name), 'utf8'), text)
  for (const name of ['app/f', 'app/new.txt', 'top']) fs.rmSync(path.join(at.d, name), { recursive: true })
  assert.equal(await at.merge(p), '')

  const { d } = teams.get('back')!
  commit(d, 'more', { 'app/old.txt': 'old' })
  const { undo } = undoOf(() => {
    g(d, 'rm', '-q', 'app/old.txt')
    commit(d, 'gone')
  })
  g(d, 'sparse-checkout', 'set', 'app')
  put(d, { 'app/old.txt': 'mine' })
  assert.equal(await undo(), 'Not undone: it would overwrite app/old.txt, which git does not track here. Move it aside, then undo the merge.')
  assert.equal(fs.readFileSync(path.join(d, 'app', 'old.txt'), 'utf8'), 'mine')
  fs.rmSync(path.join(d, 'app', 'old.txt'))
  assert.equal(await undo(), '')
  g(d, 'sparse-checkout', 'disable')
})

/**
 * `core.worktree` names the folder that git writes the files to. With it on one above `top`, beside it, in it or in another
 * repository, `does` is refused, says so, and writes nothing anywhere.
 */
async function onlyHere(top: string, does: () => Promise<string>, not: string, ...where: string[]) {
  const beside = fs.mkdtempSync(path.join(ALL, 'beside-'))
  // one that says it has the same repository
  const claims = fs.mkdtempSync(path.join(ALL, 'claims-'))
  const own = g(top, 'rev-parse', '--absolute-git-dir')
  fs.writeFileSync(path.join(claims, '.git'), `gitdir: ${own}\n`)
  const before = head(top)
  for (const to of [path.dirname(top), repo().d, beside, claims, path.join(top, 'infra')]) {
    g(top, 'config', ...where, 'core.worktree', to)
    const said = await does()
    g(top, 'config', ...where, '--unset', 'core.worktree')
    assert.ok(said.startsWith(`${not}: git would write to ${to.replaceAll('\\', '/')}, which is not the folder of this repository. The setting core.worktree in ${own} says so. Take it out, then try again.`), said)
    assert.deepEqual([fs.existsSync(path.join(to, 'other')), head(top), g(top, 'status', '--porcelain')], [false, before, ''])
  }
  g(top, 'config', ...where, 'core.worktree', path.join(beside, 'gone'))
  assert.match(await does(), new RegExp(`^${not}: git did not say which folder it would write to \\(`))
  g(top, 'config', ...where, '--unset', 'core.worktree')
}

// git takes a junction for a folder, on Windows alone
const windows = { skip: process.platform !== 'win32' && 'Windows only' }
const LINK = ' is a link to another folder, and git could change or delete files there. Move the link aside, then try again.'
const notCommitted = (what: string, staged = false) => `you have work in ${what} that is not committed, and git does not merge over it. Commit it${staged ? ', or unstage it and' : ' or'} move it aside, then try again.`
/** `other` in the folder is a link to elsewhere, with the same files in it, so git sees no change. `does` is refused, and nothing changes there. */
async function noLink(top: string, does: () => Promise<string>, not: string) {
  const [at, to, aside] = [path.join(top, 'other'), fs.mkdtempSync(path.join(ALL, 'beside-')), path.join(fs.mkdtempSync(path.join(ALL, 'aside-')), 'other')]
  const there = fs.existsSync(at)
  if (there) {
    fs.cpSync(at, to, { recursive: true })
    fs.renameSync(at, aside)
  }
  const files = fs.readdirSync(to)
  fs.symlinkSync(to, at, 'junction')
  const said = await does()
  assert.deepEqual(fs.readdirSync(to), files)
  assert.ok(said.startsWith(`${not}: other${LINK}`), said)
  fs.unlinkSync(at)
  if (there) fs.renameSync(aside, at)
}

/** `does` with `core.worktree` set only right before git's `call`, after every question. Nothing gets into the folder it names. */
async function tooLate<T>(call: string, does: () => Promise<T>, ...where: string[]): Promise<T> {
  const to = fs.mkdtempSync(path.join(ALL, 'beside-'))
  let top = ''
  watching = (args, cwd) => {
    if (top || !args.includes(call)) return
    top = cwd
    g(top, 'config', ...where, 'core.worktree', to)
  }
  const said = await does()
  watching = null
  assert.ok(top, `no ${call} was started`)
  g(top, 'config', ...where, '--unset', 'core.worktree')
  assert.deepEqual(fs.readdirSync(to), [])
  return said
}

test('a new worktree gets its files where core.worktree is set as soon as it is there, for a console and for a worker', async () => {
  const { d } = repo()
  g(d, 'config', 'extensions.worktreeConfig', 'true')
  const { cwd } = await tooLate('reset', () => createSolo(d, 'proj', 'Maya'), '--worktree')
  const worker = await tooLate('reset', () => fleet.createWorktree(cwd, d, 'proj', 'x-ada', 'fleet/x-ada'), '--worktree')
  for (const top of [cwd, worker]) assert.deepEqual([g(top, 'status', '--porcelain'), fs.existsSync(path.join(top, 'app', 'a.ts'))], ['', true])
})

test('what the app commits is in the worktree, and nothing from a folder that core.worktree names', async () => {
  g(ada, 'config', 'extensions.worktreeConfig', 'true')
  const beside = fs.mkdtempSync(path.join(ALL, 'beside-'))
  put(beside, { 'secret.txt': 'SECRET' })
  put(ada, { 'app/a.ts': 'by Ada\n' })
  g(ada, 'config', '--worktree', 'core.worktree', beside)
  const said = await tool('ada', 'fleet_report', { status: 'done', summary: 'done it' })
  g(ada, 'config', '--worktree', '--unset', 'core.worktree')
  assert.match(said, / Committed on fleet\/reports-ada\. /)
  assert.equal(g(ada, 'show', '--name-only', '--format=', 'HEAD'), 'app/a.ts')

  // and in a console's Finish
  const at = await solo(work)
  g(at.top, 'config', 'extensions.worktreeConfig', 'true')
  put(at.top, { 'app/b.ts': 'b\n' })
  const finish = async () => (await ipcMain.invoke('git:commit', at.top, 'mine', null, undefined, true)).error ?? ''
  g(at.top, 'config', '--worktree', 'core.worktree', beside)
  assert.match(await finish(), /^Not committed: git would write to /)
  g(at.top, 'config', '--worktree', '--unset', 'core.worktree')
  assert.equal(await tooLate('add', finish, '--worktree'), '')
  assert.equal(g(at.top, 'show', '--name-only', '--format=', 'HEAD'), 'app/b.ts')
})

test('a merge writes to the folder of its repository or not at all, whatever core.worktree says or a link leads to, and so does its Undo', async () => {
  /** What the Night log has of merges, of undone ones, and of what teams took. */
  const log = () => (['fleet.merge', 'fleet.undo', 'team'] as const).map((kind) => read({ kind }).length)
  const [merges, undone, records] = log() as [number, number, number]
  const at = await solo(anew)
  const p = await at.look()
  await onlyHere(at.d, () => at.merge(p), 'Not merged')
  await noLink(at.d, () => at.merge(p), 'Not merged')
  assert.deepEqual(log(), [merges, undone, records], 'what was refused is not in the Night log')
  assert.equal(await tooLate('merge', () => at.merge(p)), '')

  // a worker's branch into the Lead's: a worktree can have settings of its own
  const crew = teams.get('stray')!
  g(crew.top, 'branch', 'strays')
  g(crew.top, 'reset', '-q', '--hard', 'HEAD~1')
  g(crew.d, 'config', 'extensions.worktreeConfig', 'true')
  const { members } = fleet.fleetState('stray')!
  members.w = { ...members.stray!, id: 'w', name: 'Worker', role: 'worker', leadId: 'stray', cwd: ALL, branch: 'strays' }
  const lead = () => tool('stray', 'fleet_merge', { worker: 'Worker' })
  await onlyHere(crew.top, lead, 'Not merged', '--worktree')
  await noLink(crew.top, lead, 'Not merged')
  assert.match(await tooLate('merge', lead, '--worktree'), /^Merged /)
  assert.ok(fs.existsSync(path.join(crew.top, 'other', 'new.txt')))
  await teamOf('stray')
  await onlyHere(crew.d, crew.merge, 'Not merged')
  await noLink(crew.d, crew.merge, 'Not merged')
  assert.deepEqual(log(), [merges + 1, undone, records], 'nor counted among what teams took')
  assert.equal(await tooLate('merge', crew.merge), '')
  assert.ok(fs.existsSync(path.join(crew.d, 'other', 'new.txt')))
  const undo = async () => (await fleet.revertMerge('stray', head(crew.d))).error ?? ''
  await onlyHere(crew.d, undo, 'Not undone')
  await noLink(crew.d, undo, 'Not undone')
  assert.deepEqual(log().slice(0, 2), [merges + 2, undone])
  assert.equal(await tooLate('revert', undo), '')
  assert.deepEqual(log(), [merges + 2, undone + 1, records + 1])
  for (const [d, there] of [[at.d, true], [crew.d, false]] as const) assert.equal(fs.existsSync(path.join(d, 'other', 'new.txt')), there)
})

/** A merge into the user's branch of what `make` commits on another, and the Undo of it. */
const undoOf = (make: (d: string) => void, id = 'back') => {
  const { d } = teams.get(id)!
  g(d, 'checkout', '-q', '-b', 'side')
  make(d)
  g(d, 'checkout', '-q', 'main')
  g(d, 'merge', '-q', '--no-ff', '-m', 'merged', 'side')
  g(d, 'branch', '-q', '-D', 'side')
  return { d, undo: async () => (await fleet.revertMerge(id, head(d))).error ?? '' }
}

/** What an Undo says over work in these files. Whoever commits it has no Undo any more. */
const overWork = (what: string, staged = false) => `Not undone: you have work in ${what} that is not committed, and git does not undo a merge over it. ${staged ? 'Unstage it and move' : 'Move'} it aside, then try again. Do not commit it: Undo works only while the merge is the last commit.`

test('an Undo over what is not committed is refused before git starts it, and nobody is told to commit it', async () => {
  const { d, undo } = undoOf((d) => commit(d, 'work', { 'app/a.ts': 'theirs\n', 'infra/new.tf': 'n' }))
  let started = 0
  watching = (args) => void (args.includes('revert') && started++)
  put(d, { 'app/a.ts': 'mine\n', 'infra/prod.tf': 'mine, and not in the way\n' })
  assert.equal(await undo(), overWork('app/a.ts'))
  assert.equal(fs.readFileSync(path.join(d, 'app', 'a.ts'), 'utf8'), 'mine\n')
  g(d, 'checkout', '-q', '--', 'app')
  // git undoes nothing over what is staged, wherever it is
  g(d, 'add', 'infra')
  assert.equal(await undo(), overWork('infra/prod.tf', true))
  assert.equal(started, 0)
  g(d, 'reset', '-q')
  assert.equal(await undo(), '')
  watching = null
  assert.equal(g(d, 'status', '--porcelain'), 'M infra/prod.tf')
  g(d, 'checkout', '-q', '--', 'infra')
  // one that has changed nothing: git would only list what is there, and how to commit it
  assert.equal(await undoOf((d) => commit(d, 'nothing')).undo(), 'Not undone: that merge changed no file, so there is nothing to undo.')
  g(d, 'reset', '-q', '--hard', 'HEAD~1')
})

/** Another program has the file open, so that git can read it and not put another in its place. What lets go of it. */
async function hold(t: TestContext, file: string): Promise<() => unknown> {
  if (process.platform !== 'win32') {
    const may = (mode: number) => fs.chmodSync(path.dirname(file), mode)
    may(0o555)
    let held = true
    // once: when the test ends, a merge can have put a file in the place of the folder
    const release = () => {
      if (held) may(0o755)
      held = false
    }
    t.after(release)
    return release
  }
  const other = childProcess.spawn(systemProgram('WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', `$f = [IO.File]::Open('${file}', 'Open', 'Read', 'Read'); 'open'; [void][Console]::In.ReadLine()`], { windowsHide: true, timeout: 60_000 })
  const gone = once(other, 'exit')
  const release = () => (other.stdin.end(), gone)
  t.after(release)
  await once(other.stdout, 'data')
  return release
}
/** What is there, but for what git keeps. A name is the same in another case where the system says so. */
const files = (d: string) => Object.fromEntries((fs.readdirSync(d, { recursive: true }) as string[]).filter((f) => !/^\.git([\\/]|$)/.test(f) && fs.statSync(path.join(d, f)).isFile()).map((f) => [process.platform === 'linux' ? f : f.replaceAll('\\', '/').toLowerCase(), fs.readFileSync(path.join(d, f), 'utf8')]))

test('an Undo that fails while git writes is taken back, but for what someone has changed since, and then it works', async (t) => {
  t.after(() => (watching = null))
  const { d } = teams.get('back')!
  commit(d, 'more', { 'held/m.txt': 'm\n', 'a.txt': 'a\n', 'z.txt': 'z\n', 'gone.txt': 'gone\n', 'later/gone.txt': 'gone too\n', swap: 'a file\n', 'fold/a': 'a\n', 'Case.txt': 'c\n' })
  const before = files(d)
  const { undo } = undoOf((d) => {
    g(d, 'rm', '-q', '-r', 'gone.txt', 'later', 'swap', 'fold')
    g(d, 'mv', '-f', 'Case.txt', 'case.txt')
    commit(d, 'work', { 'held/m.txt': 'theirs\n', 'a.txt': 'theirs\n', 'z.txt': 'theirs\n', 'new.txt': 'new\n', 'in/new.txt': 'new\n', 'swap/a': 'theirs\n', fold: 'theirs\n' })
  })
  const mine = { 'infra/prod.tf': 'mine\n', 'own.txt': 'mine\n', 'app/.env': 'mine\n', 'later/own.txt': 'mine\n' }
  put(d, mine)
  const merged = files(d)
  const status = g(d, 'status', '--porcelain')
  const release = await hold(t, path.join(d, 'held', 'm.txt'))
  const said = await undo()
  assert.match(said, /^Not undone, and your checkout is as it was: [\s\S]*held\/m\.txt/)
  assert.deepEqual([files(d), g(d, 'status', '--porcelain')], [merged, status])

  // someone writes to these right after git has stopped
  ended = () => put(d, { 'z.txt': 'newer\n', 'gone.txt': 'newer\n' })
  // and the folder with the copy of the index cannot be removed, which changes nothing about what is said
  const { rmdirSync } = fs
  let kept = ''
  const busy = t.mock.method(fs, 'rmdirSync', (p: string) => {
    if (!path.basename(p).startsWith('fb-index-')) return rmdirSync(p)
    kept = p
    throw Object.assign(new Error(`EBUSY: resource busy or locked, '${p}'`), { code: 'EBUSY' })
  })
  const other = await undo()
  busy.mock.restore()
  await release()
  assert.ok(kept, 'the folder was held')
  fs.rmdirSync(kept)
  assert.match(other, /^Not undone, and git stopped while it was writing\. z\.txt is not as in the last commit: look at it, and put it back with "git restore"\. gone\.txt is new: move it aside before you try again\. The Undo failed with: [\s\S]*held\/m\.txt/)
  assert.deepEqual(files(d), { ...merged, 'z.txt': 'newer\n', 'gone.txt': 'newer\n' })
  g(d, 'restore', 'z.txt')
  fs.rmSync(path.join(d, 'gone.txt'))
  assert.equal(await undo(), '')
  assert.deepEqual(files(d), { ...before, ...mine })
  for (const f of ['own.txt', 'later/own.txt', 'app/.env']) fs.rmSync(path.join(d, f))
  g(d, 'checkout', '-q', '--', 'infra')
})

test('what someone stages while an Undo or a merge is taken back stays, and that is taken back all the same; a submodule is none of it', async (t) => {
  t.after(() => (watching = null))
  const { d, merge } = await teamOf('amid')
  commit(d, 'more', { 'held/m.txt': 'm\n', 'a.txt': 'a\n', 'gone.txt': 'gone\n', 'keep.txt': 'k\n' })
  const { undo } = undoOf((d) => {
    g(d, 'rm', '-q', 'gone.txt')
    // git would take the last name for a pattern too, which fits o.txt
    commit(d, 'work', { 'held/m.txt': 'theirs\n', 'a.txt': 'theirs\n', 'in/new.txt': 'new\n', '[own].txt': 'new\n' })
    // another commit of the submodule, which stays at the one that it has
    pointsTo(d, 'sub', head(d))
    g(d, 'commit', '-q', '-m', 'the submodule')
  }, 'amid')
  put(d, { 'sub/s': 'an edit' })
  const merged = files(d)
  const at = head(d)
  const mine = { 'keep.txt': 'staged\n', 'o.txt': 'staged\n' }
  const stage = () => {
    watching = null
    put(d, mine)
    g(d, 'add', 'keep.txt', 'o.txt')
  }
  const stopped = () => void (ended = stage)
  const back = () => void (watching = (args) => void (args.includes('--merge') && stage()))
  const tried = async (when: string, go = undo) => {
    assert.match(await go(), /^Not (undone|merged), and your checkout is as it was: /, when)
    assert.deepEqual([watching, ended, head(d), fs.existsSync(path.join(d, '.git', 'MERGE_HEAD'))], [null, null, at, false], when)
    assert.deepEqual([files(d), g(d, 'diff', '--cached', '--name-status'), g(d, 'diff-files', '--name-only')], [{ ...merged, ...mine }, 'M\tkeep.txt\nA\to.txt', 'sub'], when)
    g(d, 'reset', '-q')
    g(d, 'checkout', '-q', '--', 'keep.txt')
    fs.rmSync(path.join(d, 'o.txt'))
  }
  // all is written then, and staged
  g(d, 'config', 'gpg.program', 'no-such-program')
  g(d, 'config', 'commit.gpgsign', 'true')
  for (const [when, then] of [['no signature, staged right after', stopped], ['no signature, staged as it is taken back', back]] as const) {
    then()
    await tried(when)
    then()
    await tried(`a merge, ${when}`, merge)
  }
  // one file cannot be put back. It is named, and the merge is over: the next commit would count as one that has it all
  const sign = path.join(d, '.git', 'sign').replaceAll('\\', '/')
  fs.writeFileSync(sign, `#!/bin/sh\nfor i in $(seq 300); do [ -f '${sign}.now' ] && exit 1; sleep 0.1; done\nexit 1\n`, { mode: 0o755 })
  g(d, 'config', 'gpg.program', sign)
  const held = path.join(d, 'app', 'a.ts')
  const going = merge()
  // git writes that after the files
  for (let n = 0; n < 400 && !fs.existsSync(path.join(d, '.git', 'MERGE_HEAD')); n++) await new Promise((r) => setTimeout(r, 50))
  const open = await hold(t, held)
  fs.writeFileSync(`${sign}.now`, '')
  const said = await going
  await open()
  assert.match(said, /^Not merged, and .*app\/a\.ts/)
  assert.deepEqual([fs.existsSync(path.join(d, '.git', 'MERGE_HEAD')), g(d, 'diff', '--cached', '--name-only')], [false, ''], said)
  g(d, 'checkout', '-q', '--', 'app')
  g(d, 'config', '--unset', 'commit.gpgsign')
  const release = await hold(t, path.join(d, 'held', 'm.txt'))
  for (const [when, then] of [['held, staged right after', stopped], ['held, staged as it is taken back', back]] as const) {
    then()
    await tried(when)
  }
  await release()
  assert.equal(await undo(), '')
  assert.deepEqual([fs.readFileSync(path.join(d, 'a.txt'), 'utf8'), fs.readFileSync(path.join(d, 'sub', 's'), 'utf8')], ['a\n', 'an edit'])
})

test('an Undo that is not signed names a file that someone has staged anew by then; one that git has not begun names none', async (t) => {
  t.after(() => (watching = null))
  const only = 'only.txt'
  commit(teams.get('back')!.d, 'more', { [only]: 'o\n' })
  const { d, undo } = undoOf((d) => commit(d, 'work', { [only]: 'theirs\n' }))
  const is = () => [head(d), fs.readFileSync(path.join(d, only), 'utf8'), g(d, 'diff', '--cached', '--name-only')]
  const at = head(d)
  g(d, 'config', 'gpg.program', 'no-such-program')
  g(d, 'config', 'commit.gpgsign', 'true')
  ended = () => (put(d, { [only]: 'mine\n' }), g(d, 'add', only))
  assert.match(await undo(), /^Not undone, and git stopped while it was writing\. only\.txt is not as in the last commit: look at it, and put it back with "git restore"\. The Undo failed with: /)
  assert.deepEqual(is(), [at, 'mine\n', only])
  g(d, 'reset', '-q', '--', only)
  g(d, 'checkout', '-q', '--', only)
  g(d, 'config', '--unset', 'commit.gpgsign')

  // it is the user's, and nothing of git's is in the way: no word of putting it back
  watching = (args) => void (args.includes('revert') && put(d, { [only]: 'mine\n' }))
  assert.match(await undo(), /^Not undone, and your checkout is as it was: /)
  watching = null
  assert.deepEqual(is(), [at, 'mine\n', ''])
  g(d, 'checkout', '-q', '--', only)
  assert.equal(await undo(), '')
})

test('a commit of yours that comes in while Finish is looked through is not merged onto', async (t) => {
  t.after(() => (watching = null))
  const at = await solo((top) => commit(top, 'work', { 'n.txt': 'n\n' }), () => {}, '')
  const p = await at.look()
  watching = (args) => {
    if (!args.includes('merge-tree')) return
    watching = null
    commit(at.d, 'meanwhile', { 'mine.txt': 'mine\n' })
  }
  assert.equal(await at.merge(p), 'Your checkout has moved to another commit since you looked. Look again, then retry.')
  assert.deepEqual([watching, g(at.d, 'log', '-1', '--format=%s'), fs.existsSync(path.join(at.d, 'n.txt'))], [null, 'meanwhile', false])
  assert.equal(await at.merge(await at.look()), '')
})

test('what someone stages while a merge waits for its signature stays, also in a file of the merge, or where the merge changes no file', async (t) => {
  t.after(() => (watching = null))
  const before = { 'a.txt': 'a\n', 'b.txt': 'b\n', 'keep.txt': 'k\n' }
  const unsigned = (d: string) => (g(d, 'config', 'gpg.program', 'no-such-program'), g(d, 'config', 'commit.gpgsign', 'true'))
  /** staged as soon as git has stopped, and whether the merge is still open by the time that anything of it is put back */
  const staging = (d: string, mine: Record<string, string>) => {
    const open: boolean[] = []
    const reset = (args: string[]) => void (args.includes('--pathspec-from-file=-') && open.push(fs.existsSync(path.join(d, '.git', 'MERGE_HEAD'))))
    ended = () => ((watching = reset), put(d, mine), g(d, 'add', ...Object.keys(mine)))
    return open
  }
  const is = (d: string) => [files(d), g(d, 'diff', '--cached', '--name-status'), fs.existsSync(path.join(d, '.git', 'MERGE_HEAD'))]

  const at = await solo((top) => commit(top, 'work', { 'a.txt': 'theirs\n', 'b.txt': 'theirs\n', 'new.txt': 'new\n' }), (d) => commit(d, 'before', before), '')
  const p = await at.look()
  const was = files(at.d)
  unsigned(at.d)
  const mine = { 'a.txt': 'mine\n', 'keep.txt': 'mine\n', 'own.txt': 'mine\n' }
  const open = staging(at.d, mine)
  assert.match(await at.merge(p), /^Not merged, and git stopped while it was writing\. a\.txt is not as in the last commit: look at it, /)
  assert.deepEqual(is(at.d), [{ ...was, ...mine }, 'M\ta.txt\nM\tkeep.txt\nA\town.txt', false])
  // if the app ends right there, the next commit is no merge that brings nothing
  assert.deepEqual(open, [false])

  // the only file of the merge, with what the merge has made of it still in there
  const one = await solo((top) => commit(top, 'work', { 'a.txt': 'theirs\n' }), (d) => commit(d, 'before', before), '')
  const o = await one.look()
  unsigned(one.d)
  staging(one.d, { 'a.txt': 'theirs\nmine\n' })
  assert.match(await one.merge(o), /^Not merged, and git stopped while it was writing\. a\.txt is not as in the last commit: look at it, /)
  assert.deepEqual(is(one.d), [{ ...files(one.d), 'a.txt': 'theirs\nmine\n' }, 'M\ta.txt', false])

  const same = await solo((top) => commit(top, 'work', { 'a.txt': 'same\n' }), (d) => commit(d, 'before', before), '')
  commit(same.d, 'the same', { 'a.txt': 'same\n' })
  const q = await same.look()
  const now = files(same.d)
  unsigned(same.d)
  staging(same.d, mine)
  assert.match(await same.merge(q), /^Not merged, and your checkout is as it was: /)
  assert.deepEqual(is(same.d), [{ ...now, ...mine }, 'M\ta.txt\nM\tkeep.txt\nA\town.txt', false])

  // one in a conflict is for git to take back, also where that is outside the folder of the project
  const apart = await solo((top) => commit(top, 'work', { 'infra/new.tf': 'theirs\n' }))
  const r = await apart.look()
  watching = (args) => void (args.includes('--no-ff') && commit(apart.d, 'meanwhile', { 'infra/new.tf': 'mine\n' }))
  assert.match(await apart.merge(r), /^Not merged, and your checkout is as it was: [\s\S]*CONFLICT/)
  assert.deepEqual([g(apart.d, 'status', '--porcelain'), is(apart.d)[2]], ['', false])
  watching = null

  // git says nothing where it cannot end the merge. Then nothing is put back
  const held = await solo((top) => commit(top, 'work', { 'a.txt': 'theirs\n' }), (d) => commit(d, 'before', before), '')
  const sign = path.join(ALL, 'sign').replaceAll('\\', '/')
  fs.writeFileSync(sign, `#!/bin/sh\nfor i in $(seq 300); do [ -f '${sign}.now' ] && exit 1; sleep 0.1; done\nexit 1\n`, { mode: 0o755 })
  const s = await held.look()
  unsigned(held.d)
  g(held.d, 'config', 'gpg.program', sign)
  const going = held.merge(s)
  const head = path.join(held.d, '.git', 'MERGE_HEAD')
  for (let n = 0; n < 400 && !fs.existsSync(head); n++) await new Promise((r) => setTimeout(r, 50))
  const release = await hold(t, head)
  fs.writeFileSync(`${sign}.now`, '')
  const said = await going
  await release()
  assert.match(said, /^Not merged, and your checkout is still in the middle of the merge, which could not be undone \(.+\)\. Run "git merge --abort" there yourself\. The merge failed with: /)
  assert.equal(g(held.d, 'status', '--porcelain'), 'M  a.txt')
})

test('a merge driver that is not done when the time is up is ended with git, and writes nothing after that', windows, async (t) => {
  const later = setTimeout
  const pause = (ms: number) => new Promise((r) => later(r, ms))
  for (const [when, first] of [['in the look before the merge', ''], ['in the merge', '[ -f %P.seen ] || { : > %P.seen; cp %B %A; exit 0; }; ']] as const) {
    const at = await solo((top) => commit(top, 'work', { [LOCK]: 'theirs\n' }), locked, '')
    commit(at.d, 'mine', { [LOCK]: 'mine\n' })
    put(at.d, { '.git/info/attributes': '*.lock merge=lock\n' })
    g(at.d, 'config', 'merge.lock.driver', `${first}: > %P.started; sleep 3; echo late > %P; cp %P %A`)
    const p = await at.look()
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const going = at.merge(p)
    for (let n = 0; n < 400 && !fs.existsSync(path.join(at.d, `${LOCK}.started`)); n++) await pause(50)
    t.mock.timers.tick(600_000)
    const said = await going
    t.mock.timers.reset()
    assert.match(said, /git timed out/, when)
    await pause(4000)
    assert.equal(fs.readFileSync(path.join(at.d, LOCK), 'utf8'), 'mine\n', when)
  }
})

test('a merge that fails while git writes says which new file it has left behind', async (t) => {
  const at = await solo((top) => commit(top, 'work', { 'held/m.txt': 'theirs\n', 'a.txt': 'theirs\n', 'new.txt': 'new\n', 'z/new.txt': 'new\n' }), (d) => commit(d, 'before', { 'held/m.txt': 'm\n', 'a.txt': 'a\n' }), '')
  const p = await at.look()
  put(at.d, { 'infra/prod.tf': 'mine\n', 'own.txt': 'mine\n' })
  const before = files(at.d)
  const release = await hold(t, path.join(at.d, 'held', 'm.txt'))
  const said = await at.merge(p)
  await release()
  assert.match(said, /^Not merged, and git stopped while it was writing\. new\.txt, z\/new\.txt are new: move them aside before you try again\. The merge failed with: [\s\S]*held\/m\.txt/)
  assert.deepEqual(files(at.d), { ...before, 'new.txt': 'new\n', 'z/new.txt': 'new\n' })
  for (const f of ['new.txt', 'z']) fs.rmSync(path.join(at.d, f), { recursive: true })
  assert.equal(await at.merge(p), '')
})

test('nor does one stay half done where git ends in the middle, as over a folder that a file takes the place of', async (t) => {
  const crew = teams.get('halves')!
  await teamOf('halves')
  put(crew.d, { 'infra/prod.tf': 'mine\n' })
  const [before, status] = [files(crew.d), g(crew.d, 'status', '--porcelain')]
  const release = await hold(t, path.join(crew.d, 'x', 'held', 'm.txt'))
  assert.match(await crew.merge(), /^Not merged, and your checkout is as it was: [\s\S]*x\/held/)
  assert.deepEqual([files(crew.d), g(crew.d, 'status', '--porcelain')], [before, status])
  await release()
  assert.equal(await crew.merge(), '')
  assert.deepEqual([fs.readFileSync(path.join(crew.d, 'x'), 'utf8'), fs.readFileSync(path.join(crew.d, 'a.txt'), 'utf8')], ['theirs\n', 'theirs\n'])
})

test('an undo writes over nothing that git ignores since the merge, and does not take such a folder away', async () => {
  const { d } = teams.get('back')!
  commit(d, 'more', { 'key.env': 'TEMPLATE', cache: 'a file', 'conf/a': 'a', 'conf/b': 'b' })
  for (const [here, name] of [
    [{ 'key.env': 'KEY=mine' }, 'key.env'],
    [{ 'cache/key.env': 'KEY=mine' }, 'cache/key.env'],
    ...(process.platform === 'win32' ? [[{ 'CACHE/in/key.env': 'KEY=mine' }, 'CACHE/in/key.env']] : []),
    [{ conf: 'KEY=mine' }, 'conf']
  ] as [Record<string, string>, string][]) {
    const { undo } = undoOf(() => {
      g(d, 'rm', '-q', '-r', 'key.env', 'cache', 'conf')
      commit(d, 'git ignores these now', { '.gitignore': 'app/.env\nnew/.env\nkey.env\n/conf\nother.log\n' })
    })
    // one that is not in the way stops nothing
    put(d, { ...here, 'other.log': 'x' })
    const merged = head(d)
    assert.equal(await undo(), `Not undone: it would overwrite ${name}, which git does not track here. Move it aside, then undo the merge.`)
    assert.deepEqual([head(d), fs.readFileSync(path.join(d, name), 'utf8')], [merged, 'KEY=mine'])
    fs.rmSync(path.join(d, name.split('/')[0]!), { recursive: true })
    assert.equal(await undo(), '')
    assert.deepEqual(['key.env', 'cache', 'conf/b', 'other.log'].map((f) => fs.readFileSync(path.join(d, f), 'utf8')), ['TEMPLATE', 'a file', 'b', 'x'])
    fs.rmSync(path.join(d, 'other.log'))
  }
})

const commits = 'commits that are on no branch of a remote'
const subInTheWay = (sub: string, what: string) => `the folder of the submodule ${sub} is in the way, and git would delete or overwrite ${what} there. Move ${what.includes(commits) ? 'that folder aside' : `${what.includes(', ') ? 'them' : 'it'} out of there`}, then try again.`

test('what is only in the folder of a submodule is found, and one with nothing of the kind is in nobody’s way', async () => {
  const from = repo().d
  submodule(from)
  /** what a merge makes: a file of that name, or else what the mode says */
  const tree = (d: string, name: string, mode = '100644') => {
    const own = { cwd: d, env: { ...process.env, GIT_INDEX_FILE: path.join(d, '.git', 'other') }, encoding: 'utf8' } as const
    execFileSync('git', ['read-tree', '--empty'], own)
    execFileSync('git', ['update-index', '--add', '--cacheinfo', `${mode},${mode === '160000' ? head(d) : g(d, 'rev-parse', 'HEAD:.gitignore')},${name}`], own)
    return execFileSync('git', ['write-tree'], own).trim()
  }
  const inside = (make: (sub: string, d: string) => void) => {
    const d = fs.mkdtempSync(path.join(ALL, 'd-'))
    fs.cpSync(from, d, { recursive: true })
    put(d, { '.git/modules/sub/info/exclude': '*.log\n' })
    make(path.join(d, 'sub'), d)
    return d
  }
  const empty = (sub: string) => fs.readdirSync(sub).forEach((f) => fs.rmSync(path.join(sub, f), { recursive: true }))
  /** with its repository in it, as a clone has that was added as it is */
  const whole = (sub: string, d: string) => {
    fs.rmSync(path.join(sub, '.git'))
    fs.renameSync(path.join(d, '.git', 'modules', 'sub'), path.join(sub, '.git'))
    const config = path.join(sub, '.git', 'config')
    fs.writeFileSync(config, fs.readFileSync(config, 'utf8').replace(/^\s*worktree = .*$/m, ''))
  }
  for (const [what, make, lost] of [
    ['clean', () => {}, ''],
    ['never initialized', empty, ''],
    ['not there', (sub) => fs.rmSync(sub, { recursive: true }), ''],
    ['a file deleted', (sub) => fs.rmSync(path.join(sub, 's')), ''],
    ['a commit that stays in .git/modules', (sub) => commit(sub, 'mine', { s: 'mine' }), ''],
    ['changed, new and ignored', (sub) => put(sub, { s: 'mine', n: 'n', 'in/k.log': 'k' }), 's, n, in/k.log'],
    ['renamed', (sub) => g(sub, 'mv', 's', 'other'), 'other'],
    ['staged', (sub) => (put(sub, { n: 'n' }), g(sub, 'add', 'n')), 'n'],
    ['git told not to look', (sub) => (put(sub, { s: 'mine' }), g(sub, 'update-index', '--assume-unchanged', 's')), 's'],
    ['no repository', (sub) => (empty(sub), put(sub, { 'my/notes.txt': 'mine', s: 's' })), 'my, s'],
    ['a file in its place', (sub) => (fs.rmSync(sub, { recursive: true }), fs.writeFileSync(sub, 'mine')), 'sub'],
    ['whole and pushed', whole, ''],
    ['whole, with a commit', (sub, d) => (whole(sub, d), commit(sub, 'mine', { s: 'mine' })), commits],
    ['whole, with a commit and a file', (sub, d) => (whole(sub, d), commit(sub, 'mine', { s: 'mine' }), put(sub, { n: 'n' })), `${commits}, n`],
    ['one in it', (sub) => {
      pointsTo(sub, 'more', head(sub))
      g(sub, 'commit', '-q', '-m', 'one in it')
      put(sub, { 'more/notes.txt': 'mine' })
    }, 'more/notes.txt']
  ] as [string, (sub: string, d: string) => void, string][]) {
    const d = inside(make)
    assert.equal(await submoduleInTheWay(d, ['sub', 'a'], tree(d, 'sub')), lost && subInTheWay('sub', lost), what)
  }

  // where the file comes, or what comes instead
  const d = inside((sub, d) => {
    put(sub, { s: 'mine', 'k.log': 'k' })
    pointsTo(d, 'libs/x', head(d))
    put(d, { 'libs/x/notes.txt': 'mine' })
  })
  const says = (name: string, mode?: string, incoming = [name]) => submoduleInTheWay(d, incoming, tree(d, name, mode))
  assert.equal(await says('libs'), subInTheWay('libs/x', 'notes.txt'))
  assert.equal(await says('sub/k.log'), subInTheWay('sub', 'k.log'))
  assert.equal(await says('sub/k.log/in/a'), subInTheWay('sub', 'k.log'), 'a folder for a file')
  if (!windows.skip) assert.equal(await says('SUB'), subInTheWay('sub', 's, k.log'))
  assert.deepEqual([await says('sub', '160000'), await says('sub/new'), await says('subs'), await says('other', undefined, ['sub', 'other'])], ['', '', '', ''], 'another commit, a file beside, or none')
  fs.rmSync(path.join(d, 'sub', '.git'))
  put(d, { 'sub/.git': 'gitdir: nowhere' })
  assert.match(await says('sub'), /^whether a submodule is in the way could not be checked \(.+\)\.$/)
})

test('no merge puts a file in the place of a submodule in which the user has work, and no Undo does', async () => {
  const at = await solo(fileForSub, submodule, '')
  const p = await at.look()
  /** refused with the user's file kept, until that is gone or the folder is moved aside */
  const refused = async (d: string, go: () => Promise<string>, sentence: RegExp, then: (sub: string) => void) => {
    const before = head(d)
    const sub = path.join(d, 'sub')
    put(sub, { n: 'mine' })
    assert.match(await go(), sentence)
    assert.deepEqual([head(d), fs.readFileSync(path.join(sub, 'n'), 'utf8'), g(d, 'status', '--porcelain')], [before, 'mine', 'M sub'])
    then(sub)
    assert.equal(await go(), '')
    assert.equal(fs.readFileSync(sub, 'utf8'), 'by an agent')
  }
  const clean = (sub: string) => fs.rmSync(path.join(sub, 'n'))
  const says = (failed: string, more = '') => new RegExp(`^${failed}: ${subInTheWay('sub', 'n').replaceAll('.', '\\.')}${more}$`)
  await refused(at.d, () => at.merge(p), says('Not merged'), clean)

  // in the Lead's own worktree, for the branch of a worker
  const crew = teams.get('sub')!
  g(crew.top, 'branch', 'subs')
  g(crew.top, 'reset', '-q', '--hard', 'HEAD~1')
  const { members } = fleet.fleetState('sub')!
  members.w = { ...members.sub!, id: 'w', name: 'Worker', role: 'worker', leadId: 'sub', cwd: ALL, branch: 'subs' }
  const lead = () => tool('sub', 'fleet_merge', { worker: 'Worker' })
  const own = path.join(crew.top, 'sub')
  put(own, { n: 'mine' })
  assert.match(await lead(), says('Not merged'))
  assert.equal(fs.readFileSync(path.join(own, 'n'), 'utf8'), 'mine')
  clean(own)
  assert.match(await lead(), /^Merged Worker's work /)

  await teamOf('sub')
  await refused(crew.d, crew.merge, says('Not merged', ` The work stays on ${crew.branch}\\.`), (sub) => fs.renameSync(sub, `${sub}-mine`))
  assert.equal(fs.readFileSync(path.join(crew.d, 'sub-mine', 'n'), 'utf8'), 'mine')

  // the merge that puts a submodule where a file was, and work in it since
  const { d, undo } = undoOf((d) => {
    commit(d, 'a file', { sub: 'by an agent' })
    g(d, 'branch', '-q', '-f', 'main')
    g(d, 'rm', '-q', 'sub')
    submodule(d)
  })
  g(d, 'submodule', '--quiet', 'update', '--init')
  await refused(d, undo, says('Not undone'), clean)
})

test('the folder that git is told is the one of the repository git finds, in whatever form that is there, and no outer one', async () => {
  const outer = repo().d
  const d = path.join(outer, 'inner')
  fs.cpSync(made, d, { recursive: true })
  const dot = path.join(d, '.git')
  const says = (is: string, git = is) => assert.deepEqual([workTree(path.join(d, 'app')), path.normalize(g(path.join(d, 'app'), 'rev-parse', '--show-toplevel'))], [is, git])
  says(d)
  // all but HEAD and the index is elsewhere, as for a linked worktree, and that folder may be named in full
  fs.renameSync(dot, path.join(d, 'c'))
  put(dot, { commondir: 'c\n' })
  fs.renameSync(path.join(d, 'c'), path.join(dot, 'c'))
  for (const own of ['HEAD', 'index']) fs.renameSync(path.join(dot, 'c', own), path.join(dot, own))
  says(d)
  g(d, 'branch', 'theirs')
  g(d, 'checkout', '-q', 'theirs')
  commit(d, 'theirs', { 'new.txt': 'n' })
  g(d, 'checkout', '-q', 'main')
  assert.deepEqual([await strayFolder(d), (await git(d, ['merge', '-q', '--no-ff', '--no-edit', 'theirs'])).code], ['', 0])
  assert.deepEqual([d, outer].map((at) => fs.existsSync(path.join(at, 'new.txt'))), [true, false])
  put(dot, { commondir: path.join(dot, 'c') })
  says(d)
  // git goes on to the outer one from here, and is not told so: nothing gets there that way
  put(dot, { HEAD: 'broken' })
  says(d, outer)
  // no repository, nor what is left of one
  for (const left of ['config', 'HEAD', 'objects/x']) {
    fs.rmSync(dot, { recursive: true })
    fs.mkdirSync(dot)
    says(outer)
    put(dot, { HEAD: 'ref: refs/heads/main\n', [left]: 'ref: refs/heads/main\n' })
    says(outer)
  }
})

test('a link that no file is behind stops no merge, nor does one that git takes out for a folder', async () => {
  const at = await solo(
    (top) => {
      fs.rmSync(path.join(top, 'other'))
      anew(top)
    },
    (d) => commit(d, 'a file where the folder will be', { other: 'app' })
  )
  const p = await at.look()
  // as a worktree has the user's node_modules, and one further down
  for (const link of ['node_modules', 'app/deep']) fs.symlinkSync(ALL, path.join(at.top, link), 'junction')
  const over = (...files: string[]) => linkInTheWay(at.top, files, 'HEAD')
  assert.equal(await over('app/a.ts', 'node_modulez', 'app/deeper/x'), '')
  assert.equal(await over('app/a.ts', 'app/deep/x/i.js'), `app/deep${LINK}`)
  assert.equal(await over('app/a.ts', 'node_modules/x/i.js'), `node_modules${LINK}`)
  // the same folder to Windows, and git writes there where core.protectNTFS is off
  if (!windows.skip) for (const file of ['app\\deep\\x', 'app/deep./x', 'app/deep::$INDEX_ALLOCATION/x', 'app/deep:x', 'app/DEEP/x']) assert.equal((await over(file)).toLowerCase(), `app/deep${LINK}`.toLowerCase(), file)
  for (const link of ['node_modules', 'app/deep']) fs.unlinkSync(path.join(at.top, link))
  // where it is not the one that is tracked, git sees that itself
  const to = fs.mkdtempSync(path.join(ALL, 'beside-'))
  fs.rmSync(path.join(at.d, 'other'))
  fs.symlinkSync(to, path.join(at.d, 'other'), 'junction')
  g(at.d, 'update-index', '--assume-unchanged', 'other')
  assert.equal(await at.merge(p), `Not merged, and your checkout is as it was: ${notCommitted('other')}`)
  assert.deepEqual(fs.readdirSync(to), [])
  fs.unlinkSync(path.join(at.d, 'other'))
  g(at.d, 'update-index', '--no-assume-unchanged', 'other')
  g(at.d, 'checkout', '-q', '--', 'other')
  assert.equal(await at.merge(p), '')
  assert.ok(fs.existsSync(path.join(at.d, 'other', 'new.txt')))
})

/** The same folder by the id of its volume: lstat does not say that this is a link. */
const byVolume = (to: string) => {
  const { root } = path.parse(to)
  return execFileSync(path.join(process.env.SystemRoot!, 'System32', 'mountvol.exe'), [root, '/L'], { encoding: 'utf8', windowsHide: true }).trim() + path.relative(root, to)
}
const join = (to: string, at: string) => fs.symlinkSync(to, at, 'junction')
const theirs = (files: Record<string, string>) => (top: string) => {
  for (const name of Object.keys(files)) fs.rmSync(path.join(top, name.split('/')[0]!), { recursive: true, force: true })
  commit(top, 'work', files)
}
const pointsTo = (d: string, name: string, sha: string) => g(d, 'update-index', '--add', '--cacheinfo', `160000,${sha},${name}`)
// a merge that git does not start put back every file of the last commit, those behind a junction too
for (const [what, mine, work, make, why = `other${LINK}`] of [
  ['where git has a file under it, and one of the user’s is in the way', { 'other/own.txt': 'mine' }, theirs({ 'n.txt': 'n' }), (d, to) => {
    g(d, 'update-index', '--assume-unchanged', 'other/own.txt')
    fs.rmSync(path.join(d, 'other'), { recursive: true })
    join(to, path.join(d, 'other'))
    put(d, { 'n.txt': 'in the way' })
  }, notCommitted('n.txt')],
  ['where git has a file under it, and one is announced that is not there', { 'other/own.txt': 'mine' }, theirs({ 'n.txt': 'n' }), (d, to) => {
    g(d, 'update-index', '--assume-unchanged', 'other/own.txt')
    fs.rmSync(path.join(d, 'other'), { recursive: true })
    join(to, path.join(d, 'other'))
    put(d, { x: '' })
    g(d, 'add', '-N', 'x')
    fs.rmSync(path.join(d, 'x'))
  }, notCommitted('x', true)],
  ['where git has a file of its name', { other: 'mine' }, theirs({ 'n.txt': 'n' }), (d, to) => {
    fs.rmSync(path.join(d, 'other'))
    join(to, path.join(d, 'other'))
    put(d, { 'n.txt': 'in the way' })
  }, notCommitted('n.txt')],
  ['where the index has a submodule, and the last commit a file', { other: 'mine' }, theirs({ 'n.txt': 'n' }), (d, to) => {
    g(d, 'rm', '-rq', 'other')
    pointsTo(d, 'other', head(d))
    join(to, path.join(d, 'other'))
  }, notCommitted('other', true)],
  ['that is made by the id of a volume', {}, anew, (d, to) => join(byVolume(to), path.join(d, 'other'))],
  ['where a file was moved to since', {}, theirs({ 'old/f': 'a file with some text\nby an agent\n' }), (d, to) => {
    join(to, path.join(d, 'other'))
    g(d, 'mv', 'old/f', 'other/f')
    g(d, 'commit', '-q', '-m', 'moved')
  }],
  ['where the work has a file of its name, and git ignores what is behind it', {}, theirs({ other: 'by an agent' }), (d, to) => {
    put(d, { '.git/info/exclude': 'other/*\n' })
    join(to, path.join(d, 'other'))
  }],
  ['that stands for a submodule, where the work has a file', {}, (top) => {
    g(top, 'rm', '-q', '--cached', 'lib')
    fs.rmSync(path.join(top, 'lib'), { recursive: true, force: true })
    commit(top, 'work', { lib: 'by an agent' })
  }, (d, to) => {
    fs.rmSync(path.join(d, 'lib'), { recursive: true, force: true })
    join(to, path.join(d, 'lib'))
  }, `lib${LINK}`],
  ['with the name that git gives a file whose place a folder takes', { other: 'one\n' }, theirs({ 'other/new.txt': 'by an agent' }), (d, to) => {
    commit(d, 'changed too', { other: 'two\n' })
    put(d, { '.git/info/exclude': 'other~HEAD/*\n' })
    join(to, path.join(d, 'other~HEAD'))
  }, `other~HEAD${LINK}`]
] as [string, Record<string, string>, (top: string) => void, (d: string, to: string) => void, string?][])
  test(`nothing is written or deleted behind a link ${what}`, windows, async (t) => {
    const at = await solo(work, (d) => {
      commit(d, 'mine', mine)
      if (why.startsWith('lib')) pointsTo(d, 'lib', head(d)), g(d, 'commit', '-q', '-m', 'a submodule')
    })
    const to = fs.mkdtempSync(path.join(ALL, 'beside-'))
    // now, and not with all the rest: Node 22 leaves one by the id of a volume where it is, once the folder behind it is gone
    t.after(() => fs.rmSync(path.join(at.d, 'other'), { recursive: true, force: true }))
    put(to, { 'own.txt': 'the user’s own' })
    make(at.d, to)
    const own = () => fs.readdirSync(to).map((f) => [f, fs.readFileSync(path.join(to, f), 'utf8'), fs.statSync(path.join(to, f)).ino])
    const before = own()
    const said = await at.merge(await at.look())
    assert.deepEqual(own(), before)
    assert.equal(said, `Not merged${why.endsWith(LINK) ? '' : ', and your checkout is as it was'}: ${why}`)
  })

test('links that the user has made on purpose stop no merge: to a folder kept elsewhere, to a package beside, or to a submodule', windows, async () => {
  const lib = repo().d
  const at = await solo(
    (top) => {
      pointsTo(top, 'lib', '2'.repeat(40))
      g(top, 'rm', '-q', '--cached', 'gone')
      put(top, { 'app/a.ts': 'b\n', 'app/new.ts': 'new\n' })
      g(top, 'add', 'app')
      g(top, 'commit', '-q', '-m', 'work')
    },
    (d) => {
      // as npm links a package of the workspace, in a node_modules that is committed
      put(d, { 'packages/p/i.js': 'p\n', 'node_modules/q/i.js': 'q\n', 'docs/a.md': 'a\n', 'docs/b.md': 'b\n' })
      join(path.join(d, 'packages', 'p'), path.join(d, 'node_modules', 'p'))
      for (const name of ['lib', 'gone']) pointsTo(d, name, head(lib))
      g(d, 'add', '-f', 'packages', 'node_modules', 'docs')
      g(d, 'commit', '-q', '-m', 'mine')
      assert.match(g(d, 'ls-files'), /^node_modules\/p\/i\.js$/m)
    }
  )
  const elsewhere = path.join(fs.mkdtempSync(path.join(ALL, 'beside-')), 'docs')
  fs.renameSync(path.join(at.d, 'docs'), elsewhere)
  join(elsewhere, path.join(at.d, 'docs'))
  for (const name of ['lib', 'gone']) {
    fs.rmSync(path.join(at.d, name), { recursive: true, force: true })
    join(lib, path.join(at.d, name))
  }
  // and something in each that is not committed yet
  put(elsewhere, { 'a.md': 'being written' })
  put(at.d, { 'packages/p/i.js': 'being written' })
  put(lib, { 'app/a.ts': 'being written' })
  assert.equal(await at.merge(await at.look()), '')
  assert.equal(fs.readFileSync(path.join(at.d, 'app', 'new.ts'), 'utf8'), 'new\n')
  for (const f of [path.join(elsewhere, 'a.md'), path.join(at.d, 'node_modules', 'p', 'i.js'), path.join(lib, 'app', 'a.ts')]) assert.equal(fs.readFileSync(f, 'utf8'), 'being written')
})

test('what the listing of a folder calls a link and is none stops no merge, as a file that only OneDrive has', async (t) => {
  const at = await solo(work)
  const { readdir } = fs.promises
  t.mock.method(fs.promises, 'readdir', async (...args: Parameters<typeof readdir>) => {
    const all = (await readdir(...args)) as unknown as fs.Dirent[]
    for (const e of all) e.isSymbolicLink = () => true
    return all
  })
  assert.equal(await at.merge(await at.look()), '')
})

/** Whether this account may make a link that is no junction: on Windows it takes the developer mode. */
const links = (() => {
  try {
    fs.symlinkSync('nowhere', path.join(ALL, 'link'))
    return true
  } catch {
    return false
  }
})()
test('nor does a link that the repository tracks, for which the work has a folder', { skip: !links && 'no right to make one' }, async () => {
  const at = await solo(
    (top) => {
      fs.unlinkSync(path.join(top, 'other'))
      anew(top)
    },
    (d) => {
      fs.symlinkSync('app', path.join(d, 'other'))
      commit(d, 'a link')
    }
  )
  assert.equal(await at.merge(await at.look()), '')
  assert.deepEqual([fs.existsSync(path.join(at.d, 'other', 'new.txt')), fs.existsSync(path.join(at.d, 'app', 'new.txt'))], [true, false])
  // and one to a file is not what this is about
  fs.symlinkSync('a.ts', path.join(at.d, 'app', 'file'))
  assert.equal(await linkInTheWay(at.d, ['app/file'], 'HEAD'), '')
})

test('a merge over what is not committed is refused before git starts it, and all of that is named; a file whose time alone is new is none of it', async () => {
  const more = (top: string) => commit(top, 'work', { 'app/a.ts': 'b\n', 'old/f': 'theirs\n', 'n.txt': 'n\n' })
  const at = await solo(more)
  const p = await at.look()
  let started = 0
  watching = (args) => void (args.includes('merge') && started++)
  put(at.d, { 'app/a.ts': 'mine\n', 'old/f': 'mine\n', 'n.txt': 'mine\n', 'infra/prod.tf': 'mine, and not in the way\n' })
  const said = await at.merge(p)
  assert.deepEqual([said.replace(/work in .* that/, ''), /work in (.*) that/.exec(said)![1]!.split(', ').sort()], [`Not merged, and your checkout is as it was: ${notCommitted('')}`.replace(/work in .* that/, ''), ['app/a.ts', 'n.txt', 'old/f']])
  g(at.d, 'checkout', '-q', '--', 'app', 'old')
  fs.rmSync(path.join(at.d, 'n.txt'))
  // git merges over nothing that is staged, wherever it is
  g(at.d, 'add', 'infra')
  assert.equal(await at.merge(p), `Not merged, and your checkout is as it was: ${notCommitted('infra/prod.tf', true)}`)
  assert.equal(started, 0)
  g(at.d, 'reset', '-q')
  fs.utimesSync(path.join(at.d, 'app', 'a.ts'), 1, 1)
  assert.equal(await at.merge(p), '')
  watching = null
  assert.deepEqual([started, fs.readFileSync(path.join(at.d, 'infra', 'prod.tf'), 'utf8')], [1, 'mine, and not in the way\n'])
  // what is in already is merged again as ever, also with something staged
  g(at.d, 'add', 'infra')
  assert.equal(await at.merge(await at.look()), '')
})

test('nor is it started for a Lead or from a card', async () => {
  const crew = teams.get('waits')!
  g(crew.top, 'branch', 'worker')
  g(crew.top, 'reset', '-q', '--hard', 'HEAD~1')
  const { members } = fleet.fleetState('waits')!
  members.w = { ...members.waits!, id: 'w', name: 'Worker', role: 'worker', leadId: 'waits', cwd: ALL, branch: 'worker' }
  put(crew.top, { 'app/a.ts': 'the Lead’s' })
  assert.equal(await tool('waits', 'fleet_merge', { worker: 'Worker' }), `Not merged: ${notCommitted('app/a.ts')}`)
  g(crew.top, 'reset', '-q', '--hard', 'worker')
  await teamOf('waits')
  put(crew.d, { 'app/a.ts': 'mine' })
  assert.equal(await crew.merge(), `Not merged: ${notCommitted('app/a.ts')} The work stays on ${crew.branch}.`)
})

test('with a git before 2.38, which cannot say what a merge will make, work is merged and refused as before', async (t) => {
  const at = await solo((top) => commit(top, 'work', { 'app/a.ts': 'b\n', 'other/new.txt': 'n' }))
  const p = await at.look()
  const now = childProcess.execFile as any
  t.mock.method(childProcess, 'execFile', (file: string, args: string[], opts: object, done: any) => (args.includes('merge-tree') ? setImmediate(done, Object.assign(new Error('usage'), { code: 129 }), '', 'usage: git merge-tree\n') : now(file, args, opts, done)))
  syncBuiltinESMExports()
  t.after(() => (t.mock.restoreAll(), syncBuiltinESMExports()))
  await noLink(at.d, () => at.merge(p), 'Not merged')
  put(at.d, { 'app/a.ts': 'mine' })
  assert.match(await at.merge(p), /^Not merged, and your checkout is as it was: error: Your local changes to the following files would be overwritten by merge:\s+app\/a\.ts/)
  g(at.d, 'checkout', '-q', '--', 'app')
  assert.equal(await at.merge(p), '')
})

test('nor do Pull and Checkout in the Git card write to another folder', async () => {
  const { d } = repo()
  g(d, 'checkout', '-q', '-b', 'theirs')
  anew(d)
  g(d, 'push', '-q', 'origin', 'theirs:main')
  g(d, 'checkout', '-q', 'main')
  g(d, 'branch', '-q', '-u', 'origin/main')
  declareProject(d)
  const says = (channel: string, ...args: string[]) => async () => (await ipcMain.invoke(channel, d, ...args)).error ?? ''
  await onlyHere(d, says('git:checkout', 'theirs'), 'Not checked out')
  await onlyHere(d, says('git:pull'), 'Not pulled')
  // the fetch takes the longest, so it asks after that
  assert.match(await tooLate('fetch', says('git:pull')), /^Not pulled: git would write to /)
  assert.equal(await says('git:pull')(), '')
  assert.ok(fs.existsSync(path.join(d, 'other', 'new.txt')))
})

/** The agent has the user's commits in its branch too, but `infra/prod.tf` as it was before the last of them. */
function undoes(top: string, theirs: string) {
  g(top, 'merge', '-q', '--no-ff', '--no-commit', theirs)
  put(top, { 'infra/prod.tf': 'one\n' })
  commit(top, 'with yours')
}
const fixed = (d: string) => commit(d, 'a fix', { 'infra/prod.tf': 'fixed\n' })

test('a change of the user’s that the branch has undone is shown, also where the two were merged into each other', async (t) => {
  const at = await solo((top) => commit(top, 'work', { 'app/b.ts': 'b\n' }))
  fixed(at.d)
  const fix = head(at.d)
  assert.equal(await at.merge(await at.look()), '')
  // two commits in common now, none of them in the other. Git takes the first, which either can be
  undoes(at.top, fix)
  const shown = async () => ((await at.look()).diff.match(/^[-+]\w.*/gm) ?? []).join(' ')
  assert.equal(g(at.d, 'merge-base', '--all', 'HEAD', at.branch).split('\n').length, 2)
  assert.equal(await shown(), '-fixed +one')
  // where the merge ends in a conflict the branch as it is, and not a file with git's marks in it
  commit(at.d, 'mine', { 'app/c.ts': 'mine\n' })
  commit(at.top, 'theirs', { 'app/c.ts': 'theirs\n' })
  assert.equal(await shown(), '-mine +theirs -fixed +one')
  g(at.d, 'reset', '-q', '--hard', 'HEAD~1')
  g(at.top, 'reset', '-q', '--hard', 'HEAD~1')
  // with a git that cannot say what the merge makes, that and the user's newer work
  const now = childProcess.execFile as any
  t.mock.method(childProcess, 'execFile', (file: string, args: string[], opts: object, done: any) => (args.includes('merge-tree') ? setImmediate(done, Object.assign(new Error('usage'), { code: 129 }), '', 'usage: git merge-tree\n') : now(file, args, opts, done)))
  syncBuiltinESMExports()
  t.after(() => (t.mock.restoreAll(), syncBuiltinESMExports()))
  commit(at.d, 'newer', { 'app/a.ts': 'mine\n' })
  assert.equal(await shown(), '-mine +a -fixed +one')
})

test('and on a team’s card: a file that it does not show is not merged, whatever branch the user is on by then', async () => {
  const at = teams.get('undoes')!
  const files = () => [at.ready().files, at.ready().stat!.map((f) => f.path)]
  // the user is on another branch as the card is made, without the fix
  g(at.d, 'checkout', '-q', '-b', 'side')
  g(at.d, 'checkout', '-q', 'main')
  fixed(at.d)
  g(at.d, 'checkout', '-q', 'side')
  undoes(at.top, 'main')
  await teamOf('undoes')
  assert.deepEqual(files(), [['app/b.ts'], ['app/b.ts']])
  g(at.d, 'checkout', '-q', 'main')
  assert.equal(await at.merge(), `Not merged: on main it would also change infra/prod.tf, which the card does not show. Have the team finish again, and merge from its new card. The work stays on ${at.branch}.`)
  await at.finish()
  assert.deepEqual(files(), [['app/b.ts', 'infra/prod.tf'], ['app/b.ts', 'infra/prod.tf']])
  assert.match(await at.diff(), /^-fixed\n\+one$/m)
  // the fix is not in what is shown, and goes up with a push
  assert.equal((await at.ask()).own, 1)
  assert.equal(await at.merge(), '')
})

test('a team that has the user’s newer commits in its branch is merged as ever, also on another branch than its card was made on', async () => {
  const at = teams.get('elsewhere')!
  g(at.d, 'branch', 'side')
  fixed(at.d)
  g(at.top, 'merge', '-q', '--no-ff', '--no-edit', 'main')
  g(at.d, 'checkout', '-q', 'side')
  await teamOf('elsewhere')
  g(at.d, 'checkout', '-q', 'main')
  commit(at.d, 'newer', { 'app/a.ts': 'mine\n' })
  assert.equal(await at.merge(), '')
  assert.deepEqual(['app/a.ts', 'app/b.ts', 'infra/prod.tf'].map((f) => fs.readFileSync(path.join(at.d, f), 'utf8')), ['mine\n', 'b\n', 'fixed\n'])
})

test('a commit of the user’s that the team has merged may be another one since: what the merge does not change needs no card', async () => {
  const at = teams.get('squashed')!
  commit(at.d, 'yours', { 'app/yours.ts': 'y\n' })
  g(at.top, 'merge', '-q', '--no-ff', '--no-edit', 'main')
  await teamOf('squashed')
  assert.deepEqual(at.ready().files, ['app/b.ts'])
  // taken back: the merge would bring it again
  g(at.d, 'reset', '-q', '--hard', 'HEAD~1')
  assert.equal(await at.merge(), `Not merged: on main it would also change app/yours.ts, which the card does not show. Have the team finish again, and merge from its new card. The work stays on ${at.branch}.`)
  // the same change, with another, as one new commit; and a newer file of the user's
  commit(at.d, 'yours, and more', { 'app/yours.ts': 'y\n', 'app/more.ts': 'm\n' })
  assert.equal(await at.merge(), '')
  assert.deepEqual(['yours', 'more', 'b'].map((f) => fs.existsSync(path.join(at.d, 'app', `${f}.ts`))), [true, true, true])
})

test('a repository whose files are elsewhere than its .git, or that is reached another way, is merged into as ever', async () => {
  const { d } = repo()
  submodule(d)
  // git's own: each submodule has the key
  const sub = path.join(d, 'sub')
  assert.equal(g(sub, 'config', 'core.worktree'), '../../../sub')
  const linked = `${d}-linked`
  g(d, 'worktree', 'add', '-q', '-b', 'linked', linked)
  const apart = `${d}-apart`
  g(ALL, 'init', '-q', '--separate-git-dir', `${d}-apart-git`, apart)
  commit(apart, 'one', { 'app/a.ts': 'a\n' })
  const link = `${d}-link`
  fs.symlinkSync(d, link, 'junction')
  const folders = { sub, linked, apart, link, 'in a folder': path.join(d, 'app'), 'in a folder of a link': path.join(link, 'app'), 'in one of a linked worktree': path.join(linked, 'app') }
  for (const [name, folder] of Object.entries(process.platform === 'win32' ? { ...folders, casing: path.join(d.toUpperCase(), 'APP') } : folders)) assert.equal(await strayFolder(folder), '', name)
  // named by the key in another way than git names it
  g(d, 'config', 'core.worktree', link)
  assert.equal(await strayFolder(d), '')

  const root = sub
  const { cwd, branch } = await createSolo(root, 'proj', 'Maya')
  anew(cwd)
  declareProject(root)
  const p: SoloPreview = await ipcMain.invoke('solo:preview', root, 'proj', cwd)
  await ipcMain.invoke('solo:merge', root, 'proj', cwd, branch, p.head, p.into, p.onto)
  assert.equal(fs.readFileSync(path.join(sub, 'other', 'new.txt'), 'utf8'), 'by an agent')
})

test('a repository without a folder of files has worktrees as ever, and no files of its own; nor does the Git card see others than git does', async () => {
  const { d, remote } = repo()
  // as many who work in worktrees have it: a bare repository in a folder, and a .git that names it
  const holder = `${d}-holder`
  fs.cpSync(remote, path.join(holder, '.bare'), { recursive: true })
  put(holder, { '.git': 'gitdir: ./.bare\n' })
  // in the folder of another repository
  const inside = path.join(d, 'inside.git')
  fs.cpSync(remote, inside, { recursive: true })
  const status = (cwd: string) => (declareProject(cwd), ipcMain.invoke('git:status', cwd))
  for (const cwd of [remote, holder, inside]) {
    assert.deepEqual(await status(cwd), { ok: false, error: 'Not a git repository' }, cwd)
    const at = await createSolo(cwd, 'proj', 'Maya')
    assert.deepEqual([g(at.cwd, 'status', '--porcelain'), fs.existsSync(path.join(at.cwd, 'app', 'a.ts'))], ['', true], cwd)
    // nothing that needs files runs there
    if (cwd !== holder) for (const args of [['add', '-A'], ['rev-parse', '--show-toplevel']]) assert.match((await git(cwd, args)).stderr, /must be run in a work tree/, cwd)
  }
  // a folder that is no repository, though it has a .git
  fs.mkdirSync(path.join(d, 'app', '.git'))
  assert.equal((await git(path.join(d, 'app'), ['rev-parse', '--show-prefix'])).stdout, 'app/\n')
  // a link into a repository, with none of it above the link
  const into = `${d}-into`
  fs.symlinkSync(path.join(d, 'infra'), into, 'junction')
  put(d, { 'infra/new.tf': 'new\n' })
  assert.equal((await git(into, ['status', '--porcelain', '.'])).stdout, '?? infra/new.tf\n')
  // someone who has their files elsewhere on purpose
  const files = fs.mkdtempSync(path.join(ALL, 'files-'))
  g(d, 'config', 'core.worktree', files)
  assert.equal((await status(d)).status.root, files.replaceAll('\\', '/'))
})

test('the Git card’s Pull goes by git’s own rules for a merge, or the user’s', async () => {
  const says = async (hooks: boolean) => (await git(made, ['config', '--get-regexp', '^merge\\.(directoryrenames|default)$'], { hooks })).stdout
  assert.deepEqual([await says(true), await says(false)], ['', 'merge.directoryrenames false\nmerge.default text\n'])
})

test('changes that are longer than what is shown say so in their last line', async () => {
  const last = '\n\\ The changes go on after this. The rest is not shown here.'
  // more than is shown, and more than is read at all
  for (const size of [500_000, 9_000_000]) {
    const at = await solo((top) => void commit(top, 'work', { 'app/a.ts': `${'x'.repeat(99)}\n`.repeat(size / 100) }))
    const { diff } = await at.look()
    // up to its last whole line: a half one would pass for one
    assert.ok(diff.endsWith(`\n+${'x'.repeat(99)}${last}`))
    assert.ok(diff.length <= 400_000 + last.length && diff.length > 399_000, String(diff.length))
  }
  const crew = await teamOf('one')
  assert.ok(!(await crew.diff()).includes(last))
  short = true
  // nobody knows whether its last line, +b, is whole
  assert.ok((await crew.diff().finally(() => (short = false))).endsWith(`-a${last}`))
  commit(crew.top, 'more', { 'app/b.ts': `${'x'.repeat(99)}\n`.repeat(5000) })
  await crew.finish()
  assert.ok((await crew.diff()).endsWith(last))
  assert.deepEqual([crew.ready().risks, crew.ready().risksUnread], [[], []], 'read whole, though not shown whole')
  // past what is read for the card: it must not look as if there were nothing to say
  commit(crew.top, 'huge', { 'app/c.ts': `${'x'.repeat(99)}\n`.repeat(170_000) })
  await crew.finish()
  assert.deepEqual(crew.ready().risksUnread, [RISKS_PARTIAL])
  assert.match(await ipcMain.invoke('fleet:diff', crew.id, 'app/a.ts'), /\n-a\n\+b$/)
  g(crew.top, 'reset', '-q', '--hard', 'HEAD~2')
})

// ---------------------------------------------------------------- what a push sends, and where

test('a push sends the commit alone, with no tag and no option from the config', async () => {
  const at = plain
  g(at.top, 'tag', '-a', 'v9.9.9', '-m', 'a release')
  g(at.d, 'config', 'push.followTags', 'true')
  // the remote takes none, and would refuse the push
  g(at.d, 'config', 'push.pushOption', 'ci.skip')
  assert.equal(await at.push(await at.look()), OPENED[1].trim())
  assert.deepEqual(branches(at.remote), [at.branch])
})

test('the Git card’s Push is the user’s own, and goes by their settings', async () => {
  const { d, remote } = repo()
  declareProject(d)
  g(d, 'config', 'push.followTags', 'true')
  g(d, 'tag', '-a', 'v1', '-m', 'a release')
  const r = await ipcMain.invoke('git:push', d)
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.deepEqual(branches(remote), ['v1'])
})

test('a console whose worktree is on another branch now is neither merged nor pushed', async () => {
  const at = plain
  const p = await at.look()
  g(at.top, 'checkout', '-q', '-B', 'production')
  const says = `The worktree is on production now, not ${at.branch}. Look again, then retry.`
  assert.deepEqual([await at.push(p), await at.merge(p)], [says, says])
  assert.ok(!branches(at.remote).includes('production'))
  g(at.top, 'checkout', '-q', at.branch)
})

test('a team’s card that changed while the user was asked is not pushed, nor for another branch than they were told', async () => {
  const at = await teamOf('one')
  const shown = at.ready().head
  commit(at.top, 'more', { 'app/a.ts': 'unseen\n' })
  await at.finish()
  assert.equal(await at.push(shown), 'The Ready card changed since you looked at it. Check it again, then open the pull request.')
  g(at.d, 'checkout', '-q', '-b', 'other')
  assert.equal(await at.push(), 'Your checkout is on other now, not main. Look again, then retry.')
  assert.deepEqual(branches(at.remote), [])
  assert.equal(await at.push(at.ready().head, 'other'), OPENED[1].trim())
  assert.equal(g(at.remote, 'rev-parse', at.branch), at.ready().head)
  g(at.d, 'checkout', '-q', 'main')
})

test('before a push the user is told every address, and how many commits of their own go up with it', async () => {
  const at = await solo(work, (d) => void (commit(d, 'mine'), commit(d, 'mine too')))
  // not one of those: it is not in the branch that is pushed
  commit(at.d, 'made since')
  const p = await at.look()
  assert.deepEqual([p.commits, p.to, p.own], [['work'], [url(at.d)], 2])

  const crew = await teamOf('one')
  assert.deepEqual(await crew.ask(), { into: 'main', to: [url(crew.d)], own: 0 })
  const config = path.join(crew.d, '.git', 'config')
  const was = fs.readFileSync(config)
  fs.appendFileSync(config, '[remote "origin"]\n\tpushurl = https://ada:s3cret@one.invalid/r.git\n\tpushurl = git@two.invalid:r.git\n')
  assert.deepEqual((await crew.ask()).to, ['https://one.invalid/r.git', 'two.invalid:r.git'])
  g(crew.d, 'remote', 'remove', 'origin')
  await assert.rejects(crew.ask(), /^Error: This repository has no origin to push to\.$/)
  fs.writeFileSync(config, was)
  g(crew.d, 'checkout', '-q', '--detach')
  await assert.rejects(crew.ask(), /^Error: Your checkout is not on a branch \(detached HEAD\)\./)
  g(crew.d, 'checkout', '-q', 'main')
})

test('where git cannot say what a push would take along, nothing is pushed, and a console’s work can still be merged', async () => {
  const at = await solo(work)
  const broken = path.join(at.d, '.git', 'refs', 'remotes', 'origin', 'broken')
  fs.writeFileSync(broken, `${'1'.repeat(40)}\n`)
  const p = await at.look()
  assert.deepEqual([p.to, p.own], [[], 0])
  assert.match(p.unread!, /^What would be pushed could not be read: fatal: bad object origin\/broken/)
  assert.equal(await at.merge(p), '')

  // a commit that is not there is not the same as one that has nothing in common with the team's
  const crew = await teamOf('old')
  const from = (base: string) => (crew.ready().range = `${base}..${crew.ready().head}`)
  from('1'.repeat(40))
  await assert.rejects(crew.ask(), /^Error: What would be pushed could not be read: fatal: /)
  from(g(crew.d, 'commit-tree', '-m', 'of its own', 'HEAD^{tree}'))
  assert.equal((await crew.ask()).own, 0)
})

test('a card that names no commit is not pushed: that would send whatever the Lead is at now', async () => {
  const at = await teamOf('old')
  delete at.ready().head
  const says = 'This card does not say which commit it is for, so nothing was pushed. Have the team finish again, and open the pull request from its new card.'
  await assert.rejects(at.ask(), { message: says })
  assert.equal(await at.push(undefined), says)
  assert.deepEqual(branches(at.remote), [])
})

test('an address is shown without a user name and a password, and never as another server', () => {
  for (const [address, shown] of [
    ['https://ada:s3cret@host.invalid/o/r.git', 'https://host.invalid/o/r.git'],
    ['https://token@host.invalid/o/r.git', 'https://host.invalid/o/r.git'],
    ['git@host.invalid:o/r.git', 'host.invalid:o/r.git'],
    ['ssh://git@host.invalid:22/o/r.git', 'ssh://host.invalid:22/o/r.git'],
    ['foo::https://ada:s3cret@host.invalid/', 'foo::https://host.invalid/'],
    // an @ that is no user name: without what is before it, it would read as another server
    ['https://evil.invalid/@github.com/o/r.git', 'https://evil.invalid/@github.com/o/r.git'],
    ['evil.invalid:x@github.com:o/r.git', 'evil.invalid:x@github.com:o/r.git'],
    ['C:/some@where/r.git', 'C:/some@where/r.git'],
    ['../some@where/r.git', '../some@where/r.git']
  ] as const)
    assert.equal(fleet.bareAddress(address), shown)
})

test('where gh fails after the push it is said that the branch is pushed, and a pull request that is there already is no failure', async (t) => {
  const p = await plain.look()
  for (const at of [{ push: () => plain.push(p), remote: plain.remote, branch: plain.branch }, await teamOf('two')]) {
    saysGh(t, [1, '', 'GraphQL: something is wrong\n'])
    assert.equal(await at.push(), 'The branch was pushed, but the pull request was not opened: GraphQL: something is wrong')
    assert.deepEqual(branches(at.remote), [at.branch])
    assert.deepEqual([asked.length, asked[0]!.slice(0, 7)], [1, ['pr', 'create', '--draft', '--base', 'main', '--head', at.branch]])
    saysGh(t, [1, '', `a pull request for branch "${at.branch}" into branch "main" already exists:\nhttps://example.invalid/pull/7\n`])
    assert.equal(await at.push(), 'https://example.invalid/pull/7')
  }
  assert.equal(teams.get('two')!.ready().prUrl, 'https://example.invalid/pull/7')
})

// the last one: it takes the team away
test('a Discard right after “Open draft PR” pushes nothing', async () => {
  commit(teams.get('one')!.top, 'more')
  const at = await teamOf('one')
  const { head } = at.ready()
  const { members } = fleet.fleetState('one')!
  members.w = { ...members.one!, id: 'w', name: 'Worker', role: 'worker', leadId: 'one', cwd: ALL, branch: undefined }
  const press = at.push()
  // its worker is still being ended when the push would begin, and the Lead comes after that
  stopping = press.then(() => {})
  assert.equal(await ipcMain.invoke('fleet:discard', at.id), true)
  assert.match(await press, /^Nothing was pushed: meanwhile this work was merged or discarded, /)
  assert.notEqual(g(at.remote, 'for-each-ref', '--format=%(objectname)', `refs/heads/${at.branch}`), head)
})
