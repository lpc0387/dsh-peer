// The hands tools: a fake hand endpoint answers, so the tool contract is proven without a phone.
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'

const dir = process.argv[2] ?? '.'
const mod = await import(pathToFileURL(path.join(dir, 'index.js')).href)

const calls = []
const server = http.createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  calls.push({ method: req.method, url: req.url, body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null })
  res.writeHead(200, { 'content-type': 'application/json' })
  if (req.url.startsWith('/debug/screen')) {
    res.end(JSON.stringify({ ok: true, app: 'com.android.settings', app_name: 'Settings', width: 1080, height: 2400, bytes: 12345, nodes: 7, screenshot: '/tmp/shot-1.png' }))
    return
  }
  res.end(JSON.stringify({ ok: true, note: 'tap (10, 20)', screenshot: '/tmp/shot-2.png' }))
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-peer-hands-'))
process.env.HOME = tmp
process.env.USERPROFILE = tmp

const tools = new Map()
const ctx = {
  effect(fn) { const dispose = fn(); return () => (typeof dispose === 'function' ? dispose() : undefined) },
  on() { return () => {} },
  get(name) { return name === 'webServer' ? { register() { return () => {} } } : undefined },
  webServer: { register() { return () => {} } },
  provide() {},
  plugin() { return {} },
  tools: { register(definition) { tools.set(definition.name, definition); return () => {} } },
  logger: { warn() {}, info() {}, debug() {} },
}
mod.apply(ctx, {
  role: 'local',
  self: { name: '手机', tags: ['手机'] },
  peers: [],
  probeIntervalMs: 600000,
  probeTimeoutMs: 300,
  handsUrl: `http://127.0.0.1:${port}`,
  room: { enabled: true, seat: 'seat-phone', name: '手机', human: 'lpc' },
})

const results = []
const check = (label, ok, detail) => results.push([label, ok, detail])

check('phone_screen is registered', tools.has('phone_screen'), [...tools.keys()].join(','))
check('phone_act is registered', tools.has('phone_act'), [...tools.keys()].join(','))

const screen = await tools.get('phone_screen').execute({}, {})
check('phone_screen reports the app and the shot', screen.includes('Settings') && screen.includes('shot-1'), screen)

const act = await tools.get('phone_act').execute({ action: 'tap', x: 10, y: 20 }, {})
check('phone_act drives the hand and reports it', act.includes('tap (10, 20)') && act.includes('shot-2'), act)
check('the tap reached the endpoint with coordinates', calls.some((call) => call.method === 'POST' && call.body?.x === 10), JSON.stringify(calls.map((c) => c.body)))

let failed = 0
for (const [label, ok, detail] of results) {
  console.log(`${ok ? '✓' : '✗'} ${label}${ok || !detail ? '' : `  -> ${String(detail).slice(0, 160)}`}`)
  if (!ok) failed += 1
}
console.log(`--- ${results.length - failed}/${results.length} assertions passed`)
server.close()
try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
process.exit(failed === 0 ? 0 : 1)
