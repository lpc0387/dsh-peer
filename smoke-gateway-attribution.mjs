// A seat that speaks over the gateway keeps its own identity, and one request gets one answer.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = process.argv[2] ?? '.'
const mod = await import(pathToFileURL(path.join(dir, 'index.js')).href)
const { wsConnect } = await import(pathToFileURL(path.join(dir, 'ws-mini.mjs')).href)

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-peer-attrib-'))
process.env.HOME = tmp
process.env.USERPROFILE = tmp

const PORT = 20500 + Math.floor(Math.random() * 400)
const TOKEN = 'seat-token-phone'
const SEAT = 'seat-phone'

const tools = new Map()
const ctx = {
  effect(fn) { const dispose = fn(); return () => (typeof dispose === 'function' ? dispose() : undefined) },
  on() { return () => {} },
  get() { return undefined },
  webServer: { register() { return () => {} } },
  provide() {},
  plugin() { return {} },
  tools: { register(definition) { tools.set(definition.name, definition); return () => {} } },
  logger: { warn() {}, info() {}, debug() {} },
}

const link = mod.__test.createLink(ctx, {
  role: 'hub',
  self: { name: 'hub', tags: ['服务器'] },
  peers: [],
  probeIntervalMs: 600000,
  probeTimeoutMs: 300,
  room: { enabled: true, seat: 'seat-hub', name: 'hub', human: 'lpc', gatewayPort: PORT, gatewayBind: '127.0.0.1', seatTokens: { [SEAT]: TOKEN } },
})
link.startRoomGateway()
await new Promise((resolve) => setTimeout(resolve, 250))

const socket = await wsConnect({ host: '127.0.0.1', port: PORT, path: '/' })
const acked = []
socket.on('message', (text) => { try { acked.push(JSON.parse(text)) } catch { /* ignore */ } })
socket.send(JSON.stringify({ kind: 'hello', seat: SEAT, name: '手机', human: 'lpc', token: TOKEN }))
await new Promise((resolve) => setTimeout(resolve, 400))

// A request first, so the reply has a real seq to answer.
socket.send(JSON.stringify({ kind: 'post', to: ['@all'], kind_of_message: 'chat', text: '@all broadcast test' }))
await new Promise((resolve) => setTimeout(resolve, 500))
const requestSeq = acked.filter((frame) => frame.kind === 'posted').map((frame) => frame.seq).filter(Boolean).pop()
if (!requestSeq) { console.error('no request seq'); process.exit(2) }
// One device answer to that request, sent twice: exactly the race the panel showed.
socket.send(JSON.stringify({ kind: 'post', from: { kind: 'device', seat: SEAT }, to: ['@all'], kind_of_message: 'reply', ref: requestSeq, text: 'seat=seat-phone hand=ok' }))
await new Promise((resolve) => setTimeout(resolve, 400))
socket.send(JSON.stringify({ kind: 'post', from: { kind: 'device', seat: SEAT }, to: ['@all'], kind_of_message: 'reply', ref: requestSeq, text: 'seat=seat-phone hand=ok' }))
await new Promise((resolve) => setTimeout(resolve, 500))

const rows = await link.readRoom(0)
const mine = rows.filter((row) => row.from?.seat === SEAT)
const answers = mine.filter((row) => row.kind_of_message === 'reply')
const results = []
const check = (label, ok, detail) => results.push([label, ok, detail])

check('the seat is credited, not the person', answers.every((row) => row.from?.kind === 'device'), JSON.stringify(answers.map((r) => r.from)))
check('no answer is attributed to the human', !answers.some((row) => row.from?.kind === 'human'), JSON.stringify(answers.map((r) => r.from)))
check('one request gets one answer', mine.filter((row) => row.kind_of_message === 'reply').length === 1, JSON.stringify(mine.map((r) => r.seq)))
check('the answer answers the request', mine.find((row) => row.kind_of_message === 'reply')?.ref === requestSeq, String(mine.find((row) => row.kind_of_message === 'reply')?.ref))

let failed = 0
for (const [label, ok, detail] of results) {
  console.log(`${ok ? '✓' : '✗'} ${label}${ok || !detail ? '' : `  -> ${String(detail).slice(0, 160)}`}`)
  if (!ok) failed += 1
}
console.log(`--- ${results.length - failed}/${results.length} assertions passed`)
try { socket.close() } catch { /* closed */ }
try { link.stop?.() } catch { /* stopped */ }
try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
process.exit(failed === 0 ? 0 : 1)
