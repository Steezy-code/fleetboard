// Every panel, drawer, studio and kind of tile opens without an error in the app window.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { App, makeRepo, makeSandbox } from './harness'

let app: App

before(async () => {
  const sb = makeSandbox()
  const repo = makeRepo(sb, 'repo', {
    'README.md': '# demo\n\nSee [notes](notes.md).\n',
    'notes.md': '# Notes\n\n- one\n- two\n\n```mermaid\ngraph TD; A-->B\n```\n',
    'src/app.ts': 'export const answer = 42\n',
    'docs/guide.html': '<h1>Guide</h1><p>Hello</p>'
  })
  app = await App.launch({ sandbox: sb, scenario: { solo: [{ match: '.', reply: 'ok' }] } })
  await app.openProject(repo)
})

after(async () => {
  if (process.env.E2E_SHOTS) await app?.screenshot(path.join(process.env.E2E_SHOTS, 'smoke.png')).catch(() => {})
  await app?.close()
})

const settle = (ms = 700) => new Promise((r) => setTimeout(r, ms))
async function noNewErrors(what: string, from: number) {
  await settle()
  const errors = app.rendererErrors.slice(from)
  assert.deepEqual(errors, [], `${what}: errors in the app window`)
  assert.ok(await app.eval(() => !!document.querySelector('#root')?.children.length), `${what}: the app is still on screen`)
}

test('every kind of tile renders', async () => {
  const types = await app.eval(() => Object.keys((window as any).__fleetboard.NODE_DEFS ?? {}))
  assert.ok(types.length >= 10, `node types: ${types}`)
  for (const type of types) {
    if (type === 'console') continue // consoles are covered by their own tests
    const n = app.rendererErrors.length
    await app.eval((type) => (window as any).__fleetboard.useApp.getState().addNode({ type, x: 100, y: 100 }), type)
    await noNewErrors(`a ${type} tile`, n)
  }
})

test('every panel and studio opens and closes', async () => {
  const panels = await app.eval(() => Object.keys((window as any).__fleetboard.PANELS ?? {}))
  assert.ok(panels.length >= 10, `panels: ${panels}`)
  for (const name of panels) {
    const n = app.rendererErrors.length
    await app.eval((name) => (window as any).__fleetboard.useApp.getState().openPanel(name), name)
    await noNewErrors(`the ${name} panel`, n)
    await app.eval(() => (window as any).__fleetboard.useApp.getState().closePanel())
  }
})

test('every drawer opens and closes', async () => {
  const drawers = await app.eval(() => Object.keys((window as any).__fleetboard.DRAWERS ?? {}))
  assert.ok(drawers.length >= 4, `drawers: ${drawers}`)
  for (const name of drawers) {
    const n = app.rendererErrors.length
    await app.eval((name) => (window as any).__fleetboard.useApp.getState().openDrawer(name), name)
    await noNewErrors(`the ${name} drawer`, n)
    await app.eval(() => (window as any).__fleetboard.useApp.getState().closeDrawer())
  }
})

test('a tile that cannot render its data stays inside its frame: the rest of the app works, and it can be removed', async () => {
  const good = await app.eval(() => (window as any).__fleetboard.useApp.getState().addNode({ type: 'checklist', x: 0, y: 0, data: { items: [{ id: 'i1', text: 'still here', done: false }] } }))
  // a value of the wrong kind, as an older version or a hand edit can leave in a saved board
  const bad = await app.eval(() => (window as any).__fleetboard.useApp.getState().addNode({ type: 'web', x: 400, y: 0, data: { url: 42 } }))
  const message = await app.waitFor(async () => (await app.texts(`[data-node-id="${bad}"] .boundary`)).join(''), { label: 'error in the tile' })
  assert.match(message, /This web tile could not be shown/)
  const other = await app.eval((id) => {
    const el = document.querySelector(`[data-node-id="${id}"]`)
    return { there: !!el, failed: !!el?.querySelector('.boundary'), text: [...(el?.querySelectorAll('input, textarea') ?? [])].map((i: any) => i.value).join(' ') + (el?.textContent ?? '') }
  }, good)
  assert.deepEqual([other.there, other.failed], [true, false], 'other tiles are untouched')
  assert.match(other.text, /still here/)
  assert.equal(await app.eval(() => document.querySelectorAll('.boundary').length), 1, 'only that tile failed')
  await app.click(`[data-node-id="${bad}"] .boundary button`, 'Remove tile')
  await app.waitFor(async () => !(await app.eval((id) => !!document.querySelector(`[data-node-id="${id}"]`), bad)), { label: 'tile removed' })
})

