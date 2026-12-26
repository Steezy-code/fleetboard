// The board saves itself; when a save fails the user hears about it instead of losing work silently.
import { ipc } from '../support/renderer-env'
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'

mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
const { savedBeforeLeaving, useApp } = await import('@/state/store')

const project = { schema: 1, id: 'p', name: 'p', path: '/tmp/p', activeWorkspaceId: 'w', lastOpened: 0, extras: {}, workspaces: [{ id: 'w', name: 'W', nodes: [], groups: [], wires: [], ink: [], camera: { x: 0, y: 0, zoom: 1 }, extras: {} }] }
const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

test('changes are saved shortly after; a failing save is reported once in a while, not on every change', async () => {
  const saved: unknown[] = []
  ipc.handle('store:saveProject', (p: unknown) => saved.push(p))
  useApp.setState({ project: project as any, toasts: [] } as any)
  useApp.getState().addNode({ type: 'note', x: 0, y: 0 })
  mock.timers.tick(400)
  await flush()
  assert.equal(saved.length, 1)

  ipc.handle('store:saveProject', () => {
    throw new Error('ENOSPC: no space left on device')
  })
  useApp.getState().addNode({ type: 'note', x: 10, y: 0 })
  mock.timers.tick(400)
  await flush()
  const toasts = () => ((useApp.getState() as any).toasts ?? []).map((t: any) => t.text)
  assert.ok(toasts().some((t: string) => /Could not save the board: .*no space left/.test(t)), JSON.stringify(toasts()))
  const n = toasts().length
  useApp.getState().addNode({ type: 'note', x: 20, y: 0 })
  mock.timers.tick(400)
  await flush()
  assert.equal(toasts().length, n, 'not again right away')
})

test('a change to a workspace that is not the active one is saved too', async () => {
  // There was no action for this, so four places wrote useApp.setState directly: live state changed
  // and nothing was scheduled. Two of them then wrote a `fleetTouched` timestamp into every saved
  // board purely to trigger the save; the other two saved nothing, so a team's lead→worker wire and
  // a console's resume/fresh choice survived only if some unrelated edit followed.
  const saved: any[] = []
  ipc.handle('store:saveProject', (p: unknown) => saved.push(p))
  const two = {
    ...project,
    activeWorkspaceId: 'w',
    workspaces: [project.workspaces[0]!, { ...project.workspaces[0]!, id: 'bg', name: 'Background' }]
  }
  useApp.setState({ project: two as any, toasts: [] } as any)

  useApp.getState().mutateWsById('bg', (w) => ({ ...w, wires: [{ id: 'wire1', from: 'a', to: 'b' }] }))
  mock.timers.tick(400)
  await flush()
  assert.equal(saved.length, 1, 'scheduled a save')
  assert.deepEqual(saved[0].workspaces.find((w: any) => w.id === 'bg').wires, [{ id: 'wire1', from: 'a', to: 'b' }])
  assert.deepEqual(saved[0].workspaces.find((w: any) => w.id === 'w').wires, [], 'and left the active one alone')
  assert.equal('fleetTouched' in saved[0].extras, false, 'no marker written into the board to make that happen')

  // and the one that touches every workspace at once
  useApp.getState().mutateEveryWs((w) => ({ ...w, wires: [] }))
  mock.timers.tick(400)
  await flush()
  assert.equal(saved.length, 2)
  assert.deepEqual(
    saved[1].workspaces.map((w: any) => w.wires),
    [[], []]
  )
})

const texts = () => useApp.getState().toasts.map((t) => t.text)
const locked = () => {
  throw new Error("This board's file could not be read (EBUSY). It was left untouched.")
}

