// Every IPC handler that is handed a path has to ask roots.ts about it. The renderer is the trust
// boundary, but the paths it sends come out of board files, and board files are written by the agents
// the app runs. fsops-confine.test.ts checks the handlers it knows about; this one reads the source, so
// a handler added later cannot take a path nobody checked.
//
// It parses the main process rather than matching text, and it fails on what it cannot read: a handler
// it skipped would look the same as one that passed. A parameter counts as a path unless its name is in
// NOT_A_PATH, so a new name is asked about too.
//
// What it does not prove: that the handler then acts on the path allowedPath returned rather than on the
// one it was given (only that it reads the answer somewhere after asking), or, for an object, that every
// path field in it was checked. The confinement tests of each module cover those by calling the handler.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseSync } from 'vite'
import { INVOKE_CHANNELS, SEND_CHANNELS } from '../../src/shared/ipc'

const MAIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'main')
const FILES = fs
  .readdirSync(MAIN)
  .filter((f) => f.endsWith('.ts'))
  .map((f) => ({ rel: f, text: fs.readFileSync(path.join(MAIN, f), 'utf8') }))

/** The two that answer whether a path is inside the allowed folders. */
const CONFINES = new Set(['allowedPath', 'validCwd'])

/** Parameter names that never hold a path. Anything else does, until it is confined or exempted. */
const NOT_A_PATH = new Set([
  // ids and names, looked up or compared
  'id', 'projectId', 'leadId', 'agentId', 'runId', 'reqId', 'toId', 'askId', 'webContentsId', 'agent', 'name', 'key', 'token', 'who', 'fingerprint',
  // text and content
  'text', 'content', 'message', 'data', 'html', 'b64', 'answer', 'command', 'url', 'color',
  // git revisions and branch names
  'head', 'commit', 'hash', 'branch',
  // numbers, switches and choices
  'n', 'depth', 'cols', 'rows', 'chars', 'force', 'submit', 'off', 'all', 'create', 'network', 'ext', 'filters'
])