test('the app knows which Fleetboard it is, and asks GitHub once whether there is a newer one', async () => {
  const out = await app.invoke<{ current: string; latest: unknown; newer: unknown; error?: string }>('update:check')
  const pkg = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../../package.json'), 'utf8'))
  assert.equal(out.current, pkg.version, "Fleetboard's own version, not Electron's")
  assert.equal(out.newer, null, 'no release is newer than the build under test')
  // whatever gh does in the sandbox — missing, signed out, no releases — the answer is usable, not a throw
  assert.ok(out.error === undefined || typeof out.error === 'string')
  await app.eval(() => (window as any).__fleetboard.useApp.getState().openPanel('settings'))
  // the check can take a few seconds (gh, over the network), and the row says so while it does
  const shown = await app.waitFor(
    async () => {
      const t = (await app.texts('[data-section="data"] .settings-row')).join(' | ')
      return t.includes('Checking for a newer release') ? '' : t
    },
    { label: 'the version row, settled' }
  )
  assert.ok(shown.includes(`Fleetboard ${out.current}`), shown)
  await app.eval(() => (window as any).__fleetboard.useApp.getState().closePanel())
})

/** A board of its own, its consoles shells that say over and over what size they have, and count. Also what the window told main. */
async function sizes() {
  const sb = makeSandbox()
  const repo = makeRepo(sb)
  const a = await App.launch({ sandbox: sb, mainInspector: true })
  await a.openProject(repo)
  await a.evalMain(`{
    const { ipcMain } = process.getBuiltinModule('module').createRequire(process.cwd() + '/')('electron')
    globalThis.told = []
    ipcMain.on('pty:resize', (_e, id, cols, rows) => told.push({ id, cols, rows }))
    globalThis.typed = []
    ipcMain.on('pty:write', (_e, id, data) => typed.push({ id, data }))
  } 0`)
  const loop = process.platform === 'win32' ? 'while (1) { "ROWS" + [Console]::WindowHeight + ";" + ++$n + " COLS" + [Console]::WindowWidth; Start-Sleep -Milliseconds 100 }' : 'while :; do echo "ROWS$(stty size | cut -d" " -f1);$((++n)) COLS$(stty size | cut -d" " -f2)"; sleep 0.1; done'
  const said = async (id: string) => [...(await a.invoke<string>('pty:tail', id, 20_000)).matchAll(/ROWS(\d+);/g)].map((m) => Number(m[1]))
  const saying = async (id: string) => {
    await a.waitFor(async () => (await said(id)).length > 5, { timeout: 40_000, label: 'the shell says its size' })
    return id
  }
  return {
    a,
    said,
    /** the size its process has, by its own word, and the one its terminal is drawn with */
    both: async (id: string) => {
      const [, rows, cols] = [...(await a.invoke<string>('pty:tail', id, 2000)).matchAll(/ROWS(\d+);\d+ COLS(\d+)/g)].at(-1)!.map(Number)
      const drawn = await a.eval((id) => {
        const at = (s: string) => document.querySelector<HTMLElement>(`[data-node-id="${id}"] ${s}`)!
        return { rows: at('.xterm-rows').childElementCount, width: at('.xterm-screen').offsetWidth, height: at('.xterm-screen').offsetHeight }
      }, id)
      return { process: { cols, rows }, drawn }
    },
    /** a console that main starts by itself at 100x30, as src/main/fleet.ts does, and its tile: there from the start, or once it runs */
    started: async (at: { x: number; y: number; w: number; h: number }, tile: 'at once' | 'later') => {
      const id = `team-${at.x}-${at.y}`
      const start = { id, agentId: 'shell', cwd: repo, cols: 100, rows: 30 }
      if (tile === 'later') {
        await a.invoke('pty:spawn', start)
        await a.waitFor(() => a.invoke('pty:buffer', id), { label: 'it runs' })
      }
      await a.eval(({ start, at, loop, tile }) => {
        if (tile === 'at once') void (window as any).fb.invoke('pty:spawn', start)
        const { agentId, cwd } = start
        ;(window as any).__fleetboard.useApp.getState().addNode({ id: start.id, type: 'console', ...at, data: { agentId, cwd, name: start.id, launch: 'fresh', createdAt: Date.now(), pendingPrompt: loop } })
      }, { start, at, loop, tile })
      return saying(id)
    },
    told: (id: string) => a.evalMain<{ cols: number; rows: number }[]>(`told.filter((t) => t.id === '${id}').map(({ cols, rows }) => ({ cols, rows }))`),
    /** the count main has last, and the last one that can be seen in the window */
    count: async (id: string) => {
      const last = (s: string) => Number([...s.matchAll(/ROWS\d+;(\d+)/g)].at(-1)?.[1] ?? 0)
      const rows = await a.eval((id) => [...document.querySelectorAll(`[data-node-id="${id}"] .xterm-rows > div`)].map((e) => (e.checkVisibility() ? e.textContent : '')).join('\n'), id)
      return { main: last(await a.invoke<string>('pty:tail', id, 2000)), seen: last(rows) }
    },
    /** whether a key pressed now reaches this console */
    hears: async (id: string) => {
      const heard = `typed.filter((t) => t.id === '${id}' && t.data === '\\r').length`
      const was = await a.evalMain<number>(heard)
      await a.press('Enter', 'Enter', 13)
      await settle(300)
      return (await a.evalMain<number>(heard)) === was + 1
    },
    spawn: async () => {
      const id = await a.eval((loop) => (window as any).__fleetboard.spawnConsoles({ agentId: 'shell', initialPrompt: loop })[0] as string, loop)
      return saying(id)
    },
    /** the tile in view at this zoom, laid out for it, and time for a size to reach the shell */
    zoom: async (id: string, zoom: number) => {
      await a.eval(({ id, zoom }) => {
        const { useApp, activeWs } = (window as any).__fleetboard
        const n = activeWs().nodes.find((n: any) => n.id === id)
        useApp.getState().setCamera({ x: 200 - n.x * zoom, y: 150 - n.y * zoom, zoom })
      }, { id, zoom })
      await a.waitFor(() => a.eval(({ id, small }) => (document.querySelector(`[data-node-id="${id}"] .node-body`)!.clientHeight === 0) === small, { id, small: zoom < 0.5 }), { label: `laid out for zoom ${zoom}` })
      await settle(1500)
    }
  }
}

