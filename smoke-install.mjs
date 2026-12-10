// The installer must produce a profile that a later `pnpm install` cannot silently
// downgrade: files vendored inside the profile, a link dependency, and a symlink that
// already resolves before any install runs.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const repo = process.argv[2] ?? '.'
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-peer-install-'))
const home = path.join(tmp, '.dsh')
const profileDir = path.join(home, 'profiles', 'web')
fs.mkdirSync(profileDir, { recursive: true })
// Pretend the profile was already broken the way ours was: an npm version dependency.
fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
  name: 'dsh-profile-web',
  private: true,
  dependencies: { 'dsh-peer-link': '0.2.0' },
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
}, null, 2))
fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), '# existing layer\n')

const output = execFileSync(process.execPath, [path.join(repo, 'install.mjs'), '--home', home, '--profile', 'web'], { encoding: 'utf8' })

const manifest = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'))
const vendorClient = path.join(profileDir, 'vendor', 'dsh-peer-link', 'client.js')
const linkPath = path.join(profileDir, 'node_modules', 'dsh-peer-link')
const patch = fs.readFileSync(path.join(profileDir, 'cordis.patch.yml'), 'utf8')

const checks = [
  ['the dependency becomes a link instead of a registry version',
    manifest.dependencies['dsh-peer-link'] === 'link:./vendor/dsh-peer-link'],
  ['the bundle is registered', (manifest.dsh?.profile?.bundles ?? []).includes('dsh-peer-link')],
  ['runtime files are vendored inside the profile', fs.existsSync(vendorClient)],
  ['the vendored client is a real build', fs.readFileSync(vendorClient, 'utf8').includes('snapDecision')],
  ['node_modules resolves to the vendor copy', fs.existsSync(linkPath) && fs.realpathSync(linkPath) === fs.realpathSync(path.dirname(vendorClient))],
  ['the patch layer gains the row', /id:\s*dsh-peer/.test(patch)],
  ['the installer reports verification', /verified:\s*yes/.test(output)],
]

let failed = 0
for (const [name, ok] of checks) {
  console.log(`${ok ? '✓' : '✗'} ${name}`)
  if (!ok) failed += 1
}
if (failed) {
  console.log('--- installer output ---')
  console.log(output)
}
console.log(`--- ${checks.length - failed}/${checks.length} assertions passed`)
try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }) } catch { /* best effort */ }
process.exit(failed === 0 ? 0 : 1)
