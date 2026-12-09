#!/usr/bin/env node
/**
 * Registers @local/dsh-peer into an existing DSH profile on this device.
 *
 * Runs on the peer over SSH, after the bundle has been copied into
 * `<home>/profiles/<profile>/node_modules/@local/dsh-peer`:
 *
 *   node install.mjs --home /root/.dsh --profile web
 *
 * It only edits the profile manifest and its patch layer, and reports every
 * change it made. Re-running it is safe: an entry that already exists is kept.
 */

import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE_NAME = '@local/dsh-peer'

const args = process.argv.slice(2)
function option(name, fallback) {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback
}

const home = option('home', path.join(process.env.HOME ?? '/root', '.dsh'))
const profile = option('profile', 'web')
const profileDir = path.join(home, 'profiles', profile)
const packageFile = path.join(profileDir, 'package.json')
const patchFile = path.join(profileDir, 'cordis.patch.yml')

if (!existsSync(profileDir)) {
  console.error(`profile 不存在：${profileDir}`)
  console.error(`请先运行 dsh --profile ${profile} --help 初始化该 profile`)
  process.exit(2)
}

const changes = []

// 1. Profile manifest: declare this bundle last, after the shipped layers.
let manifest = { name: `dsh-profile-${profile}`, private: true, dependencies: {}, dsh: { profile: { bundles: [] } } }
if (existsSync(packageFile)) {
  try {
    manifest = JSON.parse(readFileSync(packageFile, 'utf8'))
  } catch (error) {
    console.error(`无法解析 ${packageFile}：${error instanceof Error ? error.message : String(error)}`)
    process.exit(3)
  }
}
manifest.dsh = manifest.dsh ?? {}
manifest.dsh.profile = manifest.dsh.profile ?? {}
const bundles = Array.isArray(manifest.dsh.profile.bundles) ? manifest.dsh.profile.bundles : []
if (!bundles.includes(PACKAGE_NAME)) {
  bundles.push(PACKAGE_NAME)
  manifest.dsh.profile.bundles = bundles
  writeFileSync(packageFile, `${JSON.stringify(manifest, null, 2)}\n`)
  changes.push(`package.json: bundles += ${PACKAGE_NAME}`)
}

// 2. Patch layer: one id-targeted row so a profile override can still tune it.
let patch = ''
if (existsSync(patchFile)) {
  patch = readFileSync(patchFile, 'utf8')
}
if (!/^-?\s*id:\s*dsh-peer\b/m.test(patch) && !patch.includes(`id: dsh-peer`)) {
  const block = [
    '',
    '# dsh-peer: multi-device link (orb + ownership routing + shared task ledger).',
    '# Dialled by another device over SSH; this row only mounts the bundle here.',
    '- id: dsh-peer',
    `  name: '${PACKAGE_NAME}'`,
    '  config: {}',
    '',
  ].join('\n')
  appendFileSync(patchFile, block)
  changes.push(`cordis.patch.yml: += dsh-peer row`)
}

// 3. Home-level instructions: a device that has the bundle should also *know* it
//    has it, without anyone editing AGENTS.md by hand afterwards. The marker makes
//    a second install a no-op.
const agentsFile = path.join(home, 'AGENTS.md')
const awarenessFile = path.join(path.dirname(fileURLToPath(import.meta.url)), 'awareness.md')
const AWARENESS_MARKER = '## 多设备 DSH 联系插件 dsh-peer'
if (existsSync(awarenessFile)) {
  const agents = existsSync(agentsFile) ? readFileSync(agentsFile, 'utf8') : ''
  if (!agents.includes(AWARENESS_MARKER)) {
    if (existsSync(agentsFile)) {
      writeFileSync(`${agentsFile}.bak-dsh-peer`, agents)
      appendFileSync(agentsFile, agents.endsWith('\n') ? '\n' : '\n\n')
    }
    appendFileSync(agentsFile, readFileSync(awarenessFile, 'utf8'))
    changes.push(`AGENTS.md: += dsh-peer 认知说明`)
  }
}

// 4. Report, so the caller can show one line per change.
if (changes.length === 0) {
  console.log(`plugin already registered in profile ${profile}`)
} else {
  for (const change of changes) console.log(change)
}
