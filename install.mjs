#!/usr/bin/env node
/**
 * Registers dsh-peer-link into an existing DSH profile on this device.
 *
 *   node install.mjs --home /root/.dsh --profile web
 *
 * Two things make this robust for people who are not us:
 *
 * 1. The files are copied into `<profile>/vendor/dsh-peer-link` and the profile depends on
 *    `link:./vendor/dsh-peer-link`. A profile that merely depended on an npm version got
 *    silently swapped back to that version the next time anything ran `pnpm install`
 *    (the registry copy predated the fix), which is indistinguishable from "my edit did
 *    nothing". A link dependency cannot be replaced by a fetch.
 * 2. `node_modules/dsh-peer-link` is pointed at that vendor directory directly, so the
 *    bundle resolves even before anything runs an install.
 *
 * Re-running is safe: existing rows and markers are kept.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, appendFileSync, lstatSync, rmSync, symlinkSync, copyFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE_NAME = 'dsh-peer-link'
const RUNTIME_FILES = ['index.js', 'client.js', 'room.js', 'ws-mini.mjs', 'install.mjs', 'package.json', 'cordis.patch.yml', 'awareness.md', 'icon.svg', 'enroll.js', 'qr.js', 'vendor/qrcode.mjs', 'vendor/qrcode.LICENSE']

const args = process.argv.slice(2)
function option(name, fallback) {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback
}
const flag = (name) => args.includes(`--${name}`)

const home = option('home', path.join(process.env.HOME ?? process.env.USERPROFILE ?? '/root', '.dsh'))
const profile = option('profile', 'web')
const profileDir = path.join(home, 'profiles', profile)
const packageFile = path.join(profileDir, 'package.json')
const patchFile = path.join(profileDir, 'cordis.patch.yml')
const vendorDir = path.join(profileDir, 'vendor', PACKAGE_NAME)
const linkDir = path.join(profileDir, 'node_modules', PACKAGE_NAME)
const sourceDir = path.resolve(option('from', path.dirname(fileURLToPath(import.meta.url))))

if (!existsSync(profileDir)) {
  console.error(`profile 不存在：${profileDir}`)
  console.error(`请先运行 dsh --profile ${profile} --help 初始化该 profile`)
  process.exit(2)
}

const changes = []
const warnings = []

// 0. Copy the runtime files into the profile's own vendor directory.
mkdirSync(vendorDir, { recursive: true })
let copied = 0
for (const file of RUNTIME_FILES) {
  const from = path.join(sourceDir, file)
  if (!existsSync(from)) { warnings.push(`源文件缺失：${file}`); continue }
  // Nested entries (vendor/qrcode.mjs) need their directory before the copy.
  mkdirSync(path.dirname(path.join(vendorDir, file)), { recursive: true })
  copyFileSync(from, path.join(vendorDir, file))
  copied += 1
}
if (copied > 0) changes.push(`vendor/${PACKAGE_NAME}: ${copied} 个文件`)

// 1. Point node_modules at the vendor copy (a real directory here is the npm copy that
//    caused the silent downgrade, so replace it).
mkdirSync(path.dirname(linkDir), { recursive: true })
try {
  const stat = lstatSync(linkDir)
  const isLink = stat.isSymbolicLink()
  if (!isLink) {
    rmSync(linkDir, { recursive: true, force: true })
    changes.push('node_modules: 移除旧的真实目录副本')
  } else {
    rmSync(linkDir, { force: true })
  }
} catch { /* absent is fine */ }
try {
  symlinkSync(path.relative(path.dirname(linkDir), vendorDir), linkDir, process.platform === 'win32' ? 'junction' : 'dir')
  changes.push('node_modules: 指向 vendor（符号链接）')
} catch (error) {
  warnings.push(`无法创建链接：${error instanceof Error ? error.message : String(error)}`)
}

// 2. Profile manifest: a link dependency plus the bundle entry, after the shipped layers.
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
manifest.dependencies = manifest.dependencies ?? {}

let manifestChanged = false
const previous = manifest.dependencies[PACKAGE_NAME]
if (previous !== `link:./vendor/${PACKAGE_NAME}`) {
  manifest.dependencies[PACKAGE_NAME] = `link:./vendor/${PACKAGE_NAME}`
  manifestChanged = true
  changes.push(`package.json: dependencies.${PACKAGE_NAME} = link:./vendor/${PACKAGE_NAME}${previous ? `（原为 ${previous}）` : ''}`)
}
const bundles = Array.isArray(manifest.dsh.profile.bundles) ? manifest.dsh.profile.bundles : []
if (!bundles.includes(PACKAGE_NAME)) {
  bundles.push(PACKAGE_NAME)
  manifest.dsh.profile.bundles = bundles
  manifestChanged = true
  changes.push(`package.json: bundles += ${PACKAGE_NAME}`)
}
if (manifestChanged) writeFileSync(packageFile, `${JSON.stringify(manifest, null, 2)}\n`)

// 3. Patch layer: one id-targeted row so a profile override can still tune it.
let patch = existsSync(patchFile) ? readFileSync(patchFile, 'utf8') : ''
if (!/^-?\s*id:\s*dsh-peer\b/m.test(patch)) {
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
  changes.push('cordis.patch.yml: += dsh-peer row')
}

// 4. Home-level instructions, so a device that has the bundle also knows it has it.
const agentsFile = path.join(home, 'AGENTS.md')
const awarenessFile = path.join(sourceDir, 'awareness.md')
const AWARENESS_MARKER = '## 多设备 DSH 联系插件 dsh-peer'
if (existsSync(awarenessFile)) {
  const agents = existsSync(agentsFile) ? readFileSync(agentsFile, 'utf8') : ''
  if (!agents.includes(AWARENESS_MARKER)) {
    if (existsSync(agentsFile)) {
      writeFileSync(`${agentsFile}.bak-dsh-peer`, agents)
      appendFileSync(agentsFile, agents.endsWith('\n') ? '\n' : '\n\n')
    }
    appendFileSync(agentsFile, readFileSync(awarenessFile, 'utf8'))
    changes.push('AGENTS.md: += dsh-peer 认知说明')
  }
}

// 5. Prove the installed copy is a real build, not a stub or an old registry file.
const markerFile = path.join(vendorDir, 'client.js')
let verified = false
if (existsSync(markerFile)) {
  const client = readFileSync(markerFile, 'utf8')
  verified = client.includes('snapDecision') && client.includes('__ModuleLoader__')
}
if (!verified) warnings.push('vendor/client.js 看起来不是完整构建（缺少标记）')

for (const change of changes) console.log(change)
for (const warning of warnings) console.log(`警告：${warning}`)
if (changes.length === 0 && warnings.length === 0) console.log(`plugin already registered in profile ${profile}`)
console.log(`installed: ${vendorDir}`)
console.log(`verified: ${verified ? 'yes' : 'no'}  (链接: ${linkDir})`)
console.log('restart DSH (or `dsh web`) for the client half to reload')
process.exit(verified ? 0 : 4)
