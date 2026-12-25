// The first five minutes, in the built app: the home screen says which agents can take work, an empty
// board offers three things and says what is missing, picking a goal puts it in the bar (and sends
// nothing), and the Inbox explains itself once, the first time an agent asks.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { App, makeRepo, makeSandbox, type Sandbox } from './harness'

const FILES = {
  'PLAN.md': '# Plan\n\n- [x] Parse the config\n- [ ] Add a --dry-run flag that prints what would change\n',
  'src/sync.ts': '// TODO: retry the upload when the connection drops halfway\nexport const x = 1\n'
}
const GOALS = [
  'Add a --dry-run flag that prints what would change',
  'Resolve the TODO in src/sync.ts (line 1): retry the upload when the connection drops halfway',
  'Write a README that says what this is and how to run it'
]
const INSTALL = 'npm i -g @anthropic-ai/claude-code'

/** Every button an empty board has to offer, as it reads: its own, and those the app lays over a board. */
const offers = (app: App) =>
  app.eval(() => [...document.querySelectorAll<HTMLElement>('.empty-board button, .chip-row button, .try-hint button, .team-guide button')].filter((e) => e.checkVisibility()).map((e) => (e.innerText || e.title).split('\n')[0]))

/** What it says is missing. */
const note = async (app: App) => (await app.texts('.eb-trouble'))[0]?.replace(/\s+/g, ' ').trim()

const help = (app: App) => app.waitFor(async () => (await app.texts('.modal-title')).includes('Coming from Claude Code'), { label: 'the help' })

