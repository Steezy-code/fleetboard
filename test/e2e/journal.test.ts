// The night log: what the app did while nobody was watching, and what it agreed to on their behalf.
// A toast lives a few seconds, so before this there was nothing to read in the morning.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { dayKey } from '../../src/shared/time'
import { App, git, makeRepo, makeSandbox } from './harness'

test('a console starting, and a prompt answered for you, are both in the night log', async () => {
  const sb = makeSandbox()
  const repo = makeRepo(sb)
  // `bash` makes the fake agent put a real permission dialog on screen, as console-status does
  const app = await App.launch({ sandbox: sb, scenario: { solo: [{ match: 'deploy', bash: 'rm -rf build', reply: 'deployed' }] } })
  try {
    await app.openProject(repo)
    const id = await app.eval(() => (window as any).__fleetboard.spawnConsoles({ agentId: 'claude' })[0] as string)
    await app.waitStatus(id, 'idle')
    await app.eval(({ id }) => (window as any).__fleetboard.sendToConsole(id, 'deploy again', true), { id })
    await app.waitStatus(id, 'needs-you')
    // the hook that sets the status comes before the dialog is drawn, and until then there is nothing to answer
    await app.waitFor(() => app.invoke('pty:prompt', id), { label: 'the dialog on screen' })

    // answered on the board, which is the thing the log exists to be able to tell you about
    assert.deepEqual(await app.invoke('pty:answer', id, { option: 'Yes' }), { ok: true })

    const dir = path.join(sb.fbHome, 'journal')
    const lines = await app.waitFor(
      () => {
        const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')) : []
        const text = files.map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('')
        const all = text.split('\n').filter(Boolean).map((l) => JSON.parse(l))
        return all.some((e) => e.kind === 'prompt.answer') ? all : null
      },
      { label: 'the answer reached the journal' }
    )
    const started = lines.find((e: any) => e.kind === 'console.start')
    assert.ok(started, 'the console starting is the frame the rest sits in')
    assert.match(started.text, /claude started in /)
    const answer = lines.find((e: any) => e.kind === 'prompt.answer')
    assert.match(answer.text, /you, on the board answered "Yes"/, 'who answered, not just what')
    assert.equal(answer.detail.consoleId, id)

    // a day that is too large to read, and one entry of the day before it
    const daysAgo = (n: number) => new Date(new Date().setDate(new Date().getDate() - n)).getTime()
    fs.writeFileSync(path.join(dir, `${dayKey(daysAgo(1))}.jsonl`), '')
    fs.truncateSync(path.join(dir, `${dayKey(daysAgo(1))}.jsonl`), 17 * 1024 * 1024)
    fs.writeFileSync(path.join(dir, `${dayKey(daysAgo(2))}.jsonl`), JSON.stringify({ at: daysAgo(2), kind: 'loop.fire', text: 'the day before that' }) + '\n')
    const missing = `The Night log of ${dayKey(daysAgo(1))} is too large to read in full, so part of that day is missing here.`

    // and it is readable in the app, which is where it will actually be read
    await app.eval(() => (window as any).__fleetboard.useApp.getState().openDrawer('journal'))
    await app.waitFor(async () => (await app.texts('.journal-row')).some((t) => /answered "Yes"/.test(t)), { label: 'the drawer shows it' })
    const all = await app.texts('.journal-row')
    assert.deepEqual([all.at(-2)!.endsWith(missing), all.at(-1)!.endsWith('the day before that')], [true, true], 'in its place, and what is older is still read')
    await app.click('.drawer .seg button', 'Decisions')
    // Narrowing the list is a re-render, so wait for the console rows to go rather than give React a
    // fixed 50 ms to have done it — which is a race, and the one timing assumption left in this file.
    const decisions = await app.waitFor(
      async () => {
        const rows = await app.texts('.journal-row')
        // an empty array is a result, not "not yet": a filter that drops everything should fail
        // the assertion below by name rather than time out here
        return rows.some((t) => /started in/.test(t)) ? null : rows
      },
      { label: 'Decisions drops the rest' }
    )
    assert.ok(
      decisions.some((t: string) => /answered "Yes"/.test(t)),
      'Decisions keeps what was decided for you'
    )
    assert.ok(decisions.some((t: string) => t.endsWith(missing)), 'and says that a decision may be missing')
    assert.deepEqual(app.rendererErrors, [])
  } finally {
    await app.close()
  }
})

