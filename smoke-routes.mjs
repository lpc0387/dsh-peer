// Route-level test: mount the host half on a stub Context and POST to the actions.
// It isolates HOME into a temp dir, so nothing touches the real ~/.dsh-peer.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-peer-routes-'))
process.env.USERPROFILE = tmp
process.env.HOME = tmp

const dir = process.argv[2] ?? '.'
const mod = await import(pathToFileURL(path.join(dir, 'index.js')).href)

function mount(config) {
  return mountWithLink(config).routes
}

/** Same mount, but also hands back the link so envelope-level behaviour is testable. */
function mountWithLink(config) {
  const routes = []
  let link
  const ctx = {
    effect(fn) { const dispose = fn(); return () => (typeof dispose === 'function' ? dispose() : undefined) },
    webServer: { register(route) { routes.push(route); return () => {} } },
    tools: { register() { return () => {} } },
    get(name) {
      if (name === 'agents') return { get() { return undefined }, async resume() { return undefined }, async create() { return undefined } }
      return undefined
    },
    logger: { warn: (message) => console.log('WARN:', message) },
  }
  link = mod.__test.createLink(ctx, config)
  ctx.effect = (fn) => { const dispose = fn(); return () => (typeof dispose === 'function' ? dispose() : undefined) }
  mod.apply(ctx, config)
  return { routes, link }
}

/** Minimal Node IncomingMessage: readBoundedBody listens to data/end events. */
function fakeRequest(method, headers, body) {
  const listeners = new Map()
  const emit = (event, value) => {
    for (const listener of listeners.get(event) ?? []) listener(value)
  }
  const req = {
    method,
    headers,
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(listener)
      return req
    },
    destroy() {},
  }
  queueMicrotask(() => {
    if (body !== undefined) emit('data', Buffer.from(body))
    emit('end')
  })
  return req
}

async function call(route, method, body) {
  const chunks = []
  const res = {
    statusCode: 0,
    setHeader() {},
    end(value) { chunks.push(value ?? '') },
  }
  const payload = body === undefined ? undefined : JSON.stringify(body)
  const headers = body === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) }
  await route.handler(fakeRequest(method, headers, payload), res)
  const text = chunks.join('')
  let json = null
  try { json = JSON.parse(text) } catch { /* not json */ }
  return { status: res.statusCode, text, json }
}

const checks = []
const check = (name, ok) => checks.push([name, ok])

// ---- spoke ---------------------------------------------------------------
const spokeRoutes = mount({
  role: 'local',
  self: { name: '测试本机', tags: ['本机'] },
  peers: [{ id: 'seat-hub', name: '机房服务器', host: '127.0.0.1', user: 'nobody', port: 9 }],
  probeIntervalMs: 600000,
  probeTimeoutMs: 500,
  room: { enabled: true, hubPeer: 'seat-hub', seat: 'seat-a', name: '工作机', human: 'lpc' },
})

const stateRoute = spokeRoutes.find((route) => route.path.endsWith('/state'))
const actionRoute = spokeRoutes.find((route) => route.path.endsWith('/action'))

const state = await call(stateRoute, 'GET')
check('GET state answers 200 with JSON', state.status === 200 && state.json?.ok === true)
check('state carries the room block', Boolean(state.json?.room))
check('state lists the local device first', state.json?.peers?.[0]?.self === true)

const probe = await call(actionRoute, 'POST', { action: 'probe' })
// No ssh in the test sandbox: a transport failure is acceptable, a scope error is not.
check('POST probe answers JSON (transport failure allowed)',
  probe.json !== null && !/is not defined/.test(String(probe.json?.error?.message ?? '')))

// The regression this guards: a handler that calls an out-of-scope helper throws a
// ReferenceError, which used to surface as an opaque 500 with a broken body.
const decide = await call(actionRoute, 'POST', { action: 'room-decide', seq: 1, decision: 'allow-once' })
const message = String(decide.json?.error?.message ?? decide.text)
check('POST room-decide answers JSON, not a crash', decide.json !== null && decide.json?.ok === false)
check('the failure is a real transport error, not a missing identifier',
  !/is not defined|Cannot access|undefined is not/.test(message))

// ---- hub -----------------------------------------------------------------
const hubRoutes = mount({
  role: 'hub',
  self: { name: '机房服务器', tags: ['服务器'] },
  peers: [],
  probeIntervalMs: 600000,
  probeTimeoutMs: 500,
  room: { enabled: true, seat: 'seat-hub', name: '机房服务器', human: 'lpc' },
})
const hubAction = hubRoutes.find((route) => route.path.endsWith('/action'))
const hubState = await call(hubRoutes.find((route) => route.path.endsWith('/state')), 'GET')
check('hub state answers 200', hubState.status === 200 && hubState.json?.room?.hub === true)

