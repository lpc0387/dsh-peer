// Focused check: does the gateway mark a seat offline when its socket closes?
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createParser, encodeMasked } from './ws-mini.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-gw-dbg-'))
process.env.USERPROFILE = tmp
process.env.HOME = tmp
const mod = await import(pathToFileURL(path.join('.', 'index.js')).href)
const PORT = 19555
const link = mod.__test.createLink({
  effect(fn) { const d = fn(); return () => (typeof d === 'function' ? d() : undefined) },
  on() { return () => {} }, get() { return undefined },
  logger: { warn: console.log, info() {}, debug() {} },
}, {
  role: 'hub', self: { name: 'hub' }, peers: [], probeIntervalMs: 600000, probeTimeoutMs: 300,
  room: { enabled: true, seat: 'seat-hub', name: 'hub', human: 'lpc', gatewayPort: PORT, gatewayBind: '127.0.0.1', seatTokens: { 'seat-phone': 'tok' } },
})
link.startRoomGateway()
await new Promise((r) => setTimeout(r, 300))

const socket = net.connect(PORT, '127.0.0.1', () => {
  socket.write(['GET / HTTP/1.1','Host: x','Upgrade: websocket','Connection: Upgrade',
    `Sec-WebSocket-Key: ${Buffer.from('0123456789abcdef').toString('base64')}`,'Sec-WebSocket-Version: 13','\r\n'].join('\r\n'))
})
let header = '', ok = false
const parse = createParser({ expectMasked: false })
socket.on('data', (c) => {
  if (!ok) {
    header += c.toString('latin1')
    if (!header.includes('\r\n\r\n')) return
    ok = true
    socket.write(encodeMasked(JSON.stringify({ kind: 'hello', seat: 'seat-phone', name: '手机', token: 'tok' })))
    return
  }
  void parse(c)
})
await new Promise((r) => setTimeout(r, 500))
console.log('after hello seats:', JSON.stringify(link.roomSnapshot().seats.map((s) => [s.seat, s.online])))
socket.destroy()
await new Promise((r) => setTimeout(r, 600))
console.log('after close seats:', JSON.stringify(link.roomSnapshot().seats.map((s) => [s.seat, s.online])))
console.log('seats.json:', fs.readFileSync(path.join(tmp, '.dsh-peer', 'room', 'seats.json'), 'utf8').slice(0, 300))
link.stop()
fs.rmSync(tmp, { recursive: true, force: true })