/** At the smallest window and the two usual ones, nothing is cut off or under the bar; with E2E_SHOTS, what it looks like. */
async function look(app: App, name: string) {
  for (const [w, h] of [[901, 600], [1280, 720], [1920, 1080]] as const) {
    await app.resize(w, h)
    await new Promise((r) => setTimeout(r, 300))
    const at = await app.eval(() => {
      const box = (s: string) => document.querySelector(s)!.getBoundingClientRect()
      const [board, bar, input] = [box('.empty-board'), box('.bottombar'), document.querySelector<HTMLInputElement>('.command-bar .command-input')!]
      const pen = document.createElement('canvas').getContext('2d')!
      pen.font = getComputedStyle(input).font
      return {
        under: board.top > box('.topbar').bottom && board.left > box('.rail-left').right && board.right < box('.rail-right').left,
        over: board.bottom < bar.top,
        cut: [...document.querySelectorAll('.empty-board *')].filter((e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== 'inline').map((e) => e.className),
        hint: pen.measureText(input.placeholder).width <= input.clientWidth
      }
    })
    assert.deepEqual(at, { under: true, over: true, cut: [], hint: true }, `${name} at ${w}x${h}`)
    if (!process.env.E2E_SHOTS || w === 901) continue
    for (const [theme, called] of [['paper', 'light'], ['ember', 'dark']] as const) {
      await app.eval((theme) => (window as any).__fleetboard.useApp.getState().setSettings({ theme }), theme)
      await new Promise((r) => setTimeout(r, 700))
      await app.screenshot(path.join(process.env.E2E_SHOTS, `first-run-${name}-${w}x${h}-${called}.png`))
    }
  }
}

test('home readiness, goals from the repo, and a tip shown once', async () => {
  const sb = makeSandbox()
  const repo = makeRepo(sb, 'repo', FILES)
  const app = await App.launch({ sandbox: sb, scenario: { solo: [{ match: 'deploy', bash: 'npm run build', reply: 'ok' }] } })
  try {
    // the sandbox's claude is installed but never signed in: the home screen must not call it ready
    const claude = await app.waitFor(async () => (await app.texts('.ar-row')).find((t) => t.startsWith('Claude Code') && !/Looking/.test(t)), { label: 'Claude Code row' })
    assert.match(claude, /no sign-in found/)
    assert.match(claude, /Sign in once, in a terminal:\s*claude/)

    await app.openProject(repo)
    const ideas = await app.waitFor(async () => {
      const t = await app.texts('.eb-idea-text')
      return t.length ? t : null
    }, { label: 'goal ideas' })
    assert.deepEqual(ideas, GOALS)
    assert.deepEqual(await offers(app), [...GOALS, 'Start Claude Code', 'What can this do?'], 'three things, the first of them the bar with these goals')
    assert.equal(await note(app), undefined)
    await look(app, 'with-cli')
    // by the keyboard in the order they are read, each with what it does
    const heard: string[] = []
    for (let i = 0; i < 5; i++) {
      await app.press('Tab', 'Tab', 9)
      heard.push(await app.eval(() => `${(document.activeElement as HTMLElement).innerText.split('\n')[0]}: ${(document.activeElement as HTMLElement).title}`))
    }
    assert.deepEqual(heard, [...GOALS.map((g) => `${g}: Put it in the bar`), 'Start Claude Code: A new conversation in this folder', 'What can this do?: Ask Oracle, or open the help when no agent can answer'])
    // a bar that talks to a team brings no guide over it: the goals here are what the guide would offer
    await app.click('.cb-to')
    await app.waitFor(async () => (await app.texts('.cb-to'))[0]?.trim() === 'Team', { label: 'the bar on Team' })
    assert.deepEqual(await offers(app), [...GOALS, 'Start Claude Code', 'What can this do?'])
    await app.click('.cb-to')
    await app.click('.eb-idea', '--dry-run')
    await app.waitFor(async () => (await app.eval(() => (document.querySelector('.command-bar input') as HTMLInputElement)?.value)) === 'Add a --dry-run flag that prints what would change', { label: 'the goal is in the bar' })
    // picking a goal only fills the bar: no Lead, and no charter waiting for a yes
    const projectId = await app.eval(() => (window as any).__fleetboard.useApp.getState().project.id as string)
    assert.deepEqual(Object.keys((await app.invoke('fleet:state', projectId))?.members ?? {}), [])
    assert.equal(await app.eval(() => (window as any).__fleetboard.useCharter.getState().pending ?? null), null)

    const id = await app.eval(() => (window as any).__fleetboard.spawnConsoles({ agentId: 'claude' })[0] as string)
    await app.waitStatus(id, 'idle')
    assert.ok((await offers(app)).includes('Sessions'), 'the chips come with the first tile')
    await app.eval(({ id }) => (window as any).__fleetboard.sendToConsole(id, 'deploy', true), { id })
    await app.waitStatus(id, 'needs-you')
    const tip = await app.waitFor(async () => (await app.texts('.inbox-tray .tip')).find((t) => /Agents stop and ask here/.test(t)), { label: 'the Inbox tip' })
    assert.ok(tip)
    await app.click('.inbox-tray .tip button', 'Got it')
    assert.deepEqual(await app.invoke('store:getGlobal', 'tipsSeen'), { inbox: true }, 'remembered, so it is shown once')
    await app.waitFor(async () => (await app.texts('.inbox-tray .tip')).length === 0, { label: 'the tip is gone' })
    assert.deepEqual(app.rendererErrors, [])
  } finally {
    await app.close()
  }
})

/** The agents installed in one sandbox, installed in another. */
const install = (from: Sandbox, to: Sandbox) => fs.cpSync(from.bin, to.bin, { recursive: true })

test('without an agent the board gives the install line, leaves it to the user to run, looks again when asked, and opens the help', async () => {
  const sb = makeSandbox({ fake: false })
  // what the terminal finds as npm: it installs nothing, and writes down what it was asked for
  const asked = path.join(sb.dir, 'npm-asked.txt')
  if (process.platform === 'win32') fs.writeFileSync(path.join(sb.bin, 'npm.cmd'), `@echo npm %*> "${asked}"\r\n`)
  else fs.writeFileSync(path.join(sb.bin, 'npm'), `#!/bin/sh\necho "npm $*" > "${asked}"\n`, { mode: 0o755 })
  const app = await App.launch({ sandbox: sb })
  try {
    await app.openProject(makeRepo(sb, 'repo', FILES))
    const said = await app.waitFor(() => note(app), { label: 'what is missing' })
    assert.equal(said, `Claude Code is not installed. “Open a terminal” types this for you: ${INSTALL} Press Enter there to install it, then start it once with claude and sign in if it asks. Check again`)
    assert.deepEqual(await offers(app), ['Copy', 'Check again', 'Open a terminal', 'What can this do?'], 'no goal that nothing here could take')
    assert.deepEqual(await app.texts('.empty-board .btn.primary'), ['Open a terminal'], 'the next step')
    await look(app, 'without-cli')

    await app.click('.empty-board button', 'What can this do?')
    await help(app)
    await app.eval(() => (window as any).__fleetboard.useApp.getState().closePanel())

    await app.click('.empty-board button', 'Open a terminal')
    const [shell] = await app.waitFor(async () => {
      const all = await app.invoke<{ id: string; agentId: string }[]>('pty:list')
      return all.length ? all : null
    }, { label: 'the terminal' })
    assert.equal(shell!.agentId, 'shell')
    await app.waitFor(async () => (await app.invoke<string>('pty:tail', shell!.id, 2000)).includes(INSTALL), { label: 'the install line, typed' })
    await app.waitFor(() => app.eval(() => !!document.activeElement?.closest('.xterm')), { label: 'the keyboard is in it' })
    if (process.env.E2E_SHOTS) await app.screenshot(path.join(process.env.E2E_SHOTS, 'first-run-without-cli-terminal.png'))
    await new Promise((r) => setTimeout(r, 2000))
    assert.equal(fs.existsSync(asked), false, 'the app did not run it')

    // and nothing sent from the bar runs it either: the terminal is selected, and a goal goes to an agent of its own
    assert.deepEqual(await app.eval(() => (window as any).__fleetboard.useApp.getState().selection), [shell!.id])
    assert.equal((await app.texts('.cb-to'))[0]?.trim(), 'New Claude Code')
    await app.click('.try-idea')
    await app.waitFor(() => app.eval((goal) => (document.activeElement as HTMLInputElement).value === goal, GOALS[0]), { label: 'the goal in the bar' })
    await app.press('Enter', 'Enter', 13)
    const agent = await app.waitFor(() => app.eval((id) => (window as any).__fleetboard.activeWs().nodes.find((n: any) => n.id !== id)?.id as string, shell!.id), { label: 'a console for the goal' })
    await new Promise((r) => setTimeout(r, 2000))
    assert.equal(fs.existsSync(asked), false, 'the goal did not run it')
    assert.ok(!(await app.invoke<string>('pty:tail', shell!.id, 2000)).includes('dry-run'), 'nor is it behind the line')
    await app.eval((id) => (window as any).__fleetboard.killConsoles([id], { confirm: false }), agent)
    await app.eval((id) => (window as any).__fleetboard.useApp.getState().focusItem(id), shell!.id)
    await app.waitFor(() => app.eval((id) => (document.querySelector<HTMLElement>(`[data-node-id="${id}"] .xterm-helper-textarea`)?.focus(), !!document.activeElement?.closest('.xterm')), shell!.id), { label: 'the keyboard is in the terminal again' })
    await app.press('Enter', 'Enter', 13)
    await app.waitFor(() => fs.existsSync(asked) && !!fs.readFileSync(asked, 'utf8').trim(), { label: 'the user’s own Enter runs it' })
    assert.equal(fs.readFileSync(asked, 'utf8').trim(), INSTALL)
    await app.eval((id) => (window as any).__fleetboard.killConsoles([id], { confirm: false }), shell!.id)

    // someone who types before the shell is ready keeps their own line
    await app.waitFor(() => note(app), { label: 'the empty board again' })
    await app.click('.empty-board button', 'Open a terminal')
    await app.waitFor(() => app.eval(() => !!document.activeElement?.closest('.xterm')), { label: 'the keyboard is in the second one' })
    const own = await app.eval(() => (window as any).__fleetboard.activeWs().nodes[0].id as string)
    await app.press('x', 'KeyX', 88)
    await app.waitStatus(own, 'idle')
    await new Promise((r) => setTimeout(r, 1500))
    const line = await app.invoke<string>('pty:tail', own, 2000)
    assert.ok(/x\s*$/.test(line) && !line.includes(INSTALL), line)
    await app.eval((id) => (window as any).__fleetboard.killConsoles([id], { confirm: false }), own)

    await app.waitFor(() => note(app), { label: 'the empty board once more' })
    await app.click('.empty-board button', 'Check again')
    await app.waitFor(async () => (await app.texts('.toast')).some((t) => t.startsWith('Claude Code is still not found.')), { label: 'what it found' })
    install(makeSandbox(), sb)
    await app.click('.empty-board button', 'Check again')
    await app.waitFor(async () => (await app.texts('.toast')).includes('Found Claude Code.'), { label: 'what it found now' })
    await app.waitFor(async () => (await offers(app)).join() === [...GOALS, 'Start Claude Code', 'What can this do?'].join(), { label: 'the goals in its place' })
    assert.deepEqual(app.rendererErrors, [])
  } finally {
    await app.close()
  }
})

test('a drafted goal that says "it" does not run in the terminal that is selected, and what names the terminal does', async () => {
  const sb = makeSandbox()
  const ran = path.join(sb.dir, 'ran.txt')
  if (process.platform === 'win32') fs.writeFileSync(path.join(sb.bin, 'build.cmd'), `@echo built> "${ran}"\r\n`)
  else fs.writeFileSync(path.join(sb.bin, 'build'), `#!/bin/sh\necho built > "${ran}"\n`, { mode: 0o755 })
  const app = await App.launch({ sandbox: sb })
  try {
    await app.openProject(makeRepo(sb, 'repo', { 'PLAN.md': '# Plan\n\n- [ ] Get it to build\n' }))
    const id = await app.eval(() => (window as any).__fleetboard.spawnConsoles({ agentId: 'shell' })[0] as string)
    await app.waitStatus(id, 'idle')
    const name = await app.eval((id) => {
      const { useApp, activeWs } = (window as any).__fleetboard
      useApp.getState().setSelection([id])
      return activeWs().nodes[0].data.name as string
    }, id)
    // to a team, the words go through what reads "it" as the selected console
    await app.click('.cb-to')
    await app.waitFor(async () => (await app.texts('.cb-to'))[0]?.trim() === 'Team', { label: 'the bar on Team' })
    await app.click('.try-idea')
    await app.waitFor(() => app.eval(() => (document.activeElement as HTMLInputElement).value === 'Get it to build'), { label: 'the goal in the bar' })
    await app.press('Enter', 'Enter', 13)
    await app.waitFor(() => app.eval((says) => (window as any).__fleetboard.voice.useVoice.getState().reply === says, `Nothing was sent. Left out ${name}, which would run it as a command. To send it there, name it.`), { label: 'who did not get it, and why' })
    if (process.env.E2E_SHOTS) await app.screenshot(path.join(process.env.E2E_SHOTS, 'first-run-left-out.png'))
    await new Promise((r) => setTimeout(r, 2000))
    assert.equal(fs.existsSync(ran), false, 'nothing ran in it')
    assert.ok(!/build\s*$/.test(await app.invoke<string>('pty:tail', id, 2000)), 'nor does it wait there for an Enter')

    await app.eval((text) => {
      const el = document.querySelector<HTMLInputElement>('.command-bar .command-input')!
      el.focus()
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, text)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }, `@${name} build`)
    await app.press('Enter', 'Enter', 13)
    await app.waitFor(() => fs.existsSync(ran), { label: 'it runs what names it' })

    await app.eval(() => (window as any).__fleetboard.useApp.getState().openPanel('settings'))
    const agents = await app.waitFor(async () => {
      const all = await app.texts('.settings-row select option')
      return all.includes('Claude Code') ? all : null
    }, { label: 'the default agents' })
    assert.ok(!agents.includes('Shell'), agents.join())
    assert.deepEqual(app.rendererErrors, [])
  } finally {
    await app.close()
  }
})

