// Live check: a spoke reads the hub's seat directory over the same SSH path the room
// uses. This is what makes a room-only device visible in the panel.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-peer-seats-'))
process.env.USERPROFILE = tmp
process.env.HOME = tmp

const dir = process.argv[2] ?? '.'
const keyPath = process.argv[3] ?? path.join(process.env.USERPROFILE, '.ssh', 'id_ed25519')
const mod = await import(pathToFileURL(path.join(dir, 'index.js')).href)

const ctx = {
  effect(fn) { return fn() },
  get() { return undefined },
  logger: { warn: (message) => console.log('WARN:', message) },
  on() { return () => {} },
}

const link = mod.__test.createLink(ctx, {
  role: 'local',
  self: { name: 'spoke 测试' },
  peers: [{ id: 'seat-hub', name: '机房服务器', host: 'hub.example.com', user: 'ubuntu', keyPath }],
  room: { enabled: true, hubPeer: 'seat-hub', seat: 'spoke-test', human: 'lpc' },
  probeIntervalMs: 600000,
  probeTimeoutMs: 10000,
})

const seats = await link.pullSeats()
const names = seats.map((seat) => `${seat.seat}${seat.online === false ? '(off)' : ''}`)
const checks = [
  ['spoke read the hub seat directory', Array.isArray(seats) && seats.length > 0],
  ['it contains the hub seat', seats.some((seat) => seat.seat === 'seat-hub')],
  ['it contains this machine', seats.some((seat) => seat.seat === 'seat-a')],
]
console.log('seats:', names.join(', ') || '(none)')
let failed = 0
for (const [name, ok] of checks) {
  console.log(`${ok ? '✓' : '✗'} ${name}`)
  if (!ok) failed += 1
}
console.log(`--- ${checks.length - failed}/${checks.length} assertions passed`)
try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }) } catch { /* best effort */ }
process.exit(failed === 0 ? 0 : 1)
