import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { dayKey } from '@shared/time'
import type { MainContext } from './context'
import { dirs, readJson, writeJsonAtomic } from './paths'
import { listProfiles } from './profiles'
import { userEnv } from './env'

// Usage pill + token analytics, read from the CLIs' own local session logs. Nothing leaves the machine.
//   Claude Code: <config>/projects/**/*.jsonl  — assistant lines carry message.usage
//   Codex:       <home>/sessions/YYYY/MM/DD/*.jsonl — token_count events (cumulative totals)
//   Gemini CLI:  ~/.gemini/tmp/**/chats/*.json (best effort) — messages[].tokens
// Parsed results are cached per file by mtime + size (memory and ~/.fleetboard/usage-cache.json). The
// .jsonl logs only grow: a changed one is read from where the last read stopped, in bounded chunks, so a
// long session's log is not read again in full every minute (or skipped, past what a string can hold).
// Events older than any window looks back are folded into totals per day and model as the cache is saved.

export type UsageAgent = 'claude' | 'codex' | 'gemini'
export const USAGE_AGENTS: UsageAgent[] = ['claude', 'codex', 'gemini']

export interface Tot {
  input: number
  output: number
  cacheCreate: number
  cacheRead: number
  total: number
}

export interface AgentUsage {
  lifetime: Tot
  last30: Tot
  byModel: { model: string; lifetime: Tot; last30: Tot }[]
  sessions: number
  activeDays: number
  peakDay: { date: string; total: number } | null
  currentStreak: number
  longestStreak: number
  longestSession: { ms: number; date: string } | null
  favoriteModel: string | null
  /** daily totals, oldest first, ending today (364 days) */
  heatmap: { date: string; total: number }[]
  firstSeen: number | null
  lastSeen: number | null
  files: number
}

export interface UsageReport {
  generatedAt: number
  agents: Record<UsageAgent, AgentUsage>
  /** last 90 days, oldest first */
  days: ({ date: string } & Record<UsageAgent, Tot>)[]
  roots: { agent: UsageAgent; dir: string; exists: boolean }[]
}

export interface UsageWindow {
  /** tokens counted against the budget: input + output + cache writes (cache reads excluded) */
  tokens: number
  start: number | null
  resetsAt: number | null
  active: boolean
  byModel: { model: string; tokens: number }[]
}

export interface UsageLimits {
  agent: UsageAgent
  estimate: true
  session: UsageWindow
  week: UsageWindow
  lastActivity: number | null
}

/**
 * compact event: [time ms, model index, input, output, cacheCreate, cacheRead, sessionIndex, dedupe id].
 * The id of an old copy is shortened to `#` and its hash (see fold).
 */
type Ev = [number, number, number, number, number, number, number, string]

/** What a parser has read of a file so far; given back to it to read on from there. */
export interface Parsed {
  models: string[]
  sessions: string[]
  events: Ev[]
  /** a parser's own running state (Codex: the model, session and last cumulative total) */
  state?: Record<string, any>
}

/** the four counts of an event, summed: input, output, cacheCreate, cacheRead */
type Counts = [input: number, output: number, cacheCreate: number, cacheRead: number]
/** a stretch of a session with no pause of IDLE or more: its first and last event */
type Run = [start: number, end: number]

export interface FileEntry extends Parsed {
  agent: UsageAgent
  mtime: number
  size: number
  /** bytes of the file read so far (whole lines), and a fingerprint of the bytes just before it */
  offset?: number
  fp?: string
  /** old events, folded (see fold): totals per local day (YYYY-MM-DD) and model */
  daily?: Record<string, Record<string, Counts>>
  /** what those totals no longer say: which messages are in them, hashed (another log may repeat them) */
  ids?: string[]
  /** and when each session was active */
  runs?: Record<string, Run[]>
  /** and the tokens of each session (see weight), which a console's token limit is measured by */
  used?: Record<string, number>
}

const CACHE_FILE = path.join(dirs.root, 'usage-cache.json')
const CACHE_VERSION = 6
const HOUR = 3600_000
const DAY = 24 * HOUR
/** a session's active time leaves out pauses this long */
const IDLE = 30 * 60_000
/** how long an event is kept as it is: the week estimate looks back five weeks to find where its window opened */
const KEEP = 35 * DAY

const zoneNow = () => Intl.DateTimeFormat().resolvedOptions().timeZone
/** the time zone old events are folded in: a sum of one zone's day says nothing of another's, so the cache is not used there */
const ZONE = zoneNow()

let cache = new Map<string, FileEntry>()
/**
 * The places of logs that are not in the cache, or were not for a while: those of a cache file that was thrown away
 * (nothing else of it is used), and those that a scan did not find, as where a folder could not be listed or its drive was
 * away. All come back at once, in folder order, and a fork would have its original's history from then on.
 *
 * ponytail: not in the cache file. If one is written while such a folder is away, and the app is started again after that,
 * the places are lost.
 */
let order: string[] = []
let cacheLoaded = false
let cacheDirty = false
let scanning: Promise<void> | null = null
let lastScan = 0
let report: UsageReport | null = null
let reportAt = -1
let emit: MainContext['emit'] = () => {}

