// Local smoke test: mount the host half on a stub Context and exercise the routes.
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = process.argv[2]
const mod = await import(pathToFileURL(path.join(dir, 'index.js')).href)

const routes = []
const tools = []
const loops = []

const ctx = {
  effect(fn, label) {
    const dispose = fn()
    loops.push({ label, dispose })
    return () => (typeof dispose === 'function' ? dispose() : undefined)
  },
  webServer: {
    register(route) {
      routes.push(route)
      return () => {}
    },
  },
  tools: {
    register(definition) {
      tools.push(definition)
      return () => {}
    },
  },
  get() {
    return undefined
  },
  logger: { warn: (message) => console.log('WARN:', message) },
}

mod.apply(ctx, {
  role: 'local',
  self: { name: '测试本机', tags: ['本机', '桌面'] },
  peers: [
    { id: 'seat-hub', name: '机房服务器', host: '127.0.0.1', user: 'nobody', port: 9, tags: ['服务器', '部署', 'nginx'] },
  ],
  probeIntervalMs: 60000,
  probeTimeoutMs: 3000,
})

console.log('inject          :', JSON.stringify(mod.inject))
console.log('routes          :', routes.map((route) => `${route.kind} ${route.path}`).join(' | '))
console.log('tools           :', tools.map((tool) => tool.name).join(', '))

// dsh 0.2.2-rc.1 rejects a tool that does not declare output.render; rc.5 accepts
// it. Enforce the stricter contract here so a regression shows up offline.
let contract = 0
for (const tool of tools) {
  if (tool.output === undefined
    || typeof tool.output !== 'object'
    || typeof tool.output.render !== 'function'
    || typeof tool.output.schema !== 'object') {
    console.error(`contract: tool "${tool.name}" has no usable output { schema, render }`)
    contract += 1
  }
}
console.log('output contract :', contract === 0 ? 'ok' : `${contract} broken`)

// The state route must answer a plain GET with the aggregate snapshot.
const state = routes.find((route) => route.path.endsWith('/state'))
const chunks = []
const res = {
  statusCode: 0,
  setHeader() {},
  end(body) { chunks.push(body) },
}
await state.handler({ method: 'GET', headers: {} }, res)
const payload = JSON.parse(chunks.join(''))
console.log('state.status    :', res.statusCode)
console.log('state.overall   :', payload.overall)
console.log('state.peers     :', payload.peers.map((peer) => `${peer.id}=${peer.status}`).join(','))
console.log('state.routes    :', payload.routes.map((route) => `${route.ownerName}(${route.keywords.length})`).join(','))
console.log('ledgerPath      :', payload.ledgerPath)

// Route classification through the tool keeps the same table the panel shows.
const routeTool = tools.find((tool) => tool.name === 'peer_route')
console.log('route(部署nginx):', await routeTool.execute({ task: '把 nginx 配置改一下并部署' }))
console.log('route(截图桌面) :', await routeTool.execute({ task: '帮我截图看看本机桌面' }))
console.log('route(模糊)     :', await routeTool.execute({ task: '整理一下上周的会议记录' }))

for (const loop of loops) {
  if (loop.label.includes('probe loop')) loop.dispose()
}
console.log('OK')