test('coming back after a while: the Inbox opens on what happened meanwhile, in front of what was there', async () => {
  const sb = makeSandbox()
  const repo = makeRepo(sb)
  const app = await App.launch({ sandbox: sb, scenario: { solo: [{ match: 'deploy', bash: 'npm run build', reply: 'built' }] } })
  try {
    await app.openProject(repo)
    const id = await app.eval(() => (window as any).__fleetboard.spawnConsoles({ agentId: 'claude' })[0] as string)
    await app.waitStatus(id, 'idle')
    // left 47 minutes ago; since then a loop fired, and this console asked something
    const left = Date.now() - 47 * 60_000
    await app.eval((left) => (window as any).__fleetboard.useAway.setState({ since: left }), left)
    await app.invoke('journal:append', { kind: 'loop.fire', text: 'Loop “Progress check” sent its instruction' })
    await app.eval(({ id }) => (window as any).__fleetboard.sendToConsole(id, 'deploy', true), { id })
    await app.waitStatus(id, 'needs-you')
    await app.waitFor(async () => (await app.texts('.it-card[data-kind="approval"]')).length > 0, { label: 'the approval is in front first' })

    // back: the window takes focus again. document.hasFocus() can still say no at that moment (on CI
    // another test's window holds the X focus), and the focus event alone has to be enough
    await app.eval(() => {
      Object.defineProperty(document, 'hasFocus', { value: () => false, configurable: true })
      window.dispatchEvent(new Event('focus'))
    })
    const card = await app.waitFor(async () => (await app.texts('.it-card')).find((t) => t.startsWith('While you were away')), { label: 'the away card, in front' })
    assert.match(card, /47 min/)
    assert.match(card, /Loops sent 1 instruction/)
    assert.equal((await app.texts('.it-card .it-actions button'))[0]?.replace(/\s*\d$/, ''), 'Got it')

    await app.click('.it-card .it-actions button', 'Got it')
    await app.waitFor(async () => (await app.texts('.it-card[data-kind="approval"]')).length > 0, { label: 'the approval is back in front' })
    assert.deepEqual(app.rendererErrors, [])
  } finally {
    await app.close()
  }
})