const hubDecide = await call(hubAction, 'POST', { action: 'room-decide', seq: 999, decision: 'allow-once' })
check('hub decide answers JSON for an unknown seq', hubDecide.json !== null && hubDecide.json?.ok === false)
check('hub decide failure names the missing approval',
  /找不到待审/.test(String(hubDecide.json?.error?.message ?? '')) || /找不到待审/.test(hubDecide.text))

// A second online seat, so broadcast and ordered delivery can be told apart.
const seatsFile = path.join(tmp, '.dsh-peer', 'room', 'seats.json')
const seatList = JSON.parse(fs.readFileSync(seatsFile, 'utf8'))
if (!seatList.some((seat) => seat.seat === 'seat-b')) {
  seatList.push({ seat: 'seat-b', name: '测试机', online: true, at: new Date().toISOString() })
  fs.writeFileSync(seatsFile, JSON.stringify(seatList, null, 2))
}

const say = await call(hubAction, 'POST', { action: 'room-say', to: ['@all'], text: 'hello room' })
check('hub room-say writes a row and returns its seq', say.status === 200 && Number(say.json?.seq) >= 1)
if (!(say.status === 200 && Number(say.json?.seq) >= 1)) console.log('   say ->', say.status, say.text.slice(0, 200))

const after = await call(hubRoutes.find((route) => route.path.endsWith('/state')), 'GET')
check('the written row shows up in the hub state', (after.json?.room?.messages ?? []).some((row) => row.text === 'hello room'))
check('the hub state carries the seat directory', (after.json?.room?.seats ?? []).some((seat) => seat.seat === 'seat-hub'))

// @all broadcasts to every seat in one row and opens no ordered queue.
const broadcastRow = (after.json?.room?.messages ?? []).filter((row) => row.text === 'hello room').pop()
check('@all is one broadcast row addressed to every seat',
  broadcastRow?.broadcast === true && (broadcastRow?.to ?? []).length >= 2)
check('@all rows carry no ordered group', broadcastRow?.group === undefined)
check('@all leaves no dispatch queue',
  !fs.existsSync(path.join(tmp, '.dsh-peer', 'room-dispatch.json')))

// Explicit mentions keep the ordered behaviour: one row now, the rest queued.
const orderedSay = await call(hubAction, 'POST', { action: 'room-say', to: ['seat-hub', 'seat-b'], text: 'ordered hello' })
check('explicit mentions write one row and a queue', orderedSay.status === 200)
const afterOrdered = await call(hubRoutes.find((route) => route.path.endsWith('/state')), 'GET')
const orderedRows = (afterOrdered.json?.room?.messages ?? []).filter((row) => row.text === 'ordered hello')
check('explicit mentions are grouped, part 1 of 2',
  orderedRows.length === 1 && Boolean(orderedRows[0]?.group) && orderedRows[0]?.part === 1 && orderedRows[0]?.parts === 2)
const queueFile = path.join(tmp, '.dsh-peer', 'room-dispatch.json')
check('the second seat waits in the dispatch queue',
  fs.existsSync(queueFile) && (JSON.parse(fs.readFileSync(queueFile, 'utf8')).remaining ?? []).includes('seat-b'))

// A message that merely claims a seat must not become a device in the roster.
const { link: hubLink } = mountWithLink({
  role: 'hub',
  self: { name: '机房服务器', tags: ['服务器'] },
  peers: [],
  probeIntervalMs: 600000,
  probeTimeoutMs: 500,
  room: { enabled: true, seat: 'seat-hub', name: '机房服务器', human: 'lpc' },
})
await hubLink.handleRoomEnvelope({
  kind: 'room-post',
  from: { kind: 'human', human: 'lpc', seat: 'ghost-seat' },
  to: ['seat-hub'],
  kind_of_message: 'chat',
  text: 'phantom sender',
})
const rosterAfterGhost = hubLink.roomSnapshot().seats.map((seat) => seat.seat)
check('an unknown sender does not become a device', !rosterAfterGhost.includes('ghost-seat'))
check('the real seats survive', rosterAfterGhost.includes('seat-hub') || rosterAfterGhost.length >= 1)

let failed = 0
for (const [name, ok] of checks) {
  console.log(`${ok ? '✓' : '✗'} ${name}`)
  if (!ok) failed += 1
}
console.log(`--- ${checks.length - failed}/${checks.length} assertions passed`)
// Windows can keep a handle on the temp tree for a moment; cleanup is best effort.
try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }) } catch { /* leave it */ }
process.exit(failed === 0 ? 0 : 1)