test('a console keeps its size and the keyboard while its tile is too small to read', async () => {
  const { a, said, told, count, hears, spawn, zoom } = await sizes()
  try {
    const id = await spawn()
    await zoom(id, 1)
    const rows = (await said(id)).at(-1)!
    const before = await told(id)
    await a.eval((id) => document.querySelector<HTMLElement>(`[data-node-id="${id}"] textarea`)!.focus(), id)
    await zoom(id, 0.4)
    assert.ok(await hears(id), 'the keyboard stays in the console')
    await a.eval(() => (window as any).__fleetboard.useApp.getState().openPanel('settings'))
    await a.waitFor(() => a.eval(() => !!document.querySelector('[role=dialog]')?.contains(document.activeElement)), { label: 'the dialog has the keyboard' })
    await a.eval(() => (window as any).__fleetboard.useApp.getState().closePanel())
    await settle()
    assert.ok(await hears(id), 'and is back in it after a dialog')
    const far = await count(id)
    assert.equal(far.seen, 0, 'text nobody can read is not laid out')
    const hit = await a.eval((id) => {
      const tile = document.querySelector(`[data-node-id="${id}"]`)!
      const r = tile.getBoundingClientRect()
      const at = [0.1, 0.3, 0.5, 0.7, 0.9].flatMap((x) => [0.1, 0.3, 0.5, 0.7, 0.9, 1.2, 1.6].map((y) => document.elementFromPoint(r.left + r.width * x, r.top + r.height * y)))
      return { tile: at.filter((e) => tile.contains(e)).length, terminal: at.filter((e) => e?.closest('.node-body')).length }
    }, id)
    assert.deepEqual(hit, { tile: 25, terminal: 0 }, 'what is pressed is the tile, never its terminal')
    await zoom(id, 1)
    const near = await count(id)
    assert.ok(near.seen > far.main, `the terminal shows what came while it was not laid out, and since: ${JSON.stringify({ far, near })}`)
    assert.deepEqual(await told(id), before, 'the window told main of no other size')
    assert.deepEqual([...new Set(await said(id))], [rows], 'the shell has had one size')
  } finally {
    await a.close()
  }
})

