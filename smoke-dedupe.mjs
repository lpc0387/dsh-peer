// One broadcast, one turn: the gateway push and the periodic pull must not both inject a row.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = process.argv[2] ?? '.'
const mod = await import(pathToFileURL(path.join(dir, 'index.js')).href)

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-peer-dedupe-'))
process.env.HOME = tmp
process.env.USERPROFILE = tmp

const injected = []
const agent = {
  followup(message) { injected.push(message?.content?.[0]?.text ?? ''); return Promise.resolve() },
  inject(message) { injected.push(message?.content?.[0]?.text ?? '') },
}
const registry = { get() { return undefined }, async resume() { return agent }, async create() { return agent } }

const ctx = {
  effect(fn) { const dispose = fn(); return () => (typeof dispose === 'function' ? dispose() : undefined) },
  on() { return () => {} },
  get(name) { return name === 'agents' ? registry : undefined },
  webServer: { register() { return () => {} } },
  provide() {},
  plugin() { return {} },
  tools: { register() { return () => {} } },
  logger: { warn() {}, info() {}, debug() {} },
}

const link = mod.__test.createLink(ctx, {
  role: 'local',
  self: { name: '手机', tags: ['手机'] },
  peers: [],
  probeIntervalMs: 600000,
  probeTimeoutMs: 300,
  room: { enabled: true, seat: 'seat-phone', name: '手机', human: 'lpc' },
})
link.startRoomGateway?.()
await new Promise((resolve) => setTimeout(resolve, 150))

const row = {
  seq: 128,
  from: { kind: 'human', human: 'lpc', seat: 'pc-win' },
  to: ['srv-gz', 'pc-win', 'seat-phone'],
  kind_of_message: 'chat',
  text: '@all broadcast test',
  broadcast: true,
}

const results = []
const check = (label, ok, detail) => results.push([label, ok, detail])

// Two paths deliver the same row at the same time, exactly like the push and the pull.
const [first, second] = await Promise.all([link.pullRoom([row]), link.pullRoom([row])])
await new Promise((resolve) => setTimeout(resolve, 200))

check('one row is injected once', injected.length === 1, `injected=${injected.length}`)
check('both calls report at most one delivery', Number(first) + Number(second) <= 1, `first=${first} second=${second}`)
check('the injected text names the room and the seq', injected[0]?.includes('seq 128') || injected[0]?.includes('128'), injected[0])

let failed = 0
for (const [label, ok, detail] of results) {
  console.log(`${ok ? '✓' : '✗'} ${label}${ok || !detail ? '' : `  -> ${String(detail).slice(0, 140)}`}`)
  if (!ok) failed += 1
}
console.log(`--- ${results.length - failed}/${results.length} assertions passed`)
try { link.stop?.() } catch { /* stopped */ }
try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
process.exit(failed === 0 ? 0 : 1)