function loadCache() {
  if (cacheLoaded) return
  cacheLoaded = true
  const raw = readJson<{ v: number; zone?: string; files: Record<string, FileEntry> } | null>(CACHE_FILE, null)
  if (raw?.v === CACHE_VERSION && raw.zone === ZONE && raw.files) cache = new Map(Object.entries(raw.files))
  // read afresh, but in the order it was: which of two copies counts must not change with it
  else order = Object.keys(raw?.files ?? {})
  generation++
}

/** The cache changed: it is due a write, and every list built from it is out of date. */
function touched() {
  cacheDirty = true
  generation++
}
/** bumped on every change to the cache: logOf answers from its last list until it moves */
let generation = 0
let savedAt = 0
let saveTimer: NodeJS.Timeout | null = null
/** how often the cache file is rewritten at most: it is a cache, and losing one costs only a rescan */
const SAVE_EVERY_MS = 5 * 60_000

const isShort = (e: Ev) => e[7].startsWith('#')

/**
 * Whether an event's id tells its message apart in every log that holds it (a resumed session's log
 * repeats its history); one that has none is only ever itself.
 */
const isMessage = (agent: UsageAgent, e: Ev) => (agent === 'claude' && e[7] !== ':') || (agent === 'gemini' && e[7].startsWith('gm:')) || isShort(e)

const hashes = new WeakMap<Ev, string>()
/** 66 bits of a message id: an id is as long as the rest of an event, and only ever compared */
function hashOf(e: Ev): string {
  if (isShort(e)) return e[7].slice(1)
  let h = hashes.get(e)
  if (h === undefined) hashes.set(e, (h = createHash('sha1').update(e[7]).digest('base64').slice(0, 11)))
  return h
}

/** Runs in order, those less than IDLE apart as one: the same runs whichever way the events were split up. */
function joinRuns(runs: Run[]): Run[] {
  const out: Run[] = []
  for (const [start, end] of runs.toSorted((a, b) => a[0] - b[0])) {
    const last = out.at(-1)
    if (last && start - last[1] < IDLE) last[1] = Math.max(last[1], end)
    else out.push([start, end])
  }
  return out
}

/**
 * Move a log's events older than KEEP into its daily totals. Nothing shown needs them one by one any
 * more, except for what is kept next to the totals: which messages they were, when their sessions were
 * active (the ends of those runs: when the agent was first and last used), and what each session used.
 *
 * `taken`: messages that another log counts. A copy of one stays an event, which is skipped while the
 * other log is there and counts once it is not; inside a sum it could not be told apart. All of it is
 * needed then but the id, most of its size, which is only compared: the hash is enough.
 *
 * The limit of this: once a message is folded or shortened, what was read of it stands, whatever is
 * appended later with the same id, to its own log or to one that comes before it. If that line has
 * other usage, the all-time total differs from what the logs say; if it has a recent time, the message
 * is missing from the last 30 days and the week and 5-hour windows. Its conversation's total, which a
 * console's token limit is measured by, is short by what that line adds. It stays so until a forced
 * refresh, which reads every log afresh.
 * No CLI is known to write a message again weeks later. A copied history can come close: a log read and
 * saved half written, between two lines of one old message, keeps the first line's output count.
 */
export function fold(entry: FileEntry, now: number, taken?: ReadonlySet<string>): FileEntry {
  const cut = now - KEEP
  const copied = (e: Ev) => isMessage(entry.agent, e) && !!taken?.has(hashOf(e))
  if (!entry.events.some((e) => e[0] < cut && !(isShort(e) && copied(e)))) return entry
  const own = new Set(entry.ids)
  const daily = new Map(Object.entries(entry.daily ?? {}).map(([day, models]) => [day, new Map(Object.entries(models))]))
  const runs = new Map(Object.entries(entry.runs ?? {}).map(([session, r]) => [session, [...r]]))
  const used = new Map(Object.entries(entry.used ?? {}))
  const events: Ev[] = []
  for (const e of entry.events) {
    if (e[0] >= cut) {
      events.push(e)
      continue
    }
    if (isMessage(entry.agent, e)) {
      const id = hashOf(e)
      if (own.has(id)) continue
      if (copied(e)) {
        events.push(isShort(e) ? e : [e[0], e[1], e[2], e[3], e[4], e[5], e[6], `#${id}`])
        continue
      }
      own.add(id)
    }
    const day = dayKey(e[0])
    let models = daily.get(day)
    if (!models) daily.set(day, (models = new Map()))
    const model = entry.models[e[1]] ?? 'unknown'
    const n = models.get(model) ?? [0, 0, 0, 0]
    models.set(model, [n[0] + e[2], n[1] + e[3], n[2] + e[4], n[3] + e[5]])
    const session = entry.sessions[e[6]] ?? ''
    used.set(session, (used.get(session) ?? 0) + weight(e))
    const active = runs.get(session)
    if (active) active.push([e[0], e[0]])
    else runs.set(session, [[e[0], e[0]]])
  }
  return {
    ...entry,
    events,
    daily: Object.fromEntries([...daily].map(([day, models]) => [day, Object.fromEntries(models)])),
    ids: [...own],
    runs: Object.fromEntries([...runs].map(([session, r]) => [session, joinRuns(r)])),
    used: Object.fromEntries(used)
  }
}

/**
 * Whether a log was folded by a clock that ran ahead: something folded or shortened is not old after
 * all. The windows and the last 30 days need it one by one again, so the log is read afresh.
 */
