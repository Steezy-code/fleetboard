// A Gemini CLI home for team consoles: the user's ~/.gemini linked in, settings with the fleet server.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { ipcMain } from '../support/electron-stub'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-gemhome-'))
process.env.FLEETBOARD_HOME = path.join(tmp, 'fb')
const { geminiTeamHome, geminiTrusts, parseJsonc, removeGeminiTeamHome } = await import('../../src/main/gemini-home')
const { fleetLaunch, register, stateFileFor, stopFleetTicks } = await import('../../src/main/fleet')

const home = path.join(tmp, 'home')
const real = path.join(home, '.gemini')
fs.mkdirSync(path.join(real, 'tmp', 'proj', 'chats'), { recursive: true })
fs.writeFileSync(path.join(real, 'oauth_creds.json'), '{"token":"x"}')
fs.writeFileSync(path.join(real, 'trustedFolders.json'), JSON.stringify({ '/work/repo': 'TRUST_FOLDER', '/work/other/sub': 'TRUST_PARENT', '/work/repo/vendor': 'DO_NOT_TRUST' }))
fs.writeFileSync(
  path.join(real, 'settings.json'),
  `{
  // the user's own settings, with comments as Gemini allows
  "security": { "auth": { "selectedType": "oauth-personal" } },
  "general": { "vimMode": true, "note": "a // inside a string stays" },
  "mcpServers": { "theirs": { "command": "their-server" }, },
}`
)

test('parseJsonc reads comments and trailing commas, not comment-like text in strings', () => {
  assert.deepEqual(parseJsonc('{ /* a */ "a": "x//y", // b\n "b": [1, 2,], }'), { a: 'x//y', b: [1, 2] })
  assert.equal(parseJsonc('{ nope'), null)
})

test("a team console's home: the user's files linked in, their settings plus the fleet server", () => {
  const h = geminiTeamHome('con_ada', { url: 'http://127.0.0.1:5000/mcp/con_ada', token: 'secret-token' }, { HOME: home, USERPROFILE: home })
  const dot = path.join(h, '.gemini')
  // a symlink; on Windows (no symlinks without Developer Mode) a copy
  if (process.platform === 'win32') assert.equal(fs.readFileSync(path.join(dot, 'oauth_creds.json'), 'utf8'), fs.readFileSync(path.join(real, 'oauth_creds.json'), 'utf8'), 'signed in as the user is')
  else assert.equal(fs.readlinkSync(path.join(dot, 'oauth_creds.json')), path.join(real, 'oauth_creds.json'), 'signed in as the user is')
  // a junction on Windows (readlink gives the target with a trailing separator there)
  assert.equal(fs.readlinkSync(path.join(dot, 'tmp')).replace(/[\\/]$/, ''), path.join(real, 'tmp'), 'sessions where the app looks for them')
  const settings = JSON.parse(fs.readFileSync(path.join(dot, 'settings.json'), 'utf8'))
  assert.deepEqual(settings.security, { auth: { selectedType: 'oauth-personal' } })
  assert.equal(settings.general.note, 'a // inside a string stays')
  assert.deepEqual(settings.mcpServers.theirs, { command: 'their-server' }, "the user's servers are kept")
  assert.deepEqual(settings.mcpServers.fleet, { httpUrl: 'http://127.0.0.1:5000/mcp/con_ada', headers: { Authorization: 'Bearer ${FB_MCP_TOKEN}' }, trust: true, timeout: 600000 })
  // (Windows has no permission bits: the file is in the user's profile, which only they can read)
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dot, 'settings.json')).mode & 0o077, 0, 'readable by the user only')
  assert.ok(!fs.readFileSync(path.join(real, 'settings.json'), 'utf8').includes('fleet'), "the user's own settings are untouched")
  // again (a restart): same home, no errors
  assert.equal(geminiTeamHome('con_ada', { url: 'u', token: 't' }, { HOME: home, USERPROFILE: home }), h)
  removeGeminiTeamHome('con_ada')
  assert.equal(fs.existsSync(h), false)
  assert.ok(fs.existsSync(path.join(real, 'oauth_creds.json')), 'removing it leaves the real files alone')
  assert.ok(fs.existsSync(path.join(real, 'tmp', 'proj', 'chats')), "the user's sessions, reached through a link, are not deleted with it")
})

