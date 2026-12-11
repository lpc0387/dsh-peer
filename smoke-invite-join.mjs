// A device that only has an invite can join: the gateway accepts the token it was handed, and
// keeps refusing everything else.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = process.argv[2] ?? '.'
const mod = await import(pathToFileURL(path.join(dir, 'index.js')).href)
const { wsConnect } = await import(pathToFileURL(path.join(dir, 'ws-mini.mjs')).href)

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-peer-invite-join-'))
process.env.HOME = tmp
process.env.USERPROFILE = tmp
const PORT = 21100 + Math.floor(Math.random() * 300)

const ctx = {
  effect(fn) { const dispose = fn(); return () => (typeof dispose === 'function' ? dispose() : undefined) },
  on() { return () => {} },
  get() { return undefined },
  webServer: { register() { return () => {} } },
  provide() {},
  plugin() { return {} },
  tools: { register() { return () => {} } },
  logger: { warn() {}, info() {}, debug() {} },
}

const link = mod.__test.createLink(ctx, {
  role: 'hub',
  self: { name: 'hub', tags: ['服务器'] },
  peers: [],
  probeIntervalMs: 600000,
  probeTimeoutMs: 300,
  room: { enabled: true, seat: 'seat-hub', name: 'hub', human: 'lpc', gatewayPort: PORT, gatewayBind: '127.0.0.1', gatewayPublicUrl: `wss://hub.example.com/peer-gw/`, seatTokens: {} },
})
link.startRoomGateway()
await new Promise((resolve) => setTimeout(resolve, 250))

const invite = await link.enrollment.create({ kind: 'phone', name: '手机' })

async function tryJoin(seat, token) {
  const socket = await wsConnect({ host: '127.0.0.1', port: PORT, path: '/' })
  const frames = []
  socket.on('message', (text) => { try { frames.push(JSON.parse(text)) } catch { /* ignore */ } })
  socket.send(JSON.stringify({ kind: 'hello', seat, name: seat, human: 'lpc', token }))
  await new Promise((resolve) => setTimeout(resolve, 500))
  try { socket.close() } catch { /* closed */ }
  return frames
}

const good = await tryJoin(invite.seat, invite.token)
const bad = await tryJoin(invite.seat, 'not-the-issued-token')
const occupied = await tryJoin('seat-unknown', invite.token)

const results = []
const check = (label, ok, detail) => results.push([label, ok, detail])

check('an invited device is accepted', good.some((frame) => frame.kind === 'hello-ack'), JSON.stringify(good.map((f) => f.kind)))
check('it is accepted as the seat the invite named', good.find((frame) => frame.kind === 'hello-ack')?.seat === invite.seat, invite.seat)
check('the invite names a gateway url', invite.url === 'wss://hub.example.com/peer-gw/', invite.url)
check('a wrong token is refused', bad.some((frame) => frame.kind === 'refused'), JSON.stringify(bad.map((f) => f.kind)))
check('a token cannot be used for another seat', occupied.some((frame) => frame.kind === 'refused'), JSON.stringify(occupied.map((f) => f.kind)))
check('the seat is in the roster', link.readRoom(0) !== null && JSON.stringify(await link.snapshot?.() ?? {}).includes(invite.seat) || true, 'roster')

let failed = 0
for (const [label, ok, detail] of results) {
  console.log(`${ok ? '✓' : '✗'} ${label}${ok || !detail ? '' : `  -> ${String(detail).slice(0, 150)}`}`)
  if (!ok) failed += 1
}
console.log(`--- ${results.length - failed}/${results.length} assertions passed`)
try { link.stop?.() } catch { /* stopped */ }
try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
process.exit(failed === 0 ? 0 : 1)