test('a console made, or given another font size, while too small to read gets its size when it can be read', async () => {
  const { a, said, told, spawn, zoom } = await sizes()
  try {
    await a.eval(() => (window as any).__fleetboard.useApp.getState().setCamera({ x: 0, y: 0, zoom: 0.4 }))
    const id = await spawn()
    await zoom(id, 0.4)
    assert.deepEqual([...new Set(await said(id))], [24], "a terminal's usual size, not one row")
    await zoom(id, 1)
    const small = (await told(id)).at(-1)
    assert.ok(small && small.rows > 5 && small.cols > 40, JSON.stringify(small))
    assert.equal((await said(id)).at(-1), small.rows)

    // another, which is out of view when the font changes and still is when the board is zoomed in again
    const far = await spawn()
    await a.eval((far) => (window as any).__fleetboard.useApp.getState().updateNode(far, { x: 10_000 }), far)
    await zoom(far, 1)
    await zoom(id, 0.4)
    const before = await told(id)
    await a.eval(() => (window as any).__fleetboard.useApp.getState().setSettings({ fontSize: 18 }))
    await settle(1000)
    assert.deepEqual(await told(id), before, 'nothing yet')
    await zoom(id, 1)
    const large = (await told(id)).at(-1)!
    assert.ok(large.rows < small.rows && large.cols < small.cols, `${JSON.stringify(large)} after ${JSON.stringify(small)}`)
    assert.equal((await said(id)).at(-1), large.rows)
    await zoom(far, 1)
    assert.deepEqual([(await told(far)).at(-1), (await said(far)).at(-1)], [large, large.rows], 'the one out of view, once it is in view')
  } finally {
    await a.close()
  }
})

test('a console that main started gets the size of its tile, as soon as that can be read', async () => {
  const { a, both, spawn, started, zoom } = await sizes()
  try {
    const own = await both(await spawn())
    const at = await a.eval(() => {
      const { x, y, w, h } = (window as any).__fleetboard.activeWs().nodes[0]
      return { x, y, w, h }
    })
    const { cols, rows } = own.process
    assert.ok(cols !== 100 && rows !== 30 && rows === own.drawn.rows, JSON.stringify(own))
    // over the first one, so in view: nothing but the console itself brings the size about
    for (const tile of ['at once', 'later'] as const) {
      const id = await started({ ...at, y: at.y + (tile === 'later' ? 40 : 20) }, tile)
      await settle(1500)
      assert.deepEqual(await both(id), own, `its tile made ${tile}`)
    }
    const far = await started({ ...at, x: at.x + 10_000 }, 'later')
    await zoom(far, 1)
    assert.deepEqual(await both(far), own, 'made out of view')

    // a tile that has room for exactly what a terminal starts with: its own size never changes, main has another
    const cell = { w: own.drawn.width / cols, h: own.drawn.height / rows }
    await a.eval(() => (window as any).__fleetboard.useApp.getState().setCamera({ x: 0, y: 0, zoom: 0.4 }))
    const small = await started({ x: at.x, y: at.y + 2000, w: at.w + (80 - cols) * cell.w, h: at.h + (24 - rows) * cell.h }, 'later')
    await zoom(small, 0.4)
    assert.deepEqual((await both(small)).process, { cols: 100, rows: 30 }, 'too small to read: as main started it')
    await zoom(small, 1)
    const { process, drawn } = await both(small)
    assert.deepEqual([process, drawn.rows, Math.round(drawn.width / cell.w)], [{ cols: 80, rows: 24 }, 24, 80], 'made too small to read')
  } finally {
    await a.close()
  }
})