test('an agent that is installed and does not run is named, with what it said', async () => {
  const sb = makeSandbox()
  const win = process.platform === 'win32'
  const cli = win ? path.join(sb.bin, 'node_modules', 'fake-claude', 'cli.mjs') : path.join(sb.bin, 'claude')
  const good = fs.readFileSync(cli)
  fs.writeFileSync(cli, win ? `console.error("Error: Cannot find module 'yoga.wasm'"); process.exit(1)\n` : `#!/bin/sh\necho "Error: Cannot find module 'yoga.wasm'" >&2\nexit 1\n`)
  const app = await App.launch({ sandbox: sb })
  try {
    const row = await app.waitFor(async () => (await app.texts('.ar-row')).find((t) => t.startsWith('Claude Code') && !/Looking/.test(t)), { label: 'Claude Code row' })
    assert.match(row, /Installed, but it does not run: Error: Cannot find module 'yoga\.wasm'/)
    await app.openProject(makeRepo(sb, 'repo', FILES))
    const said = await app.waitFor(() => note(app), { label: 'what is wrong' })
    assert.equal(said, `Claude Code is installed, but it does not run: Error: Cannot find module 'yoga.wasm'. Installing it again often helps. “Open a terminal” types this for you: ${INSTALL} Press Enter there to run it. Check again`)
    assert.deepEqual(await offers(app), ['Copy', 'Check again', 'Open a terminal', 'What can this do?'], 'nothing that leads to what does not run')
    await look(app, 'broken-cli')
    await app.click('.empty-board button', 'What can this do?')
    await help(app)
    await app.eval(() => (window as any).__fleetboard.useApp.getState().closePanel())
    await app.click('.empty-board button', 'Check again')
    await app.waitFor(async () => (await app.texts('.toast')).includes('Found Claude Code, but it does not run.'), { label: 'what it found' })
    // a look that fails says so, and the button can be pressed again
    await app.eval(() => {
      const store = (window as any).__fleetboard.useApp
      const { refreshAgents } = store.getState()
      store.setState({ refreshAgents: async () => (store.setState({ refreshAgents }), Promise.reject(new Error('no answer'))) })
    })
    await app.click('.empty-board button', 'Check again')
    await app.waitFor(async () => (await app.texts('.toast')).includes('Could not check again (no answer).'), { label: 'why it could not look' })
    // the one the bar starts is put right and a second one is broken: that is for the home screen to say
    fs.writeFileSync(cli, good)
    fs.writeFileSync(path.join(sb.bin, win ? 'gemini.cmd' : 'gemini'), win ? '@echo Error: no node 1>&2\r\n@exit /b 1\r\n' : '#!/bin/sh\necho "Error: no node" >&2\nexit 1\n', { mode: 0o755 })
    await app.click('.empty-board button', 'Check again')
    await app.waitFor(async () => (await app.texts('.toast')).includes('Found Claude Code.'), { label: 'what it found now' })
    await app.waitFor(async () => (await offers(app)).join() === [...GOALS, 'Start Claude Code', 'What can this do?'].join(), { label: 'the goals and Start' })
    assert.equal(await note(app), undefined)
    await app.eval(() => (window as any).__fleetboard.useApp.getState().closeProject())
    await app.waitFor(async () => (await app.texts('.ar-row')).some((t) => /Gemini CLI[\s\S]*Installed, but it does not run: Error: no node/.test(t)), { label: 'the home screen names it' })
    assert.deepEqual(app.rendererErrors, [])
  } finally {
    await app.close()
  }
})