const foldedAhead = (f: FileEntry) => {
  const cut = Date.now() - KEEP
  return f.events.some((e) => isShort(e) && e[0] >= cut) || Object.values(f.runs ?? {}).some((runs) => runs.some(([, end]) => end >= cut))
}

/**
 * Fold every log of the cache, in its order: the first to hold a message is the one that counts it,
 * folded or not (two copies need not have the same time, and only the later log's may be old).
 */
function foldCache() {
  const taken = new Set<string>()
  for (const f of cache.values()) for (const id of f.ids ?? []) taken.add(id)
  const now = Date.now()
  for (const [file, f] of cache) {
    const folded = fold(f, now, taken)
    for (const id of folded.ids ?? []) taken.add(id)
    for (const e of folded.events) if (isMessage(f.agent, e)) taken.add(hashOf(e))
    if (folded === f) continue
    cache.set(file, folded)
    generation++
  }
}

/**
 * Write the cache, at most every few minutes. It holds every recent event of every log, and the old ones
 * that repeat another log's (see fold), rewritten whole and synchronously; after each scan that found
 * something new — every minute while an agent works — that was a stall on the thread carrying the
 * consoles' output, growing with the user's history.
 */
function saveCache() {
  // (the user moved while the app runs: days folded now would be another zone's than the file says)
  if (!cacheDirty || zoneNow() !== ZONE) return
  const wait = savedAt + SAVE_EVERY_MS - Date.now()
  // (longer than that: the clock was put back since)
  if (wait > 0 && wait <= SAVE_EVERY_MS) {
    saveTimer ??= setTimeout(() => {
      saveTimer = null
      saveCache()
    }, wait)
    saveTimer.unref?.()
    return
  }
  savedAt = Date.now()
  cacheDirty = false
  try {
    foldCache()
    // not pretty-printed: every event is an array of eight numbers, and one-per-line makes this file
    // roughly ten times bigger — it is rewritten whole on every scan, on the thread pumping the PTYs
    writeJsonAtomic(CACHE_FILE, { v: CACHE_VERSION, zone: ZONE, files: Object.fromEntries(cache) }, undefined, { pretty: false })
  } catch {
    /* cache is an optimization only */
  }
}

// ---------- roots ----------

function roots(): { agent: UsageAgent; dir: string; exists: boolean }[] {
  const home = os.homedir()
  const list: { agent: UsageAgent; dir: string }[] = [
    { agent: 'claude', dir: path.join(home, '.claude', 'projects') },
    { agent: 'codex', dir: path.join(userEnv().CODEX_HOME || path.join(home, '.codex'), 'sessions') },
    { agent: 'gemini', dir: path.join(home, '.gemini', 'tmp') }
  ]
  const claudeDir = userEnv().CLAUDE_CONFIG_DIR
  if (claudeDir) list.push({ agent: 'claude', dir: path.join(claudeDir, 'projects') })
  try {
    for (const p of listProfiles()) {
      if (p.agentId === 'claude') list.push({ agent: 'claude', dir: path.join(p.dir, 'projects') })
      if (p.agentId === 'codex') list.push({ agent: 'codex', dir: path.join(p.dir, 'sessions') })
    }
  } catch {
    /* profiles index unreadable */
  }
  const seen = new Set<string>()
  return list
    .filter((r) => (seen.has(r.dir) ? false : (seen.add(r.dir), true)))
    .map((r) => ({ ...r, exists: fs.existsSync(r.dir) }))
}

async function walk(dir: string, agent: UsageAgent, out: string[], depth = 0) {
  if (depth > 8) return
  let entries: fs.Dirent[]
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) await walk(p, agent, out, depth + 1)
    else if (e.isFile()) {
      if (agent === 'gemini' ? /\.jsonl?$/.test(e.name) : e.name.endsWith('.jsonl')) out.push(p)
    }
  }
}

// ---------- parsers ----------

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const ts = (v: unknown) => {
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v
  if (typeof v === 'string') {
    const t = Date.parse(v)
    return Number.isFinite(t) ? t : 0
  }
  return 0
}

class Builder {
  models: string[] = []
  sessions: string[] = []
  events: Ev[] = []
  private mIdx = new Map<string, number>()
  private sIdx = new Map<string, number>()
  /** go on from what was parsed before */
  constructor(prev?: Parsed) {
    if (!prev) return
    this.models = prev.models
    this.sessions = prev.sessions
    this.events = prev.events
    this.models.forEach((m, i) => this.mIdx.set(m, i))
    this.sessions.forEach((x, i) => this.sIdx.set(x, i))
  }
  model(m: string) {
    let i = this.mIdx.get(m)
    if (i === undefined) this.mIdx.set(m, (i = this.models.push(m) - 1))
    return i
  }
  session(s: string) {
    let i = this.sIdx.get(s)
    if (i === undefined) this.sIdx.set(s, (i = this.sessions.push(s) - 1))
    return i
  }
}

