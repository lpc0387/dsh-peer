// Room gateway test: a phone joins the room over one outbound WebSocket instead of SSH.
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createParser, encodeMasked } from './ws-mini.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-peer-gateway-'))
process.env.USERPROFILE = tmp
process.env.HOME = tmp

const dir = process.argv[2] ?? '.'
const mod = await import(pathToFileURL(path.join(dir, 'index.js')).href)
const PORT = 19000 + Math.floor(Math.random() * 900)
const TOKEN = 'phone-seat-token'
const PHONE = 'seat-phone'

const link = mod.__test.createLink({
  effect(fn) { const dispose = fn(); return () => (typeof dispose === 'function' ? dispose() : undefined) },
  on() { return () => {} },
  get() { return undefined },
  logger: { warn: (m) => console.log('WARN:', m), info() {}, debug() {} },
}, {
  role: 'hub',
  self: { name: '机房服务器', tags: ['服务器'] },
  peers: [],
  probeIntervalMs: 600000,
  probeTimeoutMs: 500,
  room: {
    enabled: true, seat: 'seat-hub', name: '机房服务器', human: 'lpc',
    gatewayPort: PORT, gatewayBind: '127.0.0.1', seatTokens: { [PHONE]: TOKEN },
  },
})

const results = []
const check = (label, ok, detail) => results.push([label, ok, detail])

// The gateway is started by link.start() in production; the test starts it directly so it
// does not also start probing and room polling.
link.startRoomGateway()
await new Promise((resolve) => setTimeout(resolve, 300))

/** A tiny WebSocket client: one upgrade, then JSON frames in both directions. */
function connect() {
  return new Promise((resolve) => {
    const socket = net.connect(PORT, '127.0.0.1', () => {
      socket.write([
        'GET / HTTP/1.1', 'Host: 127.0.0.1', 'Upgrade: websocket', 'Connection: Upgrade',
        `Sec-WebSocket-Key: ${Buffer.from('0123456789abcdef').toString('base64')}`,
        'Sec-WebSocket-Version: 13', '\r\n',
      ].join('\r\n'))
    })
    let header = ''
    let handshook = false
    const parse = createParser({ expectMasked: false })
    const inbox = []
    let closed = false
    const onMessage = (text) => { try { inbox.push(JSON.parse(text)) } catch { /* ignore */ } }
    socket.on('data', (chunk) => {
      if (!handshook) {
        header += chunk.toString('latin1')
        const end = header.indexOf('\r\n\r\n')
        if (end === -1) return
        handshook = header.startsWith('HTTP/1.1 101')
        const rest = Buffer.from(header.slice(end + 4), 'latin1')
        if (rest.length) for (const text of parse(rest).messages) onMessage(text)
        resolve({
          send: (obj) => socket.write(encodeMasked(JSON.stringify(obj))),
          inbox,
          get closed() { return closed },
          wait: async (kind, ms = 2500) => {
            const started = Date.now()
            for (;;) {
              const hit = inbox.find((m) => m.kind === kind)
              if (hit) return hit
              if (Date.now() - started > ms) return null
              await new Promise((r) => setTimeout(r, 25))
            }
          },
          close: () => socket.destroy(),
        })
        return
      }
      for (const text of parse(chunk).messages) onMessage(text)
    })
    socket.on('close', () => { closed = true })
  })
}

try {
  // 1. A bad token is refused, and the socket is closed.
  const bad = await connect()
  bad.send({ kind: 'hello', seat: PHONE, name: '手机', token: 'wrong' })
  const refusal = await bad.wait('refused')
  check('a wrong token is refused', refusal?.reason === 'bad-token', JSON.stringify(refusal))
  await new Promise((r) => setTimeout(r, 120))
  check('the bad socket is closed', bad.closed)
  bad.close()

  // 2. The right token is welcomed with the seat directory.
  const phone = await connect()
  phone.send({ kind: 'hello', seat: PHONE, name: '手机', human: 'lpc', token: TOKEN })
  const ack = await phone.wait('hello-ack')
  check('hello is acknowledged', Boolean(ack) && ack.seat === PHONE, JSON.stringify(ack))
  check('the ack carries the seat directory', Array.isArray(ack?.seats) && ack.seats.some((s) => s.seat === 'seat-hub'))

  // 3. The phone posts; the hub writes the row and answers with its seq.
  phone.send({ kind: 'post', to: ['seat-hub'], kind_of_message: 'chat', text: '手机报到：能收到房间吗' })
  const posted = await phone.wait('posted')
  check('a post is written and the seq returned', Number(posted?.seq) > 0, JSON.stringify(posted))

  const roomFile = path.join(tmp, '.dsh-peer', 'room', 'room.jsonl')
  const rows = fs.readFileSync(roomFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
  const postRow = rows.find((row) => row.text === '手机报到：能收到房间吗')
  check('the row is in the room file with the phone seat', Boolean(postRow) && postRow.from?.seat === PHONE)
  check('the hub sees the phone as a seat', link.roomSnapshot().seats.some((s) => s.seat === PHONE))

  // 4. A row the hub writes is pushed to the phone without polling.
  await link.sayRoom({ to: [PHONE], text: 'hub 回话：收到' })
  let pushed = null
  for (let i = 0; i < 60 && !pushed; i += 1) {
    pushed = phone.inbox.find((m) => m.kind === 'row' && m.row?.text === 'hub 回话：收到') ?? null
    if (!pushed) await new Promise((r) => setTimeout(r, 25))
  }
  check('the hub pushes new rows to the phone', Boolean(pushed), JSON.stringify(phone.inbox.map((m) => m.kind)))
  check('the phone does not receive its own row back',
    !phone.inbox.some((m) => m.kind === 'row' && m.row?.text === '手机报到：能收到房间吗'))

  // 5. Reconnect and pull everything since 0.
  phone.close()
  let offline = false
  for (let i = 0; i < 80 && !offline; i += 1) {
    await new Promise((r) => setTimeout(r, 25))
    offline = link.roomSnapshot().seats.some((s) => s.seat === PHONE && s.online === false)
  }
  check('the offline seat is marked after disconnect', offline)
  const phone2 = await connect()
  phone2.send({ kind: 'hello', seat: PHONE, name: '手机', token: TOKEN })
  await phone2.wait('hello-ack')
  phone2.send({ kind: 'pull', since: 0 })
  const pulled = await phone2.wait('rows')
  check('pull returns the room history', (pulled?.rows ?? []).length >= 2, `rows=${(pulled?.rows ?? []).length}`)
  phone2.close()

  // 6. A frame before hello is refused.
  const raw = await connect()
  raw.send({ kind: 'post', to: ['seat-hub'], text: 'too early' })
  const early = await raw.wait('refused')
  check('a post before hello is refused', early?.reason === 'hello-required', JSON.stringify(early))
  raw.close()
} finally {
  try { link.stop() } catch { /* already stopped */ }
}

let failed = 0
for (const [label, ok, detail] of results) {
  console.log(`${ok ? '✓' : '✗'} ${label}${ok || !detail ? '' : `  -> ${String(detail).slice(0, 140)}`}`)
  if (!ok) failed += 1
}
console.log(`--- ${results.length - failed}/${results.length} assertions passed`)
try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }) } catch { /* best effort */ }
process.exit(failed === 0 ? 0 : 1)
