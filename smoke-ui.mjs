// Offline UI test: renders the real Panel (room view) and Badge with a synthetic
// Host state and asserts what the person actually sees.
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = process.argv[2] ?? '.'
const loaded = []

globalThis.window = { __ModuleLoader__: { load(entry) { loaded.push(entry) } } }
delete globalThis.localStorage

await import(pathToFileURL(path.join(dir, 'client.js')).href)
const entry = loaded[0]

const React = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) }),
  Fragment: 'Fragment',
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useCallback: (fn) => fn,
  useEffect: () => {},
  useMemo: (fn) => fn(),
  useRef: (initial) => ({ current: initial }),
}

const plugin = entry.factory((name) => {
  if (name === 'react') return React
  throw new Error(`unexpected require(${name})`)
})
const { Panel, Badge, DetailsBody, orbFrame, clampPos, snapDecision } = plugin.__test

function walk(node, out = { text: [], tags: [], attrs: [] }) {
  if (node === null || node === undefined || node === false) return out
  if (Array.isArray(node)) { for (const child of node) walk(child, out); return out }
  if (typeof node === 'string' || typeof node === 'number') { out.text.push(String(node)); return out }
  if (typeof node === 'function') return walk(node({}), out)
  out.tags.push(node.type)
  out.attrs.push(node.props ?? {})
  if (typeof node.type === 'function') { walk(node.type(node.props ?? {}), out); return out }
  for (const child of node.children) walk(child, out)
  return out
}

let detailsView = null
try {
  detailsView = walk(DetailsBody({ state: null, busy: false, act: async () => ({ ok: false }) }))
} catch (error) {
  detailsView = { error: String(error) }
}

const state = {
  ok: true,
  role: 'local',
  self: { name: '工作机', tags: ['本机', '桌面'], tasks: { todo: 0, doing: 0, review: 0, done: 0, blocked: 0 } },
  overall: 'online',
  counts: { total: 2, configured: 2, online: 2, degraded: 0, offline: 0, unconfigured: 0 },
  peers: [
    { id: 'seat-a', name: '工作机', host: '127.0.0.1', status: 'online', latencyMs: 0, version: '0.2.0', openTasks: 0, self: true },
    { id: 'seat-hub', name: '机房服务器', host: 'hub.example.com', status: 'online', latencyMs: 38, version: '0.2.2-rc.1', openTasks: 1 },
  ],
  routes: [{ ownerName: '机房服务器', why: '部署', keywords: ['nginx', '证书'] }],
  tasks: { recent: [{ id: 't1', title: '续期证书', status: 'doing', owner: 'seat-hub' }], open: 1 },
  mailbox: { outbox: 1, channelSessionId: 'session-peer-channel', dialled: false },
  room: {
    seat: 'seat-a', human: 'lpc', hub: false, hubPeer: 'seat-hub', seq: 3, grants: [],
    // A room seat with no direct SSH link must still appear as a device.
    seats: [
      { seat: 'seat-a', name: '工作机', online: true },
      { seat: 'seat-hub', name: '机房服务器', online: true },
      { seat: 'seat-b', name: '测试机', online: true },
    ],
    messages: [
      { seq: 1, at: '2026-12-10T02:10:00.000Z', from: { kind: 'human', human: 'lpc', seat: 'seat-a' }, to: ['seat-hub'], kind_of_message: 'chat', text: '@机房服务器 把 nginx 续期' },
      { seq: 2, at: '2026-12-10T02:10:30.000Z', from: { kind: 'device', seat: 'seat-hub' }, to: ['seat-a'], kind_of_message: 'reply', text: '已 reload，证书 2027-03 到期' },
      { seq: 3, at: '2026-12-10T02:11:00.000Z', from: { kind: 'device', seat: 'seat-hub' }, to: ['@all'], kind_of_message: 'task', text: '比价表已导出' },
    ],
    pending: [{
      seq: 4, at: '2026-12-10T02:12:00.000Z',
      from: { kind: 'device', seat: 'seat-hub' }, to: ['seat-a'], kind_of_message: 'approval',
      text: '',
      approval: { grantee: 'seat-hub', target: 'seat-a', reason: '需要它那边的 Chromium 打开比价页', status: 'awaiting' },
    }],
  },
}

const tree = walk(Panel({ state, busy: false, act: async () => ({}), error: null, onProbe: () => {}, onClose: () => {} }))
const text = tree.text.join(' | ')
const placeholders = tree.attrs.map((a) => a.placeholder).filter(Boolean).join(' | ')
const selects = tree.tags.filter((tag) => tag === 'select').length
const options = tree.attrs.filter((a) => typeof a.value === 'string' || a.value === '@all').map((a) => a.value)

const checks = [
  ['panel title', text.includes('多设备 DSH 联系')],
  ['overall chip', text.includes('全部在线')],
  ['device dots row', text.includes('机房服务器') && text.includes('工作机')],
  ['pending approval card', text.includes('待你批准') && text.includes('需要它那边的 Chromium')],
  ['approve buttons', text.includes('批准一次') && text.includes('批准本线程') && text.includes('拒绝')],
  ['timeline: my message', text.includes('@机房服务器 把 nginx 续期')],
  ['timeline: peer reply', text.includes('已 reload，证书 2027-03 到期')],
  ['timeline: seq + kind tag', text.includes('#2') && text.includes('回复')],
  ['composer input', placeholders.includes('说点什么…')],
  ['target selector present', selects === 1],
  ['target options carry the seat', text.includes('机房服务器')],
  ['send button', text.includes('发送')],
  ['local device offered as a target', text.includes('工作机（本机）')],
  ['room-only seat appears as a device', text.includes('测试机')],
  ['room-only seat is offered as a target', tree.attrs.some((attrs) => attrs.value === 'seat-b')],
  ['@all is described as a broadcast to every seat', text.includes('@all 是广播') && text.includes('同时被唤醒')],
  ['footnote', text.includes('身份由通道决定')],
]