export function parseClaude(text: string, file: string, prev?: Parsed): Parsed {
  const b = new Builder(prev)
  const byId = new Map<string, number>()
  b.events.forEach((e, i) => e[7] !== ':' && byId.set(e[7], i))
  const fallbackSession = path.basename(file, '.jsonl')
  for (const line of text.split('\n')) {
    if (!line.includes('"usage"')) continue
    let o: any
    try {
      o = JSON.parse(line)
    } catch {
      continue
    }
    const msg = o?.message
    const u = msg?.usage
    if (!u || o.type !== 'assistant') continue
    const model = String(msg.model || 'unknown')
    if (model === '<synthetic>') continue
    const t = ts(o.timestamp)
    if (!t) continue
    const id = `${msg.id ?? ''}:${o.requestId ?? ''}`
    const ev: Ev = [
      t,
      b.model(model),
      num(u.input_tokens),
      num(u.output_tokens),
      num(u.cache_creation_input_tokens),
      num(u.cache_read_input_tokens),
      b.session(String(o.sessionId || fallbackSession)),
      id
    ]
    // Claude Code writes one line per content block of the same message; keep the last (final) usage.
    const prev = id !== ':' ? byId.get(id) : undefined
    const prevEvent = prev !== undefined ? b.events[prev] : undefined
    if (prev !== undefined && prevEvent) {
      ev[3] = Math.max(ev[3], prevEvent[3])
      b.events[prev] = ev
    } else {
      if (id !== ':') byId.set(id, b.events.length)
      b.events.push(ev)
    }
  }
  return { models: b.models, sessions: b.sessions, events: b.events }
}

export function parseCodex(text: string, file: string, prev?: Parsed): Parsed {
  const b = new Builder(prev)
  let model: string = prev?.state?.model ?? 'codex'
  let session: string = prev?.state?.session ?? path.basename(file, '.jsonl')
  let prevTotal: number = prev?.state?.prevTotal ?? -1
  let n = b.events.length
  for (const line of text.split('\n')) {
    if (!line || !(line.includes('token_count') || line.includes('turn_context') || line.includes('session_meta') || line.includes('"model"')))
      continue
    let o: any
    try {
      o = JSON.parse(line)
    } catch {
      continue
    }
    const p = o?.payload ?? o
    if (o?.type === 'session_meta' || p?.type === 'session_meta') {
      if (p?.id) session = String(p.id)
      if (p?.model) model = String(p.model)
      continue
    }
    if (o?.type === 'turn_context' || p?.type === 'turn_context') {
      if (p?.model) model = String(p.model)
      continue
    }
    if (p?.type !== 'token_count' && o?.type !== 'token_count') {
      if (typeof p?.model === 'string' && !o?.type) model = p.model
      continue
    }
    const info = p.info ?? p
    if (!info) continue
    const t = ts(o.timestamp ?? p.timestamp)
    if (!t) continue
    const total = info.total_token_usage
    const last = info.last_token_usage
    let use: any = null
    if (total && typeof total === 'object') {
      const tt = num(total.total_tokens) || num(total.input_tokens) + num(total.output_tokens)
      if (tt <= prevTotal) continue // repeated report of the same totals
      if (last && typeof last === 'object') use = last
      else use = prevTotal < 0 ? total : { input_tokens: tt - prevTotal }
      prevTotal = tt
    } else if (last && typeof last === 'object') {
      use = last
    } else if (info.input_tokens !== undefined) {
      use = info
    }
    if (!use) continue
    const cached = num(use.cached_input_tokens)
    const input = Math.max(0, num(use.input_tokens) - cached)
    const output = num(use.output_tokens)
    b.events.push([t, b.model(model), input, output, 0, cached, b.session(session), `cx${n++}`])
  }
  return { models: b.models, sessions: b.sessions, events: b.events, state: { model, session, prevTotal } }
}

export function parseGemini(text: string, file: string, prev?: Parsed): Parsed {
  const b = new Builder(prev)
  const docs: any[] = []
  if (file.endsWith('.jsonl')) {
    for (const line of text.split('\n')) {
      if (!line.includes('tokens')) continue
      try {
        docs.push(JSON.parse(line))
      } catch {
        /* skip */
      }
    }
  } else {
    if (!text.includes('tokens')) return { models: [], sessions: [], events: [] }
    try {
      docs.push(JSON.parse(text))
    } catch {
      return { models: [], sessions: [], events: [] }
    }
  }
  // events without an id of their own are numbered on from the ones read before
  let n = b.events.filter((e) => /^gm\d/.test(e[7])).length
  // Gemini CLI rewrites a message as it grows (its tool calls are added in a second line with the
  // same id), so one id is one model reply: keep the last version
  const byId = new Map<string, number>()
  b.events.forEach((e, i) => e[7].startsWith('gm:') && byId.set(e[7], i))
  const session = path.basename(file).replace(/\.jsonl?$/, '')
  const visit = (o: any, sess: string, depth: number) => {
    if (!o || typeof o !== 'object' || depth > 6) return
    if (Array.isArray(o)) {
      for (const x of o) visit(x, sess, depth + 1)
      return
    }
    if (o.sessionId) sess = String(o.sessionId)
    const tk = o.tokens
    if (tk && typeof tk === 'object' && (tk.input !== undefined || tk.output !== undefined)) {
      const t = ts(o.timestamp)
      if (t) {
        const cached = num(tk.cached)
        const id = typeof o.id === 'string' && o.id ? `gm:${o.id}` : `gm${n++}`
        const ev: Ev = [
          t,
          b.model(String(o.model || 'gemini')),
          Math.max(0, num(tk.input) - cached),
          num(tk.output) + num(tk.thoughts),
          0,
          cached,
          b.session(sess),
          id
        ]
        const prev = byId.get(id)
        if (prev !== undefined) b.events[prev] = ev
        else {
          byId.set(id, b.events.length)
          b.events.push(ev)
        }
      }
      return
    }
    for (const k of ['messages', 'history', 'items', 'entries']) if (o[k]) visit(o[k], sess, depth + 1)
  }
  for (const d of docs) visit(d, session, 0)
  return { models: b.models, sessions: b.sessions, events: b.events }
}