test('where another agent is installed than the one the bar starts, one click takes that one', async () => {
  const [sb, other] = [makeSandbox({ fake: false }), makeSandbox()]
  install(other, sb)
  for (const f of fs.readdirSync(sb.bin)) if (f.startsWith('claude')) fs.renameSync(path.join(sb.bin, f), path.join(sb.bin, f.replace('claude', 'codex')))
  const app = await App.launch({ sandbox: sb })
  try {
    await app.openProject(makeRepo(sb, 'repo', FILES))
    assert.equal(await app.waitFor(() => note(app), { label: 'what is missing' }), 'The bar starts Claude Code, which is not installed. Codex is installed. Use Codex')
    assert.deepEqual(await offers(app), ['Use Codex', 'Open a terminal', 'What can this do?'])
    assert.deepEqual(await app.texts('.empty-board .btn.primary'), [])
    await look(app, 'other-cli')
    await app.click('.empty-board button', 'Use Codex')
    await app.waitFor(async () => (await app.texts('.cb-to'))[0]?.trim() === 'New Codex', { label: 'the bar starts it' })
    assert.equal(await note(app), undefined)
    await app.waitFor(async () => (await offers(app)).join() === [...GOALS, 'Start Codex', 'What can this do?'].join(), { label: 'the goals and Start' })
    assert.deepEqual(app.rendererErrors, [])
  } finally {
    await app.close()
  }
})