const joined = tree.text.join('|')
checks.push(['approval card sits inside the timeline, after older rows',
  joined.indexOf('待你批准') > joined.indexOf('已 reload') && joined.indexOf('已 reload') >= 0])
checks.push(['timeline container is scrollable',
  tree.attrs.some((attrs) => typeof attrs.onScroll === 'function')])

const badge = walk(Badge({ count: 2 }))
checks.push(['badge shows count', badge.text.includes('2')])
checks.push(['badge hidden at zero', walk(Badge({ count: 0 })).text.length === 0])

const empty = walk(Panel({
  state: { ok: true, overall: 'unconfigured', peers: [], routes: [], tasks: { recent: [] }, mailbox: { outbox: 0 }, room: { seat: 'x', human: 'lpc', hub: false, hubPeer: '', seq: 0, messages: [], pending: [] } },
  busy: false, act: async () => ({}), error: null, onProbe: () => {}, onClose: () => {},
}))
checks.push(['empty room explains itself', empty.text.join(' ').includes('还没有收到房间消息')])

// The orb becomes a slim edge tab so it stops covering the composer on a phone, and it
// must actually follow the pointer while dragged (a grab cursor that does not move is a lie).
const desktopViewport = { width: 1280, height: 900 }
const phoneViewport = { width: 390, height: 780 }
const dockRight = orbFrame('right', desktopViewport)
checks.push(['docked tab hugs the right edge', dockRight.docked && dockRight.style.right === -6])
checks.push(['docked tab leaves a tappable 34px', dockRight.visible === 34])
const dockLeft = orbFrame('left', desktopViewport)
checks.push(['docked tab can sit on the left', dockLeft.style.left === -6 && dockLeft.style.right === undefined])
const phone = orbFrame(null, phoneViewport)
checks.push(['undocked orb shrinks on a narrow viewport', !phone.docked && phone.style.width === 96])
const desktop = orbFrame(null, desktopViewport)
checks.push(['undocked orb keeps 132px on desktop', desktop.style.width === 132])

const dragged = orbFrame(null, desktopViewport, { left: 240, top: 320 })
checks.push(['a dragged orb follows the pointer position',
  dragged.style.left === 240 && dragged.style.top === 320 && dragged.style.right === 'auto' && dragged.style.bottom === 'auto'])
// The phone starts docked, so a gesture beginning on the tab must still move the ball.
const draggedWhileDocked = orbFrame('right', phoneViewport, { left: 120, top: 300 })
checks.push(['a drag that starts on a docked tab still follows the finger',
  !draggedWhileDocked.docked && draggedWhileDocked.style.left === 120 && draggedWhileDocked.style.top === 300])
const clamped = clampPos(-80, 5000, desktopViewport, 132)
checks.push(['dragging cannot leave the viewport', clamped.left === 0 && clamped.top === 900 - 132 - 8])
checks.push(['a drag released near the left edge snaps left', snapDecision(12, desktopViewport) === 'left'])
checks.push(['a drag released near the right edge snaps right', snapDecision(1270, desktopViewport) === 'right'])
checks.push(['a drag released mid-screen stays free', snapDecision(640, desktopViewport) === null])

checks.push(['the settings view renders', !detailsView?.error])
checks.push(['the settings view offers adding a seat', (detailsView?.text ?? []).join(' ').includes('添加席位')])
checks.push(['the settings view offers a phone QR', (detailsView?.text ?? []).join(' ').includes('生成二维码')])

// A phone panel used to float above the dragged orb (bottom:140) and its header went
// off-screen. On a narrow viewport it is a viewport sheet with a backdrop and a visible header.
const narrowTree = walk(Panel({ state, busy: false, act: async () => ({}), error: null, onProbe: () => {}, onClose: () => {}, narrow: true }))
const narrowStyles = narrowTree.attrs.map((attrs) => attrs.style).filter((style) => style && typeof style === 'object')
const narrowText = narrowTree.text.join(' | ')
checks.push(['narrow panel is a fixed sheet inside the viewport',
  narrowStyles.some((style) => style.position === 'fixed' && style.left === 8 && style.right === 8 && style.bottom === 8 && style.zIndex === 2)])
checks.push(['narrow panel has a dismissible backdrop',
  narrowStyles.some((style) => style.position === 'fixed' && style.inset === 0 && style.zIndex === 1)
    && narrowTree.attrs.some((attrs) => typeof attrs.onClick === 'function')])
checks.push(['narrow panel keeps its title and close button visible',
  narrowText.includes('多设备 DSH 联系') && narrowText.includes('×') && narrowText.includes('探测')])
const wideTree = walk(Panel({ state, busy: false, act: async () => ({}), error: null, onProbe: () => {}, onClose: () => {} }))
const wideStyles = wideTree.attrs.map((attrs) => attrs.style).filter((style) => style && typeof style === 'object')
checks.push(['desktop panel stays a 380px popover above the orb',
  wideStyles.some((style) => style.position === 'absolute' && style.width === 380 && style.bottom === 140) && wideTree.tags.includes('Fragment') === false])

let failed = 0
for (const [name, ok] of checks) {
  console.log(`${ok ? '✓' : '✗'} ${name}`)
  if (!ok) failed += 1
}
console.log(`--- ${checks.length - failed}/${checks.length} assertions passed`)
process.exit(failed === 0 ? 0 : 1)
