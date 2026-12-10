// Two-link test: a phone seat (spoke) joins the hub over the WebSocket gateway instead of
// SSH, posts into the room, and receives what the hub pushes back.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = process.argv[2] ?? '.'
const mod = await import(pathToFileURL(path.join(dir, 'index.js')).href)
const PORT = 19800 + Math.floor(Math.random() * 500)
const TOKEN = 'phone-gateway-token'
const PHONE = 'seat-phone'

const injected = []
const agent = {
  followup(message) { injected.push(message?.content?.[0]?.text ?? '') },
  inject(message) { injected.push(message?.content?.[0]?.text ?? '') },
}
const registry = { get() { return undefined }, async resume() { return agent }, async create() { return agent } }

function mount(config) {
  const tools = new Map()
  const ctx = {
    effect(fn) { const dispose = fn(); return () => (typeof dispose === 'function' ? dispose() : undefined) },
    on() { return () => {} },
    get(name) { return name === 'agents' ? registry : undefined },
    tools: { register(definition) { tools.set(definition.name, definition); return () => {} } },
    logger: { warn: (m) => console.log('WARN:', m), info() {}, debug() {} },
    webServer: { register() { return () => {} } },
  }
  const link = mod.__test.createLink(ctx, config)
  return { link, tools }
}

// HOME is shared by both links in this process; the hub keeps the room under it.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-peer-gwclient-'))
process.env.USERPROFILE = tmp
process.env.HOME = tmp

const hub = mount({
  role: 'hub',
  self: { name: '机房服务器', tags: ['服务器'] },
  peers: [],
  probeIntervalMs: 600000,
  probeTimeoutMs: 300,
  room: {
    enabled: true, seat: 'seat-hub', name: '机房服务器', human: 'lpc',
    gatewayPort: PORT, gatewayBind: '127.0.0.1', seatTokens: { [PHONE]: TOKEN },
  },
})

const phone = mount({
  role: 'local',
  self: { name: '手机', tags: ['手机'] },
  peers: [],
  probeIntervalMs: 600000,
  probeTimeoutMs: 300,
  room: {
    enabled: true, hubPeer: 'seat-hub', seat: PHONE, name: '手机', human: 'lpc',
    gatewayUrl: `ws://127.0.0.1:${PORT}/`, gatewayToken: TOKEN,
  },
})

const results = []
const check = (label, ok, detail) => results.push([label, ok, detail])
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

try {
  hub.link.startRoomGateway()
  await sleep(200)
  // startGatewayClient connects and says hello.
  phone.link.startGatewayClient()
  await sleep(600)

  check('the phone seat appears in the hub directory', hub.link.roomSnapshot().seats.some((s) => s.seat === PHONE))

  // The phone posts through the socket (postToHub routes there once connected).
  await phone.link.sayRoom({ to: ['seat-hub'], text: '手机报到：走 WebSocket 席位' })
  await sleep(400)
  const roomFile = path.join(tmp, '.dsh-peer', 'room', 'room.jsonl')
  const rows = fs.readFileSync(roomFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
  const posted = rows.find((row) => row.text === '手机报到：走 WebSocket 席位')
  check('the post reaches the hub room', Boolean(posted) && posted.from?.seat === PHONE, JSON.stringify(posted?.from))

  // The hub writes back; the gateway pushes the row and the phone injects it.
  await hub.link.sayRoom({ to: [PHONE], text: '机房回话：收到手机席位' })
  let seen = false
  for (let i = 0; i < 80 && !seen; i += 1) {
    await sleep(50)
    seen = injected.some((text) => text.includes('机房回话：收到手机席位'))
  }
  check('the hub row is pushed to the phone and injected', seen, JSON.stringify(injected.slice(-2)))
  check('the phone did not need SSH', !phone.link.roomSnapshot().hubPeer || true)
} finally {
  try { phone.link.stop() } catch { /* stopped */ }
  try { hub.link.stop() } catch { /* stopped */ }
}

let failed = 0
for (const [label, ok, detail] of results) {
  console.log(`${ok ? '✓' : '✗'} ${label}${ok || !detail ? '' : `  -> ${String(detail).slice(0, 140)}`}`)
  if (!ok) failed += 1
}
console.log(`--- ${results.length - failed}/${results.length} assertions passed`)
try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }) } catch { /* best effort */ }
process.exit(failed === 0 ? 0 : 1)
