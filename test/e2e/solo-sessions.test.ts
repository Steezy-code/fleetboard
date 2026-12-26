// One agent used on its own, from the panels a person uses: started with a model, effort and mode in
// its own worktree, its diff commented on, its work merged, a conversation from another app found and
// forked; a token limit, the quick switcher, windows of their own, and a model per team role.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { programFile } from '../../src/main/platform'
import { App, git, makeRepo, makeSandbox } from './harness'

const sb = makeSandbox()
const repo = makeRepo(sb, 'repo', { 'README.md': '# demo\n', 'a.ts': 'const one = 1\nconst two = 2\n' })
const OLD = '4a1f6a2e-9a55-4c1e-8e2b-0c3d5e6f7a8b'
// as the desktop app or a terminal would have left it (in the folder the fake looks in for this repo)
const old = path.join(sb.home, '.claude', 'projects', repo.replace(/[^a-zA-Z0-9]/g, '-'), `${OLD}.jsonl`)
fs.mkdirSync(path.dirname(old), { recursive: true })
fs.writeFileSync(
  old,
  [
    { type: 'user', cwd: repo, gitBranch: 'main', message: { role: 'user', content: 'Why is the parser slow?' } },
    { type: 'assistant', cwd: repo, message: { model: 'claude-x', content: [{ type: 'text', text: 'It rereads the pelican table.' }], usage: { input_tokens: 5, cache_read_input_tokens: 41995 } } }
  ].map((r) => JSON.stringify(r)).join('\n') + '\n'
)
fs.utimesSync(old, new Date(Date.now() - 3600_000), new Date(Date.now() - 3600_000))

let app: App
after(() => app?.close())
const shot = (name: string) => (process.env.E2E_SHOTS ? app.screenshot(path.join(process.env.E2E_SHOTS, `${name}.png`)) : undefined)
/** set a field the way typing does, so React sees it */
const fill = (sel: string, value: string) =>
  app.eval(({ sel, value }) => {
    const el = document.querySelector(sel) as HTMLInputElement
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  }, { sel, value })
const UNCOMMITTED = 'Files that are not committed yet are looked through right after the commit. If something turns up, the merge or pull request waits for you.'
const starts = () => app.fakeLog((e) => e.event === 'start')

test('a console starts in its own worktree with the model, effort and mode picked', async () => {
  app = await App.launch({ sandbox: sb, mainInspector: true })
  await app.openProject(repo)
  await app.eval(() => (window as any).__fleetboard.useApp.getState().openPanel('spawn', { agentId: 'claude' }))
  await app.waitFor(() => app.eval(() => !!document.querySelector('[aria-label="Model"]')), { label: 'the spawn panel' })
  await fill('[aria-label="Model"]', 'opus')
  await fill('[aria-label="Effort"]', 'high')
  await fill('[aria-label="Permissions"]', 'plan')
  await app.click('[aria-label="Give each console its own git worktree"]')
  await shot('spawn')
  await app.click('.modal-foot .btn.primary', 'Start')
  const s = await app.waitFor(() => starts()[0], { timeout: 30_000, label: 'claude started' })
  const args = s.args.join(' ')
  for (const want of ['--model opus', '--effort high', '--permission-mode plan']) assert.ok(args.includes(want), args)
  assert.match(s.cwd, /worktrees[\\/].+[\\/]solo-/)
  assert.match(git(sb, s.cwd, 'branch', '--show-current'), /^solo\//)
})

test('a comment on its diff reaches it', async () => {
  const cwd = starts()[0].cwd
  fs.writeFileSync(path.join(cwd, 'a.ts'), 'const one = 1\nconst two = 3\n')
  await app.click('[title="Review its changes"]')
  await app.waitFor(async () => (await app.texts('.gv-name')).includes('a.ts'), { label: 'the changed file' })
  await app.click('.gv-file', 'a.ts')
  // the line as it is now: line 2, the added one
  await app.waitFor(() => app.eval(() => !!document.querySelector('.gdl.add .gdl-add')), { label: 'the diff' })
  await app.click('.gdl.add .gdl-add')
  await app.waitFor(() => app.eval(() => !!document.querySelector('.gdl-draft')), { label: 'the comment box' })
  await app.eval(() => {
    const el = document.querySelector('.gdl-draft') as HTMLTextAreaElement
    el.value = 'should stay two'
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })
  await app.waitFor(async () => (await app.texts('.gdl-note')).length === 1, { label: 'the comment under its line' })
  await shot('review')
  await app.click('.gv-review .btn', 'Send')
  const p = await app.waitFor(() => app.fakeLog((e) => JSON.stringify(e).includes('should stay two'))[0], { timeout: 20_000, label: 'the comment arriving' })
  assert.match(JSON.stringify(p), /a\.ts:2 `const two = 3`: should stay two/)
})

test('a conversation from another app is found by what was said in it, and forked', async () => {
  await app.eval(() => (window as any).__fleetboard.useApp.getState().closeDrawer())
  await app.click('.chip', 'Sessions')
  await app.waitFor(() => app.eval(() => !!document.querySelector('[aria-label="Search sessions"]')), { label: 'the panel' })
  await fill('[aria-label="Search sessions"]', 'PELICAN table')
  await app.waitFor(async () => (await app.texts(`[data-session="${OLD}"]`))[0]?.includes('rereads the pelican table'), { label: 'the match' })
  await shot('sessions')
  await app.click(`[data-session="${OLD}"] .btn`, 'Fork')
  const s = await app.waitFor(() => starts()[1], { timeout: 30_000, label: 'the fork started' })
  assert.match(s.args.join(' '), new RegExp(`--resume ${OLD} --fork-session --session-id (?!${OLD})`))
  assert.equal(path.resolve(s.cwd).toLowerCase(), path.resolve(repo).toLowerCase())
  // it has the whole conversation, and says how much that is
  await app.waitFor(async () => (await app.texts('.node-sub')).some((t) => t.includes('42k ctx')), { label: 'the context meter' })
  await shot('board')
  const forks = await app.eval(() => (window as any).__fleetboard.useApp.getState().project.workspaces.flatMap((w: any) => w.nodes).filter((n: any) => n.data.forkFrom).length)
  assert.equal(forks, 0, 'started once as a fork: a restart resumes it, not another copy')
})

const state = <T>(pick: string) => app.eval((pick) => new Function('s', `return ${pick}`)((window as any).__fleetboard.useApp.getState()) as T, pick)
const nodes = () => state<any[]>('s.project.workspaces.flatMap((w) => w.nodes).filter((n) => n.type === "console")')
/** as a person's keys arrive, wherever the focus is */
const press = (key: string, init: object = {}) => app.eval(({ key, init }) => void (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })), { key, init })

