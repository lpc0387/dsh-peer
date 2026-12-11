/**
 * Room storage for the multi-device chat room.
 *
 * Only the hub writes `room.jsonl`; every other seat reads a tail and keeps a
 * cursor. Everything here is synchronous and dependency-free so it can be unit
 * tested without a Host, and so a write is one append after one read.
 *
 * Files under `dir`:
 *   room.jsonl      append-only messages, `seq` monotonic, single writer (hub)
 *   seats.json      seat directory: name, tags, capability card, online, lastSeen
 *   grants.jsonl    issued command rights: grantee, target, scope, uses, state
 *   delivery.jsonl  per-message delivery receipts (ok / failed / queued)
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const ROOM = 'room.jsonl'
const SEATS = 'seats.json'
const GRANTS = 'grants.jsonl'
const DELIVERY = 'delivery.jsonl'

/** Read the last `limit` non-empty lines as records, newest last. */
function tail(file, limit) {
  if (!existsSync(file)) return []
  const text = readFileSync(file, 'utf8')
  const lines = text.split('\n')
  const out = []
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i -= 1) {
    const line = lines[i].trim()
    if (!line) continue
    try { out.push(JSON.parse(line)) } catch { /* skip torn line */ }
  }
  return out.reverse()
}

export function createRoom(dir, options = {}) {
  mkdirSync(dir, { recursive: true })
  const sender = options.seat ?? 'unknown'
  const human = options.human ?? 'human'
  let cachedSeq = null

  const roomPath = path.join(dir, ROOM)
  const seatsPath = path.join(dir, SEATS)
  const grantsPath = path.join(dir, GRANTS)
  const deliveryPath = path.join(dir, DELIVERY)

  function lastSeq() {
    if (cachedSeq !== null) return cachedSeq
    let seq = 0
    for (const entry of tail(roomPath, 1)) seq = Number(entry.seq) || seq
    cachedSeq = seq
    return cachedSeq
  }

  /** Append one message; the hub assigns `seq`. Returns the stored record. */
  function append(entry) {
    const seq = lastSeq() + 1
    cachedSeq = seq
    const record = {
      seq,
      id: entry.id ?? `msg-${Date.now().toString(36)}-${seq}`,
      at: entry.at ?? new Date().toISOString(),
      from: entry.from ?? { kind: 'device', seat: sender },
      to: Array.isArray(entry.to) ? entry.to : entry.to ? [entry.to] : ['@all'],
      kind_of_message: entry.kind_of_message ?? 'chat',
      text: String(entry.text ?? '').slice(0, 8000),
      ...(entry.ref !== undefined ? { ref: entry.ref } : {}),
      ...(entry.approval ? { approval: entry.approval } : {}),
      ...(entry.grant ? { grant: entry.grant } : {}),
      ...(entry.task ? { task: entry.task } : {}),
      ...(entry.hop !== undefined ? { hop: entry.hop } : {}),
      ...(entry.thread ? { thread: entry.thread } : {}),
      // Ordered delivery keeps one visual message per group; these fields let the
      // panel collapse the per-seat copies written for the hub's gating.
      ...(entry.group ? { group: entry.group } : {}),
      ...(entry.part !== undefined ? { part: entry.part } : {}),
      ...(entry.parts !== undefined ? { parts: entry.parts } : {}),
      ...(entry.broadcast ? { broadcast: true } : {}),
    }
    appendFileSync(roomPath, `${JSON.stringify(record)}\n`, 'utf8')
    return record
  }

  /** Messages after `since`, oldest first. `@all` is a recipient of every seat. */
  function read(since = 0, limit = 80, forSeat = sender) {
    const rows = tail(roomPath, Math.max(limit, 1))
    return rows
      .filter((row) => Number(row.seq) > Number(since || 0))
      .filter((row) => {
        if (row.kind_of_message === 'grant' || row.kind_of_message === 'refused') return true
        if (!forSeat) return true
        const to = row.to ?? []
        return to.includes('@all') || to.includes(forSeat) || row.from?.seat === forSeat
      })
      .slice(-limit)
  }

  function seat() {
    if (!existsSync(seatsPath)) return null
    try { return JSON.parse(readFileSync(seatsPath, 'utf8')) } catch { return null }
  }

  function allSeats() {
    const value = seat()
    return Array.isArray(value) ? value : []
  }

  /** Insert or update one seat record. */
  function upsertSeat(record) {
    const rows = allSeats()
    const index = rows.findIndex((row) => row.seat === record.seat)
    const next = { humans: [human], online: false, load: 0, ...(index >= 0 ? rows[index] : {}), ...record }
    if (index >= 0) rows[index] = next
    else rows.push(next)
    writeFileSync(seatsPath, `${JSON.stringify(rows, null, 2)}\n`, 'utf8')
    return next
  }

  /** Drop one seat from the roster; the room rows it wrote stay, they are history. */
  function removeSeat(seatId) {
    const rows = allSeats()
    const kept = rows.filter((row) => row.seat !== seatId)
    if (kept.length === rows.length) return false
    writeFileSync(seatsPath, `${JSON.stringify(kept, null, 2)}\n`, 'utf8')
    return true
  }

  function grants() {
    return tail(grantsPath, 400)
  }

  /**
   * Grants are append-only snapshots keyed by `grantId`: the last row for one id
   * wins, so consuming a use is another row rather than a rewrite.
   */
  function grantState() {
    const byId = new Map()
    for (const row of grants()) {
      const id = row.grantId ?? `${row.grantee}->${row.target}:${row.scope}`
      byId.set(id, { ...byId.get(id), ...row, grantId: id })
    }
    return [...byId.values()]
  }

  /** Append one snapshot row (issued, consumed, revoked). */
  function appendGrant(entry) {
    const grantId = entry.grantId ?? `grant-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    const record = { at: new Date().toISOString(), state: 'active', ...entry, grantId }
    appendFileSync(grantsPath, `${JSON.stringify(record)}\n`, 'utf8')
    return record
  }

  /** A live grant covering this (grantee → target) pair for this scope. */
  function findGrant({ grantee, target, scope }) {
    let best = null
    for (const row of grantState()) {
      if (row.state !== 'active') continue
      if (row.grantee !== grantee || row.target !== target) continue
      if (scope && row.scope && row.scope !== scope) continue
      if (Number(row.maxUses ?? 1) <= Number(row.uses ?? 0)) continue
      if (row.expiresAt && Date.parse(row.expiresAt) < Date.now()) continue
      best = row
    }
    return best
  }

  /** Consume one use of a grant by appending its next snapshot. */
  function useGrant(grant) {
    return appendGrant({ ...grant, uses: Number(grant.uses ?? 0) + 1 })
  }

  function revokeGrant(grantId, by) {
    const grant = grantState().find((row) => row.grantId === grantId)
    if (!grant) return null
    return appendGrant({ ...grant, state: 'revoked', revokedAt: new Date().toISOString(), revokedBy: by ?? null })
  }

  function recordDelivery(entry) {
    appendFileSync(deliveryPath, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, 'utf8')
    return entry
  }

  /** Replace the `approval` block of one room row (same seq, rewritten file). */
  function decideApproval(seq, patch) {
    if (!existsSync(roomPath)) return null
    const rows = tail(roomPath, 400)
    const index = rows.findIndex((row) => Number(row.seq) === Number(seq))
    if (index < 0) return null
    rows[index] = { ...rows[index], approval: { ...rows[index].approval, ...patch } }
    cachedSeq = null
    // Write beside the file and rename: a concurrent reader must never see a half file
    // (a truncated rewrite looked like the panel had lost the room for a moment).
    const tmp = `${roomPath}.tmp-${process.pid}`
    writeFileSync(tmp, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8')
    renameSync(tmp, roomPath)
    return rows[index]
  }

  return {
    dir,
    roomPath,
    lastSeq,
    append,
    read,
    seats: allSeats,
    seat: () => allSeats().find((row) => row.seat === sender) ?? null,
    upsertSeat,
    removeSeat,
    grants,
    grantState,
    appendGrant,
    findGrant,
    useGrant,
    revokeGrant,
    recordDelivery,
    decideApproval,
  }
}
