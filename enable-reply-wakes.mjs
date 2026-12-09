#!/usr/bin/env node
// Add room.replyWakes to an existing dsh-peer row without touching the rest.
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const file = process.argv[2] ?? path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'profiles', 'web', 'cordis.patch.yml')
const text = readFileSync(file, 'utf8')
if (/replyWakes:/.test(text)) {
  console.log('already set')
  process.exit(0)
}
const lines = text.split('\n')
const start = lines.findIndex((line) => /^- id: dsh-peer\s*$/.test(line))
if (start < 0) { console.error('no dsh-peer row'); process.exit(2) }
let humanLine = -1
for (let i = start + 1; i < lines.length && !/^- id: /.test(lines[i]); i += 1) {
  if (/^\s+human:\s*\S+/.test(lines[i])) humanLine = i
}
if (humanLine < 0) { console.error('no human line inside the row'); process.exit(2) }
lines.splice(humanLine + 1, 0, '      replyWakes: true')
writeFileSync(file, lines.join('\n'))
console.log('added replyWakes after line', humanLine + 1)
console.log(lines.slice(start, humanLine + 3).join('\n'))