test('a refused save goes through by itself once the file is free, with the board kept meanwhile', async () => {
  let free = false
  const saved: any[] = []
  ipc.handle('store:saveProject', (p: unknown) => (free ? saved.push(p) : locked()))
  mock.timers.tick(60_000)
  await flush()
  useApp.setState({ project: project as any, toasts: [] } as any)
  const id = useApp.getState().addNode({ type: 'note', x: 0, y: 0 })
  mock.timers.tick(400)
  await flush()
  assert.ok(texts().some((t) => /^Could not save the board: .*could not be read \(EBUSY\)/.test(t)), JSON.stringify(texts()))
  mock.timers.tick(5000)
  await flush()
  assert.equal(texts().filter((t) => /Could not save/.test(t)).length <= 1, true, 'trying again says nothing new')
  free = true
  mock.timers.tick(10_000) // the second wait is twice the first
  await flush()
  assert.equal(saved.length, 1, 'saved with no further edit')
  assert.equal(saved[0].workspaces[0].nodes[0].id, id)
  assert.ok(texts().includes('The board is saved.'))
  mock.timers.tick(60_000)
  await flush()
  assert.equal(saved.length, 1, 'and then it stops')
})

test('a board that was left is never written again by a save that was still being retried', async () => {
  const seen: string[] = []
  ipc.handle('store:saveProject', (p: any) => { seen.push(p.id); locked() })
  useApp.setState({ project: project as any } as any)
  useApp.getState().addNode({ type: 'note', x: 0, y: 0 })
  mock.timers.tick(400)
  await flush()
  useApp.setState({ project: null })
  const n = seen.length
  mock.timers.tick(60_000)
  await flush()
  assert.equal(seen.length, n)
})

for (const [verb, leave] of [
  ['Close', () => useApp.getState().closeProject()],
  ['Leave', () => useApp.getState().openProject('/tmp/q')]
] as const)
  test(`${verb}: a board that cannot be saved is not let go of without asking, and a no keeps it`, async () => {
    let opened = 0
    ipc.handle('store:saveProject', locked)
    ipc.handle('store:projects', () => [])
    ipc.handle('store:projectId', () => { opened++; return 'q' })
    ipc.handle('store:loadProject', () => null)
    useApp.setState({ project: project as any, confirms: [] } as any)
    const leaving = leave()
    await flush()
    assert.equal(useApp.getState().confirms.length, 0, 'tried once more first')
    mock.timers.tick(1000)
    await flush()
    const c = useApp.getState().confirms[0]!
    assert.equal(c.title, 'The board could not be saved')
    assert.match(String(c.body), new RegExp(`could not be read \\(EBUSY\\)\\. It was left untouched\\. ${verb} anyway\\? Changes since the last save are lost\\.`))
    c.resolve(false)
    await leaving
    assert.equal(useApp.getState().project, project as any, 'still open')
    assert.equal(opened, 0, 'main was not told of another folder')

    // it still saves by itself afterwards
    const saved: any[] = []
    ipc.handle('store:saveProject', (p: unknown) => saved.push(p))
    mock.timers.tick(5000)
    await flush()
    assert.equal(saved.length, 1)
    const again = leave()
    for (let i = 0; i < 5; i++) await flush()
    await again
    assert.notEqual(useApp.getState().project?.id, 'p', 'and lets go once it is saved')
    assert.equal(useApp.getState().confirms.length, 0)
    useApp.setState({ project: null })
  })

const settle = async () => {
  for (let i = 0; i < 20; i++) await flush()
}
const app = () => useApp.getState()
const edit = () => app().addNode({ type: 'note', x: 0, y: 0 })
/** A clean start: nothing pending, the last warning long ago, `project` open. */
const reset = async () => {
  ipc.handle('store:saveProject', () => {})
  ipc.handle('store:projects', () => [])
  ipc.handle('store:projectId', () => 'q')
  ipc.handle('store:loadProject', () => null)
  useApp.setState({ project: project as any, confirms: [] } as any)
  edit()
  mock.timers.tick(60_000)
  await settle()
  mock.timers.tick(60_000)
  useApp.setState({ project: project as any, toasts: [], confirms: [] } as any)
}
const leaveBy = {
  Close: () => app().closeProject(),
  Leave: () => app().openProject('/tmp/q'),
  Quit: () => savedBeforeLeaving('Quit')
}
const nodes = (p: any) => p.workspaces[0].nodes.length