/** '<channel> <parameter>': why it needs no allowedPath. */
const EXEMPT: Record<string, string> = {
  'dialog:saveFile defaultPath': 'only where the save dialog starts; the user picks the file, and that pick is what is granted',
  'fs:grantDropped p': 'this is how a path becomes allowed: grantDropped() takes only what exists and refuses the disk, the home folder and above; only the preload sends it, for a real dropped file',
  'store:projectId p': 'this is how the project root is named: declareProject() takes only an existing folder, and projectRoot() refuses one too broad to be a project',
  'store:saveProject p': 'a board, written to dirs.projects under an id saveProject() checks; its path field is not opened, and projectRoot() refuses one too broad to be a project',
  'pty:teamRules rules': 'a list of { leadId, command, fingerprint }, kept in memory to word an approval card; none is a path and nothing is opened',
  'stop:pauseAll known': 'console ids, looked up among the running consoles',
  'store:setSettings patch':'settings, merged into app.json; no field of it is opened here',
  'store:setGlobal value': 'stored in app.json under a key; mainOwnedGlobal() keeps the grants themselves out of reach. One key names folders, sweepRoots: it lets the morning sweep run git in the repositories under folders the user chose in the Sweep panel, wherever they are, and that is allowed on purpose. Those commands only read, except that the panel’s opt-in "Fetch remotes" runs git fetch in those repositories, which contacts their remotes and updates their remote-tracking branches',
  'skills:read file': 'insideRoots() holds it to the skills folders; the personal one (~/.claude/skills) is outside what allowedPath allows',
  'skills:save file': 'insideRoots() holds it to the skills folders; the personal one (~/.claude/skills) is outside what allowedPath allows',
  'skills:delete dir': 'insideRoots() holds it to the skills folders; the personal one (~/.claude/skills) is outside what allowedPath allows',
  'skills:open dir': 'insideRoots() and isRoot() hold it to the skills folders; the personal one (~/.claude/skills) is outside what allowedPath allows',
  'git:diff file': 'relative to the repository validCwd() passed; diff() refuses one that resolves outside it',
  'git:diff opts': '{ untracked, staged }: two switches',
  'git:commit files': 'pathspecs given to git after --, in the repository validCwd() passed; git refuses one outside it',
  'git:commit shown': 'only compared with the names git status lists',
  'usage:spentIn cwds': 'turned into the names Claude Code gives its log folders and looked up among logs already read; never opened',
  'fs:write opts': '{ base }: the text the editor started from',
  'fleet:diff file': 'a :(literal) pathspec given to git after --, naming a file between two commits; nothing on disk is opened',
  'fleet:ack v': '{ name }: what the board called the new console',
  'journal:append entry': 'the text of an entry; append() picks the file from the date',
  'journal:read opts': '{ days, limit, kind, strict }: numbers, clamped by read(), a kind or several that it only compares with, and a switch',
  'sweep:run opts': '{ fetch }: a switch',
  'usage:tokens opts': '{ force }: a switch',
  'usage:sessions ids': 'conversation ids, looked up among logs already read',
  'sessions:search query': 'the words to look for in the conversations listSessions() found; never part of a path',
  'sessions:context profileId': 'only compared with the ids of the sign-ins the app has; the folder is the one the match names',
  'solo:sweep inUse': 'only compared with the folders of this project’s own worktrees, to leave those alone; none is opened',
  'git:commit finishing': 'a switch: whether the hooks stay off',
  'fleet:openPr into': 'the branch the user was shown, only compared with the one the checkout is on',
  'solo:merge into': 'the branch the user was shown, only compared with the one the checkout is on',
  'solo:merge onto': 'the commit the user was shown it against, only compared with the one the checkout is at',
  'solo:pr onto': 'the commit the user was shown it against, only compared with the one the checkout is at',
  'solo:pr into': 'the branch the user was shown, only compared with the one the checkout is on',
  'solo:pr title': 'the text of the pull request, given to gh after --title',
  'solo:pr body': 'the text of the pull request, given to gh after --body'
}

type Node = { type: string; [k: string]: any }
interface Handler {
  file: string
  channel: string
  /** null: this test could not find the function, or read its parameters */
  params: string[] | null
  /** the path-like parameters nothing confines */
  open: string[]
}

function visit(node: any, fn: (n: Node, parent: Node | null) => void, parent: Node | null = null): void {
  if (Array.isArray(node)) for (const n of node) visit(n, fn, parent)
  else if (node && typeof node === 'object') {
    if (typeof node.type === 'string') fn(node, parent)
    for (const v of Object.values(node)) visit(v, fn, typeof node.type === 'string' ? node : parent)
  }
}

const isFn = (n: any) => ['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration'].includes(n?.type)

/** The parameter's name, or null for a shape this test does not read (destructured, rest). */
function paramName(p: Node): string | null {
  if (p.type === 'AssignmentPattern') return paramName(p.left)
  return p.type === 'Identifier' ? p.name : null
}

/** The expression, or the part of it from `after` on, reads this variable (a property that happens to share its name does not count). */
function mentions(expr: Node, name: string, after = 0): boolean {
  let hit = false
  visit(expr, (n, parent) => {
    if (n.type !== 'Identifier' || n.name !== name || n.start < after) return
    if (parent?.type === 'MemberExpression' && parent.property === n && !parent.computed) return
    if (parent?.type === 'Property' && parent.key === n && parent.value !== n && !parent.shorthand) return
    hit = true
  })
  return hit
}

