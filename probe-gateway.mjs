// Join the hub the way a device does: hand it the one line from the QR, nothing else.
import { parseJoinPayload } from './enroll.js'
import { wsConnect } from './ws-mini.mjs'

const first = process.argv[2]
if (!first) { console.error('usage: node probe-gateway.mjs "dshpeer://join?..." | <url> <token> <seat>'); process.exit(2) }

const target = first.startsWith('dshpeer://') || first.includes('url=')
  ? parseJoinPayload(first)
  : { url: first, token: process.argv[3], seat: process.argv[4] }
if (!target.url || !target.token || !target.seat) { console.error('missing url, token or seat'); process.exit(2) }
const parsed = new URL(target.url)

const socket = await wsConnect({
  host: parsed.hostname,
  port: Number(parsed.port || (parsed.protocol === 'wss:' ? 443 : 80)),
  path: `${parsed.pathname || '/'}${parsed.search || ''}`,
  secure: parsed.protocol === 'wss:',
  timeoutMs: 15000,
})
console.log('connected to', target.url)

const frames = []
socket.on('message', (text) => {
  let message
  try { message = JSON.parse(text) } catch { return }
  frames.push(message)
  if (message.kind === 'hello-ack') console.log('hello-ack seat=', message.seat, 'seq=', message.seq)
  if (message.kind === 'posted') console.log('posted seq=', message.seq)
  if (message.kind === 'refused') console.log('refused:', message.reason)
  if (message.kind === 'pong') console.log('pong rtt=', Date.now() - Number(message.ts), 'ms')
})
socket.on('close', () => {})
socket.send(JSON.stringify({ kind: 'hello', seat: target.seat, name: '探针', human: 'lpc', token: target.token }))
await new Promise((resolve) => setTimeout(resolve, 1200))
socket.send(JSON.stringify({ kind: 'ping', ts: Date.now() }))
await new Promise((resolve) => setTimeout(resolve, 600))
socket.send(JSON.stringify({ kind: 'post', to: ['@all'], kind_of_message: 'chat', text: `探针加入：${target.seat}` }))
await new Promise((resolve) => setTimeout(resolve, 1500))
socket.close()
console.log('frames:', frames.map((frame) => frame.kind).join(', ') || '(none)')
process.exit(frames.some((frame) => frame.kind === 'hello-ack') ? 0 : 1)
