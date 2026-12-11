// Pre-publish / CI audit: refuse to ship infrastructure details or credentials.
//
// Run standalone (`node scripts/audit.mjs`) or automatically through
// `npm publish` (package.json → scripts.prepublishOnly) and the CI workflow.
//
// Flags:
//   --strict   also flag `user@host` ssh-style targets and bare hostnames in yaml
import fs from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
const strict = args.includes('--strict')
const root = process.cwd()

const TEXT = /\.(js|mjs|ts|json|md|yml|yaml|svg|sh|ps1|txt)$/i
const SKIP_DIRS = new Set(['.git', 'node_modules', 'docs/mock'])

/** Addresses that are documentation-only or local must never trip the audit. */
const SAFE_V4 = [
  /^127\./, /^10\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./,
  /^203\.0\.113\./, /^198\.51\.100\./, /^192\.0\.2\./, /^0\.0\.0\.0$/, /^169\.254\./,
]

const RULES = [
  { name: 'private key material', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'npm token', re: /\bnpm_[A-Za-z0-9]{30,}/ },
  { name: 'api key', re: /\bsk-[A-Za-z0-9]{20,}/ },
  { name: 'github token', re: /\bgh[pousr]_[A-Za-z0-9]{25,}/ },
  { name: 'auth token header', re: /_authToken\s*[:=]\s*["']?[A-Za-z0-9_\-]{16,}/ },
  { name: 'authorization bearer', re: /Authorization:\s*Bearer\s+[A-Za-z0-9._\-]{16,}/i },
  { name: 'ssh public key literal', re: /ssh-ed25519\s+AAAAC3NzaC1lZDI1NTE5AAAA[A-Za-z0-9+/=]{10,}/ },
  { name: 'personal home path', re: /\/Users\/[A-Za-z0-9._-]+\/|[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\/ },
]

if (strict) {
  RULES.push({ name: 'ssh target with host', re: /\bssh\s+[^\s]+@[^\s]+/ })
  RULES.push({ name: 'hard-coded host in config', re: /^\s*host:\s*(?!hub\.example\.com)[a-z0-9.-]+\.[a-z]{2,}\s*$/m })
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = path.relative(root, path.join(dir, entry.name)).split(path.sep).join('/')
    if (SKIP_DIRS.has(entry.name) || SKIP_DIRS.has(rel)) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else out.push(full)
  }
  return out
}

const findings = []
for (const file of walk(root)) {
  if (!TEXT.test(file)) continue
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch { continue }
  const rel = path.relative(root, file).split(path.sep).join('/')
  // A BOM is not a credential, but it breaks the package: dsh reads package.json with JSON.parse
  // and skips the whole plugin when the first byte is not `{`.
  if (text.charCodeAt(0) === 0xFEFF) findings.push(`${rel}:1  UTF-8 BOM (breaks the loader)`)
  const lines = text.split('\n')
  lines.forEach((line, index) => {
    for (const rule of RULES) {
      if (rule.re.test(line)) findings.push(`${rel}:${index + 1}  ${rule.name}`)
    }
    const ips = line.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) ?? []
    for (const ip of ips) {
      if (SAFE_V4.some((safe) => safe.test(ip))) continue
      findings.push(`${rel}:${index + 1}  public IPv4 ${ip}`)
    }
  })
}

if (findings.length === 0) {
  console.log('audit: clean')
  process.exit(0)
}
console.error(`audit: ${findings.length} finding(s) — refusing to publish`)
for (const finding of findings) console.error('  ' + finding)
process.exit(1)
