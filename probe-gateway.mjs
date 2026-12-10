// Probe the hub's gateway from this machine: wss through nginx, hello, one post.
import { wsConnect } from './ws-mini.mjs'

const url = process.argv[2]
const token = process.argv[3]
const seat = process.argv[4] ?? 'seat-phone'
if (!url || !token) { console.error('usage: node probe-gateway.mjs wss://host/peer-gw/ token seat'); process.exit(2) }
const parsed = new URL(url)

const socket = await wsConnect({
  host: parsed.hostname,
  port: Number(parsed.port || 443),
  path: parsed.pathname,
  secure: parsed.protocol === 'wss:',
  timeoutMs: 15000,
})
console.log('connected to', url)

const inbox = []
socket.on('message', (text) => {
  let message
  try { message = JSON.parse(text) } catch { return }
  inbox.push(message)
  if (message.kind === 'hello-ack') console.log('hello-ack seat=', message.seat, 'seq=', message.seq)
  if (message.kind === 'posted') console.log('posted seq=', message.seq)
  if (message.kind === 'row') console.log('row seq=', message.row?.seq, 'from=', message.row?.from?.seat)
  if (message.kind === 'refused') console.log('refused:', message.reason)
})
socket.on('close', () => console.log('closed'))

socket.send(JSON.stringify({ kind: 'hello', seat, name: 'probe', human: 'lpc', token }))
await new Promise((r) => setTimeout(r, 1500))
socket.send(JSON.stringify({ kind: 'post', to: ['seat-hub'], kind_of_message: 'chat', text: `探针：${seat} 走 443 进来了` }))
await new Promise((r) => setTimeout(r, 2500))

const kinds = inbox.map((m) => m.kind).join(',')
console.log('frames received:', kinds || '(none)')
socket.close()
process.exit(inbox.some((m) => m.kind === 'hello-ack') ? 0 : 1)