test('the day as one document: what was merged and checked, on one tile that is brought up to date from wherever it is asked for', async () => {
  const sb = makeSandbox()
  // a script of the repo's own: `test -f` is not a command on Windows
  const repo = makeRepo(sb, 'repo', { 'check.js': 'process.exit(0)\n' })
  const app = await App.launch({ sandbox: sb, scenario: { lead: false } })
  try {
    const projectId = await app.openProject(repo)
    // the goal is the team's title, and it is written to do harm where it is shown
    const goal = 'Add a.txt ![](https://evil.invalid/p.png) <img src=x onerror=alert(1)> [here](https://evil.invalid)'
    const charter = { request: goal, understood: goal, assumptions: [], wontTouch: [], doneWhen: 'node check.js', confidence: 50, at: Date.now() }
    const lead = await app.invoke('fleet:startLead', { projectId, projectPath: repo, goal, charter })
    await app.waitFor(async () => (await app.invoke('fleet:state', projectId)).check?.runs[0], { label: 'the check has run' })
    const { url, headers } = await app.waitFor(() => app.fakeLog((e) => e.event === 'mcp-auth')[0] as { url: string; headers: Record<string, string> }, { label: 'the Lead is connected' })
    fs.writeFileSync(path.join(lead.cwd, 'a.txt'), 'a\n')
    git(sb, lead.cwd, 'add', 'a.txt')
    git(sb, lead.cwd, 'commit', '-qm', 'a')
    // the Lead's tool, called as it would call it
    await fetch(url, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'fleet_finish', arguments: { summary: 'Added a.txt' } } }) })
    // merged from its card, as the user would: for a while there is another in its place, to undo it with
    await app.waitFor(async () => (await app.texts('.it-card[data-kind="ready"] .it-actions button')).some((t) => t.startsWith('Merge')), { label: 'the Ready card' })
    await app.click('.it-card[data-kind="ready"] .it-actions button', 'Merge')
    await app.waitFor(async () => (await app.texts('.it-card')).some((t) => t.includes('merged the team')), { label: 'the card to undo it with' })

    // the merge closed the Lead, which is no error (on Windows its exit code is 1, like a crash)
    const exits = () => app.invoke('journal:read', { days: 1 }).then((l: any[]) => l.filter((e) => e.kind === 'console.exit'))
    await app.waitFor(async () => (await exits()).length || null, { label: 'the console of the Lead has ended' })
    assert.deepEqual((await exits()).map((e: any) => e.detail.closed), [true])

    // back after a while: the digest is one click on the card that says so
    await app.eval(() => {
      ;(window as any).__fleetboard.useAway.setState({ since: Date.now() - 3_600_000 })
      window.dispatchEvent(new Event('focus'))
    })
    const away = await app.waitFor(async () => (await app.texts('.it-card')).find((t) => t.startsWith('While you were away')), { label: 'the away card' })
    assert.match(away, /was merged into main/)
    assert.doesNotMatch(away, /ended with an error/)
    await app.waitFor(async () => (await app.texts('.it-card .it-actions button')).some((t) => t.startsWith('Write digest')), { label: 'the button on the away card' })
    const page = () => app.eval(() => [...document.querySelectorAll('.docnode .doc-md')].map((e) => e.textContent ?? '').join('\n'))
    await app.click('.it-card .it-actions button', 'Write digest')
    const first = await app.waitFor(async () => /Merged[\s\S]*/.exec(await page())?.[0], { label: 'the digest on the board' })
    assert.ok(first.includes(`${goal}: 1 file, +1 −0`), first)
    assert.match(first, /Checks\s+\d+ passed/)
    assert.match((await app.texts('.it-count')).join(), /2 in inbox/)
    assert.doesNotMatch(first, /Waiting on you/, 'neither the card for coming back nor the one of the merge waits for anything')
    assert.equal(await app.eval(() => document.querySelectorAll('.docnode .doc-md :is(a, img)').length), 0, 'the title is words, not a link or a picture')

    const undone = await app.invoke('fleet:revertMerge', projectId, git(sb, repo, 'rev-parse', 'HEAD').trim())
    assert.equal(undone.ok, true, JSON.stringify(undone))
    // the Night log has a button for it too, for a day on which you were never away
    await app.eval(() => (window as any).__fleetboard.useApp.getState().openDrawer('journal'))
    await app.waitFor(() => app.eval(() => !!document.querySelector('.drawer [title="Write today’s digest"]')), { label: 'the button in the drawer' })
    await app.click('.drawer [title="Write today’s digest"]')
    await app.waitFor(async () => /Checks/.test(await page()) && !/Merged/.test(await page()), { label: 'the undone merge is gone from it' })
    await app.waitFor(() => app.eval(() => !document.querySelector('.drawer')), { label: 'the drawer is out of the way' })

    // and Oracle takes the word for it, typed with the bar on Team. It says its answers aloud, and loads a voice
    // from the network for it, unless that is off
    assert.equal(await app.eval(() => (window as any).__fleetboard.useApp.getState().settings.speakReplies), false)
    const project = await app.eval(() => (window as any).__fleetboard.useApp.getState().project.path as string)
    await app.invoke('journal:append', { kind: 'notice.shown', text: 'x', project })
    await app.invoke('journal:append', { kind: 'fleet.merge', text: 'x', project, detail: { commit: 'c', title: 'x'.repeat(140) } })
    await app.click('.cb-to')
    await app.waitFor(async () => (await app.texts('.cb-to'))[0]?.trim() === 'Team', { label: 'the bar on Team' })
    await app.eval(() => {
      const el = document.querySelector('.command-bar .command-input') as HTMLInputElement
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, 'digest')
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await app.eval(() => document.querySelector('.command-bar .command-input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
    await app.waitFor(async () => /pointed something out once/.test(await page()), { label: 'what was typed brought it up to date' })
    // a title with nowhere to break stays on the page, on the tile and in the PDF made of it,
    // and a table in a list, as another document can have, keeps the words of its narrow column whole
    const over = await app.eval(async () => {
      const doc = document.querySelector('.docnode .doc-md')!
      const { useApp, exportHelpers } = (window as any).__fleetboard
      const node = useApp.getState().project.workspaces.flatMap((w: any) => w.nodes).find((n: any) => n.type === 'doc')
      const md = `${node.data.markdown}\n- a table\n\n  | retries | note |\n  |---|---|\n  | 3 | ${'some words '.repeat(60)} |\n`
      useApp.getState().updateNodeData(node.id, { markdown: md })
      while (!doc.querySelector('li th')) await new Promise((r) => setTimeout(r, 50))
      const linesOf = (root: ParentNode) => {
        const text = document.createRange()
        text.selectNodeContents(root.querySelector('li th')!)
        return text.getClientRects().length
      }
      const pdf = document.createElement('iframe')
      pdf.style.cssText = 'position:fixed;width:700px;height:900px'
      pdf.srcdoc = exportHelpers.markdownToHtmlDocument(md, 'Digest')
      const loaded = new Promise((r) => (pdf.onload = r))
      document.body.append(pdf)
      await loaded
      const page = pdf.contentDocument!.documentElement
      const by = { tile: doc.scrollWidth - doc.clientWidth, pdf: page.scrollWidth - page.clientWidth, titles: page.querySelectorAll('li').length - 1, retries: [linesOf(doc), linesOf(page)] }
      pdf.remove()
      return by
    })
    assert.deepEqual(over, { tile: 0, pdf: 0, titles: 1, retries: [1, 1] })
    const tiles = await app.eval(() => (window as any).__fleetboard.useApp.getState().project.workspaces.flatMap((w: any) => w.nodes).filter((n: any) => n.type === 'doc').length)
    assert.equal(tiles, 1, 'the same tile')
    assert.deepEqual(app.rendererErrors, [])
  } finally {
    await app.close()
  }
})
