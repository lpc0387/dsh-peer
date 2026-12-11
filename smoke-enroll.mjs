// Enrollment: an invite is issued once, claimed once, and turns into a seat that keeps working.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = process.argv[2] ?? '.'
const mod = await import(pathToFileURL(path.join(dir, 'enroll.js')).href)

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-peer-enroll-'))
const hub = mod.createEnrollment({ mailboxDir: tmp, isHub: true, gatewayPort: 8789, publicUrl: 'wss://hub.example.com/peer-gw/' })
const spoke = mod.createEnrollment({ mailboxDir: path.join(tmp, 'spoke'), isHub: false, gatewayPort: 8789 })

const results = []
const check = (label, ok, detail) => results.push([label, ok, detail])

const invite = await hub.create({ kind: 'phone', name: '手机' })
check('an invite carries a seat, a token and the gateway url',
  Boolean(invite.seat && invite.token && invite.url === 'wss://hub.example.com/peer-gw/'),
  JSON.stringify({ seat: invite.seat, url: invite.url }))
check('the seat name follows the device kind', invite.seat.startsWith('seat-phone-'), invite.seat)
check('the code is readable and formatted', /^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(invite.code), invite.code)

const payload = mod.parseJoinPayload(invite.payload)
check('the join payload survives a round trip',
  payload.seat === invite.seat && payload.token === invite.token && payload.code === invite.code && payload.url === invite.url,
  JSON.stringify({ ...payload, token: `${payload.token.slice(0, 6)}…` }))

const claimed = await hub.claim({ code: invite.code })
check('claiming returns the same seat and token', claimed.seat === invite.seat && claimed.token === invite.token, claimed.seat)

const auth = await hub.tokenFor(invite.seat, invite.token)
check('the claimed token authenticates', auth.ok === true, JSON.stringify(auth))

let reused = false
try { await hub.claim({ code: invite.code }) } catch { reused = true }
check('a code cannot be claimed twice', reused)

const second = await hub.create({ kind: 'desktop', name: '工作站' })
const wrong = await hub.tokenFor(second.seat, 'not-the-token')
check('a wrong token is refused', wrong.ok === false, JSON.stringify(wrong))

const live = await hub.tokenFor(second.seat, second.token)
check('a live invite authenticates once and is promoted', live.ok === true && live.source === 'invite', JSON.stringify(live))
const afterPromotion = await hub.tokenFor(second.seat, second.token)
check('the promoted token is a normal issued token', afterPromotion.ok === true && afterPromotion.source === 'issued', JSON.stringify(afterPromotion))

let refusedSpoke = false
try { await spoke.create({ kind: 'phone' }) } catch { refusedSpoke = true }
check('a spoke cannot issue invites', refusedSpoke)

const revoked = await hub.revoke({ code: second.code })
const remaining = (await hub.list()).map((entry) => entry.code)
check('revoking removes the invite', revoked === true && !remaining.includes(second.code), JSON.stringify(remaining))

let failed = 0
for (const [label, ok, detail] of results) {
  console.log(`${ok ? '✓' : '✗'} ${label}${ok || !detail ? '' : `  -> ${String(detail).slice(0, 150)}`}`)
  if (!ok) failed += 1
}
console.log(`--- ${results.length - failed}/${results.length} assertions passed`)
try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
process.exit(failed === 0 ? 0 : 1)