for (const verb of ['Close', 'Leave', 'Quit'] as const) {
  test(`${verb}: a change made while main is writing is saved before the board is let go of`, async () => {
    await reset()
    const saved: any[] = []
    let first = true
    ipc.handle('store:saveProject', async (p: any) => {
      if (p.id !== 'p') return
      if (first) {
        first = false
        edit()
      }
      await Promise.resolve()
      saved.push(p)
    })
    const going = leaveBy[verb]()
    await settle()
    await going
    // no timer has run: once this returns, the window may be gone
    assert.equal(nodes(saved.at(-1)), 1)
    assert.equal(app().confirms.length, 0)
  })

  test(`${verb}: a board that never stops changing is asked about, not saved for ever`, async () => {
    await reset()
    let saves = 0
    ipc.handle('store:saveProject', (p: any) => {
      if (p.id === 'p') saves++, edit()
    })
    const going = leaveBy[verb]()
    await settle()
    mock.timers.tick(1000)
    await settle()
    assert.ok(saves <= 12, `${saves} saves`)
    // every save worked: it must not say that one did not
    const { title, body, confirm } = app().confirms[0]!
    assert.deepEqual([title, body, confirm], ['The board is still changing', `${verb} anyway? The newest change may not be saved.`, `${verb} anyway`])
    app().confirms[0]!.resolve(false)
    await going
    assert.equal(app().project?.id, 'p')
  })

  test(`${verb} anyway: saved after all if the file has come free, without asking or waiting`, async () => {
    await reset()
    edit()
    ipc.handle('store:saveProject', locked)
    const going = leaveBy[verb]()
    await settle()
    mock.timers.tick(1000)
    await settle()
    const saved: any[] = []
    ipc.handle('store:saveProject', (p: any) => void (p.id === 'p' && saved.push(p)))
    app().confirms[0]!.resolve(true)
    await settle()
    await going
    assert.equal(nodes(saved[0]), 1)
    assert.equal(app().confirms.length, 0)
  })

  test(`${verb} anyway: a last save that fails or hangs does not hold it up`, async () => {
    for (const last of [locked, () => new Promise(() => {})]) {
      await reset()
      ipc.handle('store:saveProject', locked)
      let gone = false
      const going = Promise.resolve(leaveBy[verb]()).then(() => void (gone = true))
      await settle()
      mock.timers.tick(1000)
      await settle()
      ipc.handle('store:saveProject', last)
      app().confirms[0]!.resolve(true)
      await settle()
      mock.timers.tick(1000)
      await settle()
      assert.equal(gone, true)
      assert.equal(app().confirms.length, 0)
      await going
    }
  })
}

test('a refusal that lasts is tried less and less often; an edit is still saved after 350 ms', async () => {
  await reset()
  let tries = 0
  ipc.handle('store:saveProject', () => { tries++; locked() })
  edit()
  for (let s = 0; s < 3600; s++) {
    mock.timers.tick(1000)
    await flush()
  }
  assert.ok(tries >= 55 && tries <= 70, `${tries} in an hour`)
  tries = 0
  edit()
  mock.timers.tick(350)
  await settle()
  assert.equal(tries, 1, 'the edit')
  mock.timers.tick(5000)
  await settle()
  assert.equal(tries, 2, 'and the wait starts over')

  // a success starts it over too
  ipc.handle('store:saveProject', () => {})
  mock.timers.tick(60_000)
  await settle()
  tries = 0
  ipc.handle('store:saveProject', () => { tries++; locked() })
  edit()
  mock.timers.tick(350)
  await settle()
  mock.timers.tick(5000)
  await settle()
  assert.equal(tries, 2)
})

test('failing again right after "The board is saved." is said again', async () => {
  await reset()
  const round = async (handler: () => unknown, ms: number) => {
    ipc.handle('store:saveProject', handler)
    mock.timers.tick(ms)
    await settle()
  }
  edit()
  await round(locked, 350)
  await round(() => {}, 5000)
  assert.equal(texts().at(-1), 'The board is saved.')
  edit()
  await round(locked, 350)
  assert.match(texts().at(-1)!, /^Could not save the board/)
})

