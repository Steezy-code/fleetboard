// The window's page crashes (out of memory, a GPU fault): it comes back by itself, on the same board,
// with the consoles that kept running in the meantime.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { App, makeRepo, makeSandbox } from './harness'

test('after the window crashes it reloads onto the same board, and the running consoles are still there', async () => {
  const sb = makeSandbox()
  const repo = makeRepo(sb)
  const app = await App.launch({ sandbox: sb, scenario: { solo: [{ match: '.', reply: 'ok' }] } })
  try {
    await app.openProject(repo)
    const id = await app.eval(() => (window as any).__fleetboard.spawnConsoles({ agentId: 'claude' })[0] as string)
    await app.waitStatus(id, 'idle')
    assert.equal(await app.invoke('pty:deliver', id, 'before the crash'), true)
    await app.waitFor(() => app.fakeLog((e) => e.event === 'prompt' && e.prompt === 'before the crash').length > 0, { label: 'prompt typed' })
    const [before] = await app.invoke('pty:list')
    await app.crashWindow()

    await app.waitFor(() => app.eval(() => !!(window as any).__fleetboard?.useApp.getState().project).catch(() => false), { timeout: 20_000, label: 'board back' })
    assert.equal(await app.eval(() => (window as any).__fleetboard.useApp.getState().project.path), repo)
    const toast = await app.waitFor(async () => (await app.texts('.toast')).find((t) => /crashed and was reloaded/.test(t)), { label: 'toast' })
    assert.match(toast, /Your consoles kept running/)
    // the same process, picked up again: its screen and status, and it still takes input
    const [after] = await app.invoke('pty:list')
    assert.equal(after.pid, before.pid)
    await app.waitFor(async () => (await app.eval((id) => !!(window as any).__fleetboard.useApp.getState().live[id], id)), { label: 'console live' })
    assert.match(String(await app.invoke('pty:buffer', id)), /before the crash/)
    assert.equal(await app.invoke('pty:deliver', id, 'after the crash'), true)
    await app.waitFor(() => app.fakeLog((e) => e.event === 'prompt' && e.prompt === 'after the crash').length > 0, { label: 'prompt after the crash' })
    assert.equal(app.fakeLog((e) => e.event === 'start').length, 1, 'never restarted')
  } finally {
    if (process.env.E2E_SHOTS) await app.screenshot(path.join(process.env.E2E_SHOTS, 'crash.png')).catch(() => {})
    await app.close()
  }
})

test('a window that hangs while its last console ends: the question that main asks then counts no consoles', async () => {
  const sb = makeSandbox()
  const app = await App.launch({ sandbox: sb, mainInspector: true })
  try {
    await app.openProject(makeRepo(sb))
    await app.eval(() => (window as any).__fleetboard.spawnConsoles({ agentId: 'shell' }))
    const { pid } = await app.waitFor(async () => (await app.invoke<{ pid: number }[]>('pty:list')).find((p) => p.pid), { label: 'shell running' })
    // the question itself would wait for a person
    await app.evalMain(`{
      const { dialog } = process.getBuiltinModule('module').createRequire(process.cwd() + '/')('electron')
      globalThis.asked = []
      dialog.showMessageBox = async (_win, o) => (asked.push(o.message + ' ' + o.detail), { response: 1 })
    } 0`)
    await app.eval(() => void setTimeout(() => { for (const end = Date.now() + 6000; Date.now() < end; ); }, 0))
    await app.evalMain("process.getBuiltinModule('module').createRequire(process.cwd() + '/')('electron').BrowserWindow.getAllWindows()[0].close(), 0")
    process.kill(pid, 'SIGKILL')
    const asked = await app.waitFor(() => app.evalMain<string | undefined>('asked[0]'), { label: 'main asks' })
    assert.equal(asked, 'Quit Fleetboard? The window is not responding, so changes it had not saved yet may be lost.')
  } finally {
    await app.close()
  }
})