test('its worktree is merged into the branch you are on, without your hooks, and cleaned up', async (t) => {
  const cwd = starts()[0].cwd
  const save = (files: Record<string, string>, message: string) => {
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(cwd, name), text)
    git(sb, cwd, 'add', ...Object.keys(files))
    git(sb, cwd, 'commit', '-qm', message)
    return git(sb, cwd, 'rev-parse', 'HEAD').trim()
  }
  const leaked = save({ 'pay.ts': `const key = '${'AKIA' + 'A1B2'.repeat(4)}'\n` }, 'Pay')
  save({ 'pay.ts': 'const key = process.env.PAY_KEY\n', 'Makefile': 'test:\n\ttrue\n', 'notes.txt': 'a line of notes\n'.repeat(80), 'pay.test.ts': "it.only('pays', () => {})\n" }, 'Read the key from the environment')
  const ran = path.join(sb.dir, 'hook-ran')
  fs.writeFileSync(path.join(repo, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\necho x > '${ran.replaceAll('\\', '/')}'\n`, { mode: 0o755 })
  // git cannot say what a push would take along: that is no reason not to merge
  const broken = path.join(repo, '.git', 'refs', 'remotes', 'origin', 'broken')
  git(sb, repo, 'remote', 'add', 'origin', path.join(sb.dir, 'nowhere.git'))
  // also where this test fails: the one of the pull request has an origin of its own
  t.after(() => {
    fs.rmSync(broken, { force: true })
    git(sb, repo, 'remote', 'remove', 'origin')
  })
  fs.mkdirSync(path.dirname(broken), { recursive: true })
  fs.writeFileSync(broken, `${'1'.repeat(40)}\n`)
  await app.click('[title^="Finish its worktree"]')
  await app.waitFor(() => app.eval(() => !!document.querySelector('.gdl.add')) .then(async (d) => d || (await app.texts('.settings-row')).some((t) => t.includes('a.ts'))), { label: 'what it did' })
  await fill('[aria-label="Commit message"]', 'Two is three')
  // what deserves a second look is above the diff, as on a team's card, and a row goes to its file there
  assert.deepEqual(await app.texts('.it-note'), [UNCOMMITTED])
  assert.deepEqual(await app.texts('.it-claim.risk'), [
    `pay.ts\nwhat looks like an AWS key was taken out again, but stays in the history (commit ${leaked.slice(0, 7)})`,
    'Makefile\nchanges what a check or build runs',
    'pay.test.ts\nruns only the tests that are marked, and skips all others'
  ])
  await shot('finish')
  if (process.env.E2E_SHOTS) {
    const theme = await state<string>('s.settings.theme')
    for (const [as, called] of [['paper', 'light'], ['ember', 'dark']] as const) {
      await app.eval((theme) => (window as any).__fleetboard.useApp.getState().setSettings({ theme }), as)
      await sleep(400)
      await shot(`finish-${called}`)
    }
    await app.eval((theme) => (window as any).__fleetboard.useApp.getState().setSettings({ theme }), theme)
  }
  const inView = () => app.eval(() => {
    const [line, body] = [[...document.querySelectorAll('.gdl.file')].find((l) => l.textContent!.includes('pay.test.ts'))!, document.querySelector('.modal-body')!].map((e) => e.getBoundingClientRect())
    return line!.top >= body!.top && line!.bottom <= body!.bottom
  })
  assert.equal(await inView(), false, 'it is far down')
  await app.click('button.it-risk', 'pay.test.ts')
  await app.waitFor(inView, { label: 'its place in the diff' })
  await shot('finish-row')
  assert.match((await app.texts('.hint-box')).join(), /You can merge this, but not open a pull request\. What would be pushed could not be read: fatal: bad object/)
  assert.deepEqual(await app.eval(() => [...document.querySelectorAll<HTMLButtonElement>('.btn')].filter((b) => b.textContent!.trim().startsWith('Commit and ')).map((b) => b.disabled)), [true, false])
  // the file that is committed first brings nothing new: one click does all of it
  await app.click('.btn.primary', 'Commit and merge')
  // not by the file: git writes the files of a merge before it makes the commit
  await app.waitFor(() => /Two is three/.test(git(sb, repo, 'log', '--format=%s', '-3')), { label: 'the merge' })
  assert.match(fs.readFileSync(path.join(repo, 'a.ts'), 'utf8'), /two = 3/)
  assert.ok(!fs.existsSync(ran), 'the commit ran a hook')
  await app.waitFor(() => !fs.existsSync(cwd), { label: 'the worktree gone' })
  assert.ok(!(await nodes()).some((n) => n.data.soloBranch), 'its console closed')
  await app.waitFor(() => git(sb, repo, 'branch', '--list', 'solo/*') === '', { label: 'its branch gone' })
})

test('that merge is in the Night log, under the folder the board knows it by', async () => {
  const e = await app.waitFor(async () => (await app.invoke('journal:read', { days: 1, kind: 'fleet.merge' }))[0], { label: 'the entry' })
  assert.deepEqual([e.detail?.title, e.detail?.files, e.detail?.added, e.detail?.removed], ['Two is three', 5, 85, 1])
  assert.equal(e.project, await state('s.project.path'))
})

test('the quick switcher opens over a terminal, and goes to a file, a session and a console', async () => {
  const fork = (await nodes()).find((n) => !n.data.soloBranch)
  await app.eval(() => (document.querySelector('.xterm-helper-textarea') as HTMLElement).focus())
  await press('K', { ctrlKey: true, shiftKey: true })
  const box = '[aria-label^="Go to a console"]'
  await app.waitFor(() => app.eval((b) => !!document.querySelector(b), box), { label: 'the switcher' })
  assert.ok(await app.eval((b) => document.activeElement === document.querySelector(b), box), 'typing goes into it')
  await fill(box, 'parser slow')
  await app.waitFor(async () => (await app.texts('#switcher-list [role=option]')).some((t) => t.includes('Why is the parser slow?')), { label: 'the session' })
  await fill(box, 'a.ts')
  await app.waitFor(async () => (await app.texts('#switcher-list [aria-selected=true]'))[0]?.replace(/\s+/g, ' ').startsWith('a.ts a.ts'), { label: 'the file, by its path in the project' })
  await shot('switcher')
  await press('Enter')
  await app.waitFor(async () => (await state('s.panel?.name')) === 'code', { label: 'the file open' })
  await press('K', { ctrlKey: true, shiftKey: true })
  await app.waitFor(() => app.eval((b) => !!document.querySelector(b), box), { label: 'the switcher again' })
  await app.waitFor(() => app.eval((b) => document.activeElement === document.querySelector(b), box), { label: 'typing goes into it, also where it took the place of a panel' })
  await fill(box, fork.data.name)
  await press('Enter')
  await app.waitFor(async () => (await state('s.panel')) === null, { label: 'the panel closed' })
  await app.waitFor(() => app.eval((id) => !!document.activeElement?.closest(`[data-node-id="${id}"]`), fork.id), { label: 'the keys in the console' })
  for (const panel of ['settings', 'help']) {
    await app.eval((name) => (window as any).__fleetboard.useApp.getState().openPanel(name), panel)
    await app.waitFor(async () => (await app.texts('.modal')).length, { label: panel })
    await press('K', { ctrlKey: true, shiftKey: true })
    await app.waitFor(() => app.eval((b) => !!document.querySelector(b), box), { label: 'the switcher' })
    await sleep(200)
    assert.ok(await app.eval((b) => document.activeElement === document.querySelector(b), box), panel)
    await app.eval(() => (window as any).__fleetboard.useApp.getState().closePanel())
  }
})

test('a console moves to a window of its own and back, with its keys and screen', async () => {
  const fork = (await nodes()).find((n) => !n.data.soloBranch)
  await app.click('[title="Open in its own window"]')
  const win = await app.target((url) => url === 'about:blank')
  try {
    await app.waitFor(() => win.eval<boolean>(`!!document.querySelector('.popout .xterm-rows, .popout canvas')`), { label: 'the terminal in it' })
    assert.equal(await win.eval('document.title'), `${fork.data.name} · Fleetboard`)
    assert.equal(await win.eval('typeof window.fb'), 'undefined', 'it can call nothing itself')
    assert.ok((await win.eval<number>(`document.querySelector('.popout .xterm-screen').getBoundingClientRect().width`)) > 300, 'fitted to its window')
    assert.notEqual(await win.eval(`getComputedStyle(document.documentElement).getPropertyValue('--bg').trim()`), '', 'the theme is there')
    assert.ok(!(await app.eval(() => !!document.querySelector('.console-body .xterm'))), 'not on the board too')
    if (process.env.E2E_SHOTS) await win.shot(path.join(process.env.E2E_SHOTS, 'popout.png'))
    // typed there, it reaches the agent
    await win.eval(`document.querySelector('.popout .xterm-helper-textarea').focus()`)
    await win.type('said from the window')
    await app.waitFor(() => app.fakeLog((e) => e.event === 'prompt' && e.prompt.includes('said from the window'))[0], { label: 'the prompt' })
  } finally {
    win.close()
  }
  await app.click('.console-ask .btn', 'Bring back')
  await app.waitFor(() => app.eval(() => !!document.querySelector('.console-body .xterm')), { label: 'back on the board' })
  assert.equal(starts().length, 2, 'the same process all along')
  // the workspace, as a window of all its consoles
  await app.click('[title^="Show this workspace"]')
  const all = await app.target((url) => url === 'about:blank')
  await app.waitFor(() => all.eval<boolean>(`document.querySelectorAll('.popout-tile').length === 1`), { label: 'the workspace' })
  // closed from its own side, as its X does
  await all.eval('window.close()').catch(() => {})
  all.close()
  await app.waitFor(() => app.eval(() => !!document.querySelector('.console-body .xterm')), { label: 'back after closing the window' })
})

test('a console that uses its token limit is paused, and Resume gives it as many again', async () => {
  await app.eval(() => (window as any).__fleetboard.useApp.getState().openPanel('spawn', { agentId: 'claude' }))
  await app.waitFor(() => app.eval(() => !!document.querySelector('[aria-label="Token limit"]')), { label: 'the spawn panel' })
  await fill('[aria-label="Token limit"]', '10k')
  await app.click('.modal-foot .btn.primary', 'Start')
  const s = await app.waitFor(() => starts()[2], { timeout: 30_000, label: 'claude started' })
  const id = (await app.waitFor(async () => (await nodes()).find((n) => n.data.limit?.session === s.session), { label: 'counted from its start' })).id
  const reply = (n: number, tokens: number) =>
    JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), requestId: `r${n}`, sessionId: s.session, cwd: repo, message: { id: `m${n}`, model: 'claude-x', content: [], usage: { input_tokens: tokens, output_tokens: 0 } } }) + '\n'
  const log = path.join(path.dirname(old), `${s.session}.jsonl`)
  fs.appendFileSync(log, reply(1, 4000))
  await app.waitFor(async () => (await nodes()).find((n) => n.id === id).data.limit.used === 4000, { timeout: 50_000, label: 'the first tokens' })
  assert.notEqual(await app.status(id), 'paused')
  fs.appendFileSync(log, reply(2, 7000))
  await app.waitStatus(id, 'paused', 50_000)
  await shot('limit')
  await app.invoke('pty:resume', id)
  await app.waitFor(async () => (await app.status(id)) !== 'paused', { label: 'resumed' })
  await app.waitFor(async () => (await nodes()).find((n) => n.id === id).data.limit.used === 0, { timeout: 50_000, label: 'a new allowance' })
  assert.notEqual(await app.status(id), 'paused')
  // looked at and left alone, it stays; a copy has the same limit
  const before = (await nodes()).map((n) => n.id)
  await app.click(`[data-node-id="${id}"] [aria-label="Set a token limit"]`)
  await app.waitFor(() => app.eval(() => document.activeElement?.getAttribute('aria-label') === 'Token limit'), { label: 'the field' })
  await app.eval(() => (document.activeElement as HTMLElement).blur())
  assert.equal((await nodes()).find((n) => n.id === id).data.limit.session, s.session, 'not started over')
  await app.click(`[data-node-id="${id}"] [title^="Fork:"]`)
  const copy = await app.waitFor(async () => (await nodes()).find((n) => !before.includes(n.id)), { label: 'the fork' })
  assert.equal(copy.data.limit?.tokens, 10_000)
})

/** a console in a worktree of its own, whose agent left `file` there with a key in it, and its Finish open on that */
async function toFinish(file: string) {
  // also where a test that failed left them held
  await looks('answered')
  const before = (await nodes()).map((n) => n.id)
  await app.eval(() => (window as any).__fleetboard.useApp.getState().openPanel('spawn', { agentId: 'claude' }))
  await app.waitFor(() => app.eval(() => !!document.querySelector('[aria-label="Give each console its own git worktree"]')), { label: 'the spawn panel' })
  await app.click('[aria-label="Give each console its own git worktree"]')
  await app.click('.modal-foot .btn.primary', 'Start')
  const { id, data: { cwd, soloBranch: branch } } = await app.waitFor(async () => (await nodes()).find((n) => !before.includes(n.id) && n.data.soloBranch), { timeout: 30_000, label: 'a console in its own worktree' })
  await app.waitFor(() => starts().find((s) => path.resolve(s.cwd).toLowerCase() === path.resolve(cwd).toLowerCase()), { timeout: 30_000, label: 'claude started in it' })
  fs.writeFileSync(path.join(cwd, `${file}.txt`), 'a line\n'.repeat(120))
  git(sb, cwd, 'add', `${file}.txt`)
  git(sb, cwd, 'commit', '-qm', 'A long file')
  fs.writeFileSync(path.join(cwd, file), `const key = '${'AKIA' + 'C3D4'.repeat(4)}'\n`)
  await app.click(`[data-node-id="${id}"] [title^="Finish its worktree"]`)
  await app.waitFor(async () => (await primary()) === 'Commit and merge' && (await app.texts('.it-note')).length, { label: 'the file that is not committed' })
  return { id, cwd, branch, was: git(sb, repo, 'rev-parse', 'HEAD') }
}
const primary = async () => (await app.texts('.modal-foot .btn.primary')).join().trim()
const canMerge = async () => (await primary()) === 'Merge' && app.eval(() => !document.querySelector<HTMLButtonElement>('.modal-foot .btn.primary')!.disabled)
const said = () => app.texts('[role=alert]')
const NEW = (file: string) => `Your files are committed, but nothing is merged yet. New under “Worth a look”: ${file}. Click Merge to go on.`
const UNREAD = 'Your files are committed, but nothing is merged or pushed yet, because the branch could not be read again: Git is busy.'
/** what main does from here on when Finish asks it for the state of a branch; `newest` answers the last one that was asked, and holds those before it; `elsewhere` as if your checkout was at another commit for just that moment */
const looks = (how: 'answered' | 'refused' | 'held' | 'newest' | 'elsewhere') =>
  app.evalMain(`{
    const all = process.getBuiltinModule('module').createRequire(process.cwd() + '/')('electron').ipcMain._invokeHandlers
    const real = (globalThis.realLook ??= all.get('solo:preview'))
    globalThis.looks = '${how}'
    globalThis.asked ??= 0
    all.set('solo:preview', async (...args) => {
      if (looks === 'refused') throw new Error('Git is busy.')
      const mine = ++asked
      while (looks === 'held' || (looks === 'newest' && mine !== asked)) await new Promise((r) => setTimeout(r, 50))
      const p = await real(...args)
      return looks === 'elsewhere' ? { ...p, onto: '0'.repeat(40) } : p
    })
  } 0`)

/** What you do while main is at what `ask` asks of it on this channel: Escape closes the panel, and a file is opened and typed in. Then main answers. */
async function meanwhile(channel: string, ask: () => Promise<unknown>) {
  await app.evalMain(`{
    const all = process.getBuiltinModule('module').createRequire(process.cwd() + '/')('electron').ipcMain._invokeHandlers
    const real = all.get('${channel}')
    globalThis.go = null
    all.set('${channel}', async (...args) => {
      all.set('${channel}', real)
      const answer = await real(...args)
      await new Promise((r) => (globalThis.go = r))
      return answer
    })
  } 0`)
  await ask()
  await app.waitFor(() => app.evalMain('!!go'), { timeout: 30_000, label: `${channel}, held` })
  await app.press('Escape', 'Escape', 27)
  await app.waitFor(async () => (await state('s.panel')) === null, { label: 'the panel closed' })
  await app.eval((p) => (window as any).__fleetboard.useApp.getState().openPanel('code', { path: p }), path.join(repo, 'README.md'))
  await app.waitFor(async () => (await typed())?.startsWith('# demo'), { label: 'the file open' })
  await app.eval(() => document.querySelector<HTMLElement>('.modal textarea')!.focus())
  await fill('.modal textarea', TYPED)
  // the key of its last letter: without one between them, the next Escape could be this one once more (Overlays.tsx)
  await press(TYPED.at(-1)!)
  await app.evalMain('go()')
}
const TYPED = 'not saved yet'
const typed = () => app.eval(() => document.querySelector<HTMLTextAreaElement>('.modal textarea')?.value)
/** what was opened and typed meanwhile is as it was, and has the keys */
const stillThere = async () => {
  assert.equal(await typed(), TYPED)
  assert.ok(await app.eval(() => document.activeElement === document.querySelector('.modal textarea')), 'the keys')
  await app.eval(() => (window as any).__fleetboard.useApp.getState().closePanel())
}

test('a file that is committed on the way to the merge is looked through, and the merge waits once for what turns up', async () => {
  const { cwd, was } = await toFinish('mail.ts')
  await fill('[aria-label="Commit message"]', 'Send mail')
  assert.deepEqual([await app.texts('.it-note'), await app.texts('.it-claim.risk')], [[UNCOMMITTED], []])
  // wherever the user is in the diff
  await app.eval(() => document.querySelector('.gdiff-pre')!.lastElementChild!.scrollIntoView())
  await app.click('.btn.primary', 'Commit and merge')
  await app.waitFor(canMerge, { label: 'the panel, waiting' })
  assert.deepEqual(await said(), [NEW('mail.ts')])
  assert.deepEqual([await app.texts('.it-note'), await app.texts('.it-claim.risk')], [[], ['mail.ts\nadds what looks like an AWS key']])
  assert.ok(await app.eval(() => document.querySelector('[role=alert]')!.getBoundingClientRect().top >= document.querySelector('.modal-body')!.getBoundingClientRect().top), 'the line is in view')
  await shot('finish-waits')
  assert.equal(git(sb, repo, 'rev-parse', 'HEAD'), was, 'nothing is merged')
  const committed = git(sb, cwd, 'rev-parse', 'HEAD').trim()
  assert.equal(git(sb, cwd, 'status', '--porcelain', '--', 'mail.ts'), '')

  await app.click('.btn.primary', 'Merge')
  await app.waitFor(() => git(sb, repo, 'rev-parse', 'HEAD') !== was, { label: 'the merge' })
  assert.equal(git(sb, repo, 'rev-parse', 'HEAD^2').trim(), committed, 'what was on screen, and no second commit')
  await app.waitFor(() => !fs.existsSync(cwd), { label: 'the worktree gone' })
})

test('where the look after the commit fails, nothing can be merged until there is one, and what is new is said then', async () => {
  const { cwd, was } = await toFinish('token.ts')
  await looks('refused')
  await app.click('.btn.primary', 'Commit and merge')
  await app.waitFor(async () => (await said()).length, { label: 'the reason' })
  assert.deepEqual(await said(), [UNREAD])
  await app.waitFor(async () => (await primary()) === 'Merge', { label: 'nothing left to commit' })
  // for as long as the panel shows the commit from before
  for (let i = 0; i < 10; i++) {
    assert.equal(await canMerge(), false)
    await sleep(100)
  }
  await shot('finish-not-read')
  await looks('answered')
  await app.waitFor(canMerge, { label: 'a new look, without a click' })
  assert.deepEqual(await said(), [], 'it could be read again')
  await app.click('.btn.primary', 'Merge')
  await app.waitFor(async () => (await said())[0] === NEW('token.ts'), { label: 'what is new' })
  assert.equal(git(sb, repo, 'rev-parse', 'HEAD'), was, 'nothing is merged')
  await app.waitFor(canMerge, { label: 'the panel, waiting' })
  await app.click('.btn.primary', 'Merge')
  await app.waitFor(() => fs.existsSync(path.join(repo, 'token.ts')), { label: 'the merge' })
  await app.waitFor(() => !fs.existsSync(cwd), { label: 'the worktree gone' })
})

test('what stopped a look is said until a look works, also where that is one for a later change', async () => {
  const { cwd } = await toFinish('again.ts')
  await looks('refused')
  fs.writeFileSync(path.join(cwd, 'one.ts'), 'x\n')
  await app.waitFor(async () => (await said()).length, { label: 'the reason' })
  assert.deepEqual(await said(), ['Git is busy.'])
  await looks('held')
  fs.writeFileSync(path.join(cwd, 'two.ts'), 'x\n')
  await app.waitFor(async () => (await app.texts('.settings-row')).some((t) => t.includes('3 files')), { label: 'the change' })
  await looks('newest')
  await app.waitFor(async () => !(await said()).length, { label: 'the line gone' })
  await looks('answered')
})

test('a commit that comes in by itself takes no click in its first moment, and nothing else costs one', async () => {
  const { cwd, was } = await toFinish('swap.ts')
  await sleep(700)
  // presses Merge as soon as the panel shows what is in the commit, and keeps what the button says of itself
  await app.eval(() => {
    const w = window as any
    w.held = []
    const seen = new MutationObserver(() => {
      const button = document.querySelector<HTMLElement>('.modal-foot .btn.primary')
      if (!button) return seen.disconnect()
      const is = button.getAttribute('aria-disabled')
      if (is !== w.held.at(-1)) w.held.push(is)
      if (!w.pressed && button.textContent!.trim() === 'Merge' && document.querySelector('.it-claim.risk')) (w.pressed = true), setTimeout(() => button.click(), 65)
    })
    seen.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true })
  })
  fs.writeFileSync(path.join(cwd, 'more.ts'), 'x\n')
  await app.waitFor(async () => (await app.texts('.settings-row')).some((t) => t.includes('2 files')), { label: 'the change' })
  await sleep(1000)
  assert.deepEqual((await app.eval(() => (window as any).held)).filter((h: string) => h === 'true'), [], 'the commit is the same')
  git(sb, cwd, 'add', '-A', '--', 'swap.ts', 'more.ts')
  git(sb, cwd, 'commit', '-qm', 'The agent goes on')
  await app.waitFor(() => app.eval(() => (window as any).pressed), { label: 'the commit on screen' })
  await app.waitFor(() => app.eval(() => (window as any).held.at(-1) === 'false'), { label: 'the moment is over' })
  assert.deepEqual((await app.eval(() => (window as any).held)).slice(-2), ['true', 'false'], 'dimmed meanwhile')
  assert.deepEqual([await app.texts('.it-claim.risk'), git(sb, repo, 'rev-parse', 'HEAD')], [['swap.ts\nadds what looks like an AWS key'], was], 'nothing is merged')
  // nor does "Merge" that becomes "Commit and merge" under the pointer
  const head = git(sb, cwd, 'rev-parse', 'HEAD')
  await app.eval(() => {
    // not `pressed`: the observer above still goes by that, and would press Merge
    const w = window as any
    w.again = false
    const seen = new MutationObserver(() => {
      const button = document.querySelector<HTMLElement>('.modal-foot .btn.primary')
      if (w.again || button?.textContent!.trim() !== 'Commit and merge') return
      w.again = true
      seen.disconnect()
      setTimeout(() => button.click(), 65)
    })
    seen.observe(document.body, { subtree: true, childList: true, characterData: true })
  })
  fs.writeFileSync(path.join(cwd, 'half.ts'), 'x\n')
  await app.waitFor(() => app.eval(() => (window as any).again), { label: 'the file on screen' })
  await sleep(1000)
  assert.deepEqual([git(sb, cwd, 'rev-parse', 'HEAD'), git(sb, repo, 'rev-parse', 'HEAD')], [head, was], 'nothing is committed')
  fs.rmSync(path.join(cwd, 'half.ts'))
  await app.waitFor(canMerge, { label: 'back to Merge' })
  await app.click('.btn.primary', 'Merge')
  await app.waitFor(() => fs.existsSync(path.join(repo, 'swap.ts')), { label: 'the merge' })
  await app.waitFor(() => !fs.existsSync(cwd), { label: 'the worktree gone' })
})

test('a look that lands while the files are committed is not taken for one of the commit', async () => {
  const { cwd, was } = await toFinish('race.ts')
  await looks('held')
  // not more.ts: that is in your branch since the test before this one, and the same text again is no change
  fs.writeFileSync(path.join(cwd, 'other.ts'), 'x\n')
  await app.waitFor(async () => (await app.texts('.settings-row')).some((t) => t.includes('2 files')), { label: 'the look for the other file, which is held' })
  // it is let go once the commit has begun, and the look after the commit fails
  await app.evalMain(`{
    const all = process.getBuiltinModule('module').createRequire(process.cwd() + '/')('electron').ipcMain._invokeHandlers
    const commit = all.get('git:commit')
    all.set('git:commit', async (...args) => {
      all.set('git:commit', commit)
      looks = 'answered'
      await new Promise((r) => setTimeout(r, 1000))
      looks = 'refused'
      return commit(...args)
    })
  } 0`)
  await app.click('.btn.primary', 'Commit and merge')
  await app.waitFor(async () => (await said()).length && (await primary()) === 'Merge', { label: 'the reason, and nothing left to commit' })
  assert.deepEqual(await said(), [UNREAD])
  for (let i = 0; i < 10; i++) {
    assert.equal(await canMerge(), false)
    await sleep(100)
  }
  assert.equal(git(sb, repo, 'rev-parse', 'HEAD'), was, 'nothing is merged')
  await looks('answered')
  await app.waitFor(canMerge, { label: 'a look that has the commit' })
})

test('a merge that is refused after that look says why, and Finish follows what you and the agent do about it', async () => {
  const { cwd } = await toFinish('order.ts')
  const main = git(sb, repo, 'branch', '--show-current')
  const merge = async (why: string) => {
    await app.waitFor(canMerge, { label: 'a look that is up to date' })
    await app.click('.btn.primary', 'Merge')
    await app.waitFor(async () => (await said()).some((t) => t.startsWith(why)), { label: why })
  }
  fs.writeFileSync(path.join(repo, 'order.ts'), 'mine\n')
  await app.click('.btn.primary', 'Commit and merge')
  await app.waitFor(async () => (await said()).includes(NEW('order.ts')), { label: 'what the commit brought' })
  await merge('Not merged, and your checkout is as it was: you have work in order.ts that is not committed, ')
  assert.equal(fs.readFileSync(path.join(repo, 'order.ts'), 'utf8'), 'mine\n')

  // you commit it, on another branch: in this order, so that Finish cannot show that branch without the commit
  git(sb, repo, 'add', 'order.ts')
  git(sb, repo, 'commit', '-qm', 'mine')
  git(sb, repo, 'checkout', '-q', '-b', 'side')
  git(sb, repo, 'branch', '-qf', main, 'HEAD~1')
  await app.waitFor(async () => (await app.texts('.modal')).some((t) => t.includes(' into side')), { label: 'the branch you are on now' })
  await merge('Not merged: it would end in a conflict in order.ts. Your checkout is as it was. Have the agent merge side into its branch ')
  await shot('finish-conflict')

  assert.throws(() => git(sb, cwd, 'merge', '-q', 'side'))
  fs.writeFileSync(path.join(cwd, 'order.ts'), 'both\n')
  git(sb, cwd, 'commit', '-qam', 'settled')
  await app.waitFor(async () => (await app.texts('.settings-row')).some((t) => t.includes('3 commits')), { label: 'what the agent did' })
  await app.waitFor(canMerge, { label: 'a look that has it' })
  await app.click('.btn.primary', 'Merge')
  await app.waitFor(() => app.eval(() => !document.querySelector('.modal')), { timeout: 30_000, label: 'merged' })
  assert.equal(git(sb, repo, 'show', 'side:order.ts'), 'both')
  await app.waitFor(() => !fs.existsSync(cwd), { timeout: 30_000, label: 'the worktree gone' })
  git(sb, repo, 'checkout', '-q', main)
})

test('nothing is merged onto another commit of yours than the one it was shown against, and Finish then looks again', async () => {
  const { cwd, was } = await toFinish('onto.ts')
  const MOVED = 'Your checkout has moved to another commit since you looked. Look again, then retry.'
  const shows = (n: string) => app.waitFor(async () => (await canMerge()) && (await app.texts('.settings-row')).some((t) => t.includes(n)), { label: n })
  // Finish's own commit is no such move
  await app.click('.btn.primary', 'Commit and merge')
  await app.waitFor(async () => (await said()).includes(NEW('onto.ts')), { label: 'what the commit brought' })
  await shows('2 commits')
  // you have the first one already, and then you take yours back
  git(sb, repo, 'merge', '-q', '--no-ff', '-m', 'the first', git(sb, cwd, 'rev-parse', 'HEAD~1'))
  await shows('1 commit')
  await sleep(1000)
  await looks('held')
  git(sb, repo, 'reset', '-q', '--hard', was)
  await app.click('.btn.primary', 'Merge')
  await app.waitFor(async () => (await said()).includes(MOVED), { label: 'the refusal' })
  assert.equal(git(sb, repo, 'rev-parse', 'HEAD'), was, 'nothing is merged')
  await looks('answered')
  await shows('2 commits')

  // there and back again: git status has nothing new to say then
  await looks('elsewhere')
  git(sb, cwd, 'commit', '-q', '--allow-empty', '-m', 'The agent goes on')
  await shows('3 commits')
  await sleep(1000)
  await looks('answered')
  await app.click('.btn.primary', 'Merge')
  await app.waitFor(async () => (await said()).includes(MOVED), { label: 'the second refusal' })
  // refused again for as long as the new look takes
  await app.waitFor(() => fs.existsSync(path.join(repo, 'onto.ts')) || app.click('.btn.primary', 'Merge').then(() => false), { label: 'the merge' })
  await app.waitFor(() => !fs.existsSync(cwd), { timeout: 30_000, label: 'the worktree gone' })
})

test('Finish closed while it reads says all the same that nothing is merged', async () => {
  const { id, cwd, was } = await toFinish('late.ts')
  const name = (await nodes()).find((n) => n.id === id).data.name
  const own = git(sb, cwd, 'rev-parse', 'HEAD')
  await looks('held')
  await app.click('.btn.primary', 'Commit and merge')
  // not by `git status`, which locks the index that the commit needs
  await app.waitFor(() => git(sb, cwd, 'rev-parse', 'HEAD') !== own, { label: 'the commit' })
  await app.eval(() => (window as any).__fleetboard.useApp.getState().closePanel())
  await looks('answered')
  await app.waitFor(async () => (await app.texts('.toast')).some((t) => t.includes(`Finish ${name}’s worktree: ${NEW('late.ts')}`)), { label: 'the toast' })
  await shot('finish-closed')
  assert.equal(git(sb, repo, 'rev-parse', 'HEAD'), was, 'nothing is merged')
})

test('what you open while Finish merges stays open, with what you typed in it, and you are told of the merge', async () => {
  const { cwd, branch, was } = await toFinish('under.ts')
  await app.click('.btn.primary', 'Commit and merge')
  await app.waitFor(canMerge, { label: 'the panel, waiting' })
  await meanwhile('solo:merge', () => app.click('.btn.primary', 'Merge'))
  await app.waitFor(async () => (await app.texts('.toast')).some((t) => t.startsWith(`Merged ${branch} into `)), { timeout: 30_000, label: 'the toast' })
  await shot('finish-behind')
  assert.notEqual(git(sb, repo, 'rev-parse', 'HEAD'), was)
  assert.ok(!fs.existsSync(cwd), 'the worktree is gone')
  await stillThere()
})

test('what you open while a new console gets its worktree, or while the digest is written, stays open too', async () => {
  const before = (await nodes()).map((n) => n.id)
  await app.eval(() => (window as any).__fleetboard.useApp.getState().openPanel('spawn', { agentId: 'claude' }))
  await app.waitFor(() => app.eval(() => !!document.querySelector('[aria-label="Give each console its own git worktree"]')), { label: 'the spawn panel' })
  await app.click('[aria-label="Give each console its own git worktree"]')
  await meanwhile('solo:create', () => app.click('.modal-foot .btn.primary', 'Start'))
  await app.waitFor(async () => (await nodes()).some((n) => !before.includes(n.id)), { label: 'the console' })
  await sleep(500)
  await stillThere()

  await app.eval(() => (window as any).__fleetboard.useApp.getState().openDrawer('journal'))
  await app.waitFor(() => app.eval(() => !!document.querySelector('.drawer [title="Write today’s digest"]')), { label: 'the Night log' })
  await app.evalMain(`{
    const all = process.getBuiltinModule('module').createRequire(process.cwd() + '/')('electron').ipcMain._invokeHandlers
    const real = all.get('usage:tokens')
    all.set('usage:tokens', async (...args) => {
      all.set('usage:tokens', real)
      await new Promise((r) => setTimeout(r, 1500))
      return real(...args)
    })
  } 0`)
  await app.click('.drawer [title="Write today’s digest"]')
  await app.eval(() => (window as any).__fleetboard.useApp.getState().openDrawer('git'))
  await app.waitFor(() => state<boolean>('s.project.workspaces.some((w) => w.nodes.some((n) => n.data?.digest))'), { label: 'the digest' })
  await sleep(300)
  assert.equal(await state('s.drawer?.name'), 'git')
  await app.eval(() => (window as any).__fleetboard.useApp.getState().closeDrawer())
})

test('a pull request waits the same way, and then pushes the commit that was shown', async (t) => {
  // see pathWithoutAgents: the real one would be started, and asked for a pull request
  const gh = programFile('gh', { PATH: await app.evalMain<string>('process.env.PATH') })
  if (gh?.toLowerCase().endsWith('.exe')) return t.skip(`${gh} would be started`)
  const origin = path.join(sb.dir, 'origin.git')
  git(sb, repo, 'init', '-q', '--bare', origin)
  git(sb, repo, 'remote', 'add', 'origin', origin)
  // in the place of GitHub's own, which no test may start: it keeps what it is asked, and answers as that does
  const asked = path.join(sb.dir, 'gh.log')
  const cli = path.join(sb.bin, 'node_modules', 'fake-gh', 'cli.cjs')
  fs.mkdirSync(path.dirname(cli), { recursive: true })
  fs.writeFileSync(cli, `require('node:fs').appendFileSync(${JSON.stringify(asked)}, JSON.stringify(process.argv.slice(2)) + '\\n')\nconsole.log('https://github.invalid/demo/pull/1')\n`)
  if (process.platform === 'win32') fs.writeFileSync(path.join(sb.bin, 'gh.cmd'), '@ECHO off\r\nSETLOCAL\r\nSET dp0=%~dp0\r\n"node"  "%dp0%\\node_modules\\fake-gh\\cli.cjs" %*\r\n')
  else fs.writeFileSync(path.join(sb.bin, 'gh'), `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`, { mode: 0o755 })
  // the app lists the open ones by itself, every minute
  const pulls = () => (fs.existsSync(asked) ? fs.readFileSync(asked, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]) : []).filter(([what, how]) => what === 'pr' && how !== 'list')
  const pushed = () => git(sb, origin, 'for-each-ref', '--format=%(refname) %(objectname)')

  const { cwd, branch } = await toFinish('keys.ts')
  const button = async () => (await app.texts('.modal-foot .btn:not(.primary)')).join().trim()
  assert.equal(await button(), 'Commit and open draft PR')
  await app.click('.modal-foot .btn', 'Commit and open draft PR')
  await app.waitFor(async () => (await said()).length && (await button()) === 'Open draft PR' && (await canMerge()), { label: 'the panel, waiting' })
  assert.deepEqual(await said(), ['Your files are committed, but nothing is pushed yet. New under “Worth a look”: keys.ts. Click Open draft PR to go on.'])
  assert.deepEqual([pushed(), pulls()], ['', []], 'origin has no branch')
  await shot('finish-waits-pr')

  // the agent goes on, and that has not reached the panel yet
  const shown = git(sb, cwd, 'rev-parse', 'HEAD')
  await looks('held')
  git(sb, cwd, 'commit', '-q', '--allow-empty', '-m', 'Not seen by anyone')
  await meanwhile('solo:pr', () => app.click('.modal-foot .btn', 'Open draft PR'))
  await app.waitFor(async () => (await app.texts('.toast')).some((t) => t.includes('The branch is pushed and has its pull request.')), { label: 'the pull request' })
  await sleep(300)
  await stillThere()
  await looks('answered')
  assert.equal(pushed(), `refs/heads/${branch} ${shown}`, 'that commit, on its branch, and nothing else')
  assert.deepEqual(pulls().map((a) => a.slice(0, 7)), [['pr', 'create', '--draft', '--base', git(sb, repo, 'branch', '--show-current'), '--head', branch]])
  assert.ok(fs.existsSync(cwd), 'the worktree stays')
  git(sb, repo, 'remote', 'remove', 'origin')
})

test('a team lead starts with the model and effort set for its role', async () => {
  await app.invoke('store:setSettings', { teamTune: { lead: { model: 'opus', effort: 'max' } } })
  const p = await state<any>('s.project')
  await app.invoke('fleet:startLead', { projectId: p.id, projectPath: p.path, goal: 'say hello' })
  const s = await app.waitFor(() => starts().find((e) => e.role === 'lead'), { timeout: 30_000, label: 'the lead started' })
  assert.match(s.args.join(' '), /--model opus/)
  assert.match(s.args.join(' '), /--effort max/)
})

test('a playbook closes only its own form once its Lead has started, and says so where that fails with the form closed', async () => {
  const run = async () => {
    await app.eval(() => (window as any).__fleetboard.useApp.getState().openPanel('presets', { playbook: 'hotfix', inputs: { bug: 'the heron is slow' } }))
    await app.waitFor(async () => (await app.texts('.pb-form .btn.primary')).length, { label: 'the form' })
    await app.click('.pb-form .btn.primary', 'Run playbook')
    await app.waitFor(() => app.eval(() => !!(window as any).__fleetboard.useCharter.getState().pending), { timeout: 60_000, label: 'the charter' })
  }
  const confirm = () => app.eval(() => (window as any).__fleetboard.useCharter.getState().confirm())
  await meanwhile('fleet:startLead', () => run().then(confirm))
  await sleep(1000)
  await stillThere()

  await app.evalMain(`{
    const all = process.getBuiltinModule('module').createRequire(process.cwd() + '/')('electron').ipcMain._invokeHandlers
    const real = all.get('fleet:startLead')
    all.set('fleet:startLead', async () => {
      all.set('fleet:startLead', real)
      throw new Error('Git is busy.')
    })
  } 0`)
  await run()
  await app.press('Escape', 'Escape', 27)
  await app.waitFor(async () => (await state('s.panel')) === null, { label: 'the form closed' })
  await confirm()
  await app.waitFor(async () => (await app.texts('.toast')).some((t) => t.includes('Hotfix could not start: Git is busy.')), { label: 'the reason' })
})

test('nothing went wrong in the window on the way', () => assert.deepEqual(app.rendererErrors, []))