const PARSERS: Record<UsageAgent, (text: string, file: string, prev?: Parsed) => Parsed> = {
  claude: parseClaude,
  codex: parseCodex,
  gemini: parseGemini
}

// ---------- scan ----------

/** Rescan changed files. Cheap when nothing changed (one stat per file). */
async function scan(force = false) {
  loadCache()
  if (scanning) return scanning
  // (either way: a clock put back must not hold the next scan off until it has caught up)
  if (!force && Math.abs(Date.now() - lastScan) < 15_000) return
  scanning = (async () => {
    const files: { agent: UsageAgent; file: string }[] = []
    for (const r of roots()) {
      if (!r.exists) continue
      const out: string[] = []
      await walk(r.dir, r.agent, out)
      for (const f of out) files.push({ agent: r.agent, file: f })
    }
    const live = new Set(files.map((f) => f.file))
    const before = [...cache.keys()]
    if (before.some((k) => !live.has(k))) order = [...new Set([...order, ...before])]
    for (const k of before) if (!live.has(k)) (cache.delete(k), touched())

    const todo: { agent: UsageAgent; file: string; mtime: number; size: number }[] = []
    for (const f of files) {
      try {
        const st = await fs.promises.stat(f.file)
        const c = cache.get(f.file)
        if (force || !c || foldedAhead(c) || c.mtime !== st.mtimeMs || c.size !== st.size || c.agent !== f.agent)
          todo.push({ ...f, mtime: st.mtimeMs, size: st.size })
      } catch {
        /* vanished */
      }
    }
    const totalBytes = todo.reduce((s, f) => s + f.size, 0)
    let doneBytes = 0
    let lastEmit = 0
    for (const f of todo) {
      try {
        const known = cache.get(f.file)
        const entry = await readLog(f, force || (known && foldedAhead(known)) ? undefined : known)
        cache.set(f.file, entry)
        touched()
      } catch {
        /* unreadable file */
      }
      doneBytes += f.size
      if (totalBytes > 8e6 && Date.now() - lastEmit > 250) {
        lastEmit = Date.now()
        emit('usage:progress', { done: doneBytes, total: totalBytes, files: todo.length })
      }
      // keep the main process responsive on big histories
      await new Promise((r) => setImmediate(r))
    }
    if (todo.length) {
      if (order.length) {
        // those that have a place first, then the others as they were found
        const found = cache
        cache = new Map([...order, ...found.keys()].flatMap((k) => (found.has(k) ? [[k, found.get(k)!]] : [])))
        generation++
      }
      reportAt = -1
      saveCache()
      emit('usage:progress', { done: totalBytes, total: totalBytes, files: todo.length, finished: true })
      emit('usage:updated')
    }
    lastScan = Date.now()
  })().finally(() => {
    scanning = null
  })
  return scanning
}

const FP_BYTES = 256
const CHUNK = 16 * 1024 * 1024
const fingerprint = (b: Buffer) => b.toString('base64')
const isRecord = (line: string) => {
  try {
    JSON.parse(line)
    return true
  } catch {
    return false
  }
}

/**
 * Parse a log: a .jsonl from where the cached read stopped (when the bytes before that point are still
 * the same: the file only grew), else from the start, CHUNK bytes at a time, whole lines only (a line
 * still being written is read next time; a last line without a newline counts once it is a whole record).
 */
export async function readLog(f: { agent: UsageAgent; file: string; mtime: number; size: number }, cached?: FileEntry): Promise<FileEntry> {
  const parse = PARSERS[f.agent]
  if (!f.file.endsWith('.jsonl')) return { agent: f.agent, mtime: f.mtime, size: f.size, ...parse(await fs.promises.readFile(f.file, 'utf8'), f.file) }
  const fh = await fs.promises.open(f.file, 'r')
  try {
    const size = (await fh.stat()).size
    let offset = 0
    let parsed: Parsed | undefined
    let folded: Pick<FileEntry, 'daily' | 'ids' | 'runs' | 'used'> = {}
    if (cached?.agent === f.agent && cached.offset !== undefined && cached.fp !== undefined && cached.offset <= size) {
      const from = Math.max(0, cached.offset - FP_BYTES)
      const before = Buffer.alloc(cached.offset - from)
      await fh.read(before, 0, before.length, from)
      if (fingerprint(before) === cached.fp) {
        offset = cached.offset
        // copies: a read that fails midway must leave the cached entry as it was
        parsed = { models: [...cached.models], sessions: [...cached.sessions], events: [...cached.events], state: cached.state && { ...cached.state } }
        folded = { daily: cached.daily, ids: cached.ids, runs: cached.runs, used: cached.used }
      }
    }
    parsed ??= parse('', f.file)
    let want = CHUNK
    while (offset < size) {
      const buf = Buffer.alloc(Math.min(want, size - offset))
      const { bytesRead } = await fh.read(buf, 0, buf.length, offset)
      if (!bytesRead) break
      const got = buf.subarray(0, bytesRead)
      // (a short read: the file shrank meanwhile)
      const atEnd = bytesRead < buf.length || offset + bytesRead >= size
      let end = got.lastIndexOf(0x0a) + 1
      if (atEnd && end < bytesRead && isRecord(got.subarray(end).toString('utf8'))) end = bytesRead
      if (!end) {
        // no whole line in this chunk: a longer line, or the end of the file is still being written
        if (atEnd) break
        want *= 2
        continue
      }
      parsed = parse(got.subarray(0, end).toString('utf8'), f.file, parsed)
      offset += end
      want = CHUNK
      if (!atEnd) await new Promise((r) => setImmediate(r))
    }
    const from = Math.max(0, offset - FP_BYTES)
    const before = Buffer.alloc(offset - from)
    await fh.read(before, 0, before.length, from)
    // the size read: a change after it is seen by the next scan
    return { agent: f.agent, mtime: f.mtime, size: f.size, ...parsed, ...folded, offset, fp: fingerprint(before) }
  } finally {
    await fh.close()
  }
}

