#!/usr/bin/env node
// Replace the dsh-peer loader row in this profile with a hub-role row.
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const home = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
const file = process.argv[2] ?? path.join(home, 'profiles', 'web', 'cordis.patch.yml')
const text = readFileSync(file, 'utf8')
const lines = text.split('\n')
const start = lines.findIndex((line) => /^- id: dsh-peer\s*$/.test(line))
if (start < 0) {
  console.error('no dsh-peer row found in', file)
  process.exit(2)
}
let end = lines.length
for (let i = start + 1; i < lines.length; i += 1) {
  if (/^- id: /.test(lines[i])) { end = i; break }
}
const block = [
  '- id: dsh-peer',
  "  name: 'dsh-peer-link'",
  '  config:',
  '    role: hub',
  '    room:',
  '      enabled: true',
  '      seat: seat-hub',
  '      name: 机房服务器',
  '      human: lpc',
  '',
].join('\n')
const next = [...lines.slice(0, start), ...block.split('\n'), ...lines.slice(end)]
writeFileSync(file, next.join('\n'))
console.log('patched', file)
console.log(next.join('\n').split('- id: dsh-peer')[1].slice(0, 300))