test('a board opened after leaving one that failed has its own first warning', async () => {
  await reset()
  ipc.handle('store:saveProject', locked)
  edit()
  mock.timers.tick(350)
  await settle()
  ipc.handle('store:saveProject', () => {})
  await app().openProject('/tmp/q')
  useApp.setState({ toasts: [] })
  ipc.handle('store:saveProject', locked)
  mock.timers.tick(350)
  await settle()
  assert.match(texts().at(-1) ?? '', /^Could not save the board/)
})

for (const step of ['store:projectId', 'store:loadProject']) test(`left anyway, but the other board is refused (${step}): the first one is saved again by itself`, async () => {
  await reset()
  edit()
  ipc.handle('store:saveProject', locked)
  ipc.handle(step, () => { throw new Error('saved by a newer version') })
  const leaving = app().openProject('/tmp/q').catch((e: Error) => assert.equal(e.message, 'saved by a newer version'))
  await settle()
  mock.timers.tick(1000)
  await settle()
  app().confirms[0]!.resolve(true)
  await settle()
  await leaving
  assert.equal(app().project?.id, 'p')
  const saved: any[] = []
  ipc.handle('store:saveProject', (p: any) => void saved.push(p))
  mock.timers.tick(5400)
  await settle()
  assert.equal(nodes(saved[0]), 1)
})

test('pressed twice: one question, and the second press never reaches another board', async () => {
  await reset()
  ipc.handle('store:saveProject', locked)
  const presses = [app().closeProject(), app().closeProject(), app().openProject('/tmp/q')]
  await settle()
  mock.timers.tick(1000)
  await settle()
  assert.equal(app().confirms.length, 1)
  // quitting is not held up by the question that is open
  const quitting = savedBeforeLeaving('Quit')
  await settle()
  mock.timers.tick(1000)
  await settle()
  assert.equal(app().confirms.length, 2)
  app().confirms[1]!.resolve(true)
  await settle()
  assert.equal(await quitting, true)
  app().confirms[0]!.resolve(false)
  await Promise.all(presses)
  assert.equal(app().project?.id, 'p')
})

test('a quit that waits behind that question goes with its yes: the board it would ask about is gone', async () => {
  for (const verb of ['Close', 'Leave'] as const) {
    await reset()
    ipc.handle('store:saveProject', locked)
    const going = leaveBy[verb]()
    await settle()
    mock.timers.tick(1000)
    await settle()
    const quitting = savedBeforeLeaving('Quit')
    await settle()
    mock.timers.tick(1000)
    await settle()
    assert.deepEqual(app().confirms.map((c) => c.confirm), [`${verb} anyway`, 'Quit anyway'])
    app().confirms[0]!.resolve(true)
    await settle()
    assert.deepEqual(app().confirms, [])
    assert.equal(await quitting, true)
    await going
  }
})

test('opening the folder that is open reads nothing, and so loses nothing', async () => {
  await reset()
  ipc.calls.length = 0
  // what is on disk is behind, and an engine goes on changing the board while it is read
  ipc.handle('store:projectId', () => 'p')
  ipc.handle('store:loadProject', () => (edit(), project))
  edit()
  await app().openProject('/tmp/p')
  await settle()
  assert.equal(nodes(app().project), 1)
  assert.deepEqual(ipc.calls, [])
})

test('nor does opening it under its name in other letters, which is the same folder on Windows', async () => {
  await reset()
  ipc.handle('store:projectId', () => (edit(), 'p'))
  ipc.handle('store:loadProject', () => project)
  edit()
  await app().openProject('/TMP/P')
  assert.equal(nodes(app().project), 2, 'also what was changed meanwhile')
  assert.equal(ipc.callsTo('store:loadProject').length, 0)
  // left "anyway" when it could not be saved, it is still the open one, and is tried again
  ipc.handle('store:saveProject', locked)
  const opening = app().openProject('/TMP/P')
  await settle()
  mock.timers.tick(1000)
  await settle()
  app().confirms[0]!.resolve(true)
  await opening
  ipc.calls.length = 0
  mock.timers.tick(350)
  await settle()
  assert.equal(ipc.callsTo('store:saveProject').length, 1)
})

