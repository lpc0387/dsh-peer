// Seat enrollment: one invite brings one device into the room, on any platform.
//
// The hub issues a short-lived invite (code + seat id + token + the gateway URL). A phone scans
// or pastes the link, a desktop pastes the same text, and the claim promotes that token into the
// hub's long-lived seat list. Nothing here dials out: the device always connects to the hub.
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

/** Alphabet without look-alikes, so a code read off a screen cannot be mistyped. */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const DEFAULT_TTL_MS = 10 * 60_000

const SEAT_PREFIX = { phone: 'seat-phone', desktop: 'seat-desk', server: 'seat-srv', device: 'seat-dev' }

function randomCode(length) {
  const bytes = randomBytes(length)
  let out = ''
  for (let index = 0; index < length; index += 1) out += CODE_ALPHABET[bytes[index] % CODE_ALPHABET.length]
  return out
}

function formatCode(raw) {
  const clean = String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')
  return clean.length === 8 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : clean
}

/** The one line a device needs. `dshpeer://` opens the app's join screen; the rest is data. */
export function joinPayload({ url, seat, token, code, name }) {
  const query = new URLSearchParams({ url, seat, token, code: formatCode(code), name: name || seat })
  return `dshpeer://join?${query.toString()}`
}

/** Read that line back; throws with a human reason when a field is missing. */
export function parseJoinPayload(text) {
  const raw = String(text ?? '').trim()
  const match = /^dshpeer:\/\/join\?(.*)$/i.exec(raw)
  const query = new URLSearchParams(match ? match[1] : raw)
  const url = query.get('url')
  const seat = query.get('seat')
  const token = query.get('token')
  if (!url || !seat || !token) throw new Error('join payload needs url, seat and token')
  return { url, seat, token, code: formatCode(query.get('code')), name: query.get('name') || seat }
}

export function createEnrollment({ mailboxDir, isHub, gatewayPort, publicUrl, logger }) {
  const invitesFile = path.join(mailboxDir, 'invites.json')
  const seatTokensFile = path.join(mailboxDir, 'seat-tokens.json')

  async function readJson(file, fallback) {
    try {
      return JSON.parse(await readFile(file, 'utf8'))
    } catch {
      return fallback
    }
  }

  async function writeJson(file, value) {
    await mkdir(mailboxDir, { recursive: true })
    await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  }

  const gatewayUrl = () => String(publicUrl ?? '') || `ws://127.0.0.1:${Number(gatewayPort) || 8789}/`

  function live(invite, now = Date.now()) {
    return !invite.claimedAt && Date.parse(invite.expiresAt) > now
  }

  return {
    gatewayUrl,

    /** Issue one invite. Only the hub does this; a spoke has nothing to hand out. */
    async create({ kind = 'phone', name, ttlMs = DEFAULT_TTL_MS } = {}) {
      if (!isHub) throw new Error('only the hub issues seat invites')
      const invites = await readJson(invitesFile, [])
      const seatPrefix = SEAT_PREFIX[kind] ?? SEAT_PREFIX.device
      const seat = `${seatPrefix}-${randomCode(4).toLowerCase()}`
      const invite = {
        code: formatCode(randomCode(8)),
        seat,
        name: String(name || seat),
        kind,
        token: randomBytes(24).toString('hex'),
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + Math.max(60_000, Number(ttlMs) || DEFAULT_TTL_MS)).toISOString(),
        claimedAt: null,
      }
      invites.push(invite)
      await writeJson(invitesFile, invites)
      return { ...invite, url: gatewayUrl(), payload: joinPayload({ ...invite, url: gatewayUrl() }) }
    },

    /** Everything still usable, newest last. */
    async list() {
      const invites = await readJson(invitesFile, [])
      const now = Date.now()
      return invites.map((invite) => ({ ...invite, state: live(invite, now) ? 'pending' : invite.claimedAt ? 'claimed' : 'expired' }))
    },

    /** A device turns its code into the seat it will keep. One code, one claim. */
    async claim({ code }) {
      const wanted = formatCode(code)
      const invites = await readJson(invitesFile, [])
      const invite = invites.find((entry) => entry.code === wanted)
      if (!invite) throw new Error('unknown invite code')
      if (invite.claimedAt) throw new Error('invite already used')
      if (Date.parse(invite.expiresAt) <= Date.now()) throw new Error('invite expired')
      invite.claimedAt = new Date().toISOString()
      await writeJson(invitesFile, invites)
      const tokens = await readJson(seatTokensFile, {})
      tokens[invite.seat] = invite.token
      await writeJson(seatTokensFile, tokens)
      logger?.debug?.(`dsh-peer: invite ${wanted} claimed as ${invite.seat}`)
      return { seat: invite.seat, token: invite.token, url: gatewayUrl(), name: invite.name, kind: invite.kind }
    },

    /** Drop a seat: the room roster, its issued token and any invite that named it. */
    async remove({ seat }) {
      const wanted = String(seat ?? '')
      if (!wanted) throw new Error('seat is required')
      const tokens = await readJson(seatTokensFile, {})
      delete tokens[wanted]
      await writeJson(seatTokensFile, tokens)
      const invites = await readJson(invitesFile, [])
      const kept = invites.filter((entry) => entry.seat !== wanted)
      await writeJson(invitesFile, kept)
      return true
    },

    async revoke({ code }) {
      const wanted = formatCode(code)
      const invites = await readJson(invitesFile, [])
      const kept = invites.filter((entry) => entry.code !== wanted)
      await writeJson(invitesFile, kept)
      return kept.length !== invites.length
    },

    /** Tokens that survived a claim, so a paired device keeps working after a restart. */
    async issuedTokens() {
      return readJson(seatTokensFile, {})
    },

    /**
     * The token a seat may present: one that was issued by a claim, or one from an invite that
     * is still live. A live invite is promoted the first time it authenticates, so a device that
     * pairs just before the expiry keeps its seat.
     */
    async tokenFor(seat, presented) {
      const tokens = await readJson(seatTokensFile, {})
      if (tokens[seat] && tokens[seat] === presented) return { ok: true, source: 'issued' }
      const invites = await readJson(invitesFile, [])
      const invite = invites.find((entry) => entry.seat === seat && entry.token === presented && live(entry))
      if (invite) {
        invite.claimedAt = new Date().toISOString()
        await writeJson(invitesFile, invites)
        tokens[seat] = presented
        await writeJson(seatTokensFile, tokens)
        return { ok: true, source: 'invite' }
      }
      return { ok: false }
    },
  }
}