// ---------- aggregation ----------

const zero = (): Tot => ({ input: 0, output: 0, cacheCreate: 0, cacheRead: 0, total: 0 })
const addCounts = (t: Tot, [input, output, cacheCreate, cacheRead]: Counts) => {
  t.input += input
  t.output += output
  t.cacheCreate += cacheCreate
  t.cacheRead += cacheRead
  t.total += input + output + cacheCreate + cacheRead
}
const add = (t: Tot, e: Ev) => addCounts(t, [e[2], e[3], e[4], e[5]])
const startOfDay = (t: number) => {
  const d = new Date(t)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}
/** day keys from `n-1` days ago up to today */
function dayRange(n: number): string[] {
  const out: string[] = []
  const today = startOfDay(Date.now())
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(today)
    d.setDate(d.getDate() - i)
    out.push(dayKey(d.getTime()))
  }
  return out
}

interface FlatEv {
  t: number
  model: string
  session: string
  e: Ev
}

/** what an agent's logs hold: the events still kept one by one, and what the older ones were folded into */
interface AgentLog {
  events: FlatEv[]
  daily: { day: string; model: string; n: Counts }[]
  runs: { session: string; run: Run }[]
  /** tokens per session, of both */
  used: Map<string, number>
}

const flat = new Map<UsageAgent, { generation: number; log: AgentLog }>()

/**
 * All events of one agent across files, deduplicated (resumed sessions repeat history), oldest first.
 * Built once per change to the cache: limits() asked for it per agent on every poll, each time a
 * flat copy and a sort of everything the user had ever run.
 */
function logOf(agent: UsageAgent): AgentLog {
  const known = flat.get(agent)
  if (known && known.generation === generation) return known.log
  const log = buildLog(agent)
  flat.set(agent, { generation, log })
  return log
}

/** Whether an event is the first of its message, given the logs it is counted with: a folded one was before it. */
function firstOf(files: Iterable<FileEntry>) {
  const seen = new Set<string>()
  for (const f of files) for (const id of f.ids ?? []) seen.add(id)
  return (agent: UsageAgent, e: Ev) => {
    if (!isMessage(agent, e)) return true
    const h = hashOf(e)
    if (seen.has(h)) return false
    seen.add(h)
    return true
  }
}

function buildLog(agent: UsageAgent): AgentLog {
  const files = [...cache].filter(([, f]) => f.agent === agent)
  const first = firstOf(files.map(([, f]) => f))
  const out: FlatEv[] = []
  const daily: AgentLog['daily'] = []
  const runs: AgentLog['runs'] = []
  const used: AgentLog['used'] = new Map()
  const use = (session: string, tokens: number) => used.set(session, (used.get(session) ?? 0) + tokens)
  for (const [file, f] of files) {
    for (const [day, models] of Object.entries(f.daily ?? {})) for (const [model, n] of Object.entries(models)) daily.push({ day, model, n })
    for (const [session, list] of Object.entries(f.runs ?? {})) for (const run of list) runs.push({ session, run })
    for (const [session, tokens] of Object.entries(f.used ?? {})) use(session, tokens)
    for (const e of f.events) {
      if (!first(agent, e)) continue
      const session = f.sessions[e[6]] ?? file
      out.push({ t: e[0], model: f.models[e[1]] ?? 'unknown', session, e })
      use(session, weight(e))
    }
  }
  out.sort((a, b) => a.t - b.t)
  daily.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))
  return { events: out, daily, runs, used }
}

/** when an agent was last used, folded events included */
const lastSeenOf = (log: AgentLog) => log.runs.reduce<number | null>((t, { run }) => (t === null || run[1] > t ? run[1] : t), log.events.at(-1)?.t ?? null)