test('What can this do? is answered by Oracle, on its card, and one click starts a conversation', async () => {
  const sb = makeSandbox()
  const app = await App.launch({ sandbox: sb, scenario: { print: [{ match: 'What can this do', reply: '{"reply":"It runs coding agents side by side on this folder.","options":[{"kind":"panel","label":"See the presets","detail":"Work you do often, as one click.","panel":"presets"}],"auto":0}' }] } })
  try {
    await app.openProject(makeRepo(sb))
    await app.click('.empty-board button', 'What can this do?')
    await app.waitFor(async () => (await app.texts('.helm-reply'))[0] === 'It runs coding agents side by side on this folder.', { label: 'the answer' })
    if (process.env.E2E_SHOTS) await app.screenshot(path.join(process.env.E2E_SHOTS, 'first-run-what-can-this-do.png'))
    assert.equal(await app.eval(() => (window as any).__fleetboard.useApp.getState().panel), null, 'nothing opens by itself')
    await app.click('.empty-board .btn.primary', 'Start Claude Code')
    const id = await app.waitFor(() => app.eval(() => (window as any).__fleetboard.activeWs().nodes[0]?.id as string), { label: 'its console' })
    await app.waitStatus(id, 'idle')
    assert.equal((await app.invoke<{ agentId: string }[]>('pty:list'))[0]!.agentId, 'claude')
    await app.waitFor(() => app.eval(() => !!document.activeElement?.closest('.xterm')), { label: 'the keyboard is in it' })
    assert.deepEqual(app.rendererErrors, [])
  } finally {
    await app.close()
  }
})
