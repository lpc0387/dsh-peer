// Offline UI test for the client half: renders Panel and Badge with a synthetic
// Host state and asserts what the person actually sees. No browser, no Host.
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = process.argv[2] ?? '.'
const loaded = []

globalThis.window = {
  __ModuleLoader__: {
    load(entry) { loaded.push(entry) },
  },
}

await import(pathToFileURL(path.join(dir, 'client.js')).href)
const entry = loaded[0]

const React = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false) }),
  useState: (initial) => [initial, () => {}],
  useCallback: (fn) => fn,
  useEffect: () => {},
  useMemo: (fn) => fn(),
  useRef: (initial) => ({ current: initial }),
}

const plugin = entry.factory((name) => {
  if (name === 'react') return React
  throw new Error(`unexpected require(${name})`)
})

const { Panel, Badge } = plugin.__test

/** Flatten an element tree into text + tag lists for assertions. */
function walk(node, out = { text: [], tags: [], attrs: [] }) {
  if (node === null || node === undefined || node === false) return out
  if (Array.isArray(node)) { for (const child of node) walk(child, out); return out }
  if (typeof node === 'string' || typeof node === 'number') { out.text.push(String(node)); return out }
  if (typeof node === 'function') return walk(node({}), out)
  out.tags.push(node.type)
  out.attrs.push(node.props ?? {})
  if (typeof node.type === 'function') {
    // Component elements carry their props; render them like React would.
    walk(node.type(node.props ?? {}), out)
    return out
  }
  for (const child of node.children) walk(child, out)
  return out
}

const state = {
  ok: true,
  role: 'local',
  self: { name: '工作机', tags: ['本机', '桌面'], tasks: { todo: 1, doing: 0, review: 0, done: 0, blocked: 0 } },
  overall: 'partial',
  counts: { total: 3, configured: 3, online: 2, degraded: 0, offline: 1, unconfigured: 0 },
  peers: [
    { id: 'seat-hub', name: '机房服务器', host: 'hub.example.com', status: 'online', latencyMs: 38, version: '0.2.2-rc.1', openTasks: 2, lastError: null, linkPeers: [{ id: 'nuc', name: '实验室 NUC' }] },
    { id: 'nuc', name: '实验室 NUC', host: '192.168.1.24', status: 'online', latencyMs: 12, version: '0.2.2-rc.5', openTasks: 0, lastError: null, linkPeers: [] },
    { id: 'vps', name: '备用 VPS', host: '45.76.x.x', status: 'offline', latencyMs: null, version: null, openTasks: 0, lastError: 'ssh timeout', linkPeers: [] },
  ],
  routes: [
    { ownerName: '工作机', keywords: ['桌面', '截图', 'Excel'] },
    { ownerName: '机房服务器', keywords: ['部署', 'nginx', '证书'] },
  ],
  tasks: {
    recent: [
      { id: 't1', title: '抓取 poedb 神聖石價', status: 'doing', owner: 'seat-hub' },
      { id: 't2', title: '續期憑證', status: 'done', owner: 'seat-hub' },
      { id: 't3', title: '比價表匯出', status: 'todo', owner: 'local' },
    ],
    open: 2,
  },
  mailbox: { outbox: 2, channelSessionId: 'session-peer-channel', dialled: true },
}

const tree = walk(Panel({ state, busy: false, onProbe: () => {}, onClose: () => {}, onConnect: async () => ({}), }))
const text = tree.text.join(' | ')
const placeholders = tree.attrs.map((attrs) => attrs.placeholder).filter(Boolean).join(' | ')
const titles = tree.attrs.map((attrs) => attrs.title).filter(Boolean).join(' | ')

const checks = [
  ['panel title', text.includes('多设备 DSH 联系')],
  ['overall chip 部分在线', text.includes('部分在线')],
  ['three device rows', ['机房服务器', '实验室 NUC', '备用 VPS'].every((name) => text.includes(name))],
  ['latency shown', text.includes('38ms') && text.includes('12ms')],
  ['offline reason shown', text.includes('ssh timeout')],
  ['chain line rendered', text.includes('它还连着') && text.includes('实验室 NUC')],
  ['routing section', text.includes('任务归属规则') && text.includes('nginx')],
  ['ledger section', text.includes('任务台账')],
  ['task states localised', text.includes('进行中') && text.includes('完成') && text.includes('待办')],
  ['connect form', placeholders.includes('设备 IP')],
  ['self line', text.includes('工作机') && text.includes('桌面')],
]

const badgeShown = walk(Badge({ count: 2 }))
const badgeHidden = walk(Badge({ count: 0 }))
checks.push(['badge shows the count', badgeShown.text.includes('2')])
checks.push(['badge hidden at zero', badgeHidden.text.length === 0])

const emptyTree = walk(Panel({ state: { ok: true, self: { name: 'x', tags: [] }, peers: [], routes: [], tasks: { recent: [], open: 0 }, overall: 'unconfigured', counts: {}, mailbox: { outbox: 0 } }, busy: false, onProbe: () => {}, onClose: () => {}, onConnect: async () => ({}) }))
checks.push(['empty state explains itself', emptyTree.text.join(' ').includes('还没有配置对端设备')])

let failed = 0
for (const [name, ok] of checks) {
  console.log(`${ok ? '✓' : '✗'} ${name}`)
  if (!ok) failed += 1
}
console.log(`--- ${checks.length - failed}/${checks.length} assertions passed`)
process.exit(failed === 0 ? 0 : 1)