function agentUsage(agent: UsageAgent, log: AgentLog): AgentUsage {
  const lifetime = zero()
  const last30 = zero()
  const cut30 = startOfDay(Date.now()) - 29 * DAY
  const models = new Map<string, { lifetime: Tot; last30: Tot }>()
  const daily = new Map<string, number>()
  const sessions = new Map<string, Run[]>()
  const modelOf = (model: string) => {
    let m = models.get(model)
    if (!m) models.set(model, (m = { lifetime: zero(), last30: zero() }))
    return m
  }
  const active = (session: string, run: Run) => {
    const known = sessions.get(session)
    if (known) known.push(run)
    else sessions.set(session, [run])
  }
  // what was folded is older than the last 30 days, so it counts towards the all-time figures only
  for (const { day, model, n } of log.daily) {
    addCounts(lifetime, n)
    addCounts(modelOf(model).lifetime, n)
    daily.set(day, (daily.get(day) ?? 0) + n[0] + n[1] + n[2] + n[3])
  }
  for (const { session, run } of log.runs) active(session, run)
  for (const x of log.events) {
    add(lifetime, x.e)
    const m = modelOf(x.model)
    add(m.lifetime, x.e)
    if (x.t >= cut30) {
      add(last30, x.e)
      add(m.last30, x.e)
    }
    const k = dayKey(x.t)
    daily.set(k, (daily.get(k) ?? 0) + x.e[2] + x.e[3] + x.e[4] + x.e[5])
    active(x.session, [x.t, x.t])
  }
  const byModel = [...models.entries()]
    .map(([model, v]) => ({ model, ...v }))
    .sort((a, b) => b.lifetime.total - a.lifetime.total)

  let peakDay: AgentUsage['peakDay'] = null
  for (const [date, total] of [...daily].sort(([a], [b]) => (a < b ? -1 : 1))) if (!peakDay || total > peakDay.total) peakDay = { date, total }

  // streaks over calendar days
  const activeKeys = new Set(daily.keys())
  let longestStreak = 0
  let run = 0
  let prev: number | null = null
  for (const k of [...activeKeys].sort()) {
    const t = new Date(k + 'T00:00:00').getTime()
    run = prev !== null && Math.round((t - prev) / DAY) === 1 ? run + 1 : 1
    longestStreak = Math.max(longestStreak, run)
    prev = t
  }
  let currentStreak = 0
  {
    const d = new Date(startOfDay(Date.now()))
    // today not active yet still keeps yesterday's streak alive
    if (!activeKeys.has(dayKey(d.getTime()))) d.setDate(d.getDate() - 1)
    while (activeKeys.has(dayKey(d.getTime()))) {
      currentStreak++
      d.setDate(d.getDate() - 1)
    }
  }

  // longest session: active time, ignoring idle gaps over 30 minutes; of equals, the first
  let longest: { ms: number; started: number } | null = null
  let firstSeen: number | null = null
  for (const list of sessions.values()) {
    const runs = joinRuns(list)
    const started = runs[0]![0]
    const ms = runs.reduce((sum, [start, end]) => sum + end - start, 0)
    if (!longest || ms > longest.ms || (ms === longest.ms && started < longest.started)) longest = { ms, started }
    firstSeen = Math.min(firstSeen ?? started, started)
  }

  const heatmap = dayRange(364).map((date) => ({ date, total: daily.get(date) ?? 0 }))
  const favorite = byModel.filter((m) => m.model !== 'unknown').sort((a, b) => b.last30.total - a.last30.total || b.lifetime.total - a.lifetime.total)[0]
  const files = [...cache.values()].filter((f) => f.agent === agent).length
  return {
    lifetime,
    last30,
    byModel,
    sessions: sessions.size,
    activeDays: activeKeys.size,
    peakDay,
    currentStreak,
    longestStreak,
    longestSession: longest && { ms: longest.ms, date: dayKey(longest.started) },
    favoriteModel: favorite?.model ?? null,
    heatmap,
    firstSeen,
    lastSeen: lastSeenOf(log),
    files
  }
}

function buildReport(): UsageReport {
  if (report && reportAt === lastScan) return report
  const agents = {} as Record<UsageAgent, AgentUsage>
  const days = dayRange(90).map((date) => ({ date, claude: zero(), codex: zero(), gemini: zero() }))
  const dayIdx = new Map(days.map((d, i) => [d.date, i]))
  for (const a of USAGE_AGENTS) {
    const log = logOf(a)
    agents[a] = agentUsage(a, log)
    const tot = (key: string) => {
      const i = dayIdx.get(key)
      return i !== undefined ? days[i]?.[a] : undefined
    }
    for (const { day, n } of log.daily) {
      const t = tot(day)
      if (t) addCounts(t, n)
    }
    for (const x of log.events) {
      const t = tot(dayKey(x.t))
      if (t) add(t, x.e)
    }
  }
  report = { generatedAt: Date.now(), agents, days, roots: roots() }
  reportAt = lastScan
  return report
}

/**
 * Every token the window moved, cache reads included. They were left out as "not really billable", but
 * on agent work they are about 97% of what is read — a window figure without them tracked a fortieth of
 * the real throughput, which is why the pill never resembled what the CLI itself reports.
 */
const weight = (e: Ev) => e[2] + e[3] + e[4] + e[5]

/**
 * Rolling-window estimate like the CLIs' plan limits: a window opens at the first message after the
 * previous one expired and lasts `span`. Returns the window containing now (or the last one).
 */
function windowOf(evs: FlatEv[], span: number): UsageWindow {
  const now = Date.now()
  let start: number | null = null
  for (const x of evs) {
    if (x.t < now - 5 * span) continue
    if (start === null || x.t >= start + span) start = x.t
  }
  if (start === null || now >= start + span) return { tokens: 0, start: null, resetsAt: null, active: false, byModel: [] }
  let tokens = 0
  const models = new Map<string, number>()
  for (const x of evs) {
    if (x.t < start) continue
    const w = weight(x.e)
    tokens += w
    models.set(x.model, (models.get(x.model) ?? 0) + w)
  }
  return {
    tokens,
    start,
    resetsAt: start + span,
    active: true,
    byModel: [...models.entries()].map(([model, t]) => ({ model, tokens: t })).sort((a, b) => b.tokens - a.tokens)
  }
}