function handlersIn(file: string, text: string, method: 'handle' | 'on'): Handler[] {
  const parsed = parseSync(file, text, { lang: 'ts' })
  assert.deepEqual(parsed.errors, [], `${file} parses`)

  // every named function of the file, wherever it is declared
  const named = new Map<string, Node[]>()
  const add = (name: string, fn: Node) => named.set(name, [...(named.get(name) ?? []), fn])
  visit(parsed.program, (n) => {
    if (n.type === 'FunctionDeclaration' && n.id) add(n.id.name, n)
    if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier' && isFn(n.init)) add(n.id.name, n.init)
  })

  /** This call's answer goes into a variable that nothing after it in the function reads. */
  const ignored = (fn: Node, call: Node): boolean => {
    let into: { name: string; end: number } | null = null
    // the innermost declaration or assignment around the call: visit goes from the outside in
    visit(fn.body, (n) => {
      const [to, from] = n.type === 'VariableDeclarator' ? [n.id, n.init] : n.type === 'AssignmentExpression' ? [n.left, n.right] : []
      if (to?.type === 'Identifier' && from && from.start <= call.start && call.end <= from.end) into = { name: to.name, end: n.end }
    })
    if (!into) return false
    const { name, end } = into as { name: string; end: number }
    return !mentions(fn.body, name, end)
  }

  /** This function, or one in the same file it passes the parameter to, asks about it and uses the answer. */
  const confines = (fn: Node, name: string, seen: Node[] = []): boolean => {
    let ok = false
    visit(fn.body, (n, parent) => {
      if (ok || n.type !== 'CallExpression' || n.callee.type !== 'Identifier' || parent?.type === 'ExpressionStatement' || ignored(fn, n)) return
      const at = n.arguments.findIndex((a: Node) => mentions(a, name))
      if (at < 0) return
      if (CONFINES.has(n.callee.name)) {
        ok = at === 0
        return
      }
      const helpers = named.get(n.callee.name) ?? []
      ok = helpers.length > 0 && helpers.every((h) => {
        const inner = h.params[at] && paramName(h.params[at])
        return !!inner && !seen.includes(h) && confines(h, inner, [...seen, h])
      })
    })
    return ok
  }

  const out: Handler[] = []
  visit(parsed.program, (n) => {
    if (n.type !== 'CallExpression' || n.callee.type !== 'MemberExpression' || n.callee.property.name !== method) return
    const on = n.callee.object
    if ((on.type === 'MemberExpression' ? on.property.name : on.name) !== 'ipc') return
    const [channel, given] = n.arguments as Node[]
    const h: Handler = { file, channel: channel?.type === 'Literal' ? String(channel.value) : '?', params: null, open: [] }
    out.push(h)
    // git.ts registers safe(fn): safe drops the event and passes the rest on
    const wrapped = given?.type === 'CallExpression' && given.callee.name === 'safe'
    let fn = wrapped ? given.arguments[0] : given
    if (fn?.type === 'Identifier') {
      const found = named.get(fn.name) ?? []
      fn = found.length === 1 ? found[0] : null
    }
    if (h.channel === '?' || !isFn(fn)) return
    const params = (fn.params as Node[]).slice(wrapped ? 0 : 1).map(paramName)
    if (params.includes(null)) return
    h.params = params as string[]
    h.open = h.params.filter((p) => !NOT_A_PATH.has(p) && !confines(fn, p))
  })
  return out
}

const all = (method: 'handle' | 'on') => FILES.flatMap((f) => handlersIn(f.rel, f.text, method))
const HANDLERS = [...all('handle'), ...all('on')]

test('every handler was read: none is skipped because of how it is written', () => {
  assert.deepEqual(HANDLERS.filter((h) => !h.params).map((h) => `${h.file} ${h.channel}`), [], 'this test cannot read these: teach it their shape')
  for (const [method, channels] of [['handle', INVOKE_CHANNELS], ['on', SEND_CHANNELS]] as const) {
    const written = FILES.reduce((n, f) => n + (f.text.match(new RegExp(`\\bipc\\s*\\.\\s*${method}\\s*\\(`, 'g')) ?? []).length, 0)
    const read = all(method)
    assert.equal(read.length, written, `every ipc.${method}( in src/main was examined`)
    // and a handler registered some other way is still a channel, so it would be missing here
    assert.deepEqual(read.map((h) => h.channel).sort(), [...channels].sort(), `the ipc.${method} handlers are the channels of shared/ipc.ts`)
  }
})

