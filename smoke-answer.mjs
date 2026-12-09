// A room-triggered turn must write its final assistant text back to the room.
// Drives the real session/event listener with synthetic events.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-peer-answer-'))
process.env.USERPROFILE = tmp
process.env.HOME = tmp

const dir = process.argv[2] ?? '.'
const mod = await import(pathToFileURL(path.join(dir, 'index.js')).href)

const listeners = []
const injected = []
const agent = {
  followup(message) { injected.push(message?.content?.[0]?.text ?? '') },
  inject(message) { injected.push(message?.content?.[0]?.text ?? '') },
}
const registry = { get() { return undefined }, async resume() { return agent }, async create() { return agent } }

const ctx = {
  effect(fn) { fn(); return () => {} },
  on(name, listener) { listeners.push({ name, listener }); return () => {} },
  get(name) { return name === 'agents' ? registry : undefined },
  logger: { warn: (message) => console.log('WARN:', message) },
}

const link = mod.__test.createLink(ctx, {
  role: 'hub',
  self: { name: '机房服务器', tags: ['服务器'] },
  peers: [],
  probeIntervalMs: 600000,
  probeTimeoutMs: 500,
  room: { enabled: true, seat: 'seat-hub', name: '机房服务器', human: 'lpc' },
})

// One human message addressed to this seat.
const roomFile = path.join(tmp, '.dsh-peer', 'room', 'room.jsonl')
fs.mkdirSync(path.dirname(roomFile), { recursive: true })
fs.writeFileSync(roomFile, `${JSON.stringify({
  seq: 1, id: 'msg-1', at: new Date().toISOString(),
  from: { kind: 'human', human: 'lpc', seat: 'seat-a' },
  to: ['seat-hub'], kind_of_message: 'chat', text: 'ping',
})}\n`, 'utf8')

await link.pullRoom()
link.attachRoomMirror(ctx)

const fire = (event) => {
  for (const entry of listeners) if (entry.name === 'session/event') entry.listener({ id: 'session-peer-channel' }, event)
}

fire({ type: 'assistant/message', data: { content: [{ type: 'text', text: 'pong' }] } })
fire({ type: 'turn/end', data: {} })
await new Promise((resolve) => setTimeout(resolve, 300))

const rows = fs.readFileSync(roomFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
const reply = rows.find((row) => row.kind_of_message === 'reply')

const checks = [
  ['the room message was injected', injected.length === 1],
  ['the injection carries the seq header', String(injected[0] ?? '').includes('房间 seq 1')],
  ['a reply row appeared without a tool call', Boolean(reply)],
  ['the reply quotes the answer', String(reply?.text ?? '').includes('pong')],
  ['the reply refs the request', Number(reply?.ref) === 1],
  ['the reply is addressed to the asker', JSON.stringify(reply?.to) === JSON.stringify(['seat-a'])],
]

let failed = 0
for (const [name, ok] of checks) {
  console.log(`${ok ? '✓' : '✗'} ${name}`)
  if (!ok) failed += 1
}
console.log(`--- ${checks.length - failed}/${checks.length} assertions passed`)
try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }) } catch { /* best effort */ }
process.exit(failed === 0 ? 0 : 1)
