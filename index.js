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

import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { appendFile, mkdir, readFile, readdir, rename, rm, stat as statFile, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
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

    return {
      ok: true,
      role,
      self: { name: self.name, tags: self.tags, tasks: localCounts },
      overall,
      counts: {
        total: peerRows.length,
        configured: configured.length,
        online,
        degraded,
        offline,
        unconfigured: peerRows.length - configured.length,
      },
      peers: peerRows,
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
  const inboxFile = path.join(mailboxDir, 'inbox.jsonl')
  const outboxFile = path.join(mailboxDir, 'outbox.jsonl')
  const seenFile = path.join(mailboxDir, 'seen.json')

  /** Live channel agents, kept referenced so nothing collects them. */
  const channelHandles = new Map()
  const channelSessionId = String(config.channel?.sessionId ?? 'session-peer-channel')

  /** The Host's configured default route, when the service exposes one. */
  function defaultRoute() {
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

  /** Delete this plugin's own channel session from every workspace bucket. */
  async function removeStoredChannel() {
    const root = path.join(dshHome(), 'sessions')
    let buckets = []
    try { buckets = await readdir(root) } catch { return }
    for (const bucket of buckets) {
      try { await rm(path.join(root, bucket, channelSessionId), { recursive: true, force: true }) } catch { /* absent */ }
    }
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
    if (live) return live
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
    const options = { sessionId: channelSessionId, meta: { cwd } }
    if (route) options.agentOptions = route
    let created
    try {
      created = asAgent(await registry.create(options))
    } catch (error) {
      const text = String(error?.message ?? '')
      // Two different failures need opposite handling:
      //  - a validation/corrupt error means the store cannot use the file, so replacing
      //    it is the only way back;
      //  - "already owned" means a live handle still holds the id, and deleting the
      //    directory then wedges the channel in "already exists + lock held" until a
      //    restart. Never delete in that case.
      if (/already owned|active write handle/i.test(text)) {
        throw new Error(`渠道会话 ${channelSessionId} 的写入锁仍被占用，需要重启 DSH 才能重建`)
      }
      if (/already exists/i.test(text)) {
        const corrupt = /failed validation|corrupt|lacks an identified/i.test(resumeFailure ?? '')
        if (!corrupt) {
          throw new Error(`渠道会话 ${channelSessionId} 已存在但无法恢复（${resumeFailure ?? text}），需要重启 DSH 才能重建`)
        }
        void stamp('channel.stamp', `replacing corrupt ${channelSessionId}`)
        await removeStoredChannel()
        created = asAgent(await registry.create(options))
      } else {
        throw error
      }
    }
    if (!created) throw new Error('创建渠道会话后没有拿到可用 Agent')
    channelHandles.set(channelSessionId, created)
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
  async function injectLocal({ sessionId, text, from }) {
    const registry = agentsService()
    if (!registry) throw new Error('这台设备没有 agents 服务')
    // The channel owns its own session by default: it is created (or resumed) on
    // demand, so a peer message never depends on someone opening a conversation.
    let agent = sessionId ? asAgent(registry.get(sessionId)) : null
    if (!agent) agent = await channelAgent()
    const content = [{ type: 'text', text }]
    const source = { kind: 'peer', device: from ?? self.name, channel: 'dsh-peer' }
    // `followup()` takes a complete UserMessage, not just `{ content, source }`.
    // A message without an id is written un-identified, and the Host then refuses
    // to reload the session ("event at seq N lacks an identified message"), which
    // corrupts the whole channel. Mirror the shape the prompt controller uses.
    await agent.followup({
      id: randomUUID(),
      role: 'user',
      content,
      source,
    })
    return { sessionId: channelSessionId, delivered: true }
  }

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
        await injectLocal(message)
        if (message?.id) seenInbox.add(message.id)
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
      home: homeLine ? homeLine.slice(5).trim() : '',
      hasDsh: result.stdout.includes('DSH=yes'),
      hasNode: result.stdout.includes('NODE=yes'),
      running: result.stdout.includes('RUNNING=yes'),
      profiles: section('PROFILES', 'UNITS'),
      units: section('UNITS', 'END'),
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

  /**
   * Connect one device: prove SSH, install this same plugin into its DSH profile,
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

    let info = await inspectPeer(peer)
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
  let stopped = false

  async function tick() {
    if (stopped) return
    try { await probeAll() } catch (error) {
      ctx.logger?.warn?.(`dsh-peer: 探测失败：${error instanceof Error ? error.message : String(error)}`)
    }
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
    injectLocal,
    recentSessions,
    drainInbox,
    start() {
      stopped = false
      void stamp('start.stamp', `role=${role} peers=${peers.length}`)
      void tick()
      loop = setInterval(() => { void tick() }, probeIntervalMs)
      // A conversation should feel prompt, so the inbox is drained often; the
      // outbox is collected on each probe because it needs a round trip.
      mailbox = setInterval(() => { void drainInbox() }, 3_000)
    },
    stop() {
      stopped = true
      if (loop) clearInterval(loop)
      if (mailbox) clearInterval(mailbox)
      loop = null
      mailbox = null
    },
  }
}

/** Plugin entry. */
export function apply(ctx, rawConfig) {
  const config = rawConfig ?? {}
  const link = createLink(ctx, config)

  /** Apply the composition's Host/Origin fence and browser authentication. */
  const rejected = (req, res) => {
    const connection = typeof ctx.get === 'function' ? ctx.get('connection') : undefined
    if (connection === undefined || typeof connection.requestRejection !== 'function') return false
    const rejection = connection.requestRejection(req)
    if (rejection === undefined) return false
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
          default:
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

  try {
    // Attach the contract last, once every definition exists, whichever order the
    // pushes above ran in.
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