test('a folder opened while the project is still being closed is not dropped without a word', async () => {
  for (const [verb, folder] of [['Close', '/tmp/r'], ['Leave', '/tmp/r'], ['Close', '/tmp/p']] as const) {
    await reset()
    let saved = () => {}
    ipc.handle('store:saveProject', () => new Promise<void>((r) => (saved = r)))
    const going = leaveBy[verb]()
    await settle()
    await app().closeProject()
    assert.deepEqual(texts(), [], 'closing it twice is one wish')
    await app().openProject(folder)
    assert.deepEqual(texts(), ['The project is still being closed. Try again in a moment.'])
    saved()
    ipc.handle('store:saveProject', () => {})
    await going
    assert.equal(app().project?.path, verb === 'Close' ? undefined : '/tmp/q')
  }
})

test('leaving works again after a no, and after an error on the way', async () => {
  await reset()
  const confirm = app().confirm
  ipc.handle('store:saveProject', locked)
  useApp.setState({ confirm: () => Promise.reject(new Error('no dialog')) } as any)
  const broken = app().closeProject().catch((e: Error) => e.message)
  await settle()
  mock.timers.tick(1000)
  assert.equal(await broken, 'no dialog')
  useApp.setState({ confirm })
  const no = app().closeProject()
  await settle()
  mock.timers.tick(1000)
  await settle()
  app().confirms[0]!.resolve(false)
  await no
  ipc.handle('store:saveProject', () => {})
  await app().closeProject()
  assert.equal(app().project, null)
})

test('a change to the board being left that cannot be saved is reported under that board\'s name', async () => {
  await reset()
  ipc.handle('store:loadProject', () => { edit(); ipc.handle('store:saveProject', locked); return null })
  await app().openProject('/tmp/q')
  await settle()
  assert.equal(app().project?.id, 'q')
  assert.match(texts().at(-1) ?? '', /^Could not save p: This board's file could not be read/)
})

test('a playbook for another project does not start in this one when the user stays', async () => {
  const { runPlaybook } = await import('@/playbooks/run')
  await reset()
  ipc.handle('store:loadProject', () => { throw new Error('saved by a newer version') })
  ipc.calls.length = 0
  assert.equal(await runPlaybook('get-green', {}, { projectPath: '/tmp/q' }), null)
  assert.equal(app().project?.id, 'p')
  assert.deepEqual(ipc.calls.map((c) => c.channel).filter((c) => /^(cli|fleet):|setGlobal/.test(c)), [])
})

test('a playbook for the open project starts in it, also when its folder is written in other letters', async () => {
  const { runPlaybook } = await import('@/playbooks/run')
  await reset()
  useApp.setState({ project: { ...project, path: 'C:\\Work\\Repo' } as any })
  ipc.handle('cli:run', () => { throw new Error('that far is enough') })
  ipc.calls.length = 0
  const running = runPlaybook('get-green', {}, { projectPath: 'c:/work/repo' })
  await settle()
  assert.equal(ipc.callsTo('store:projectId').length, 0, 'it is open')
  assert.equal(ipc.callsTo('cli:run').length, 1)
  ;(await import('@/fleet/charter')).useCharter.getState().dismiss()
  assert.equal(await running, null)
})

test('a last save that hung and then ends does not touch the save of the board opened since', async () => {
  await reset()
  ipc.handle('store:saveProject', locked)
  const leaving = app().openProject('/tmp/q')
  await settle()
  mock.timers.tick(1000)
  await settle()
  let end = () => {}
  ipc.handle('store:saveProject', () => new Promise<void>((r) => (end = r)))
  app().confirms[0]!.resolve(true)
  await settle()
  mock.timers.tick(1000)
  await settle()
  await leaving
  assert.equal(app().project?.id, 'q')
  let tries = 0
  ipc.handle('store:saveProject', () => { tries++; locked() })
  end()
  await settle()
  assert.equal(tries, 0)
  mock.timers.tick(350)
  await settle()
  assert.equal(tries, 1, 'its own save still comes')
})