test('without any Gemini setup yet, the home holds just the fleet server', () => {
  const h = geminiTeamHome('con_new', { url: 'u', token: 't' }, { HOME: path.join(tmp, 'fresh'), USERPROFILE: path.join(tmp, 'fresh') })
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(h, '.gemini', 'settings.json'), 'utf8')).mcpServers), ['fleet'])
})

test('geminiTrusts follows trustedFolders.json: folders, parents, the closest rule wins', () => {
  const env = { HOME: home, USERPROFILE: home }
  assert.equal(geminiTrusts('/work/repo', env), true)
  assert.equal(geminiTrusts('/work/repo/src', env), true)
  assert.equal(geminiTrusts('/work/repo/vendor/lib', env), false, 'a closer DO_NOT_TRUST wins')
  assert.equal(geminiTrusts('/work/other/elsewhere', env), true, 'TRUST_PARENT trusts the parent')
  assert.equal(geminiTrusts('/work/repository', env), false, 'a prefix of the name is not a parent')
  assert.equal(geminiTrusts('/elsewhere', env), false)
  assert.equal(geminiTrusts('/work/repo', { HOME: path.join(tmp, 'fresh'), USERPROFILE: path.join(tmp, 'fresh') }), false)
})

/** Every regular file under a folder, with its text (links are followed, as a reader would). */
function filesUnder(dir: string): { file: string; text: string }[] {
  return fs.readdirSync(dir).flatMap((name) => {
    const file = path.join(dir, name)
    return fs.statSync(file).isDirectory() ? filesUnder(file) : [{ file, text: fs.readFileSync(file, 'utf8') }]
  })
}

test("the member's token is not written to the Gemini home", () => {
  const h = geminiTeamHome('m1', { url: 'http://127.0.0.1:5000/mcp/m1', token: 'SECRET123' }, { HOME: home, USERPROFILE: home })
  const files = filesUnder(h)
  assert.ok(files.some((f) => f.file.endsWith('settings.json')))
  assert.deepEqual(files.filter((f) => f.text.includes('SECRET123')).map((f) => f.file), [])
  const settings = JSON.parse(fs.readFileSync(path.join(h, '.gemini', 'settings.json'), 'utf8'))
  assert.equal(settings.mcpServers.fleet.headers.Authorization, 'Bearer ${FB_MCP_TOKEN}')
})

test("a Gemini member's header, expanded from its console's environment, is let in by the fleet server", async (t) => {
  const id = 'con_gem'
  const member = { id, name: 'Gem', role: 'worker', agentId: 'gemini', projectId: 'p', cwd: tmp, status: 'closed', createdAt: 1 }
  fs.writeFileSync(stateFileFor('p'), JSON.stringify({ projectId: 'p', projectPath: tmp, members: { [id]: member }, tasks: [], messages: [], asks: [] }))
  // the app never closes its server; this process has to, or it would not end
  const created = t.mock.method(http, 'createServer')
  t.after(() => {
    stopFleetTicks()
    for (const c of created.mock.calls) {
      c.result?.close()
      c.result?.closeAllConnections()
    }
  })
  await register({ ipc: ipcMain, ptys: { onExit() {}, onSpawn() {} }, emit() {} } as any)

  const { env } = fleetLaunch({ id, agentId: 'gemini', cwd: tmp, cols: 80, rows: 24 }, { HOME: home, USERPROFILE: home })!
  const token = env.FB_MCP_TOKEN
  assert.ok(token, 'the token is in the environment')
  const text = fs.readFileSync(path.join(env.GEMINI_CLI_HOME!, '.gemini', 'settings.json'), 'utf8')
  assert.ok(!text.includes(token), 'and not in the file')
  const { httpUrl, headers } = JSON.parse(text).mcpServers.fleet
  const call = (authorization: string) =>
    fetch(httpUrl, { method: 'POST', headers: { 'content-type': 'application/json', authorization }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })
  // ${VAR} as Gemini CLI resolves it when it loads settings.json (see gemini-home.ts)
  const expanded = headers.Authorization.replace(/\$\{(\w+)\}/g, (m: string, name: string) => env[name] ?? m)
  assert.equal((await call(expanded)).status, 200)
  assert.equal((await call(headers.Authorization)).status, 403, 'the file alone opens nothing')
})