test('every handler that takes a path confines it, or says here why it need not', () => {
  const open = HANDLERS.flatMap((h) => h.open.map((p) => `${h.channel} ${p}`))
  assert.deepEqual(open.filter((k) => !EXEMPT[k]), [],
    'these take a path nothing checks: use what allowedPath() returns, or exempt the parameter with a reason')
  assert.deepEqual(Object.keys(EXEMPT).filter((k) => !open.includes(k)), [], 'these exemptions excuse nothing any more: remove them')
})

test('validCwd still asks roots.ts', () => {
  const git = FILES.find((f) => f.rel === 'git.ts')!.text
  assert.match(git, /function validCwd\(cwd: string\) \{[^}]*\ballowed\(cwd, /)
})

test('the check itself notices an unconfined path in each shape handlers come in', () => {
  const openIn = (src: string) => handlersIn('x.ts', src, 'handle').map((h) => h.params && h.open)
  assert.deepEqual(openIn(`ctx.ipc.handle('a', (_e, cwd: string) => run(cwd))`), [['cwd']])
  assert.deepEqual(openIn(`ipc.handle('a', async (_e, id: string, req: Req) => { await run(req.cwd) })`), [['req']])
  assert.deepEqual(openIn(`async function status(cwd: string) { return run(cwd) }\nipc.handle('a', safe(status))`), [['cwd']])
  assert.deepEqual(openIn(`ipc.handle('a', (_e, file: string, dir: string) => { const abs = allowedPath(dir, 'a'); return abs && read(file) })`), [['file']], 'checking one path does not cover another')
  assert.deepEqual(openIn(`ipc.handle('a', (_e, dir: string) => { allowedPath(dir, 'a'); return read(dir) })`), [['dir']], 'an answer nobody looks at is not a check')
  assert.deepEqual(openIn(`ipc.handle('a', (_e, dir: string) => { const abs = allowedPath(other, dir); return read(dir) })`), [['dir']], 'nor is naming it in the log label')
  assert.deepEqual(openIn(`ipc.handle('a', (_e, dir: string) => { const abs = allowedPath(dir, 'a'); return read(dir) })`), [['dir']], 'nor is keeping it and never reading it')
  assert.deepEqual(openIn(`const folder = (p: unknown) => allowedPath(p, 'a')\nipc.handle('a', (_e, dir: string) => { const abs = folder(dir); return read(dir) })`), [['dir']], 'a helper’s answer included')
  assert.deepEqual(openIn(`ipc.handle('a', (_e, dir: string) => { const abs = allowedPath(dir, 'a'); return read({ abs: dir }) })`), [['dir']], 'a property of the same name is not a read')
  assert.deepEqual(openIn(`ipc.handle('a', (_e, dir: string) => { let abs; abs = allowedPath(dir, 'a'); return read(dir) })`), [['dir']], 'nor is assigning it and never reading it')
  // confined, directly and through a helper of the same file
  assert.deepEqual(openIn(`ipc.handle('a', (_e, dir: string) => { let abs; abs = allowedPath(dir, 'a'); return abs && read(abs) })`), [[]])
  assert.deepEqual(openIn(`ipc.handle('a', (_e, dir = '') => { const abs = allowedPath(dir, 'a'); return abs ? read(abs) : null })`), [[]])
  assert.deepEqual(openIn(`const folder = (p: unknown) => allowedPath(p, 'a')\nipc.handle('a', (_e, o: O) => read(folder(o?.dir)))`), [[]])
  // and what it cannot read is reported, never passed over
  assert.deepEqual(openIn(`ipc.handle('a', imported)`), [null])
  assert.deepEqual(openIn(`ipc.handle('a', (_e, { dir }: O) => read(dir))`), [null])
  assert.deepEqual(openIn(`ipc.handle('a', (_e, ...rest: string[]) => read(rest[0]))`), [null])
})
