#!/usr/bin/env node
// Finish the rename on this Host: the installed bundle must be addressable as
// `dsh-peer-link`, because the client module registers under that id.
import { existsSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const home = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
const profile = process.argv[2] ?? 'web'
const profileDir = path.join(home, 'profiles', profile)
const modules = path.join(profileDir, 'node_modules')
const oldDir = path.join(modules, '@local', 'dsh-peer')
const newDir = path.join(modules, 'dsh-peer-link')

if (existsSync(oldDir) && !existsSync(newDir)) {
  renameSync(oldDir, newDir)
  console.log('moved bundle to', newDir)
} else if (existsSync(newDir)) {
  console.log('bundle already at', newDir)
} else {
  console.error('no installed bundle found')
  process.exit(2)
}

// 1. profile manifest: bundles must name the new package
const pkgFile = path.join(profileDir, 'package.json')
const manifest = JSON.parse(readFileSync(pkgFile, 'utf8'))
manifest.dsh ??= {}
manifest.dsh.profile ??= {}
const bundles = Array.isArray(manifest.dsh.profile.bundles) ? manifest.dsh.profile.bundles : []
const mapped = bundles.map((name) => (name === '@local/dsh-peer' ? 'dsh-peer-link' : name))
if (!mapped.includes('dsh-peer-link')) mapped.push('dsh-peer-link')
manifest.dsh.profile.bundles = mapped
if (manifest.dependencies?.['@local/dsh-peer']) {
  delete manifest.dependencies['@local/dsh-peer']
  manifest.dependencies['dsh-peer-link'] = `file:${newDir}`
}
writeFileSync(pkgFile, `${JSON.stringify(manifest, null, 2)}\n`)
console.log('manifest bundles:', mapped.filter((name) => name.includes('peer')).join(','))

// 2. loader patch: the row must resolve to the same name
const patchFile = path.join(profileDir, 'cordis.patch.yml')
const text = readFileSync(patchFile, 'utf8')
const patched = text.replace(/^(- id: dsh-peer\s*\n\s*name:\s*)'@local\/dsh-peer'/m, "$1'dsh-peer-link'")
writeFileSync(patchFile, patched)
console.log('patch row:', /name:\s*'dsh-peer-link'/.test(patched) ? "dsh-peer-link" : "UNCHANGED -- check manually")

// 3. report the installed version so the caller can verify it is current
const installed = JSON.parse(readFileSync(path.join(newDir, 'package.json'), 'utf8'))
console.log('installed version:', installed.version, '| name:', installed.name)
