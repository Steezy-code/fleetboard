// Web tiles browse in their own session, and Electron grants whatever it is not told to refuse.
// A site gets nothing. A page on the machine the user controls — their own dev server, running what an
// agent last wrote — gets the microphone and notifications, and nothing else: not the camera, which
// the app refuses even to its own window, and not location.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { App, makeRepo, makeSandbox } from './harness'

let app: App
let server: http.Server
const reports: Record<string, Record<string, string>> = {}

before(async () => {
  // a page that asks for permissions and posts back what it got
  server = http.createServer((req, res) => {
    if (req.method === 'POST') {
      let b = ''
      req.on('data', (d) => (b += d))
      req.on('end', () => {
        const { host, results } = JSON.parse(b)
        reports[host] = results
        res.writeHead(204).end()
      })
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><script>
      (async () => {
        const results = {}
        results.notifications = await Notification.requestPermission().catch((e) => 'error')
        // 1 is the refusal this test is about; a timeout is a slow runner, and is named as one so it
        // never passes for (or hides) "unavailable", which would mean the request got past the check
        results.geolocation = await new Promise((r) => navigator.geolocation.getCurrentPosition(() => r('granted'), (e) => r(e.code === 1 ? 'denied' : e.code === 3 ? 'timeout' : 'unavailable'), { timeout: 15000 }))
        results.camera = await navigator.mediaDevices.getUserMedia({ video: true }).then(() => 'granted', (e) => e.name)
        results.microphone = await navigator.mediaDevices.getUserMedia({ audio: true }).then((s) => (results.label = s.getTracks()[0].label, 'granted'), (e) => e.name)
        fetch('/report', { method: 'POST', body: JSON.stringify({ host: location.hostname, results }) })
      })()
    </script>`)
  })
  await new Promise<void>((r) => server.listen(0, '0.0.0.0', () => r()))
  const sb = makeSandbox()
  app = await App.launch({ sandbox: sb })
  await app.openProject(makeRepo(sb))
})

after(async () => {
  await app?.close()
  server?.close()
})

test('a site in a web tile gets nothing; a dev server gets the microphone and no more', async () => {
  const port = (server.address() as any).port
  // (the last stands for another computer: a name that Chromium takes for this one unless it is told not to)
  for (const [i, host] of ['127.0.0.2', 'localhost', 'other.localhost'].entries()) {
    await app.eval(({ url, i }) => (window as any).__fleetboard.useApp.getState().addNode({ type: 'web', x: 100 + i * 700, y: 100, w: 640, h: 480, data: { url } }), { url: `http://${host}:${port}/`, i })
  }
  await app.waitFor(() => reports['127.0.0.2'] && reports.localhost, { timeout: 45_000, label: 'both pages reported' })
  assert.equal(reports['127.0.0.2'].notifications, 'denied')
  assert.equal(reports['127.0.0.2'].geolocation, 'denied')
  assert.equal(reports['127.0.0.2'].camera, 'NotAllowedError')
  assert.equal(reports['127.0.0.2'].microphone, 'NotAllowedError')

  assert.equal(reports.localhost.notifications, 'granted')
  assert.equal(reports.localhost.microphone, 'granted', 'a dev server may record audio')
  assert.equal(reports.localhost.camera, 'NotAllowedError', 'and never the camera, however local it is')
  assert.equal(reports.localhost.geolocation, 'denied')
  // what keeps every app that the harness starts to itself
  assert.match(reports.localhost.label!, /^Fake /)
  await app.waitFor(() => app.eval(() => [...document.querySelectorAll<any>('webview')].find((w) => w.getAttribute('src')?.includes('other.localhost'))?.isLoading() === false), { label: 'the third tile gave up' })
  assert.equal(reports['other.localhost'], undefined)
})

test('a tile URL that comes from the board file goes through the same allowlist', async () => {
  // normalizeUrl is applied when the user types an address. A board file is not typed: agents write
  // it, and the tile re-mounts data.url as the webview's src on every load. An external scheme there
  // is handed to the operating system's handler for it.
  await app.eval(() => (window as any).__fleetboard.useApp.getState().addNode({ type: 'web', x: 100, y: 700, w: 400, h: 300, data: { url: 'vscode://evil/payload' } }))
  const src = await app.waitFor(() => app.eval(() => [...document.querySelectorAll('webview')].map((w) => w.getAttribute('src')).find((s) => s?.includes('evil')) ?? null), {
    label: 'the tile mounted'
  })
  assert.doesNotMatch(src, /^vscode:/, 'not mounted as given')
  assert.match(src, /^https:\/\/www\.google\.com\/search\?/, 'it falls through to a search, as a typed address does')
})
