/**
 * Host half of dsh-peer — a multi-device DSH link.
 *
 * Three responsibilities:
 *   1. Probe every configured peer device over SSH (latency, hostname, dsh version,
 *      mirrored task ledger) and keep one aggregate link state for the orb.
 *   2. Answer "where does this task belong?" from per-device capability tags plus
 *      optional user rules, because each device has its own memory and workspace.
 *   3. Delegate a task to one peer by running `dsh --profile headless` there, with an
 *      optional persistent session id so the remote agent keeps its own context.
 *
 * Nothing is written on a peer except its own ledger mirror and the sessions that
 * `dsh` itself persists.
 */

import http from 'node:http'
import { createHash, timingSafeEqual } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { appendFile, mkdir, readFile, readdir, rename, rm, stat as statFile, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import https from 'node:https'
import { createRoom } from './room.js'
import { createEnrollment } from './enroll.js'
import { qrSvg } from './qr.js'
import { upgradeToWebSocket, wsConnect } from './ws-mini.mjs'
import { fileURLToPath } from 'node:url'

/** The HTTP carrier (routes) and the browser trust fence, plus the tool seat. */
export const inject = ['webServer', 'connection', 'tools']

const API_PREFIX = '/peer/api'
const STATE_PATH = `${API_PREFIX}/state`
const ACTION_PATH = `${API_PREFIX}/action`

/** Largest JSON body accepted by the action route. */
const MAX_BODY_BYTES = 128 * 1024

/** Ledger states a task moves through. */
const TASK_STATES = ['todo', 'doing', 'review', 'done', 'blocked']

/** How many mirrored remote ledger lines one probe may pull. */
const LEDGER_TAIL = 400

/** Built-in ownership hints; a device's own tags are matched the same way. */
const BUILTIN_TAGS = {
  local: ['本机', '这台电脑', '桌面', '截图', '鼠标', '键盘', '窗口', '微信', '浏览器', '下载', 'excel', 'word', 'ppt', '打印机', '录音', 'windows'],
  server: ['服务器', '部署', '上线', 'nginx', 'systemd', 'docker', '容器', '域名', '证书', '端口', '防火墙', 'cron', '定时任务', '日志', '数据库', 'mysql', 'postgres', 'redis', '备份', '公网'],
}

/** Default peer definition, so a half-filled config still behaves predictably. */
function normalizePeer(raw, index) {
  const peer = raw ?? {}
  const id = String(peer.id ?? peer.name ?? `peer-${index + 1}`).trim()
  return {
    id,
    name: String(peer.name ?? id),
    host: String(peer.host ?? '').trim(),
    user: String(peer.user ?? 'root').trim(),
    port: Number(peer.port ?? 22) || 22,
    keyPath: String(peer.keyPath ?? '').trim(),
    dshHome: String(peer.dshHome ?? '').trim(),
    dshBin: String(peer.dshBin ?? 'dsh').trim() || 'dsh',
    workspace: String(peer.workspace ?? '').trim(),
    tags: Array.isArray(peer.tags) ? peer.tags.map(String) : [],
    enabled: peer.enabled !== false,
  }
}

/** Quote one argument for the remote POSIX shell. */
function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

/** This process's DSH home, where the ledger lives. */
function dshHome() {
  return process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
}

/** HTML/JSON response helper. */
function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

function sendMethodNotAllowed(res, allow) {
  res.statusCode = 405
  res.setHeader('allow', allow)
  res.end()
}

/** Read a bounded request body as UTF-8 text; `null` means it was too large. */
function readBoundedBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        resolve(null)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/**
 * Run one SSH command against a peer and collect its result.
 * A missing ssh binary, a timeout, or a refused connection all resolve — the
 * caller only ever needs to know whether the link worked.
 */
function sshExec(peer, command, options = {}) {
  const timeoutMs = options.timeoutMs ?? 20_000
  const started = Date.now()
  return new Promise((resolve) => {
    const args = [
      '-o', 'BatchMode=yes',
      '-o', `ConnectTimeout=${Math.max(2, Math.ceil(timeoutMs / 1000))}`,
      '-o', 'StrictHostKeyChecking=accept-new',
      '-o', 'ControlMaster=auto',
      '-o', 'ControlPersist=120',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=2',
      '-p', String(peer.port),
    ]
    if (peer.keyPath) args.push('-i', peer.keyPath)
    args.push(`${peer.user}@${peer.host}`, command)

    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ...result, ms: Date.now() - started })
    }

    let child
    try {
      child = spawn('ssh', args, { windowsHide: true })
    } catch (error) {
      resolve({ ok: false, code: null, stdout: '', stderr: error instanceof Error ? error.message : String(error), ms: Date.now() - started })
      return
    }

    const timer = setTimeout(() => {
      try { child.kill() } catch { /* already gone */ }
      finish({ ok: false, code: null, stdout: '', stderr: `ssh timeout after ${timeoutMs}ms` })
    }, timeoutMs)

    let stdout = ''
    let stderr = ''
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (text) => { stdout += text })
    child.stderr?.on('data', (text) => { stderr += text })
    child.on('error', (error) => finish({ ok: false, code: null, stdout, stderr: error.message }))
    child.on('close', (code) => finish({ ok: code === 0, code, stdout, stderr }))

    if (options.stdin !== undefined && child.stdin) {
      child.stdin.write(options.stdin)
      child.stdin.end()
    }
  })
}

/**
 * One probe command: identity, dsh version, then the peer's ledger mirror.
 * Every step tolerates failure, so a reachable host with no dsh still reports
 * an online link instead of an error.
 */
function probeCommand(peer) {
  const env = peer.dshHome ? `DSH_HOME=${shellQuote(peer.dshHome)} ` : ''
  const bin = peer.dshBin || 'dsh'
  return [
    'hostname 2>/dev/null',
    `${env}${bin} --version 2>/dev/null`,
    'echo "@@LEDGER@@"',
    `cat "$HOME/.dsh-peer/ledger.jsonl" 2>/dev/null | tail -n ${LEDGER_TAIL}`,
    'true',
  ].join('; ')
}

/**
 * A Windows peer answers `ver` instead of POSIX commands. Detection is deliberately
 * separate from installation: the form decides *how* (or whether) this plugin may
 * install anything remotely, because a desktop app cannot be restarted like a
 * systemd unit.
 */
function windowsProbeCommand() {
  return 'ver & echo HOME=%USERPROFILE% & where dsh 2>nul & dir /b "%USERPROFILE%\\.dsh\\profiles" 2>nul'
}