function limits(agent: UsageAgent): UsageLimits {
  const log = logOf(agent)
  return {
    agent,
    estimate: true,
    session: windowOf(log.events, 5 * HOUR),
    week: windowOf(log.events, 7 * DAY),
    lastActivity: lastSeenOf(log)
  }
}

/**
 * Claude Code's slug for a working directory: it keeps one log folder per cwd under
 * `<config>/projects/`, named after the path with every non-alphanumeric run turned into a dash
 * (`C:\Users\me\app` becomes `C--Users-me-app`).
 */
export const projectSlug = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, '-')

/**
 * What was spent inside each of these working directories — a team member's worktree, in practice,
 * which is how its cost is told apart from everything else running at the same time.
 *
 * Claude Code only: it files its logs per cwd, so the attribution is exact. Codex and Gemini
 * partition by date with no cwd in the path, so there is nothing here to key on and those members
 * get null rather than a number built from somebody else's session.
 *
 * With `since` or `until` (ms, both included), only what was logged between them: a folder with a log
 * and nothing in that time spent zero, which is not the null of a folder with no log.
 */
export async function spentIn(cwds: string[], { since = -Infinity, until = Infinity }: { since?: number; until?: number } = {}): Promise<Record<string, Tot | null>> {
  await scan(false)
  // The folder Claude Code filed each log under: the first one below its projects root. Not the log's
  // own folder, which for a subagent's log is <session>/subagents, a third of what a member spends.
  const claudeRoots = roots()
    .filter((r) => r.agent === 'claude')
    .map((r) => r.dir + path.sep)
  const byFolder = new Map<string, FileEntry[]>()
  for (const [file, f] of cache) {
    if (f.agent !== 'claude') continue
    const root = claudeRoots.find((r) => file.startsWith(r))
    if (!root) continue
    const folder = file.slice(root.length).split(path.sep)[0]!
    byFolder.set(folder, [...(byFolder.get(folder) ?? []), f])
  }
  // ponytail: of a message over 35 days old only the day is known (see fold), so the days that the window begins and ends
  // in count whole. It takes a Ready card that waited that long for its merge. Finer needs the time kept with each sum.
  const dayIn = (day: string) => (since === -Infinity || day >= dayKey(since)) && (until === Infinity || day <= dayKey(until))
  const out: Record<string, Tot | null> = {}
  for (const cwd of cwds) {
    const files = byFolder.get(folderFor(cwd, [...byFolder.keys()]) ?? '') ?? []
    // resumed sessions replay their history into a new file; count each message once
    const first = firstOf(files)
    let tot: Tot | null = null
    for (const f of files) {
      for (const [day, models] of Object.entries(f.daily ?? {})) {
        tot ??= zero()
        if (dayIn(day)) for (const n of Object.values(models)) addCounts(tot, n)
      }
      for (const e of f.events) {
        if (!first('claude', e)) continue
        tot ??= zero()
        if (e[0] >= since && e[0] <= until) add(tot, e)
      }
    }
    out[cwd] = tot
  }
  return out
}

/**
 * Claude Code's folder for a cwd: its slug, or for a slug over 200 characters the first 200, a dash
 * and a hash of its own. The hash is not reproduced here, so a long one is taken only when exactly
 * one folder starts that way; sibling worktrees share the prefix, and a guess would count another's.
 */
function folderFor(cwd: string, folders: string[]): string | null {
  const slug = projectSlug(cwd)
  if (slug.length <= SLUG_MAX) return slug
  const like = folders.filter((f) => f.startsWith(`${slug.slice(0, SLUG_MAX)}-`))
  return like.length === 1 ? like[0]! : null
}
const SLUG_MAX = 200

/** Tokens each of these conversations has used so far, its subagents' included; none for one with no log yet. */
export async function spentBy(ids: string[]): Promise<Record<string, number>> {
  await scan(false)
  const out: Record<string, number> = {}
  for (const agent of USAGE_AGENTS) {
    const { used } = logOf(agent)
    for (const id of new Set(ids)) if (used.has(id)) out[id] = (out[id] ?? 0) + used.get(id)!
  }
  return out
}

export function register(ctx: MainContext) {
  emit = ctx.emit
  ctx.ipc.handle('usage:spentIn', (_e, cwds: string[]) => spentIn((Array.isArray(cwds) ? cwds : []).map(String).slice(0, 32)))
  ctx.ipc.handle('usage:sessions', (_e, ids: string[]) => spentBy(ids))
  ctx.ipc.handle('usage:tokens', async (_e, opts?: { force?: boolean }) => {
    await scan(!!opts?.force)
    return buildReport()
  })
  ctx.ipc.handle('usage:limits', async (_e, agent?: UsageAgent) => {
    await scan(false)
    if (agent) return limits(agent)
    return USAGE_AGENTS.map(limits)
  })
  // warm the cache in the background shortly after launch
  setTimeout(() => scan(false).catch(() => {}), 2500)
}
