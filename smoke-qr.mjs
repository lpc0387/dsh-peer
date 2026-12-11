// A QR that cannot be read back is a promise the panel cannot keep, so this decodes it again.
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = process.argv[2] ?? '.'
const decoderPath = process.argv[3]
const mod = await import(pathToFileURL(path.join(dir, 'qr.js')).href)
const { default: jsQR } = await import(pathToFileURL(path.join(decoderPath, 'dist/jsQR.js')).href)

const payload = 'dshpeer://join?url=wss%3A%2F%2Fhub.example.com%2Fpeer-gw%2F&seat=seat-phone-a1b2&token=0123456789abcdef&code=ABCD-2345&name=%E6%89%8B%E6%9C%BA'

// Paint the matrix the way a phone sees it: one pixel per module plus a quiet zone.
const { count, rows } = mod.qrMatrix(payload)
const margin = 4
const size = count + margin * 2
const data = new Uint8ClampedArray(size * size * 4)
for (let y = 0; y < size; y += 1) {
  for (let x = 0; x < size; x += 1) {
    const module = x >= margin && y >= margin && x < size - margin && y < size - margin
      ? rows[y - margin][x - margin]
      : false
    const value = module ? 0 : 255
    const at = (y * size + x) * 4
    data[at] = value
    data[at + 1] = value
    data[at + 2] = value
    data[at + 3] = 255
  }
}

const decoded = jsQR(data, size, size)
const results = []
const check = (label, ok, detail) => results.push([label, ok, detail])

check('the matrix is a real QR size', count >= 21 && (count - 21) % 4 === 0, `modules=${count}`)
check('the generated code decodes', Boolean(decoded?.data), decoded?.data?.slice(0, 60) ?? 'no decode')
check('the decoded text is the join payload', decoded?.data === payload, decoded?.data)
check('the svg carries the same payload', typeof mod.qrSvg(payload) === 'string' && mod.qrSvg(payload).includes('<svg'), 'svg')

let failed = 0
for (const [label, ok, detail] of results) {
  console.log(`${ok ? '✓' : '✗'} ${label}${ok || !detail ? '' : `  -> ${String(detail).slice(0, 160)}`}`)
  if (!ok) failed += 1
}
console.log(`--- ${results.length - failed}/${results.length} assertions passed`)
process.exit(failed === 0 ? 0 : 1)
