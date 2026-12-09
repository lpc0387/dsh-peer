// Validates index.json with the DSH market validator, when a DSH installation provides it.
// Falls back to a structural check in CI, where DSH is not installed.
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const anchor = process.env.DSH_INSTALL_DIR

async function loadValidator() {
  if (!anchor) return null
  try {
    const pkgDir = path.dirname(
      (await import('node:module')).createRequire(path.join(anchor, 'package.json'))
        .resolve('@deepseek-ai/dsh-plugin-market-index/package.json'),
    )
    const mod = await import(pathToFileURL(path.join(pkgDir, 'lib/index.js')).href)
    return mod.parseMarketIndex
  } catch {
    return null
  }
}

const indexUrl = 'https://raw.githubusercontent.com/lpc0387/dsh-peer/main/index.json'
const raw = fs.readFileSync('index.json', 'utf8')
const document = JSON.parse(raw)

const structural = document.format === 1
  && typeof document.title?.zh === 'string'
  && Array.isArray(document.plugins)
  && document.plugins.length > 0
  && document.plugins.every((plugin) => plugin.name
    && Array.isArray(plugin.versions)
    && plugin.versions.every((version) => version.version
      && version.source?.type
      && (version.source.type !== 'git' || /^[0-9a-f]{40}$/.test(version.source.commit ?? ''))))

if (!structural) {
  console.error('index.json: structural check failed')
  process.exit(1)
}

const parse = await loadValidator()
if (parse) {
  try {
    const parsed = parse(document, indexUrl)
    console.log('index.json: VALID (validator)', parsed.plugins.map((p) => `${p.name}@${p.versions[0].version}`).join(', '))
  } catch (error) {
    console.error('index.json: INVALID', error.path, error.reason ?? error.message)
    process.exit(1)
  }
} else {
  console.log('index.json: structural check passed (no DSH validator available)')
}
