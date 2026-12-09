// Offline rule: a backlog must not be replayed message by message. After a gap the
// link injects one digest with wake=false (Agent.inject) and advances the cursor.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-peer-offline-'))
process.env.USERPROFILE = tmp
process.env.HOME = tmp

const dir = process.argv[2] ?? '.'
const mod = await import(pathToFileURL(path.join(dir, 'index.js')).href)
const { createLink } = mod.__test

const calls = []
const agent = {
  followup(message) { calls.push({ kind: 'followup', text: message?.content?.[0]?.text ?? '' }) },
  inject(message) { calls.push({ kind: 'inject', text: message?.content?.[0]?.text ?? '' }) },
}
const registry = {
  get() { return undefined },
  async resume() { return agent },
  async create() { return agent },
}

const ctx = {
  effect(fn) { return fn() },
  get(name) { return name === 'agents' ? registry : undefined },
  logger: { warn() {} },
  on() { return () => {} },
}

// A hub link owns the room file, so the pull reads locally without ssh.
const link = createLink(ctx, {
  role: 'hub',
  self: { name: '机房服务器', tags: ['服务器'] },
  peers: [],
  probeIntervalMs: 600000,
  probeTimeoutMs: 500,
  room: { enabled: true, seat: 'seat-hub', name: '机房服务器', human: 'lpc' },
})

// Ten human messages addressed to this seat arrive while it was away.
const roomDir = path.join(tmp, '.dsh-peer', 'room')
fs.mkdirSync(roomDir, { recursive: true })
const rows = []
for (let index = 1; index <= 10; index += 1) {
  rows.push(JSON.stringify({
    seq: index,
    id: `msg-${index}`,
    at: new Date(Date.now() - (11 - index) * 60_000).toISOString(),
    from: { kind: 'human', human: 'lpc', seat: 'seat-a' },
    to: ['seat-hub'],
    kind_of_message: 'chat',
    text: `离线消息 ${index}`,
  }))
}
fs.writeFileSync(path.join(roomDir, 'room.jsonl'), `${rows.join('\n')}\n`, 'utf8')

const delivered = await link.pullRoom()
const cursor = JSON.parse(fs.readFileSync(path.join(tmp, '.dsh-peer', 'room-cursor.json'), 'utf8'))
const injects = calls.filter((call) => call.kind === 'inject')
const followups = calls.filter((call) => call.kind === 'followup')

const checks = []
const check = (name, ok) => checks.push([name, ok])
check('the gap produced exactly one digest', injects.length === 1)
check('the digest mentions the backlog size', /10 条/.test(injects[0]?.text ?? ''))
check('the digest names the seq range', /seq 1–10|seq 1-10/.test(injects[0]?.text ?? ''))
check('no per-message wake happened', followups.length === 0)
check('the digest itself did not wake the model', injects.length === 1 && delivered === 0)
check('the cursor advanced past the backlog', Number(cursor.lastSeq) === 10)

let failed = 0
for (const [name, ok] of checks) {
  console.log(`${ok ? '✓' : '✗'} ${name}`)
  if (!ok) failed += 1
}
if (injects[0]) console.log('digest:', injects[0].text.slice(0, 120))
console.log(`--- ${checks.length - failed}/${checks.length} assertions passed`)
try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }) } catch { /* best effort */ }
process.exit(failed === 0 ? 0 : 1)
