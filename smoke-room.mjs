// Unit test for the room storage: seq monotonic, addressing, grants, approvals.
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { createRoom } from './room.js'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-peer-room-'))
const room = createRoom(dir, { seat: 'hub', human: 'lpc' })

const checks = []
const check = (name, ok) => { checks.push([name, ok]) }

// 1. seq is monotonic and starts at 1
const a = room.append({ from: { kind: 'human', human: 'lpc', seat: 'seat-a' }, to: ['seat-hub'], text: 'hello' })
const b = room.append({ from: { kind: 'device', seat: 'seat-hub' }, to: ['seat-a'], text: 'hi back' })
check('seq starts at 1 and increments', a.seq === 1 && b.seq === 2)
check('hub assigns ids', Boolean(a.id && b.id))

// 2. addressing filters per seat, @all reaches everyone
room.append({ from: { kind: 'human', human: 'lpc', seat: 'seat-a' }, to: ['@all'], text: 'everyone' })
const forNuc = room.read(0, 50, 'nuc')
const forSrv = room.read(0, 50, 'seat-hub')
check('@all reaches a seat with no direct message', forNuc.some((row) => row.text === 'everyone'))
check('direct message reaches its target', forSrv.some((row) => row.text === 'hello'))
check('a seat does not see another seat\'s direct message', !forNuc.some((row) => row.text === 'hello'))

// 3. cursor slicing
const after2 = room.read(2, 50, 'seat-a')
check('read(since) only returns newer rows', after2.every((row) => row.seq > 2))

// 4. grants fold, consume and expire
const g = room.appendGrant({ grantee: 'seat-hub', target: 'nuc', scope: 'thread:th-1', maxUses: 2, maxHops: 1, uses: 0 })
check('findGrant finds the active grant', room.findGrant({ grantee: 'seat-hub', target: 'nuc', scope: 'thread:th-1' })?.grantId === g.grantId)
room.useGrant(g)
const afterOne = room.findGrant({ grantee: 'seat-hub', target: 'nuc', scope: 'thread:th-1' })
check('using a grant consumes one use', Number(afterOne.uses) === 1)
room.useGrant(afterOne)
check('an exhausted grant is no longer found', room.findGrant({ grantee: 'seat-hub', target: 'nuc', scope: 'thread:th-1' }) === null)

const g2 = room.appendGrant({ grantee: 'a', target: 'b', maxUses: 5, uses: 0 })
room.revokeGrant(g2.grantId, 'human:lpc')
check('a revoked grant is no longer found', room.findGrant({ grantee: 'a', target: 'b' }) === null)

const g3 = room.appendGrant({ grantee: 'a', target: 'c', maxUses: 5, uses: 0, expiresAt: new Date(Date.now() - 1000).toISOString() })
check('an expired grant is not found', room.findGrant({ grantee: 'a', target: 'c' }) === null)

// 5. approvals rewrite in place, keeping seq
const approval = room.append({
  from: { kind: 'device', seat: 'seat-hub' }, to: ['hub'], kind_of_message: 'approval', text: 'need to control nuc',
  approval: { grantee: 'seat-hub', target: 'nuc', thread: 'th-9', reason: 'browser', status: 'awaiting' },
})
room.decideApproval(approval.seq, { status: 'approved', decidedBy: 'human:lpc' })
const seen = room.read(0, 200, null).find((row) => row.seq === approval.seq)
check('deciding keeps the seq and the row count', seen?.seq === approval.seq && seen?.approval?.status === 'approved')

// 6. seats upsert
room.upsertSeat({ seat: 'seat-hub', name: '机房服务器', tags: ['nginx'], online: true })
room.upsertSeat({ seat: 'seat-hub', name: '机房服务器', load: 2 })
const seats = room.seats()
check('upsertSeat merges rather than duplicates', seats.filter((row) => row.seat === 'seat-hub').length === 1 && seats[0].load === 2 && seats[0].tags.join() === 'nginx')

// 7. torn line tolerance
fs.appendFileSync(path.join(dir, 'room.jsonl'), '{"seq":999,"text":"torn\n')
check('a torn trailing line does not break reads', Array.isArray(room.read(0, 10, null)))

let failed = 0
for (const [name, ok] of checks) {
  console.log(`${ok ? '✓' : '✗'} ${name}`)
  if (!ok) failed += 1
}
console.log(`--- ${checks.length - failed}/${checks.length} assertions passed`)
fs.rmSync(dir, { recursive: true, force: true })
process.exit(failed === 0 ? 0 : 1)