/** Build the plugin's working state and behaviour. */
function createLink(ctx, config) {
  const self = {
    name: String(config.self?.name ?? os.hostname()),
    tags: Array.isArray(config.self?.tags) ? config.self.tags.map(String) : BUILTIN_TAGS.local,
  }
  const peersFile = path.join(dshHome(), 'peer', 'peers.json')

  /** Devices added at runtime through the connect flow, on top of the patch list. */
  function storedPeers() {
    try {
      const list = JSON.parse(readFileSync(peersFile, 'utf8'))
      return Array.isArray(list) ? list : []
    } catch {
      return []
    }
  }

  const peers = [...(Array.isArray(config.peers) ? config.peers : []), ...storedPeers()]
    .map(normalizePeer)
    .filter((peer, index, all) => all.findIndex((other) => other.id === peer.id) === index)
  const probeIntervalMs = Math.max(5_000, Number(config.probeIntervalMs) || 30_000)
  const probeTimeoutMs = Math.max(3_000, Number(config.probeTimeoutMs) || 9_000)
  const delegateTimeoutMs = Math.max(30_000, Number(config.delegateTimeoutMs) || 600_000)

  /** User rules ride on top of the built-in vocabulary. */
  const extraRules = Array.isArray(config.routes) ? config.routes : []

  const ledgerPath = path.join(dshHome(), 'peer', 'ledger.jsonl')

  /**
   * `local` dials its peers over SSH; `server` is dialled and therefore derives the
   * link from the heartbeat the dialling device writes here. Same plugin, same orb,
   * opposite transport — a device behind NAT can still show up as online.
   */
  const role = String(config.role ?? 'local')
  const heartbeatFile = path.join(os.homedir(), '.dsh-peer', 'heartbeat.json')

  /** Per-peer live facts, keyed by peer id. */
  const runtime = new Map(peers.map((peer) => [peer.id, {
    status: peer.host ? 'unknown' : 'unconfigured',
    latencyMs: null,
    version: null,
    hostname: null,
    lastSeen: null,
    lastError: null,
    probing: false,
    counts: { todo: 0, doing: 0, review: 0, done: 0, blocked: 0 },
  }]))

  // ---------------------------------------------------------------- ledger

  /** Fold the append-only JSONL into last-wins task records. */
  async function readLedger() {
    let text = ''
    try { text = await readFile(ledgerPath, 'utf8') } catch { return [] }
    const byId = new Map()
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let record
      try { record = JSON.parse(trimmed) } catch { continue }
      if (!record?.id) continue
      byId.set(record.id, { ...byId.get(record.id), ...record })
    }
    return [...byId.values()].sort((left, right) => String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? '')))
  }

  /** Append one record locally, and mirror it to its peer when it has one. */
  async function writeRecord(record) {
    await mkdir(path.dirname(ledgerPath), { recursive: true })
    const line = `${JSON.stringify(record)}\n`
    await appendFile(ledgerPath, line, 'utf8')
    if (record.peer) {
      const peer = peers.find((candidate) => candidate.id === record.peer)
      if (peer?.host) {
        await sshExec(peer, 'mkdir -p "$HOME/.dsh-peer" && cat >> "$HOME/.dsh-peer/ledger.jsonl"', {
          stdin: line,
          timeoutMs: 15_000,
        })
      }
    }
    return record
  }

  /** Create or update one task. `owner` is `local` or a peer id. */
  async function upsertTask(patch) {
    const now = new Date().toISOString()
    const existing = patch.id ? (await readLedger()).find((record) => record.id === patch.id) : undefined
    const status = TASK_STATES.includes(patch.status) ? patch.status : (existing?.status ?? 'todo')
    const record = {
      id: patch.id ?? `task-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      title: String(patch.title ?? existing?.title ?? '').slice(0, 400),
      owner: String(patch.owner ?? existing?.owner ?? 'local'),
      status,
      note: String(patch.note ?? existing?.note ?? '').slice(0, 4000),
      by: String(patch.by ?? 'lead'),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }
    record.peer = record.owner !== 'local' ? record.owner : (patch.peer ?? existing?.peer ?? null)
    return writeRecord(record)
  }

  // ---------------------------------------------------------------- heartbeat

  /** Tell a peer that this device is alive, so its own orb can show the link. */
  async function pushHeartbeat(peer) {
    const payload = JSON.stringify({
      name: self.name,
      tags: self.tags,
      platform: process.platform,
      // The receiving device already knows about itself; report only the other
      // links this device dials, so a chained orb shows real next hops.
      peers: peers.filter((candidate) => candidate.id !== peer.id).map((candidate) => ({ id: candidate.id, name: candidate.name, host: candidate.host })),
      at: new Date().toISOString(),
    })
    try {
      await sshExec(peer, 'mkdir -p "$HOME/.dsh-peer" && cat > "$HOME/.dsh-peer/heartbeat.json"', {
        stdin: payload,
        timeoutMs: 10_000,
      })
    } catch {
      // A failed heartbeat never fails the probe: the local orb already knows.
    }
  }

  /** Read the heartbeat a dialling device left on this host. */
  async function readHeartbeat() {
    try {
      const text = await readFile(heartbeatFile, 'utf8')
      const data = JSON.parse(text)
      if (!data?.at) return null
      const ageSec = Math.max(0, Math.round((Date.now() - Date.parse(data.at)) / 1000))
      return { ...data, ageSec }
    } catch {
      return null
    }
  }

  // ---------------------------------------------------------------- routing

  /** Every routing rule: built-in vocabulary per device, then user rules. */
  function routingTable() {
    const rows = [
      { owner: 'local', ownerName: self.name, why: '涉及本机桌面、文件与应用', keywords: self.tags },
      ...peers.map((peer) => ({
        owner: peer.id,
        ownerName: peer.name,
        why: `涉及 ${peer.name} 的职责`,
        keywords: peer.tags.length > 0 ? peer.tags : BUILTIN_TAGS.server,
      })),
      ...extraRules.map((rule) => ({
        owner: String(rule.owner ?? 'ask'),
        ownerName: String(rule.name ?? rule.owner ?? '待定'),
        why: String(rule.why ?? '用户规则'),
        keywords: Array.isArray(rule.match) ? rule.match.map(String) : [String(rule.match ?? '')],
      })),
    ]
    return rows.filter((row) => row.keywords.length > 0)
  }

  /**
   * Decide where a task belongs. A single clear winner wins outright; a tie or a
   * miss returns `ask`, because guessing across two different memories is worse
   * than one question.
   */
  function routeTask(task) {
    const haystack = String(task ?? '').toLowerCase()
    const scored = routingTable().map((row) => ({
      ...row,
      hits: row.keywords.filter((keyword) => keyword && haystack.includes(String(keyword).toLowerCase())),
    }))
    const ranked = scored.filter((row) => row.hits.length > 0).sort((left, right) => right.hits.length - left.hits.length)
    if (ranked.length === 0) {
      return { owner: 'ask', ownerName: '待定', why: '没有命中任何设备的职责关键词：默认谁提出谁做；跨设备协作前先问用户', hits: [] }
    }
    if (ranked.length > 1 && ranked[0].hits.length === ranked[1].hits.length) {
      return {
        owner: 'ask',
        ownerName: '待定',
        why: `同时命中 ${ranked[0].ownerName} 与 ${ranked[1].ownerName}，需要用户指定`,
        hits: ranked[0].hits,
      }
    }
    return { owner: ranked[0].owner, ownerName: ranked[0].ownerName, why: ranked[0].why, hits: ranked[0].hits }
  }

  // ---------------------------------------------------------------- probing

  /** Probe one peer and fold the result into its runtime record. */
  async function probePeer(peer) {
    const runtime_ = runtime.get(peer.id)
    if (!peer.host) {
      runtime_.status = 'unconfigured'
      return runtime_
    }
    runtime_.probing = true
    try {
      const result = await sshExec(peer, probeCommand(peer), { timeoutMs: probeTimeoutMs })
      const [head, ledgerPart = ''] = result.stdout.split('@@LEDGER@@')
      const lines = head.split('\n').map((line) => line.trim()).filter(Boolean)
      if (!result.ok) {
        runtime_.status = 'offline'
        runtime_.lastError = (result.stderr || `ssh exit ${result.code ?? '?'}`).split('\n').filter(Boolean).slice(-1)[0] ?? 'offline'
        runtime_.latencyMs = result.ms
        runtime_.lastSeen = runtime_.lastSeen ?? null
        return runtime_
      }
      runtime_.hostname = lines[0] ?? null
      runtime_.version = lines.find((line) => /\d+\.\d+/.test(line)) ?? null
      runtime_.latencyMs = result.ms
      runtime_.lastSeen = new Date().toISOString()
      runtime_.lastError = null
      runtime_.status = result.ms > 900 ? 'degraded' : 'online'
      await mirrorLedger(ledgerPart)
      void pushHeartbeat(peer)
      void pullOutbox(peer)
      return runtime_
    } finally {
      runtime_.probing = false
    }
  }

  /** Append ledger lines we do not already hold, so both mirrors converge. */
  async function mirrorLedger(ledgerPart) {
    const incoming = ledgerPart.split('\n').map((line) => line.trim()).filter(Boolean)
    if (incoming.length === 0) return
    let existing = ''
    try { existing = await readFile(ledgerPath, 'utf8') } catch { existing = '' }
    const known = new Set(existing.split('\n').map((line) => line.trim()).filter(Boolean))
    const fresh = incoming.filter((line) => !known.has(line))
    if (fresh.length === 0) return
    await mkdir(path.dirname(ledgerPath), { recursive: true })
    await appendFile(ledgerPath, `${fresh.join('\n')}\n`, 'utf8')
  }

  /** Probe every enabled peer, then recompute counts across the ledger. */
  async function probeAll() {
    await Promise.allSettled(peers.filter((peer) => peer.enabled).map(probePeer))
    await refreshCounts()
  }

  /** Ledger counts that belong to this device itself. */
  let localCounts = { todo: 0, doing: 0, review: 0, done: 0, blocked: 0 }

  async function refreshCounts() {
    const records = await readLedger()
    for (const state of runtime.values()) {
      state.counts = { todo: 0, doing: 0, review: 0, done: 0, blocked: 0 }
    }
    localCounts = { todo: 0, doing: 0, review: 0, done: 0, blocked: 0 }
    for (const record of records) {
      const buckets = record.owner && record.owner !== 'local'
        ? [runtime.get(record.owner)?.counts]
        : [localCounts]
      for (const counts of buckets) {
        if (counts && record.status in counts) counts[record.status] += 1
      }
    }
  }

  // ---------------------------------------------------------------- snapshot

  /** Seats the hub knows about; a spoke reads the same file over SSH. */
  async function pullSeats() {
    if (!roomEnabled) return []
    if (isHub) return hubRoom.seats()
    try {
      const peer = hubPeer()
      const result = await sshExec(peer, 'cat "$HOME/.dsh-peer/room/seats.json" 2>/dev/null', { timeoutMs: 12_000 })
      if (!result.ok || !result.stdout.trim()) return roomCache.seats ?? []
      const rows = JSON.parse(result.stdout)
      roomCache.seats = Array.isArray(rows) ? rows : []
      return roomCache.seats
    } catch {
      return roomCache.seats ?? []
    }
  }

  /** What the panel renders for the room. */
  function roomSnapshot() {
    if (!roomEnabled) return null
    if (isHub && hubRoom) {
      const rows = hubRoom.read(0, 80, null).filter(hasRecipients)
      return {
        seat: seatId,
        human: humanId,
        hub: true,
        hubPeer: null,
        seq: hubRoom.lastSeq(),
        messages: rows.slice(-40),
        pending: rows.filter((row) => row.kind_of_message === 'approval' && row.approval?.status === 'awaiting'),
        grants: hubRoom.grantState().filter((row) => row.state === 'active'),
        seats: hubRoom.seats(),
      }
    }
    return {
      seat: seatId,
      human: humanId,
      hub: false,
      hubPeer: hubPeerId,
      seq: readCursor(),
      messages: roomCache.messages.slice(-40),
      pending: roomCache.pending,
      grants: [],
      seats: roomCache.seats ?? [],
    }
  }

  /** The aggregate the orb and the panel read: one call, no side effects. */
  async function snapshot() {
    // Cheap idempotent pump: an open page polls this route, so the mailbox keeps
    // draining even if the composition disposed the interval after a reload.
    void drainInbox()
    const records = await readLedger()
    const peerRows = peers.map((peer) => {
      const state = runtime.get(peer.id)
      return {
        id: peer.id,
        name: peer.name,
        host: peer.host,
        tags: peer.tags,
        enabled: peer.enabled,
        status: peer.host ? state.status : 'unconfigured',
        latencyMs: state.latencyMs,
        version: state.version,
        hostname: state.hostname,
        lastSeen: state.lastSeen,
        lastError: state.lastError,
        probing: state.probing,
        heartbeatAgeSec: null,
        openTasks: state.counts.todo + state.counts.doing + state.counts.review,
        tasks: state.counts,
      }
    })

    // On the dialled side there is no outbound link to probe: the radio is the
    // heartbeat the dialling device leaves behind.
    const heartbeat = await readHeartbeat()
    if (heartbeat || role === 'server') {
      const age = heartbeat?.ageSec ?? null
      peerRows.push({
        id: 'inbound',
        name: heartbeat?.name ? `${heartbeat.name}` : '拨入设备',
        host: '被动接入（心跳）',
        tags: heartbeat?.tags ?? [],
        enabled: true,
        status: heartbeat ? (age !== null && age <= 180 ? 'online' : 'offline') : 'unconfigured',
        latencyMs: null,
        version: null,
        hostname: null,
        lastSeen: heartbeat?.at ?? null,
        lastError: heartbeat && age !== null && age > 180 ? `心跳已停止 ${age}s` : null,
        probing: false,
        heartbeatAgeSec: age,
        // A chained network: the dialling device reports which devices it dials,
        // so this orb can show the next hop even though it never reaches them.
        linkPeers: Array.isArray(heartbeat?.peers) ? heartbeat.peers : [],
        openTasks: 0,
        tasks: { todo: 0, doing: 0, review: 0, done: 0, blocked: 0 },
      })
    }

    const configured = peerRows.filter((peer) => peer.status !== 'unconfigured')
    const online = peerRows.filter((peer) => peer.status === 'online').length
    const degraded = peerRows.filter((peer) => peer.status === 'degraded').length
    const offline = peerRows.filter((peer) => peer.status === 'offline').length
    let overall = 'unconfigured'
    if (configured.length === 0) overall = 'unconfigured'
    else if (online + degraded === 0) overall = 'offline'
    else if (offline > 0 || degraded > 0) overall = 'partial'
    else overall = 'online'

    // The local Host is a device like any other. Only the person is a separate kind
    // (`from.kind = "human"` in the room); this row is here so the roster and the
    // target picker never hide the machine you are typing from.
    const selfRow = {
      id: seatId,
      // Prefer the room's display name ("机房服务器") over the host's own name.
      name: config.room?.name ?? self.name,
      host: '127.0.0.1',
      status: 'online',
      latencyMs: 0,
      version: bundleVersion(),
      openTasks: localCounts.todo + localCounts.doing + localCounts.blocked,
      self: true,
    }
    const devices = [selfRow, ...peerRows]
    if (isHub) {
      const knownIds = new Set(devices.map((device) => device.id))
      // A seat and a configured peer can be the same machine under different ids; the name is
      // what a person sees, so it decides whether this is a second row.
      const knownNames = new Set(devices.map((device) => String(device.name ?? '').trim()))
      for (const seat of hubRoom.seats()) {
        if (knownIds.has(seat.seat)) continue
        if (knownNames.has(String(seat.name ?? seat.seat).trim())) continue
        const rttMs = gateway.rtt.get(seat.seat) ?? null
        devices.push({
          id: seat.seat,
          name: seat.name ?? seat.seat,
          host: '经网关',
          via: 'gateway',
          rttMs,
          tags: seat.tags ?? [],
          enabled: true,
          status: seat.online ? 'online' : 'offline',
          latencyMs: rttMs,
          version: null,
          lastSeen: seat.lastSeen ?? null,
          lastError: null,
          probing: false,
          heartbeatAgeSec: null,
          openTasks: 0,
          tasks: { todo: 0, doing: 0, review: 0, done: 0, blocked: 0 },
        })
      }
    }

    return {
      ok: true,
      role,
      self: { name: self.name, tags: self.tags, seat: seatId, human: humanId, tasks: localCounts },
      overall,
      counts: {
        total: devices.length,
        configured: configured.length + 1,
        online: online + 1,
        degraded,
        offline,
        unconfigured: peerRows.length - configured.length,
      },
      peers: devices,
      routes: routingTable().map((row) => ({
        owner: row.owner,
        ownerName: row.ownerName,
        why: row.why,
        keywords: row.keywords.slice(0, 8),
      })),
      tasks: {
        recent: records.slice(0, 12),
        open: records.filter((record) => record.status !== 'done').length,
      },
      mailbox: {
        // Only a dialled Host has answers waiting for an upstream; on a dialling
        // Host its own outbox is noise and must not light the badge.
        outbox: heartbeat ? (await readOutbox(500)).length : 0,
        channelSessionId,
        fanout: [...channelHandles.keys()],
        dialled: Boolean(heartbeat),
      },
      room: roomSnapshot(),
      ledgerPath,
      updatedAt: new Date().toISOString(),
    }
  }

  // ---------------------------------------------------------------- delegate

  /** Pick the peer a delegated task goes to. */
  function resolvePeer(requested) {
    const wanted = String(requested ?? '').trim()
    const enabled = peers.filter((peer) => peer.enabled && peer.host)
    if (wanted) {
      const exact = enabled.find((peer) => peer.id === wanted || peer.name === wanted)
      if (!exact) throw new Error(`没有名为 ${wanted} 的在线设备；可选：${enabled.map((peer) => peer.id).join(', ') || '（无）'}`)
      return exact
    }
    if (enabled.length === 1) return enabled[0]
    throw new Error(`共 ${enabled.length} 台设备可用，请用 peer 参数指定：${enabled.map((peer) => peer.id).join(', ')}`)
  }

  /** Run one headless task on a peer and return its final answer. */
  async function delegate({ peer: requested, task, sessionId }) {
    const target = resolvePeer(requested)
    const text = String(task ?? '').trim()
    if (!text) throw new Error('任务内容为空')
    const parts = []
    if (target.workspace) parts.push(`cd ${shellQuote(target.workspace)} &&`)
    if (target.dshHome) parts.push(`DSH_HOME=${shellQuote(target.dshHome)}`)
    parts.push(target.dshBin, '--profile', 'headless')
    if (sessionId) parts.push('--session-id', shellQuote(sessionId))
    parts.push('--approval-policy', 'never', '--json', '-')
    const command = `bash -lc ${shellQuote(parts.join(' '))}`
    const result = await sshExec(target, command, { stdin: `${text}\n`, timeoutMs: delegateTimeoutMs })
    const events = []
    for (const line of result.stdout.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('{')) continue
      try { events.push(JSON.parse(trimmed)) } catch { /* partial line */ }
    }
    const session = events.find((event) => event.type === 'session')
    const final = events.filter((event) => event.type === 'final').pop()
    const reason = final?.reason?.kind ?? null
    const answer = typeof final?.text === 'string' ? final.text : ''
    if (!answer) {
      const detail = result.stderr.split('\n').filter(Boolean).slice(-2).join(' ') || `ssh exit ${result.code ?? '?'}`
      throw new Error(`远端未返回结论（${detail}）`)
    }
    return {
      peer: target.id,
      peerName: target.name,
      sessionId: session?.sessionId ?? sessionId ?? null,
      reason,
      text: answer,
      latencyMs: result.ms,
    }
  }

  // ---------------------------------------------------------------- mailbox

  /**
   * Talking to a *live* session cannot go over HTTP here: the peer Host's browser
   * authentication belongs to its own plugin, so a cookie is out of reach. Instead
   * both sides use a file mailbox inside the Host process: SSH appends a line, the
   * running plugin drains it and calls `agent.followup()`, which lands in the
   * conversation as a user message — visible to the person watching that GUI.
   */
  // Both sides address the same path: the peer writes it over SSH as
  // "$HOME/.dsh-peer/...", so the reader must key off the process home rather
  // than DSH_HOME (an isolated home would otherwise never see the message).
  const mailboxDir = path.join(os.homedir(), '.dsh-peer')

  // ---------------------------------------------------------------- room state

  /**
   * One shared chat room. The hub is the only writer of `room.jsonl` (global seq);
   * every other seat pushes a `room-*` envelope into the hub's inbox and pulls the
   * room tail over SSH. That keeps the proven mailbox transport and adds one
   * authoritative transcript on top of it.
   *
   * Declared before anything that reads it, and after `mailboxDir`.
   */
  const roomEnabled = config.room?.enabled !== false
  // A device that joined by invitation keeps its seat in `seat.json`; the profile row is the
  // fallback, so a phone that scanned a QR identifies as the seat the hub made a token for.
  const enrolled = readEnrollment()
  // The invitation also carries the name the hub will show in its roster. A phone with no room
  // row of its own would otherwise introduce itself by its hostname ("localhost").
  if (enrolled?.name && !config.room?.name && !config.self?.name) self.name = String(enrolled.name)
  const seatId = String(enrolled?.seat ?? config.room?.seat ?? config.seat ?? self.name)
  const humanId = String(config.room?.human ?? 'human')
  const hubPeerId = String(config.room?.hubPeer ?? '')
  const isHub = String(config.role ?? 'local') === 'hub'
  // Adding a device is one invitation, whatever the device is: a phone, a laptop, a server.
  const enrollment = createEnrollment({
    mailboxDir,
    isHub,
    gatewayPort: config.room?.gatewayPort ?? 0,
    publicUrl: config.room?.gatewayPublicUrl ?? '',
    logger: ctx.logger,
  })
  const roomDir = path.join(mailboxDir, 'room')
  const hubRoom = isHub ? createRoom(roomDir, { seat: seatId, human: humanId }) : null
  if (hubRoom) {
    // Seed the directory so mentions can resolve: this seat plus anything configured.
    hubRoom.upsertSeat({ seat: seatId, name: config.room?.name ?? self.name, tags: self.tags, online: true, lastSeen: new Date().toISOString() })
    for (const seat of Array.isArray(config.room?.seats) ? config.room.seats : []) {
      if (seat?.seat) hubRoom.upsertSeat({ ...seat, humans: [humanId] })
    }
  }
  let saidHello = 0
  const cursorFile = path.join(mailboxDir, 'room-cursor.json')
  const roomCacheFile = path.join(mailboxDir, 'room-cache.jsonl')
  const roomCache = { seq: 0, messages: [], pending: [], seats: [] }

  /** Load the durable room mirror written by earlier pulls. */
  function loadRoomCache() {
    try {
      const text = readFileSync(roomCacheFile, 'utf8')
      const rows = []
      for (const line of text.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try { rows.push(JSON.parse(trimmed)) } catch { /* torn line */ }
      }
      rows.sort((left, right) => Number(left.seq) - Number(right.seq))
      roomCache.messages = rows.slice(-200)
      roomCache.pending = roomCache.messages.filter((row) => row.kind_of_message === 'approval' && row.approval?.status === 'awaiting')
      roomCache.seq = rows.length > 0 ? Number(rows[rows.length - 1].seq) : 0
    } catch {
      // First boot: nothing mirrored yet.
    }
  }
  if (roomEnabled && !isHub) loadRoomCache()
  const inboxFile = path.join(mailboxDir, 'inbox.jsonl')
  const outboxFile = path.join(mailboxDir, 'outbox.jsonl')
  const seenFile = path.join(mailboxDir, 'seen.json')

  /** Live channel agents, kept referenced so nothing collects them. */
  const channelHandles = new Map()
  let channelSessionId = String(config.channel?.sessionId ?? 'session-peer-channel')

  /** The Host's configured default route, when the service exposes one. */
  function defaultRoute() {
    // An explicitly configured route wins: a device whose host default names a provider
    // this machine has no key for would otherwise fail every turn with MISSING_CREDENTIAL.
    const pinned = config.channel?.provider && config.channel?.model
      ? { provider: String(config.channel.provider), model: String(config.channel.model) }
      : null
    if (pinned) return pinned
    try {
      const service = ctx.get('agentDefaultModel') ?? ctx.get('agentDefaultModel')
      if (!service) return undefined
      // The live service answers `currentSelection()`; keep the older shapes as
      // fallbacks so a different release still yields a route.
      const value = typeof service.currentSelection === 'function'
        ? service.currentSelection()
        : (typeof service.current === 'function' ? service.current() : service.current)
      const resolved = value && typeof value.then === 'function' ? undefined : value
      if (resolved?.provider && resolved?.model) {
        return {
          provider: resolved.provider,
          model: resolved.model,
          ...(resolved.reasoningEffort ? { reasoningEffort: resolved.reasoningEffort } : {}),
        }
      }
    } catch {
      // No default-model service, or it has not resolved yet.
    }
    return undefined
  }

  /**
   * The dedicated channel session: resumed when it already exists on disk, created
   * on first use. A stable id means the conversation with the other device is
   * always the same session, not a new one per message.
   */
  /**
   * A crashed or restarted Host can leave the channel's write lock behind, which
   * makes resume fail with "already owned by an active write handle". The lock is
   * ours to clear because this plugin is the only writer of its channel session.
   */
  async function clearStaleLock() {
    const root = path.join(dshHome(), 'sessions')
    let buckets = []
    try { buckets = await readdir(root) } catch { return }
    for (const bucket of buckets) {
      const dir = path.join(root, bucket, channelSessionId)
      try { await rm(path.join(dir, 'session.lock'), { force: true }) } catch { /* nothing to clear */ }
    }
  }

  /**
   * The channel id is a *projection* handle, not user data: when the store keeps a
   * half-registered entry after a failed resume (create then answers "already exists"
   * forever), moving to a fresh id is the honest repair. The room transcript lives in
   * room.jsonl and room-cache.jsonl, so nothing is lost by starting a new mirror session.
   */
  async function channelIdFile() {
    return path.join(mailboxDir, 'channel-id.txt')
  }

  async function loadChannelId() {
    try {
      const stored = (await readFile(await channelIdFile(), 'utf8')).trim()
      if (stored) return stored
    } catch { /* first run */ }
    return String(config.channel?.sessionId ?? 'session-peer-channel')
  }

  async function storeChannelId(id) {
    try {
      await mkdir(mailboxDir, { recursive: true })
      await writeFile(await channelIdFile(), id, 'utf8')
    } catch { /* best effort */ }
  }

  function nextChannelId(current) {
    const match = /^(.*?)(?:-(\d+))?$/.exec(current)
    const base = match?.[1] ?? current
    const index = match?.[2] ? Number(match[2]) + 1 : 2
    return `${base}-${index}`
  }

  /**
   * `registry.get()` / `resume()` / `create()` are documented to return an
   * AgentHandle, but the live registry also answers an Agent directly when a page
   * already owns the session. Accept both shapes, otherwise a channel that the
   * person has open in the GUI looks "unreachable" and every injection fails with
   * "already owned by an active write handle".
   */
  function asAgent(candidate) {
    if (!candidate) return null
    if (typeof candidate.followup === 'function') return candidate
    if (candidate.agent && typeof candidate.agent.followup === 'function') return candidate.agent
    return null
  }

  /**
   * Tell the agent living in the mirror session what that session is: a read-only
   * projection written by this plugin. Stray human input must not be executed, and
   * the room's own truth never comes from this session.
   */
  const MIRROR_PROMPT = [
    'This session is a **read-only mirror** written by the dsh-peer plugin: it holds the',
    'multi-device room transcript for offline reading. The room\'s authoritative copy lives',
    'in the hub\'s room.jsonl and in ~/.dsh-peer/room-cache.jsonl, never in this session.',
    '',
    'Rules for this session:',
    '- Messages written with the prefix `[房间 seq N · …]` are room messages mirrored here.',
    '- If you see a user message that does NOT start with `[房间 seq`, it is stray input',
    '  typed directly into this mirror. Do not act on it and do not run tools for it:',
    '  answer in one line that this is a read-only mirror and that the person should',
    '  speak in the floating-orb room panel instead.',
  ].join('\n')

  let mirrorNamed = false

  /** Rename the mirror session once, so the sidebar shows what it is. */
  async function nameMirrorSession() {
    if (mirrorNamed) return
    try {
      const sessions = ctx.get('sessions')
      const titles = ctx.get('sessionTitle')
      const session = sessions?.get?.(channelSessionId)
      if (session && titles?.rename) {
        titles.rename(session, '房间镜像 · 只读（dsh-peer）')
        mirrorNamed = true
      }
    } catch (error) {
      ctx.logger?.warn?.(`dsh-peer: 镜像会话命名失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async function channelAgent() {
    const registry = agentsService()
    if (!registry) throw new Error('这台设备没有 agents 服务')
    const cwd = String(config.channel?.cwd ?? process.cwd())
    const route = defaultRoute()
    // This plugin's own live agent wins: `registry.get()` can answer a row without an
    // Agent, and a second drain must not try to resume a session it already owns.
    const owned = asAgent(channelHandles.get(channelSessionId))
    if (owned) return owned
    const live = asAgent(registry.get(channelSessionId))
    if (live) { void nameMirrorSession(); return live }
    await clearStaleLock()
    let resumeFailure = null
    try {
      // The resume option is `resumeSessionId`, not `sessionId`.
      const resumed = asAgent(await registry.resume({
        resumeSessionId: channelSessionId,
        ...(route ? { agentOptions: route } : {}),
      }))
      if (resumed) {
        channelHandles.set(channelSessionId, resumed)
        void nameMirrorSession()
        void stamp('channel.stamp', `resumed ${channelSessionId} route=${route ? `${route.provider}/${route.model}` : 'default'}`)
        return resumed
      }
      void stamp('resume.stamp', 'resume returned no usable agent')
    } catch (error) {
      resumeFailure = error instanceof Error ? error.message : String(error)
      void stamp('resume.stamp', resumeFailure)
    }
    // `meta.cwd` decides which workspace bucket the session lives in. Without it
    // the store files the session under `_no-cwd`, which the page cannot open by
    // workspace, so the reader answers `session/not-found`.
    const options = {
      sessionId: channelSessionId,
      meta: { cwd },
      // The mirror's own agent is told what this session is before it is published.
      setup: (agentCtx) => {
        try {
          agentCtx.systemPrompt.section({ name: 'dsh-peer:room-mirror', order: 900, text: MIRROR_PROMPT })
        } catch (error) {
          ctx.logger?.warn?.(`dsh-peer: 镜像提示注册失败：${error instanceof Error ? error.message : String(error)}`)
        }
      },
    }
    if (route) options.agentOptions = route
    let created
    try {
      created = asAgent(await registry.create(options))
    } catch (error) {
      const text = String(error?.message ?? '')
      // "already owned" means a live handle holds the id: never touch the directory,
      // a delete there wedges the channel until a restart.
      if (/already owned|active write handle/i.test(text)) {
        throw new Error(`渠道会话 ${channelSessionId} 的写入锁仍被占用，需要重启 DSH 才能重建`)
      }
      // "already exists" after a failed resume means the store kept a half-registered
      // entry that no longer has a file. Deleting the directory used to leave the id
      // wedged forever, so instead move the mirror to a fresh id — it is a projection
      // and its history is already in room.jsonl / room-cache.jsonl.
      if (/already exists/i.test(text)) {
        channelSessionId = nextChannelId(channelSessionId)
        await storeChannelId(channelSessionId)
        void stamp('channel.stamp', `advanced to ${channelSessionId} (previous id was unresumable)`)
        created = asAgent(await registry.create({ ...options, sessionId: channelSessionId }))
      } else {
        throw error
      }
    }
    if (!created) throw new Error('创建渠道会话后没有拿到可用 Agent')
    channelHandles.set(channelSessionId, created)
    void nameMirrorSession()
    void stamp('channel.stamp', `created ${channelSessionId} route=${route ? `${route.provider}/${route.model}` : 'default'}`)
    return created
  }

  function agentsService() {
    try { return ctx.get('agents') } catch { return undefined }
  }

  /** Observability: prove a loop really ran, without needing an authenticated route. */
  async function stamp(name, detail) {
    try {
      await mkdir(mailboxDir, { recursive: true })
      await writeFile(path.join(mailboxDir, name), `${new Date().toISOString()} ${detail ?? ''}\n`, 'utf8')
    } catch {
      // A stamp is never worth failing over.
    }
  }

  /** Newest sessions on this Host, so a message can name its target. */
  async function recentSessions(limit = 8) {
    const root = path.join(dshHome(), 'sessions')
    const found = []
    let workspaces = []
    try { workspaces = await readdir(root) } catch { return found }
    for (const workspace of workspaces) {
      let entries = []
      try { entries = await readdir(path.join(root, workspace)) } catch { continue }
      for (const entry of entries) {
        const dir = path.join(root, workspace, entry)
        let stat
        try { stat = await statFile(path.join(dir, 'session.lock')) } catch {
          try { stat = await statFile(dir) } catch { continue }
        }
        found.push({ sessionId: entry, workspace, modified: stat.mtimeMs })
      }
    }
    return found.sort((left, right) => right.modified - left.modified).slice(0, limit)
  }

  /**
   * Put one message into a live session as a user turn.
   *
   * The source kind is what separates the two speakers structurally: a human
   * typing in the composer is recorded with `kind: "user"`, while every message
   * this plugin injects carries `kind: "peer"` plus the sending device. A reader
   * (or another plugin) therefore never has to guess from the text whether the
   * person interrupted or the link spoke.
   */
  async function injectLocal({ sessionId, text, from, source: sourceOverride, wake = true }) {
    const registry = agentsService()
    if (!registry) throw new Error('这台设备没有 agents 服务')
    // The channel owns its own session by default: it is created (or resumed) on
    // demand, so a peer message never depends on someone opening a conversation.
    let agent = sessionId ? asAgent(registry.get(sessionId)) : null
    if (!agent) agent = await channelAgent()
    const content = [{ type: 'text', text }]
    const source = sourceOverride ?? { kind: 'peer', device: from ?? self.name, channel: 'dsh-peer' }
    // `followup()` takes a complete UserMessage, not just `{ content, source }`.
    // A message without an id is written un-identified, and the Host then refuses
    // to reload the session ("event at seq N lacks an identified message"), which
    // corrupts the whole channel. Mirror the shape the prompt controller uses.
    const message = {
      id: randomUUID(),
      role: 'user',
      content,
      source,
    }
    if (wake) await agent.followup(message)
    // `inject` lands the text in the conversation without starting a turn: that is how
    // a reconnect digest reaches the agent without spending a model call.
    else if (typeof agent.inject === 'function') agent.inject(message)
    else await agent.followup(message)
    return { sessionId: channelSessionId, delivered: true }
  }

  /** Rows whose turn is already being started by another delivery path. */
  const inflightRoomSeqs = new Set()

  let draining = false

  /**
   * Drain whatever SSH (or a peer) appended to this Host's inbox.
   *
   * The interval is the primary trigger, but a composition reload can dispose it
   * without the plugin noticing, so `snapshot()` pumps this too: the orb polls the
   * state route, which means a page that is open keeps the channel alive.
   */
  async function drainInbox() {
    if (draining) return 0
    draining = true
    try {
      return await drainOnce()
    } finally {
      draining = false
    }
  }

  async function drainOnce() {
    void stamp('drain.stamp', 'tick')
    // Claim the queue by renaming it: SSH keeps appending to inbox.jsonl while this
    // batch is processed, and nothing appended during the swap can be lost. Clearing
    // the file before processing used to drop messages written in that window.
    const claimed = path.join(mailboxDir, 'inbox.processing.jsonl')
    try {
      await mkdir(mailboxDir, { recursive: true })
      await rename(inboxFile, claimed)
    } catch {
      return 0
    }
    let text = ''
    try { text = await readFile(claimed, 'utf8') } catch { text = '' }
    const lines = text.split('\n').map((line) => line.trim()).filter(Boolean)
    if (lines.length === 0) {
      await rm(claimed, { force: true })
      return 0
    }
    // Delivery is idempotent per envelope id: a retried or double-appended message
    // must appear once in the conversation, not twice.
    const inboxSeenFile = path.join(mailboxDir, 'inbox.seen.json')
    let inboxSeen = []
    try { inboxSeen = JSON.parse(await readFile(inboxSeenFile, 'utf8')) } catch { inboxSeen = [] }
    const seenInbox = new Set(Array.isArray(inboxSeen) ? inboxSeen : [])
    let delivered = 0
    for (let index = 0; index < lines.length; index += 1) {
      let message
      try { message = JSON.parse(lines[index]) } catch { continue }
      if (message?.id && seenInbox.has(message.id)) continue
      try {
        if (typeof message?.kind === 'string' && message.kind.startsWith('room-')) {
          await handleRoomEnvelope(message)
        } else {
          await injectLocal(message)
          if (message?.id) seenInbox.add(message.id)
        }
        delivered += 1
      } catch (error) {
        // Put this line back together with everything after it: a refused batch must
        // not drop the remaining messages.
        await appendFile(inboxFile, `${lines.slice(index).join('\n')}\n`, 'utf8')
        const failure = error instanceof Error ? error.message : String(error)
        void stamp('inject-error.stamp', failure)
        ctx.logger?.warn?.(`dsh-peer: 注入失败：${failure}`)
        break
      }
    }
    await rm(claimed, { force: true })
    try { await writeFile(inboxSeenFile, JSON.stringify([...seenInbox].slice(-500)), 'utf8') } catch { /* best effort */ }
    return delivered
  }

  /** Messages the other device left for us, newest last. */
  async function readOutbox(limit = 20) {
    let text = ''
    try { text = await readFile(outboxFile, 'utf8') } catch { return [] }
    const rows = []
    for (const line of text.split('\n').map((item) => item.trim()).filter(Boolean)) {
      try { rows.push(JSON.parse(line)) } catch { /* partial line */ }
    }
    return rows.slice(-limit)
  }
  async function replyToPeer({ text, sessionId, to }) {
    const record = { id: `msg-${Date.now().toString(36)}`, at: new Date().toISOString(), text: String(text ?? ''), sessionId: sessionId ?? null, to: to ?? null }
    await mkdir(mailboxDir, { recursive: true })
    await appendFile(outboxFile, `${JSON.stringify(record)}\n`, 'utf8')
    return record
  }

  /** Send one message into a peer's running conversation. */
  async function sayToPeer({ peer: requested, text, sessionId }) {
    const target = resolvePeer(requested)
    if (!String(text ?? '').trim()) throw new Error('消息为空')
    const record = JSON.stringify({ id: `msg-${Date.now().toString(36)}`, at: new Date().toISOString(), text: String(text), sessionId: sessionId ?? null, from: self.name })
    const result = await sshExec(target, 'mkdir -p "$HOME/.dsh-peer" && cat >> "$HOME/.dsh-peer/inbox.jsonl"', {
      stdin: `${record}\n`,
      timeoutMs: 20_000,
    })
    if (!result.ok) throw new Error(`投递失败：${result.stderr.split('\n').filter(Boolean).slice(-1)[0] ?? 'ssh 失败'}`)
    return { peer: target.id, peerName: target.name, delivered: true }
  }

  /** Collect the peer's outbox and drop those answers into our own conversation. */
  async function pullOutbox(peer) {
    const result = await sshExec(peer, 'cat "$HOME/.dsh-peer/outbox.jsonl" 2>/dev/null', { timeoutMs: 15_000 })
    if (!result.ok) return 0
    const lines = result.stdout.split('\n').map((item) => item.trim()).filter(Boolean)
    let seen = new Set()
    try { seen = new Set(JSON.parse(await readFile(seenFile, 'utf8'))) } catch { seen = new Set() }
    let delivered = 0
    let blocked = false
    for (const line of lines) {
      let message
      try { message = JSON.parse(line) } catch { continue }
      if (!message?.id || seen.has(message.id)) continue
      try {
        await injectLocal({ text: `[远端 DSH · ${peer.name}] ${message.text}`, sessionId: message.sessionId, from: peer.name })
        seen.add(message.id)
        delivered += 1
      } catch {
        blocked = true
        break
      }
    }
    if (delivered > 0) {
      await mkdir(mailboxDir, { recursive: true })
      await writeFile(seenFile, JSON.stringify([...seen].slice(-500)), 'utf8')
    }
    // Archive and clear the peer's outbox whenever this read got through, even when
    // nothing was new: otherwise already-collected answers keep the peer's unread
    // badge lit forever, which is exactly what "badge does not match reality" looks like.
    if (!blocked) {
      await sshExec(peer, [
        'mkdir -p "$HOME/.dsh-peer"',
        'test -s "$HOME/.dsh-peer/outbox.jsonl" && cat "$HOME/.dsh-peer/outbox.jsonl" >> "$HOME/.dsh-peer/outbox.delivered.jsonl"',
        ': > "$HOME/.dsh-peer/outbox.jsonl"',
      ].join('; '), { timeoutMs: 15_000 })
    }
    return delivered
  }

  // ---------------------------------------------------------------- room
  // (state declared above, next to the snapshot that reads it)

  function hubPeer() {
    const peer = peers.find((candidate) => candidate.id === hubPeerId)
    if (!peer) throw new Error(`未配置 room.hubPeer（当前 ${hubPeerId || '空'}）`)
    return peer
  }

  /** Push one `room-*` envelope into the hub's inbox (spoke side). */
  // ---- room gateway client state: declared before postToHub reads it ----
  const gatewayClient = { socket: null, connected: false, retry: null, url: '' }

  /**
   * A device that was enrolled (by QR or by pasting the join line) keeps its seat here.
   * The file wins over the profile config, so joining never means editing YAML by hand.
   */
  function readEnrollment() {
    try {
      const raw = readFileSync(path.join(mailboxDir, 'seat.json'), 'utf8')
      const value = JSON.parse(raw)
      if (!value || typeof value !== 'object') return null
      if (!value.url || !value.seat || !value.token) return null
      return value
    } catch {
      return null
    }
  }

  async function postToHub(envelope) {
    // A seat that joined over the WebSocket gateway posts there; SSH is for a spoke that
    // has no socket open.
    if (gatewayClient.connected && gatewayClient.socket) {
      // The gateway speaks the room protocol directly: an SSH envelope named `room-post`
      // is the same thing as a `post` frame.
      const message = { ...envelope, seat: seatId }
      if (message.kind === 'room-post') message.kind = 'post'
      if (message.kind === 'room-hello') return
      gatewayClient.socket.send(JSON.stringify(message))
      return
    }
    const peer = hubPeer()
    const line = `${JSON.stringify({ ...envelope, seat: seatId, at: new Date().toISOString() })}\n`
    const result = await sshExec(peer, 'mkdir -p "$HOME/.dsh-peer" && cat >> "$HOME/.dsh-peer/inbox.jsonl"', {
      stdin: line,
      timeoutMs: 15_000,
    })
    if (!result.ok) throw new Error(`投递到 hub 失败：${result.stderr.split('\n').filter(Boolean).slice(-1)[0] ?? 'ssh 失败'}`)
  }

  /** Read the hub's room tail (spoke side). */
  async function readRemoteRoom(limit = 160) {
    const peer = hubPeer()
    const result = await sshExec(peer, `tail -n ${limit} "$HOME/.dsh-peer/room/room.jsonl" 2>/dev/null`, { timeoutMs: 15_000 })
    if (!result.ok) throw new Error('读取房间失败')
    const rows = []
    for (const line of result.stdout.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try { rows.push(JSON.parse(trimmed)) } catch { /* torn line */ }
    }
    return rows.sort((left, right) => Number(left.seq) - Number(right.seq))
  }

  function readCursor() {
    try { return Number(JSON.parse(readFileSync(cursorFile, 'utf8')).lastSeq) || 0 } catch { return 0 }
  }

  async function writeCursor(seq) {
    await mkdir(mailboxDir, { recursive: true })
    await writeFile(cursorFile, JSON.stringify({ lastSeq: seq, at: new Date().toISOString() }), 'utf8')
  }

  const hasRecipients = (row) => Array.isArray(row.to) && row.to.length > 0

  const addressedTo = (row, seat) => {
    const to = Array.isArray(row.to) ? row.to : []
    return to.includes('@all') || to.includes(seat) || row.from?.seat === seat
  }

  /** Header the receiving agent sees, so it knows who spoke and at which seq. */
  function roomHeader(row) {
    const who = row.from?.kind === 'human' ? `${row.from.human ?? humanId} · @${row.from.seat ?? '?'}` : `${row.from?.seat ?? '设备'}`
    // A delegated/task row expects an answer: tell the agent how to make it come back.
    const hint = row.kind_of_message === 'delegate' || row.kind_of_message === 'task'
      ? `（完成或回复时用 peer_room post，kind=reply、ref=${row.seq}，这样请求方会被唤醒）`
      : ''
    return `[房间 seq ${row.seq} · ${who}]${hint}`
  }

  /**
   * A reply that answers a request I made may wake me once — but only when that
   * request was real work (`delegate`/`task`). Waking on a reply to plain chat turned
   * the room into an agent ping-pong: two seats answered each other every few seconds.
   */
  function answersMyRequest(row, rows) {
    if (row.kind_of_message !== 'reply' || !row.ref) return false
    const request = rows.find((item) => Number(item.seq) === Number(row.ref))
    if (!request) return false
    if (request.kind_of_message !== 'delegate' && request.kind_of_message !== 'task') return false
    return request.from?.seat === seatId && (request.to ?? []).includes(row.from?.seat)
  }

  /**
   * The agent answers inside its own session; unless it remembers to call peer_room,
   * the room never sees that answer. Mirror the final assistant text back to the room
   * when a room-triggered turn ends, so "the device replied" is visible to everyone.
   */
  let lastInjected = null
  let lastAnswerText = ''

  async function postAnswer({ seq, to, text }) {
    const trimmed = String(text ?? '').slice(0, 4000)
    if (!trimmed) return
    if (isHub) {
      // Skip when this seat already spoke after the request: the agent posting its own
      // answer (with or without ref) must not be followed by a second copy.
      const spokeAfter = hubRoom.read(Number(seq), 200, null)
        .some((row) => row.from?.seat === seatId && Number(row.seq) > Number(seq)
          && (row.kind_of_message === 'reply' || row.kind_of_message === 'chat'))
      if (spokeAfter) return
      hubRoom.append({ from: { kind: 'device', seat: seatId }, to: [to], kind_of_message: 'reply', text: trimmed, ref: seq })
      return
    }
    // A spoke cannot see this locally: ask the hub before posting a second copy.
    try {
      const rows = await readRemoteRoom()
      const spokeAfter = rows.some((row) => row.from?.seat === seatId && Number(row.seq) > Number(seq)
        && (row.kind_of_message === 'reply' || row.kind_of_message === 'chat'))
      if (spokeAfter) return
    } catch { /* fall through and post */ }
    await postToHub({
      kind: 'room-post',
      from: { kind: 'device', seat: seatId },
      to: [to],
      kind_of_message: 'reply',
      text: trimmed,
      ref: seq,
    })
  }

  /** Subscribe to committed session events; returns the disposer. */
  function attachRoomMirror(pluginCtx) {
    if (typeof pluginCtx?.on !== 'function') return undefined
    return pluginCtx.on('session/event', (session, event) => {
      try {
        if (session?.id !== channelSessionId) return
        if (event?.type === 'assistant/message') {
          const parts = event.data?.message?.content ?? event.data?.content ?? []
          const text = Array.isArray(parts)
            ? parts.filter((part) => part?.type === 'text').map((part) => part.text).join('\n').trim()
            : ''
          if (text) lastAnswerText = text
          return
        }
        if (event?.type === 'turn/end') {
          const pending = lastInjected
          const answer = lastAnswerText
          lastAnswerText = ''
          if (!pending || !answer) return
          lastInjected = null
          void postAnswer({ seq: pending.seq, to: pending.fromSeat ?? seatId, text: answer })
            .catch((error) => ctx.logger?.warn?.(`dsh-peer: 回写房间失败：${error instanceof Error ? error.message : String(error)}`))
        }
      } catch {
        // A mirror failure must never disturb the session.
      }
    })
  }
  async function pullRoom(rowsOverride) {
    if (!roomEnabled) return 0
    // Announce this seat so the hub's directory can resolve `@名字` mentions. A seat that
    // joined over the WebSocket gateway has already said hello there.
    if (!isHub && !gatewayClient?.connected && Date.now() - saidHello > 300_000) {
      saidHello = Date.now()
      void postToHub({ kind: 'room-hello', name: config.room?.name ?? self.name, tags: self.tags, online: true })
        .catch(() => { saidHello = 0 })
    }
    let rows
    if (Array.isArray(rowsOverride)) {
      rows = rowsOverride
    } else if (isHub) {
      rows = hubRoom.read(0, 160, null).sort((left, right) => Number(left.seq) - Number(right.seq))
    } else {
      try { rows = await readRemoteRoom() } catch { return 0 }
    }
    const cursor = readCursor()
    let delivered = 0
    let maxSeq = cursor
    // Dedupe against everything already mirrored, including rows written by an
    // earlier pull that this in-memory list has not reloaded yet.
    const known = new Set(roomCache.messages.map((row) => row.seq))
    try {
      const mirrored = readFileSync(roomCacheFile, 'utf8')
      for (const line of mirrored.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try { known.add(JSON.parse(trimmed).seq) } catch { /* torn line */ }
      }
    } catch {
      // No mirror yet.
    }
    const cacheLines = []
    // Reconnect rule: after a long gap the room is NOT replayed message by message.
    // One quiet digest goes into the conversation (no turn), and the next message
    // that actually addresses this seat is what wakes it.
    const unreached = rows.filter((row) => {
      const seq = Number(row.seq) || 0
      return seq > cursor && addressedTo(row, seatId) && row.from?.seat !== seatId
        && row.kind_of_message !== 'grant' && row.kind_of_message !== 'refused' && row.kind_of_message !== 'approval'
    })
    const gap = unreached.length > 8
    if (gap) {
      const first = unreached[0]
      const last = unreached[unreached.length - 1]
      try {
        await injectLocal({
          text: `[房间补记] 你离线期间房间有 ${unreached.length} 条与你相关的消息（seq ${first.seq}–${last.seq}）。这次不逐条唤醒；需要细节用 peer_room read 补读。`,
          sessionId: null,
          from: 'room',
          wake: false,
          source: { kind: 'system', via: 'room-digest' },
        })
      } catch { /* digest is best effort */ }
    }
    for (const row of rows) {
      const seq = Number(row.seq) || 0
      if (!seq || !hasRecipients(row)) continue
      if (!known.has(seq)) cacheLines.push(row)
      if (seq <= cursor) continue
      if (inflightRoomSeqs.has(seq)) continue
      maxSeq = Math.max(maxSeq, seq)
      if (gap) continue
      if (!addressedTo(row, seatId)) continue
      // A broadcast is never echoed back to its own seat, but an explicit message from
      // the person to this very seat (they picked "本机" in their own panel) is a real
      // request and must wake the agent here.
      if (row.from?.seat === seatId) {
        // A person's @all that includes this seat is a request to answer, not an echo.
        const selfAddressed = (row.to ?? []).includes(seatId)
        if (!(selfAddressed && row.from?.kind === 'human')) continue
      }
      // Wake policy: only a human message, or an explicitly delegated/task row, may
      // spend a turn here. A device's chat/reply to a person is mirrored for display
      // but must not wake another device's agent — otherwise two agents ping-pong.
      const wake = row.from?.kind === 'human'
        || row.kind_of_message === 'delegate'
        || row.kind_of_message === 'task'
        || (config.room?.replyWakes === true && answersMyRequest(row, rows))
      if (!wake) continue
      if (row.kind_of_message === 'grant' || row.kind_of_message === 'refused' || row.kind_of_message === 'approval') continue
      const text = `${roomHeader(row)} ${row.text}`
      const source = row.from?.kind === 'human'
        ? { kind: 'human', human: row.from.human ?? humanId, via: 'room', seq, seat: row.from.seat }
        : { kind: 'peer', device: row.from?.seat ?? 'peer', via: 'room', seq }
      try {
        inflightRoomSeqs.add(seq)
        await injectLocal({ text, sessionId: null, from: row.from?.seat ?? humanId, source })
        // Remember who asked, so the answer can be written back to the room with ref.
        lastInjected = { seq, fromSeat: row.from?.seat ?? seatId }
        delivered += 1
      } catch {
        break
      } finally {
        inflightRoomSeqs.delete(seq)
      }
    }
    // Durable local mirror: the session only records what woke it (each wake is a
    // model turn, so mirroring everything there would cost one turn per message).
    // The cache file is what makes the room readable while the link is down. Rewrite it
    // from a map rather than appending, so a row that changes (an approval decision)
    // replaces its old version instead of being skipped as "already known".
    const merged = new Map(roomCache.messages.map((row) => [Number(row.seq), row]))
    for (const row of rows) if (hasRecipients(row)) merged.set(Number(row.seq), row)
    const mergedRows = [...merged.values()].sort((left, right) => Number(left.seq) - Number(right.seq))
    await mkdir(mailboxDir, { recursive: true })
    await writeFile(roomCacheFile, mergedRows.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8')
    if (maxSeq > cursor) await writeCursor(maxSeq)
    roomCache.messages = mergedRows.slice(-200)
    roomCache.seq = Math.max(maxSeq, roomCache.seq)
    roomCache.pending = roomCache.messages.filter((row) => row.kind_of_message === 'approval' && row.approval?.status === 'awaiting')
    return delivered
  }

  /**
   * Mentions in the text decide the recipients, in the order they were typed.
   * `@all` expands to every online seat; a name matches a seat id or its display
   * name; the local seat is addressable too.
   */
  function parseMentions(text, seats) {
    const source = String(text ?? '')
    // Match seat names by prefix after `@` rather than by splitting on whitespace:
    // a display name like "工作机" contains a space and used to be cut to "本机".
    const candidates = [
      { token: 'all', id: '@all' },
      ...seats.map((seat) => ({ token: seat.name, id: seat.seat })),
      ...seats.map((seat) => ({ token: seat.seat, id: seat.seat })),
    ]
      .filter((candidate) => candidate.token)
      .sort((left, right) => String(right.token).length - String(left.token).length)

    const hits = []
    let index = 0
    while (index < source.length) {
      const at = source.indexOf('@', index)
      if (at < 0) break
      const rest = source.slice(at + 1)
      const best = candidates.find((candidate) => rest.toLowerCase().startsWith(String(candidate.token).toLowerCase()))
      if (best) {
        if (!hits.includes(best.id)) hits.push(best.id)
        index = at + 1 + String(best.token).length
      } else {
        index = at + 1
      }
    }
    return hits
  }

  /** Resolve the recipients of one message: explicit mentions win, else the picker. */
  /**
   * Resolve who receives one message and whether it is a broadcast.
   *
   * `@all` and `@a @b @c` mean different things on purpose:
   *  - `@all` broadcasts: one row, every online seat receives it at the same time, no ordering;
   *  - explicit mentions deliver in the order typed, one seat at a time.
   */
  function resolveRecipients(entry) {
    const seats = hubRoom ? hubRoom.seats() : []
    const mentioned = parseMentions(entry.text, seats)
    const picked = Array.isArray(entry.to) ? entry.to : entry.to ? [entry.to] : []
    const ordered = []
    for (const id of [...mentioned, ...picked]) {
      if (!ordered.includes(id)) ordered.push(id)
    }
    if (ordered.includes('@all')) {
      // A person's @all reaches every online seat, including the one they are typing
      // from: "@all 报到" means everyone answers, this machine too. A device's @all
      // still excludes its own seat, or it would wake itself in a loop.
      const senderSeat = entry.from?.seat
      const fromHuman = entry.from?.kind === 'human'
      const online = seats
        .filter((seat) => seat.online !== false && (fromHuman || seat.seat !== senderSeat))
        .map((seat) => seat.seat)
      return { recipients: online.length > 0 ? online : [seatId], broadcast: true }
    }
    return { recipients: ordered.length > 0 ? ordered : [seatId], broadcast: false }
  }

  const dispatchFile = path.join(mailboxDir, 'room-dispatch.json')

  // ---- room gateway client: a phone joins the hub over one outbound WebSocket ----
  function startGatewayClient() {
    if (isHub) return null
    const enrolled = readEnrollment()
    const url = String(enrolled?.url ?? config.room?.gatewayUrl ?? '')
    if (!url) return null
    let parsed
    try { parsed = new URL(url) } catch { return null }
    gatewayClient.url = url
    const token = String(enrolled?.token ?? config.room?.gatewayToken ?? '')
    const schedule = (delay = 5000) => {
      if (gatewayClient.retry) return
      gatewayClient.retry = setTimeout(() => { gatewayClient.retry = null; connect() }, delay)
    }
    const connect = async () => {
      if (stopped) return
      try {
        const socket = await wsConnect({
          host: parsed.hostname,
          port: Number(parsed.port || (parsed.protocol === 'wss:' ? 443 : 80)),
          path: `${parsed.pathname || '/'}${parsed.search || ''}`,
          secure: parsed.protocol === 'wss:',
        })
        gatewayClient.socket = socket
        socket.on('message', (text) => {
          let message
          try { message = JSON.parse(text) } catch { return }
          if (message.kind === 'hello-ack') {
            gatewayClient.connected = true
            void stamp('gateway.stamp', `client joined ${gatewayClient.url} seat=${seatId}`)
            socket.send(JSON.stringify({ kind: 'pull', since: readCursor() }))
            return
          }
          if (message.kind === 'posted') return
          if (message.kind === 'refused') {
            ctx.logger?.warn?.(`dsh-peer: gateway refused ${message.reason}`)
            return
          }
          if (message.kind === 'row' && message.row) { void pullRoom([message.row]).catch(() => {}) ; return }
          if (message.kind === 'rows' && Array.isArray(message.rows)) { void pullRoom(message.rows).catch(() => {}) }
        })
        socket.on('close', () => {
          gatewayClient.connected = false
          gatewayClient.socket = null
          schedule()
        })
        socket.send(JSON.stringify({
          kind: 'hello',
          seat: seatId,
          name: config.room?.name ?? self.name,
          human: humanId,
          token,
        }))
      } catch (error) {
        ctx.logger?.warn?.(`dsh-peer: gateway connect failed ${error instanceof Error ? error.message : String(error)}`)
        schedule(10_000)
      }
    }
    void connect()
    return gatewayClient
  }

  function stopGatewayClient() {
    if (gatewayClient.retry) { clearTimeout(gatewayClient.retry); gatewayClient.retry = null }
    try { gatewayClient.socket?.close() } catch { /* gone */ }
    gatewayClient.socket = null
    gatewayClient.connected = false
  }

  // ---- room gateway: a phone cannot dial SSH, so it joins over one outbound WebSocket ----
  // Frames are documented in docs/phone-seat.md.
  const gateway = { server: null, clients: new Set(), rtt: new Map() }

  function gatewayBroadcast(row) {
    if (!gateway.clients.size || !row) return
    const frame = JSON.stringify({ kind: 'row', row })
    for (const client of gateway.clients) {
      // A socket does not need its own message echoed back; it already has the seq.
      if (client.seat && client.seat === row.from?.seat) continue
      try { client.send(frame) } catch { gateway.clients.delete(client) }
    }
  }

  function tokenMatches(expected, given) {
    if (typeof expected !== 'string' || typeof given !== 'string' || !expected || !given) return false
    const a = createHash('sha256').update(expected).digest()
    const b = createHash('sha256').update(given).digest()
    return a.length === b.length && timingSafeEqual(a, b)
  }

  /** Start the WebSocket room gateway (hub only). Returns the server, or null when off. */
  function startRoomGateway() {
    if (!isHub || gateway.server) return gateway.server
    const port = Number(config.room?.gatewayPort ?? 0)
    if (!port) return null
    const bind = String(config.room?.gatewayBind ?? '127.0.0.1')
    const seatTokens = config.room?.seatTokens ?? {}
    const sharedToken = config.room?.gatewayToken

    const server = http.createServer((_req, res) => {
      res.writeHead(426, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('dsh-peer room gateway speaks WebSocket only\n')
    })
    server.on('error', (error) => ctx.logger?.warn?.(`dsh-peer: gateway ${error.message}`))
    server.on('upgrade', (request, socket) => {
      const connection = upgradeToWebSocket(request, socket)
      if (!connection) return
      let seat = null
      let authed = false
      const send = (payload) => connection.send(JSON.stringify(payload))
      const helloTimer = setTimeout(() => connection.close(), 10_000)
      connection.on('close', () => {
        clearTimeout(helloTimer)
        gateway.clients.delete(connection)
        if (seat && hubRoom) {
          try { hubRoom.upsertSeat({ seat, online: false, lastSeen: new Date().toISOString() }) } catch { /* home gone */ }
        }
      })
      connection.on('message', async (raw) => {
        let message
        try { message = JSON.parse(raw) } catch { return }
        if (!message || typeof message !== 'object') return
        if (message.kind === 'hello') {
          const expected = seatTokens[message.seat] ?? sharedToken
          let accepted = tokenMatches(expected, message.token)
          if (!accepted) {
            // A device that just scanned an invite presents a token the config has never seen.
            const issued = await enrollment.tokenFor(String(message.seat), String(message.token))
            accepted = issued.ok
          }
          if (!accepted) {
            // A refused join has to leave a trace: a token is not logged, its provenance is.
            void stamp('auth.stamp', `refused seat=${String(message.seat)} configured=${expected ? 'yes' : 'no'} token=${message.token ? 'sent' : 'missing'}`)
            send({ kind: 'refused', reason: 'bad-token' })
            connection.close()
            return
          }
          seat = String(message.seat)
          authed = true
          clearTimeout(helloTimer)
          hubRoom.upsertSeat({ seat, name: message.name ?? seat, online: true, lastSeen: new Date().toISOString() })
          connection.seat = seat
          gateway.clients.add(connection)
          void stamp('gateway.stamp', `hello seat=${seat}`)
          send({ kind: 'hello-ack', seat, seq: hubRoom.lastSeq(), seats: hubRoom.seats() })
          // One round trip on join, then a slow pulse: the panel says how far away a seat is.
          const pingTimer = setInterval(() => { try { send({ kind: 'ping', ts: Date.now() }) } catch { /* gone */ } }, 25_000)
          send({ kind: 'ping', ts: Date.now() })
          connection.on('close', () => clearInterval(pingTimer))
          return
        }
        if (!authed) { send({ kind: 'refused', reason: 'hello-required' }); return }
        if (message.kind === 'ping') { send({ kind: 'pong', ts: message.ts }); return }
        if (message.kind === 'pong') {
          if (seat && Number.isFinite(Number(message.ts))) gateway.rtt.set(seat, Math.max(0, Date.now() - Number(message.ts)))
          return
        }
        if (message.kind === 'pull') {
          send({ kind: 'rows', rows: hubRoom.read(Number(message.since ?? 0), 200, null) })
          return
        }
        if (message.kind === 'post') {
          // The seat that speaks over the socket keeps the identity it declared: a device
          // replying is a device, not the person. Trusting `from.seat` would let any seat
          // post as another, so the connection's seat always wins.
          const sender = message.from?.kind === 'device'
            ? { kind: 'device', seat }
            : { kind: 'human', human: humanId, seat }
          void postHuman({
            from: sender,
            to: Array.isArray(message.to) && message.to.length ? message.to : [seatId],
            kind_of_message: message.kind_of_message ?? 'chat',
            text: String(message.text ?? ''),
            thread: message.thread,
            ref: message.ref,
          }).then((record) => send({ kind: 'posted', seq: record?.seq ?? null }))
            .catch((error) => send({ kind: 'refused', reason: String(error?.message ?? error) }))
        }
      })
    })
    server.listen(port, bind)
    gateway.server = server
    void stamp('gateway.stamp', `listening ${bind}:${port}`)
    return server
  }

  function readDispatch() {
    try { return JSON.parse(readFileSync(dispatchFile, 'utf8')) } catch { return null }
  }

  async function writeDispatch(queue) {
    await mkdir(mailboxDir, { recursive: true })
    await writeFile(dispatchFile, JSON.stringify(queue), 'utf8')
  }

  /**
   * Append the next recipient's row for a queued message: `@a @b` must reach them one
   * after another, so the next row waits for the current seat to answer or a timeout.
   */
  async function advanceDispatch() {
    const queue = readDispatch()
    if (!queue) return
    const answered = hubRoom.read(queue.baseSeq ?? 0, 200, null)
      .some((row) => row.from?.seat === queue.current && Number(row.seq) > (queue.baseSeq ?? 0))
    if (!answered && Date.now() < Number(queue.deadline ?? 0)) return
    const next = queue.remaining?.[0]
    if (!next) { await rm(dispatchFile, { force: true }); return }
    const record = hubRoom.append({
      from: queue.from,
      to: [next],
      kind_of_message: queue.kind_of_message ?? 'chat',
      text: queue.text,
      ...(queue.thread ? { thread: queue.thread } : {}),
      ...(queue.group ? { group: queue.group } : {}),
      ...(queue.part ? { part: Number(queue.part) + 1 } : {}),
      ...(queue.parts ? { parts: queue.parts } : {}),
    })
    await writeDispatch({
      ...queue,
      remaining: queue.remaining.slice(1),
      current: next,
      baseSeq: record.seq,
      part: Number(queue.part ?? 1) + 1,
      deadline: Date.now() + 45_000,
    })
  }

  /** Hub side: append one room row, gating device-to-device delegation. */
  function appendRoom(entry) {
    if (!hubRoom) throw new Error('本机不是 hub')
    const from = entry.from ?? { kind: 'human', human: humanId, seat: seatId }
    // Loop brake: a device may not fill the room with chat/reply. Five in a minute is
    // already a conversation; more means two agents are answering each other.
    if (from.kind === 'device' && (entry.kind_of_message === 'chat' || entry.kind_of_message === 'reply')) {
      const windowMs = 60_000
      const recent = hubRoom.read(0, 200, null)
        .filter((row) => row.from?.seat === from.seat && row.kind_of_message !== 'refused'
          && Date.now() - Date.parse(row.at) < windowMs)
      if (recent.length >= 5) {
        hubRoom.append({ from, to: entry.to, kind_of_message: 'refused', text: `${from.seat} 发言过快（60 秒内 ${recent.length} 条），已拦截` })
        throw new Error('ROOM_RATE_LIMIT')
      }
    }
    // One answer per request per seat. The auto-mirror and the agent's own post can
    // race, so the hub is the single place that drops the second copy.
    if (from.kind === 'device' && entry.kind_of_message === 'reply' && entry.ref !== undefined) {
      const duplicate = hubRoom.read(Math.max(1, Number(entry.ref)), 300, null)
        .some((row) => row.from?.seat === from.seat && Number(row.ref) === Number(entry.ref) && row.kind_of_message === 'reply')
      if (duplicate) return null
    }
    // `delegate` and `task` both wake the target, so both are command power: a device
    // must not reach either one without a grant, or the approval card is decorative.
    if ((entry.kind_of_message === 'delegate' || entry.kind_of_message === 'task') && from.kind === 'device') {
      const target = (entry.to ?? [])[0]
      const grant = hubRoom.findGrant({ grantee: from.seat, target, scope: entry.thread ? `thread:${entry.thread}` : undefined })
      if (!grant) {
        hubRoom.append({
          from, to: entry.to, kind_of_message: 'refused',
          text: `${from.seat} 试图指派 ${target}（未授权）`,
        })
        throw new Error(`DELEGATE_NOT_GRANTED：${from.seat} → ${target} 无有效授权`)
      }
      if (Number(entry.hop ?? 1) > Number(grant.maxHops ?? 1)) throw new Error('DELEGATE_HOP_EXCEEDED')
      hubRoom.useGrant(grant)
    }
    const record = hubRoom.append({ ...entry, from })
    if (record) gatewayBroadcast(record)
    return record
  }

  /** Hub side: decide an approval and issue the grant. */
  function decideApprovalOnHub({ seq, decision, scope, maxUses }) {
    if (!hubRoom) throw new Error('本机不是 hub')
    const rows = hubRoom.read(0, 400, null)
    const row = rows.find((item) => Number(item.seq) === Number(seq))
    if (!row?.approval) throw new Error(`找不到待审 seq ${seq}`)
    const allowed = decision !== 'deny'
    const updated = hubRoom.decideApproval(seq, {
      status: allowed ? 'approved' : 'denied',
      decidedBy: `human:${humanId}`,
      decidedAt: new Date().toISOString(),
      decision,
    })
    if (!allowed) {
      hubRoom.append({ from: { kind: 'human', human: humanId, seat: seatId }, to: [row.from?.seat], kind_of_message: 'refused', text: `你拒绝了 ${row.from?.seat} 指挥 ${row.approval.target}`, ref: seq })
      return { seq, status: 'denied' }
    }
    const grant = hubRoom.appendGrant({
      grantee: row.from?.seat,
      target: row.approval.target,
      scope: scope ?? `thread:${row.thread ?? row.approval.thread}`,
      maxUses: Number(maxUses ?? (decision === 'allow-thread' ? 3 : 1)),
      maxHops: 1,
      uses: 0,
      state: 'active',
      decidedBy: `human:${humanId}`,
      approvalSeq: seq,
    })
    // Approving must not depend on the asking turn still being alive: a restart kills
    // the blocked tool call, so the hub issues the delegation itself and consumes the
    // use here. The target is woken by this row; the asker is woken by the reply.
    const delegation = hubRoom.append({
      from: { kind: 'device', seat: row.from?.seat },
      to: [row.approval.target],
      kind_of_message: 'delegate',
      text: row.approval.text || row.approval.reason || '',
      ...(row.thread ?? row.approval.thread ? { thread: row.thread ?? row.approval.thread } : {}),
      hop: 1,
    })
    hubRoom.useGrant(grant)
    return { seq, status: 'approved', grant, delegationSeq: delegation.seq }
  }

  /** Hub side: drain one `room-*` envelope that a seat pushed into the inbox. */
  /** Post a human message, expanding mentions and queueing multi-seat delivery. */
  async function postHuman(entry) {
    const { recipients, broadcast } = resolveRecipients(entry)
    const base = {
      from: entry.from,
      kind_of_message: entry.kind_of_message ?? 'chat',
      text: entry.text,
      ...(entry.ref !== undefined ? { ref: entry.ref } : {}),
      ...(entry.thread ? { thread: entry.thread } : {}),
      ...(entry.hop !== undefined ? { hop: entry.hop } : {}),
    }
    // `@all` is a broadcast: one row addressed to every seat, delivered at once, no queue.
    // Explicit mentions stay ordered. Only a person's message may open the queue: a
    // device's answer goes out immediately, because queueing it pointed the queue at the
    // wrong seat and stalled the rest.
    const fromHuman = entry.from?.kind === 'human'
    if (broadcast) {
      const record = appendRoom({ ...base, to: recipients, broadcast: true })
      void stamp('room.stamp', `broadcast seq=${record.seq} to=${recipients.join(',')}`)
      return record
    }
    if (!fromHuman || recipients.length <= 1) {
      return appendRoom({ ...base, to: recipients })
    }
    const record = appendRoom({ ...base, to: [recipients[0]], group: entry.group ?? `grp-${Date.now().toString(36)}`, part: 1, parts: recipients.length })
    await writeDispatch({
      from: entry.from,
      text: entry.text,
      kind_of_message: base.kind_of_message,
      thread: base.thread ?? null,
      remaining: recipients.slice(1),
      current: recipients[0],
      baseSeq: record.seq,
      group: record.group,
      part: 1,
      parts: recipients.length,
      deadline: Date.now() + 45_000,
    })
    return record
  }

  async function handleRoomEnvelope(message) {
    if (!isHub) return false
    if (!message || typeof message.kind !== 'string' || !message.kind.startsWith('room-')) return false
    try {
      if (message.kind === 'room-post') {
        // Only refresh a seat that already introduced itself. Registering whoever happens
        // to appear in `from.seat` put a phantom device in the roster (a hand-written
        // message claiming seat-a became a permanent "via hub" node).
        const senderSeat = message.from?.seat ?? message.seat
        const known = hubRoom.seats().some((seat) => seat.seat === senderSeat)
        if (known) {
          hubRoom.upsertSeat({ seat: senderSeat, online: true, lastSeen: new Date().toISOString() })
        }
        const record = await postHuman({
          from: message.from,
          to: message.to,
          kind_of_message: message.kind_of_message ?? 'chat',
          text: message.text,
          thread: message.thread,
          hop: message.hop,
          ref: message.ref,
        })
        void stamp('room.stamp', `post seq=${record.seq} from=${message.from?.seat ?? '?'}`)
      } else if (message.kind === 'room-hello') {
        hubRoom.upsertSeat({
          seat: message.seat,
          name: message.name ?? message.seat,
          tags: Array.isArray(message.tags) ? message.tags : [],
          online: message.online !== false,
          lastSeen: new Date().toISOString(),
        })
      } else if (message.kind === 'room-approval') {
        const record = hubRoom.append({
          from: message.from,
          to: [seatId, '@humans'],
          kind_of_message: 'approval',
          text: message.text ?? '',
          thread: message.thread,
          approval: {
            grantee: message.from?.seat,
            target: message.target,
            thread: message.thread ?? null,
            reason: String(message.reason ?? '').slice(0, 500),
            text: String(message.text ?? '').slice(0, 2000),
            status: 'awaiting',
          },
        })
        void stamp('room.stamp', `approval seq=${record.seq} ${message.from?.seat} → ${message.target}`)
      } else if (message.kind === 'room-decide') {
        decideApprovalOnHub({ seq: message.seq, decision: message.decision, scope: message.scope, maxUses: message.maxUses })
        void stamp('room.stamp', `decide seq=${message.seq} ${message.decision}`)
      } else if (message.kind === 'room-revoke') {
        hubRoom.revokeGrant(message.grantId, `human:${humanId}`)
      }
    } catch (error) {
      ctx.logger?.warn?.(`dsh-peer: room 处理失败：${error instanceof Error ? error.message : String(error)}`)
      await appendFile(path.join(mailboxDir, 'room-errors.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), message, error: String(error) })}\n`, 'utf8')
    }
    return true
  }

  /** Append an approval row on the hub itself (no SSH: the hub is the writer). */
  function appendApproval({ target, reason, text, thread }) {
    return hubRoom.append({
      from: { kind: 'device', seat: seatId },
      to: [seatId, '@humans'],
      kind_of_message: 'approval',
      text: text ?? '',
      thread,
      approval: {
        grantee: seatId,
        target,
        thread: thread ?? null,
        reason: String(reason ?? '').slice(0, 500),
        text: String(text ?? '').slice(0, 2000),
        status: 'awaiting',
      },
    })
  }

  /** Block until the approval row leaves `awaiting` (or the caller aborts). */
  async function waitForDecision(seq, readRows, signal) {
    for (;;) {
      if (signal?.aborted) return { status: 'cancelled' }
      let rows = []
      try { rows = await readRows() } catch { rows = [] }
      const row = rows.find((item) => Number(item.seq) === Number(seq))
      if (row?.approval && row.approval.status !== 'awaiting') {
        return { status: row.approval.status === 'approved' ? 'allowed' : 'denied', seq, approval: row.approval }
      }
      await new Promise((resolve) => setTimeout(resolve, 2000))
    }
  }

  /** Route-level room actions: the panel never reaches into this closure itself. */
  async function sayRoom({ to, text, kind_of_message }) {
    const targets = Array.isArray(to) ? to : [String(to ?? '@all')]
    if (isHub) {
      return postHuman({
        from: { kind: 'human', human: humanId, seat: seatId },
        to: targets,
        kind_of_message: kind_of_message ?? 'chat',
        text,
      })
    }
    await postToHub({
      kind: 'room-post',
      from: { kind: 'human', human: humanId, seat: seatId },
      to: targets,
      kind_of_message: kind_of_message ?? 'chat',
      text,
    })
    return { queued: true }
  }

  async function readRoom(since = 0) {
    if (isHub) return hubRoom.read(Number(since) || 0, 80, null)
    const rows = await readRemoteRoom()
    return rows.filter((row) => Number(row.seq) > (Number(since) || 0))
  }

  async function decideRoom({ seq, decision, scope, maxUses }) {
    if (isHub) return decideApprovalOnHub({ seq, decision, scope, maxUses })
    await postToHub({ kind: 'room-decide', seq, decision, scope, maxUses })
    return { queued: true }
  }

  async function revokeRoom({ grantId }) {
    if (isHub) {
      hubRoom.revokeGrant(grantId, `human:${humanId}`)
      return { revoked: true }
    }
    await postToHub({ kind: 'room-revoke', grantId })
    return { queued: true }
  }

  /** Blocking approval: post the request, then wait for the human's decision. */
  async function requestDelegate({ target, reason, text, thread }, signal) {
    if (!thread) thread = `th-${Date.now().toString(36)}`
    // On the hub the approval row is written locally; a spoke pushes it upstream. The
    // SSH path used to run here too, which made the hub answer "未配置 room.hubPeer".
    if (isHub) {
      const record = appendApproval({ target, reason, text, thread })
      void stamp('room.stamp', `approval seq=${record.seq} ${seatId} → ${target}`)
      return waitForDecision(record.seq, async () => hubRoom.read(0, 200, null), signal)
    }
    await postToHub({
      kind: 'room-approval',
      from: { kind: 'device', seat: seatId },
      target,
      reason,
      text,
      thread,
    })
    return waitForDecision(0, async () => {
      const rows = await readRemoteRoom()
      return rows.filter((item) => item.kind_of_message === 'approval' && item.approval?.grantee === seatId && item.approval?.target === target && item.approval?.thread === thread)
    }, signal).then((decision) => decision)
  }

  // ---------------------------------------------------------------- connect

  /** The files this plugin runs from, so the installer ships exactly them. */
  function bundleDir() {
    return path.dirname(fileURLToPath(import.meta.url))
  }

  let bundleArchive = null

  /** Pack the plugin once per process; the archive is small and stable. */
  function packBundle() {
    if (bundleArchive) return Promise.resolve(bundleArchive)
    const dir = bundleDir()
    return new Promise((resolve, reject) => {
      const child = spawn('tar', ['-czf', '-', '-C', dir, '--exclude', 'node_modules', '--exclude', '.git', '.'], { windowsHide: true })
      const chunks = []
      child.stdout.on('data', (chunk) => chunks.push(chunk))
      child.on('error', reject)
      child.on('close', (code) => {
        if (code !== 0) {
          reject(new Error(`打包插件失败（tar 退出码 ${code}）`))
          return
        }
        bundleArchive = Buffer.concat(chunks)
        resolve(bundleArchive)
      })
    })
  }

  /** Ask the target device what it already is: dsh, node, profiles, services. */
  async function inspectPeer(peer) {
    const command = [
      'echo "HOME=$HOME"',
      'uname -s 2>/dev/null',
      'command -v dsh >/dev/null 2>&1 && echo "DSH=yes" || echo "DSH=no"',
      'command -v node >/dev/null 2>&1 && echo "NODE=yes" || echo "NODE=no"',
      'pgrep -f "dsh web" >/dev/null 2>&1 && echo "RUNNING=yes" || echo "RUNNING=no"',
      'echo "PROFILES:"',
      'ls -1d "$HOME/.dsh/profiles/"*/ 2>/dev/null | sed "s#.*/profiles/##; s#/$##"',
      'echo "UNITS:"',
      '( systemctl --user list-units --type=service --no-legend 2>/dev/null; systemctl list-units --type=service --no-legend 2>/dev/null ) | grep -i dsh | cut -d" " -f1',
      'echo "END"',
    ].join('; ')
    const result = await sshExec(peer, command, { timeoutMs: 25_000 })
    if (!result.ok) {
      throw new Error(`无法连接 ${peer.host}：${(result.stderr || 'ssh 失败').split('\n').filter(Boolean).slice(-1)[0]}`)
    }
    // A shell that cannot even expand $HOME is not POSIX: the target is Windows.
    if (!/HOME=/.test(result.stdout)) {
      const windows = await inspectWindows(peer)
      if (windows) {
        const error = new Error(`目标是 Windows 上的 DSH（${windows.summary}）`)
        error.form = 'windows'
        error.detail = windows
        throw error
      }
    }
    const section = (name, next) => {
      const start = result.stdout.indexOf(`${name}:\n`)
      if (start < 0) return []
      const startAt = start + name.length + 2
      const body = result.stdout.slice(startAt)
      const end = next ? body.indexOf(`${next}:\n`) : body.length
      return body.slice(0, end < 0 ? body.length : end).split('\n').map((line) => line.trim()).filter(Boolean)
    }
    const homeLine = result.stdout.split('\n').find((line) => line.startsWith('HOME='))
    return {
      form: /Darwin/.test(result.stdout) ? 'macos' : 'linux',
      home: homeLine ? homeLine.slice(5).trim() : '',
      hasDsh: result.stdout.includes('DSH=yes'),
      hasNode: result.stdout.includes('NODE=yes'),
      running: result.stdout.includes('RUNNING=yes'),
      profiles: section('PROFILES', 'UNITS'),
      units: section('UNITS', 'END'),
    }
  }

  /** Probe a Windows peer far enough to name it and refuse to modify it. */
  async function inspectWindows(peer) {
    const result = await sshExec(peer, windowsProbeCommand(), { timeoutMs: 25_000 })
    if (!result.ok || !/Windows/i.test(result.stdout)) return null
    const text = result.stdout
    const home = (text.match(/HOME=([^\r\n]+)/) ?? [])[1]?.trim() ?? ''
    const profiles = text.split(/[\r\n]+/)
      .map((line) => line.trim())
      .filter((line) => line && !/Windows|Microsoft|HOME=|^Where:|^\[/.test(line) && !/^dsh(\.cmd|\.exe)?$/i.test(line))
    return {
      form: 'windows',
      home,
      profiles,
      summary: `HOME=${home || '未知'}，profiles=${profiles.join(' / ') || '未知'}`,
    }
  }

  /** Remember a device so it survives a reload, then make it live immediately. */
  async function addStoredPeer(entry) {
    const list = storedPeers().filter((peer) => String(peer.id ?? peer.host) !== String(entry.id))
    list.push(entry)
    await mkdir(path.dirname(peersFile), { recursive: true })
    await writeFile(peersFile, `${JSON.stringify(list, null, 2)}\n`, 'utf8')
  }

  function registerPeer(peer) {
    if (peers.some((existing) => existing.id === peer.id)) return
    peers.push(peer)
    runtime.set(peer.id, {
      status: 'unknown',
      latencyMs: null,
      version: null,
      hostname: null,
      lastSeen: null,
      lastError: null,
      probing: false,
      counts: { todo: 0, doing: 0, review: 0, done: 0, blocked: 0 },
    })
  }

  /**
   * Drop a device added through the connect flow. Devices declared in the profile
   * patch stay: their owner is the configuration file, not this runtime store.
   */
  async function removePeer(id) {
    const wanted = String(id ?? '').trim()
    if (!wanted) throw new Error('请指定要断开的设备 id')
    const list = storedPeers()
    if (!list.some((peer) => String(peer.id ?? peer.host) === wanted)) {
      throw new Error(`${wanted} 不在运行时接入列表里：如果它写在 profile 的 cordis.patch.yml 中，请改配置`)
    }
    await writeFile(peersFile, `${JSON.stringify(list.filter((peer) => String(peer.id ?? peer.host) !== wanted), null, 2)}\n`, 'utf8')
    const index = peers.findIndex((peer) => peer.id === wanted)
    if (index >= 0) peers.splice(index, 1)
    runtime.delete(wanted)
    return wanted
  }

  /** The version this device runs, so an auto-installed peer matches it. */
  function installedVersion() {
    try {
      const anchor = process.env.DSH_INSTALL_DIR
      if (anchor) {
        const manifest = JSON.parse(readFileSync(path.join(anchor, 'package.json'), 'utf8'))
        if (manifest?.version) return manifest.version
      }
    } catch {
      // Fall through to "latest": the peer at least gets a working install.
    }
    return 'latest'
  }

  /** Version of the bundle this Host is running, from its own package.json. */
  function bundleVersion() {
    try {
      const here = path.dirname(fileURLToPath(import.meta.url))
      const manifest = JSON.parse(readFileSync(path.join(here, 'package.json'), 'utf8'))
      return String(manifest.version ?? '0.0.0')
    } catch {
      return '0.0.0'
    }
  }

  /** Dotted-numeric compare, with a prerelease suffix losing to its release. */
  function compareVersions(left, right) {
    const split = (value) => String(value).split('-')[0].split('.').map((part) => Number.parseInt(part, 10) || 0)
    const a = split(left)
    const b = split(right)
    for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
      const diff = (a[i] ?? 0) - (b[i] ?? 0)
      if (diff !== 0) return diff > 0 ? 1 : -1
    }
    const leftPre = String(left).includes('-')
    const rightPre = String(right).includes('-')
    if (leftPre && !rightPre) return -1
    if (!leftPre && rightPre) return 1
    return 0
  }

  /** Latest published version of the bundle, or null when npm is unreachable. */
  function latestPublishedVersion(name = 'dsh-peer-link', timeoutMs = 6000) {
    return new Promise((resolve) => {
      const request = https.get(`https://registry.npmjs.org/${name}/latest`, { timeout: timeoutMs }, (response) => {
        if (response.statusCode !== 200) { response.resume(); resolve(null); return }
        let body = ''
        response.setEncoding('utf8')
        response.on('data', (chunk) => { body += chunk })
        response.on('end', () => {
          try {
            resolve(JSON.parse(body).version ?? null)
          } catch {
            resolve(null)
          }
        })
      })
      request.on('timeout', () => { request.destroy(); resolve(null) })
      request.on('error', () => resolve(null))
    })
  }

  /**
   * A newly connected device must end up on the newest bundle, not on whatever this
   * Host happens to be running. Prefer the registry when it is strictly newer than
   * the local build; otherwise ship the local build (it may carry unreleased fixes).
   */
  async function plannedBundleVersion() {
    const local = bundleVersion()
    const published = await latestPublishedVersion()
    if (published && compareVersions(published, local) > 0) {
      return { version: published, source: 'npm', local }
    }
    return { version: local, source: 'local', local }
  }

  /** Connect one device: prove SSH, install this same plugin into its DSH profile,
   * restart its dsh when a service is recognizable, then verify by probing again.
   * The new device runs the same orb and can dial further devices — a chain.
   */
  async function connectDevice(request) {
    const steps = []
    const note = (step, ok, detail) => { steps.push({ step, ok, detail }) }
    const host = String(request.host ?? '').trim()
    if (!host) throw new Error('请填写设备 IP 或主机名')
    const entry = {
      id: String(request.id ?? request.name ?? host).trim(),
      name: String(request.name ?? host).trim(),
      host,
      user: String(request.user ?? 'root').trim(),
      port: Number(request.port ?? 22) || 22,
      keyPath: String(request.keyPath ?? '').trim(),
      tags: Array.isArray(request.tags) ? request.tags : [],
      enabled: true,
    }
    const peer = normalizePeer(entry, peers.length)

    let info
    try {
      info = await inspectPeer(peer)
    } catch (error) {
      // The form decides whether this plugin may install remotely at all: a Windows
      // desktop app cannot be restarted like a systemd unit, and its profile layout
      // differs, so the honest answer is a precise instruction instead of a half-install.
      if (error?.form === 'windows') {
        const detail = error.detail ?? {}
        throw new Error([
          `目标是 Windows 桌面 DSH（${detail.summary ?? '已识别为 Windows'}），本插件不远程安装它。`,
          '在那台机器上执行：',
          '  1) npm i -g dsh-peer-link',
          `  2) node "<npm 全局目录>\\node_modules\\dsh-peer-link\\install.mjs" --home "%USERPROFILE%\\.dsh" --profile ${String(request.profile ?? 'desktop')}`,
          '  3) 关掉再打开那台设备的 DSH（桌面端只能由人重启），然后回到面板点「探测」',
        ].join('\n'))
      }
      throw error
    }
    note('设备形态', true, `${info.form ?? 'linux'}${info.running ? ' · dsh web 在运行' : ''}${info.units?.length ? ` · 服务 ${info.units[0]}` : ''}`)

    /** Restart (or start) the target and finish the seat bookkeeping. */
    const finishConnect = async () => {
      const units = info.units.filter((unit) => unit.endsWith('.service'))
      if (units.length > 0) {
        for (const unit of units.slice(0, 3)) {
          const restart = await sshExec(peer, `systemctl --user restart ${shellQuote(unit)} 2>/dev/null || systemctl restart ${shellQuote(unit)}`, { timeoutMs: 40_000 })
          note('重启对端 dsh', restart.ok, restart.ok ? `${unit} 已重启` : `${unit} 重启失败`)
        }
      } else if (info.running) {
        note('重启对端 dsh', false, '对端 dsh web 正在运行但不是 systemd 服务：请手动重启一次，球才会出现')
      } else if (request.start === false) {
        note('启动对端 dsh', false, '对端没有运行中的 dsh：插件已装好，下次启动即可看到球')
      } else {
        const webHost = String(request.webHost ?? host).trim()
        const webPort = Number(request.webPort ?? 4096) || 4096
        const start = await sshExec(peer, [
          'mkdir -p "$HOME/.dsh-peer"',
          'cd "$HOME"',
          `nohup dsh web --host ${shellQuote(webHost)} --port ${webPort} > "$HOME/.dsh-peer/web.log" 2>&1 &`,
          'echo $! > "$HOME/.dsh-peer/web.pid"',
          'sleep 3',
          'tail -n 30 "$HOME/.dsh-peer/web.log"',
        ].join('; '), { timeoutMs: 120_000 })
        const urlMatch = /https?:\/\/[^\s"'<>]+/.exec(start.stdout)
        note('启动对端 dsh', Boolean(urlMatch) || start.ok,
          urlMatch ? `已在后台启动，打开：${urlMatch[0]}` : '已后台启动 dsh web，首次启动较慢，请稍后重试探测')
      }

      await addStoredPeer(entry)
      registerPeer(peer)
      await probePeer(peer)
      const state = runtime.get(peer.id)
      note('复核连接', state?.status === 'online' || state?.status === 'degraded', `${state?.status ?? 'unknown'}${state?.latencyMs ? ` · ${state.latencyMs}ms` : ''}`)
      return { peer: peer.id, name: peer.name, host: peer.host, steps }
    }
    note('SSH 连接', true, `${peer.user}@${peer.host}:${peer.port} 可达`)

    // A bare machine is still worth dialing: DSH itself can be installed first.
    if (!info.hasDsh) {
      if (!info.hasNode) {
        throw new Error('对端没有 node/npm：请先安装 Node.js，或先手动装好 DeepSeek Harness 再重试')
      }
      const version = installedVersion()
      const spec = version === 'latest' ? '@deepseek-ai/dsh' : `@deepseek-ai/dsh@${version}`
      const installDsh = await sshExec(peer, `npm install -g ${spec} 2>&1 | tail -n 3`, { timeoutMs: 600_000 })
      note('安装 dsh', installDsh.ok, installDsh.ok
        ? `已安装 ${spec}`
        : (installDsh.stdout || installDsh.stderr).split('\n').filter(Boolean).slice(-1)[0] ?? 'npm 安装失败')
      if (!installDsh.ok) throw new Error('自动安装 dsh 失败：请手动安装后重试')
      await sshExec(peer, 'dsh web --help >/dev/null 2>&1 || true', { timeoutMs: 180_000 })
      info = await inspectPeer(peer)
    }
    note('检查 dsh', true, info.profiles.length > 0 ? `已安装，profile：${info.profiles.join(' / ')}` : '已安装（还没有 profile 目录）')

    const profile = String(request.profile ?? '').trim()
      || (info.profiles.includes('desktop') ? 'desktop' : null)
      || (info.profiles.includes('web') ? 'web' : null)
      || 'web'
    const home = info.home || '/root'
    const remoteBundle = `${home}/.dsh-peer/bundle`
    const dest = `${home}/.dsh/profiles/${profile}/node_modules/dsh-peer-link`

    // The profile directory must exist before the bundle lands in it.
    if (!info.profiles.includes(profile)) {
      const init = await sshExec(peer, `dsh web --help >/dev/null 2>&1; ls -d ${shellQuote(`${home}/.dsh/profiles/${profile}`)}`, { timeoutMs: 180_000 })
      note('初始化 profile', init.ok, init.ok ? `profile ${profile} 已就绪` : `profile ${profile} 未能初始化`)
      if (!init.ok) throw new Error(`对端无法初始化 profile ${profile}`)
    }

    // A newly connected device must end up on the newest bundle, not on whatever this
    // Host happens to run: compare the registry against the local build first.
    const planned = await plannedBundleVersion()
    note('版本检查', true, `本机 ${planned.local} · npm ${planned.source === 'npm' ? planned.version : '（不高于本机）'} → 安装 ${planned.version}（来源：${planned.source === 'npm' ? 'npm' : '本机打包'}）`)

    if (planned.source === 'npm') {
      const add = await sshExec(peer, `dsh plugin --profile ${shellQuote(profile)} add dsh-peer-link@${planned.version}`, { timeoutMs: 300_000 })
      if (!add.ok) throw new Error(`npm 安装失败：${(add.stderr || add.stdout).split('\n').filter(Boolean).slice(-1)[0] ?? 'pnpm 失败'}`)
      note('从 npm 安装', true, `dsh-peer-link@${planned.version}`)
      const npmDest = `${home}/.dsh/profiles/${profile}/node_modules/dsh-peer-link`
      const registered = await sshExec(peer, `node ${shellQuote(`${npmDest}/install.mjs`)} --home ${shellQuote(home)} --profile ${shellQuote(profile)}`, { timeoutMs: 60_000 })
      note('登记到 profile', registered.ok, registered.ok
        ? registered.stdout.trim().split('\n').filter(Boolean).join('；') || '已写入'
        : `请手动登记：${(registered.stderr || '').split('\n').filter(Boolean).slice(-1)[0] ?? ''}`)
      await finishConnect()
      return
    }

    const archive = await packBundle()
    const upload = await sshExec(peer, `mkdir -p ${shellQuote(remoteBundle)} && tar -xzf - -C ${shellQuote(remoteBundle)}`, {
      stdin: archive,
      timeoutMs: 60_000,
    })
    if (!upload.ok) throw new Error(`插件上传失败：${upload.stderr.split('\n').filter(Boolean).slice(-1)[0] ?? 'tar 失败'}`)
    note('上传插件', true, `${Math.round(archive.length / 1024)} KB → ${remoteBundle}`)

    const copy = await sshExec(peer, `mkdir -p ${shellQuote(dest)} && cp -R ${shellQuote(`${remoteBundle}/.`)} ${shellQuote(`${dest}/`)}`, { timeoutMs: 60_000 })
    if (!copy.ok) throw new Error(`写入 profile 失败：${copy.stderr.split('\n').filter(Boolean).slice(-1)[0] ?? 'cp 失败'}`)
    note('安装到 profile', true, dest)

    if (!info.hasNode) {
      note('登记到 profile', false, '对端没有 node：请手动把 dsh-peer-link 加入 profile 的 package.json 与 cordis.patch.yml')
    } else {
      const install = await sshExec(peer, `node ${shellQuote(`${dest}/install.mjs`)} --home ${shellQuote(home)} --profile ${shellQuote(profile)}`, { timeoutMs: 60_000 })
      if (!install.ok) throw new Error(`自动登记失败：${install.stderr.split('\n').filter(Boolean).slice(-1)[0] ?? 'install.mjs 失败'}`)
      const changed = install.stdout.trim().split('\n').filter(Boolean)
      note('登记到 profile', true, changed.length > 0 ? changed.join('；') : '已写入')
    }

    const units = info.units.filter((unit) => unit.endsWith('.service'))
    if (units.length > 0) {
      for (const unit of units.slice(0, 3)) {
        const restart = await sshExec(peer, `systemctl --user restart ${shellQuote(unit)} 2>/dev/null || systemctl restart ${shellQuote(unit)}`, { timeoutMs: 40_000 })
        note('重启对端 dsh', restart.ok, restart.ok ? `${unit} 已重启` : `${unit} 重启失败`)
      }
    } else if (info.running) {
      note('重启对端 dsh', false, '对端 dsh web 正在运行但不是 systemd 服务：请手动重启一次，球才会出现')
    } else if (request.start === false) {
      note('启动对端 dsh', false, '对端没有运行中的 dsh：插件已装好，下次启动即可看到球')
    } else {
      const webHost = String(request.webHost ?? host).trim()
      const webPort = Number(request.webPort ?? 4096) || 4096
      const start = await sshExec(peer, [
        'mkdir -p "$HOME/.dsh-peer"',
        'cd "$HOME"',
        `nohup dsh web --host ${shellQuote(webHost)} --port ${webPort} > "$HOME/.dsh-peer/web.log" 2>&1 &`,
        'echo $! > "$HOME/.dsh-peer/web.pid"',
        'sleep 3',
        'tail -n 30 "$HOME/.dsh-peer/web.log"',
      ].join('; '), { timeoutMs: 120_000 })
      const urlMatch = /https?:\/\/[^\s"'<>]+/.exec(start.stdout)
      note('启动对端 dsh', Boolean(urlMatch) || start.ok,
        urlMatch ? `已在后台启动，打开：${urlMatch[0]}` : '已后台启动 dsh web，首次启动较慢，请稍后重试探测')
    }

    await addStoredPeer(entry)
    registerPeer(peer)
    await probePeer(peer)
    const state = runtime.get(peer.id)
    note('复核连接', state?.status === 'online' || state?.status === 'degraded', `${state?.status ?? 'unknown'}${state?.latencyMs ? ` · ${state.latencyMs}ms` : ''}`)
    return { peer: peer.id, name: peer.name, host: peer.host, steps }
  }
  // ---------------------------------------------------------------- lifecycle

  let loop = null
  let mailbox = null
  let roomLoop = null
  let stopped = false

  async function tick() {
    if (stopped) return
    try { await probeAll() } catch (error) {
      ctx.logger?.warn?.(`dsh-peer: 探测失败：${error instanceof Error ? error.message : String(error)}`)
    }
    if (isHub) {
      try { await advanceDispatch() } catch (error) {
        ctx.logger?.warn?.(`dsh-peer: 顺序投递失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // The roster of the room is refreshed on the same slow cadence as the probe.
    if (roomEnabled) { try { await pullSeats() } catch { /* best effort */ } }
  }

  return {
    self,
    peers,
    snapshot,
    probeAll,
    probePeer: (id) => {
      const peer = peers.find((candidate) => candidate.id === id)
      if (!peer) throw new Error(`未知设备 ${id}`)
      return probePeer(peer)
    },
    routeTask,
    readLedger,
    upsertTask,
    delegate,
    connectDevice,
    removePeer,
    sayToPeer,
    replyToPeer,
    readOutbox,
    requestDelegate,
    appendRoom,
    postToRoom: async (entry) => {
      if (isHub) return appendRoom(entry)
      await postToHub({ kind: 'room-post', ...entry, from: entry.from ?? { kind: 'device', seat: seatId } })
      return null
    },
    pullRoom,
    pullSeats,
    attachRoomMirror,
    roomSnapshot,
    injectLocal,
    startRoomGateway,
    enrollment,
    startGatewayClient,
    stopGatewayClient,
    handleRoomEnvelope,
    sayRoom,
    readRoom,
    decideRoom,
    revokeRoom,
    // Route handlers live in `apply`, outside createLink's scope: expose the stamper so
    // a diagnostic write cannot throw a ReferenceError from there.
    stamp,
    recentSessions,
    drainInbox,
    start() {
      stopped = false
      void stamp('start.stamp', `role=${role} peers=${peers.length}`)
      // A previously advanced channel id must survive restarts, otherwise a repaired
      // mirror would fall back to the wedged id on the next boot.
      void loadChannelId().then((id) => { channelSessionId = id })
      void tick()
      loop = setInterval(() => { void tick() }, probeIntervalMs)
      // A conversation should feel prompt, so the inbox is drained often; the
      // outbox is collected on each probe because it needs a round trip.
      mailbox = setInterval(() => { void drainInbox() }, 3_000)
      // A chat should not wait for the 30s SSH probe: the room pulls on its own timer.
      if (roomEnabled) roomLoop = setInterval(() => { void pullRoom() }, 5_000)
      // The phone cannot dial SSH; it joins the room over one outbound WebSocket.
      if (isHub) startRoomGateway()
      else startGatewayClient()
    },
    stop() {
      stopped = true
      if (loop) clearInterval(loop)
      if (mailbox) clearInterval(mailbox)
      if (roomLoop) clearInterval(roomLoop)
      loop = null
      mailbox = null
      roomLoop = null
      for (const client of gateway.clients) { try { client.close() } catch { /* gone */ } }
      gateway.clients.clear()
      try { gateway.server?.close() } catch { /* already closed */ }
      gateway.server = null
      stopGatewayClient()
    },
  }
}

/** Plugin entry. */
/** Test seam: build a link without a Host, so rules can be driven directly. */
export const __test = { createLink }

export function apply(ctx, rawConfig) {
  const config = rawConfig ?? {}
  const link = createLink(ctx, config)

  /** Apply the composition's Host/Origin fence and browser authentication. */
  const rejected = (req, res) => {
    const connection = typeof ctx.get === 'function' ? ctx.get('connection') : undefined
    if (connection === undefined || typeof connection.requestRejection !== 'function') return false
    const rejection = connection.requestRejection(req)
    if (rejection === undefined) return false
    // A fenced request used to vanish without trace, which read like a dead button.
    void link.stamp('rejected.stamp', `${req.method} ${req.url} -> ${rejection}`)
    res.statusCode = rejection
    res.end()
    return true
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: STATE_PATH,
    handler: async (req, res) => {
      if (rejected(req, res)) return
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendMethodNotAllowed(res, 'GET')
        return
      }
      try {
        sendJson(res, 200, await link.snapshot())
      } catch (error) {
        sendJson(res, 500, { ok: false, error: { code: 'state-failed', message: error instanceof Error ? error.message : String(error) } })
      }
    },
  }), `dsh-peer: GET ${STATE_PATH}`)

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ACTION_PATH,
    handler: async (req, res) => {
      if (rejected(req, res)) return
      if (req.method !== 'POST') {
        sendMethodNotAllowed(res, 'POST')
        return
      }
      const essence = String(req.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase()
      if (essence !== 'application/json') {
        sendJson(res, 415, { ok: false, error: { code: 'unsupported-media-type', message: 'content-type 必须是 application/json' } })
        return
      }
      let text
      try { text = await readBoundedBody(req) } catch {
        sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '请求体无法读取' } })
        return
      }
      if (text === null) {
        sendJson(res, 413, { ok: false, error: { code: 'payload-too-large', message: '请求体过大' } })
        return
      }
      let payload
      try { payload = JSON.parse(text) } catch {
        sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '请求体必须是 JSON' } })
        return
      }
      try {
        switch (payload?.action) {
          case 'seat-invite': {
          try {
            const invite = await enrollment.create({ kind: payload.kind ?? 'phone', name: payload.name, ttlMs: payload.ttlMs })
            sendJson(res, 200, { ok: true, invite: { ...invite, qr: qrSvg(invite.payload, { cellSize: 4, margin: 2 }) } })
          } catch (error) {
            sendJson(res, 409, { ok: false, error: String(error?.message ?? error) })
          }
          return
        }
        case 'seat-invites': {
          sendJson(res, 200, { ok: true, invites: await enrollment.list() })
          return
        }
        case 'seat-claim': {
          try {
            sendJson(res, 200, { ok: true, ...(await enrollment.claim({ code: payload.code })) })
          } catch (error) {
            sendJson(res, 409, { ok: false, error: String(error?.message ?? error) })
          }
          return
        }
        case 'seat-remove': {
          try {
            await enrollment.remove({ seat: payload.seat })
            hubRoom?.removeSeat?.(String(payload.seat))
            sendJson(res, 200, { ok: true })
          } catch (error) {
            sendJson(res, 409, { ok: false, error: String(error?.message ?? error) })
          }
          return
        }
        case 'seat-revoke': {
          sendJson(res, 200, { ok: true, revoked: await enrollment.revoke({ code: payload.code }) })
          return
        }
        case 'probe':
            await link.probeAll()
            break
          case 'probe-peer':
            await link.probePeer(payload.peer)
            break
          case 'route':
            sendJson(res, 200, { ok: true, route: link.routeTask(payload.task) })
            return
          case 'connect':
            sendJson(res, 200, { ok: true, ...(await link.connectDevice(payload)) })
            return
          case 'say':
            sendJson(res, 200, { ok: true, ...(await link.sayToPeer(payload)) })
            return
          case 'reply':
            sendJson(res, 200, { ok: true, ...(await link.replyToPeer(payload)) })
            return
          case 'sessions':
            sendJson(res, 200, { ok: true, sessions: await link.recentSessions(12) })
            return
          case 'drain':
            sendJson(res, 200, { ok: true, delivered: await link.drainInbox() })
            return
          case 'disconnect':
            await link.removePeer(payload.peer)
            sendJson(res, 200, await link.snapshot())
            return
          case 'task-create':
            await link.upsertTask({ title: payload.title, owner: payload.owner, status: payload.status ?? 'todo', note: payload.note })
            break
          case 'task-update':
            await link.upsertTask({ id: payload.id, status: payload.status, note: payload.note, title: payload.title, owner: payload.owner })
            break
          case 'room-say': {
            const to = Array.isArray(payload.to) ? payload.to : [String(payload.to ?? '@all')]
            const result = await link.sayRoom({ to, text: payload.text, kind_of_message: payload.kind_of_message })
            sendJson(res, 200, { ok: true, ...(result && typeof result === 'object' ? result : {}) })
            return
          }
          case 'room-read': {
            const messages = await link.readRoom(payload.since ?? 0)
            sendJson(res, 200, { ok: true, messages })
            return
          }
          case 'room-decide': {
            try {
              const result = await link.decideRoom({ seq: payload.seq, decision: payload.decision, scope: payload.scope, maxUses: payload.maxUses })
              void link.stamp('decide.stamp', `seq=${payload.seq} ${payload.decision} -> ${JSON.stringify(result).slice(0, 80)}`)
              sendJson(res, 200, { ok: true, ...result })
            } catch (error) {
              const failure = error instanceof Error ? error.message : String(error)
              void link.stamp('decide-error.stamp', `seq=${payload.seq} ${failure}`)
              throw error
            }
            return
          }
          case 'room-revoke': {
            const result = await link.revokeRoom({ grantId: payload.grantId })
            sendJson(res, 200, { ok: true, ...result })
            return
          }
            sendJson(res, 400, { ok: false, error: { code: 'unknown-action', message: `未知动作 ${String(payload?.action)}` } })
            return
        }
        sendJson(res, 200, await link.snapshot())
      } catch (error) {
        sendJson(res, 500, { ok: false, error: { code: 'action-failed', message: error instanceof Error ? error.message : String(error) } })
      }
    },
  }), `dsh-peer: POST ${ACTION_PATH}`)

  ctx.effect(() => {
    link.start()
    return () => link.stop()
  }, 'dsh-peer: probe loop')

  // Answers produced inside the mirror session are written back to the room.
  ctx.effect(() => link.attachRoomMirror(ctx), 'dsh-peer: room mirror')

  const toolDefinitions = [
    {
      name: 'peer_status',
      description: 'Show the multi-device DSH link: every configured device, its connection state, latency, dsh version, and its open tasks. '
        + 'Call this before deciding whether a task can be handed to another device.',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      async execute() {
        const state = await link.snapshot()
        const lines = [
          `本机：${state.self.name}（${state.self.tags.join(' / ')}）`,
          `链路：${state.overall} · 在线 ${state.counts.online} · 降级 ${state.counts.degraded} · 离线 ${state.counts.offline} · 未配置 ${state.counts.unconfigured}`,
          ...state.peers.map((peer) => `- ${peer.id}（${peer.name}）${peer.host || '未填地址'}：${peer.status}`
            + `${peer.latencyMs !== null ? ` · ${peer.latencyMs}ms` : ''}`
            + `${peer.version ? ` · dsh ${peer.version}` : ''}`
            + `${peer.lastError ? ` · ${peer.lastError}` : ''}`
            + `${peer.openTasks > 0 ? ` · 未完成任务 ${peer.openTasks}` : ''}`),
        ]
        return lines.join('\n')
      },
    },
    {
      name: 'peer_route',
      description: 'Decide which device a task belongs to, using per-device capability tags and the user rules. '
        + 'Each device has its own memory and workspace, so route by what the task touches: local desktop/files/apps stay here, '
        + 'server/deploy/public-service work goes to the owning device. Returns ask when it is genuinely ambiguous.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['task'],
        properties: { task: { type: 'string', description: 'The task text to classify.' } },
      },
      async execute(args) {
        const route = link.routeTask(args?.task)
        const hits = route.hits.length > 0 ? `（命中：${route.hits.join('、')}）` : ''
        return `${route.owner === 'ask' ? '需要用户决定' : `归属 ${route.ownerName}`}：${route.why}${hits}`
      },
    },
    {
      name: 'peer_delegate',
      description: 'Hand a task to another device\'s DSH and get its final answer. Runs `dsh --profile headless` there, so the remote agent '
        + 'uses that device\'s own memory, tools and workspace. Pass the same sessionId to keep one continuing conversation on that device.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['task'],
        properties: {
          peer: { type: 'string', description: 'Target device id or name; required when several devices are configured.' },
          task: { type: 'string', description: 'Self-contained task text; the remote agent cannot see this conversation.' },
          sessionId: { type: 'string', description: 'Optional remote session id to continue an earlier delegated conversation.' },
        },
      },
      async execute(args) {
        const result = await link.delegate({ peer: args?.peer, task: args?.task, sessionId: args?.sessionId })
        return `[${result.peerName}] ${result.text}\n\n（远端会话 ${result.sessionId ?? '新建'}，状态 ${result.reason ?? 'completed'}，耗时 ${Math.round(result.latencyMs / 1000)}s）`
      },
    },
    {
      name: 'peer_task',
      description: 'Read or update the shared task ledger that both devices mirror. The ledger records where each task belongs, '
        + 'so the user and both agents see one answer instead of two different memories.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['list', 'create', 'update'], description: 'list: recent tasks. create: add one. update: move one task\'s state.' },
          title: { type: 'string', description: 'Task title for create.' },
          owner: { type: 'string', description: 'Owner device id, or "local".' },
          status: { type: 'string', enum: TASK_STATES, description: 'Task state.' },
          id: { type: 'string', description: 'Task id for update.' },
          note: { type: 'string', description: 'Free-form note or result summary.' },
        },
      },
      async execute(args) {
        const action = args?.action
        if (action === 'list') {
          const records = await link.readLedger()
          if (records.length === 0) return '台账为空。'
          return records.slice(0, 30).map((record) => `${record.id} [${record.status}] ${record.owner} — ${record.title}${record.note ? `：${record.note.slice(0, 120)}` : ''}`).join('\n')
        }
        const record = await link.upsertTask({
          id: action === 'update' ? args?.id : undefined,
          title: args?.title,
          owner: args?.owner,
          status: args?.status,
          note: args?.note,
        })
        return `已${action === 'create' ? '创建' : '更新'} ${record.id}：${record.title}（${record.owner} / ${record.status}）`
      },
    },
  ]

  toolDefinitions.push({
    name: 'peer_connect',
    description: 'Connect a device by IP or hostname. Proves SSH, installs DeepSeek Harness there when it is missing, installs this same '
      + 'plugin into that device\'s DSH profile, restarts or starts its dsh, then verifies the link. The device then shows the same '
      + 'breathing orb and can connect further devices, forming a chain.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['host'],
      properties: {
        host: { type: 'string', description: 'Device IP or hostname to dial over SSH.' },
        user: { type: 'string', description: 'SSH user (default root).' },
        port: { type: 'number', description: 'SSH port (default 22).' },
        keyPath: { type: 'string', description: 'Private key path on this machine.' },
        name: { type: 'string', description: 'Display name for the device.' },
        profile: { type: 'string', description: 'Target DSH profile on that device (default: desktop, else web).' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Capability keywords used by peer_route.' },
        start: { type: 'boolean', description: 'Start dsh web there when nothing is running (default true).' },
        webPort: { type: 'number', description: 'Port for a started dsh web (default 4096).' },
      },
    },
    async execute(args) {
      const result = await link.connectDevice(args ?? {})
      return [`${result.name}（${result.host}）接入结果`, ...result.steps.map((step) => `${step.ok ? '✓' : '!'} ${step.step}：${step.detail}`)].join('\n')
    },
  })

  toolDefinitions.push({
    name: 'peer_disconnect',
    description: 'Remove a device that was added at runtime through peer_connect: its probes stop and it leaves the orb. '
      + 'Devices declared in the profile patch are configuration and are not removed this way.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['peer'],
      properties: { peer: { type: 'string', description: 'Device id to remove.' } },
    },
    async execute(args) {
      const removed = await link.removePeer(args?.peer)
      return `已断开 ${removed}`
    },
  })

  // Every tool must declare an output contract. dsh 0.2.2-rc.1 throws when
  // output.render is missing, while rc.5 renders plain strings by default, so the
  // portable form is an explicit string schema plus one shared renderer.
  const TEXT_OUTPUT = {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
  }
  toolDefinitions.push({
    name: 'peer_say',
    description: 'Send a message into another device\'s running DSH conversation. It arrives there as a user turn, so the person '
      + 'watching that GUI and that device\'s agent both see it in the chat. The other agent answers in its own session; when it '
      + 'uses peer_reply the answer comes back to this device.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['text'],
      properties: {
        peer: { type: 'string', description: 'Target device id; required when several are configured.' },
        text: { type: 'string', description: 'Message text.' },
        sessionId: { type: 'string', description: 'Optional target session id on that device.' },
      },
    },
    async execute(args) {
      const result = await link.sayToPeer({ peer: args?.peer, text: args?.text, sessionId: args?.sessionId })
      return `已投递到 ${result.peerName} 的会话`
    },
  })

  toolDefinitions.push({
    name: 'peer_reply',
    description: 'Answer the device that dialled this host. The message is queued locally and the dialling device collects it on '
      + 'its next probe, then shows it in its own conversation as a user turn.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['text'],
      properties: {
        text: { type: 'string', description: 'Reply text.' },
        to: { type: 'string', description: 'Optional device id this reply addresses.' },
      },
    },
    async execute(args) {
      const record = await link.replyToPeer({ text: args?.text, to: args?.to })
      return `已排队给上级设备（${record.id}），它下次探测会取走`
    },
  })

  toolDefinitions.push({
    name: 'peer_sessions',
    description: 'List the newest sessions on this device, so a peer_say target can name one explicitly.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    async execute() {
      const rows = await link.recentSessions(12)
      if (rows.length === 0) return '没有会话'
      return rows.map((row) => `${row.sessionId}  ${row.workspace}  ${new Date(row.modified).toLocaleString('zh-CN')}`).join('\n')
    },
  })

  toolDefinitions.push({
    name: 'peer_inbox',
    description: 'Read the messages the other device left for this host (its peer_reply output). Use it to see an answer '
      + 'without waiting for the next probe to inject it.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { limit: { type: 'number', description: 'How many recent messages to show (default 10).' } },
    },
    async execute(args) {
      const rows = await link.readOutbox(Math.max(1, Math.min(50, Number(args?.limit) ?? 10)))
      if (rows.length === 0) return '信箱里没有对端消息'
      return rows.map((row) => `[${row.at}] ${row.text}`).join('\n\n')
    },
  })

  toolDefinitions.push({
    name: 'peer_room',
    description: 'The shared multi-device room: read the recent timeline, or post a message addressed to one device or @all. '
      + 'Posting to a device delivers it into that device\'s own conversation as a "human" message.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['read', 'post'], description: 'read: recent room messages. post: add one.' },
        text: { type: 'string', description: 'Message text for post.' },
        to: { type: 'string', description: 'Target seat id or @all (default @all).' },
        since: { type: 'number', description: 'read: only messages after this seq.' },
        kind: { type: 'string', enum: ['chat', 'reply', 'task'], description: 'post: message kind (default chat).' },
        ref: { type: 'number', description: 'post: the seq you are answering. Use it with kind=reply so the asking device is woken with your answer.' },
      },
    },
    async execute(args) {
      const state = await link.roomSnapshot()
      if (!state) return '房间未启用'
      if (args?.action === 'read') {
        const rows = state.messages.filter((row) => Number(row.seq) > Number(args?.since ?? 0))
        if (rows.length === 0) return '房间没有新消息'
        return rows.map((row) => `#${row.seq} [${row.from?.kind === 'human' ? '你' : row.from?.seat}] ${row.text}`).join('\n')
      }
      const to = args?.to && args.to !== '@all' ? [String(args.to)] : ['@all']
      const record = await link.postToRoom({
        from: { kind: 'device', seat: state.seat },
        to,
        kind_of_message: args?.kind ?? 'chat',
        text: args?.text,
        ...(Number.isFinite(Number(args?.ref)) ? { ref: Number(args.ref) } : {}),
      })
      return record ? `已写入房间 seq ${record.seq}` : '已投递到 hub（下一轮取序号）'
    },
  })

  toolDefinitions.push({
    name: 'request_delegate',
    description: 'Ask the human for permission to command another device, then wait for the decision in the room. '
      + 'This call blocks until the person approves or denies it; nothing is delivered before approval.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['target', 'reason'],
      properties: {
        target: { type: 'string', description: 'Seat id that should do the work.' },
        reason: { type: 'string', description: 'Why this device needs that one; shown to the human verbatim.' },
        text: { type: 'string', description: 'The task to hand over.' },
      },
    },
    async execute(args, exec) {
      const decision = await link.requestDelegate({
        target: args?.target,
        reason: args?.reason,
        text: args?.text ?? args?.reason,
      }, exec?.signal)
      if (decision.status !== 'allowed') return `未获批准（${decision.status}${decision.seq ? `，seq ${decision.seq}` : ''}）`
      await link.postToRoom({
        from: { kind: 'device', seat: (await link.roomSnapshot()).seat },
        to: [args?.target],
        kind_of_message: 'delegate',
        thread: `th-${decision.seq}`,
        hop: 1,
        text: args?.text ?? args?.reason,
      })
      return `已获批准（seq ${decision.seq}），已把任务投递给 ${args?.target}`
    },
  })

  // ---- phone hands: the tools that make this device able to see and touch its screen ----
  // The hand itself is the phone app's device protocol (DshHandsClient); these tools are the
  // dsh side of that pair. They are mounted here because this link is the one the phone's
  // profile reliably loads.
  const handsBase = String(config.handsUrl ?? '').replace(/\/+$/, '')
  async function handsCall(path, init) {
    const response = await fetch(`${handsBase}${path}`, { ...init, signal: AbortSignal.timeout(45_000) })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok || payload.ok === false) {
      throw new Error(payload.error ?? `hands ${path} failed (${response.status})`)
    }
    return payload
  }

  if (handsBase) {
    toolDefinitions.push({
      name: 'phone_screen',
      description: 'Look at the phone screen through its accessibility hand: current app, size, '
        + 'and the interactive nodes. Returns the saved screenshot path.',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      async execute() {
        const screen = await handsCall('/debug/screen')
        return `app=${screen.app_name || screen.app || '?'} ${screen.width}x${screen.height} `
          + `nodes=${screen.nodes} bytes=${screen.bytes} shot=${screen.screenshot ?? '(not saved)'}`
      },
    })

    toolDefinitions.push({
      name: 'phone_act',
      description: 'Act on the phone through its accessibility hand. action=back|home|recents|tap|swipe|text; '
        + 'tap and swipe need x/y (and toX/toY for a swipe); text needs text.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['back', 'home', 'recents', 'tap', 'swipe', 'text'] },
          x: { type: 'number' },
          y: { type: 'number' },
          toX: { type: 'number' },
          toY: { type: 'number' },
          text: { type: 'string' },
        },
      },
      async execute(args) {
        const result = await handsCall('/debug/act', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(args ?? {}),
        })
        return `${result.note || 'done'} shot=${result.screenshot ?? '(not saved)'}`
      },
    })
  }

  try {
    for (const definition of toolDefinitions) {
      if (definition.output === undefined) definition.output = TEXT_OUTPUT
    }
    ctx.effect(() => toolDefinitions.map((definition) => ctx.tools.register(definition)), 'dsh-peer: tools')
  } catch (error) {
    const message = `dsh-peer: 工具注册失败：${error instanceof Error ? error.message : String(error)}`
    // stdout reaches the service log, where a silent failure would otherwise hide.
    try { console.error(message) } catch { /* no console available */ }
    ctx.logger?.warn?.(message)
  }
}
