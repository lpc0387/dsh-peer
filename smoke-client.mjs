// Local smoke test: load the browser half with a stub module loader and Context.
// This cannot prove how it looks, only that the bundle registers itself and asks
// for the overlay seat it is supposed to own.

import path from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = process.argv[2]
const loaded = []

globalThis.window = {
  __ModuleLoader__: {
    load(entry) {
      loaded.push(entry)
    },
  },
}

await import(pathToFileURL(path.join(dir, 'client.js')).href)

if (loaded.length !== 1) {
  console.error(`expected exactly one module registration, got ${loaded.length}`)
  process.exit(1)
}
const entry = loaded[0]
console.log('module id       :', entry.id)

const React = {
  createElement: () => null,
  useState: (initial) => [initial, () => {}],
  useCallback: (fn) => fn,
  useEffect: () => {},
  useMemo: (fn) => fn(),
  useRef: () => ({ current: null }),
}

const registered = []
let injection = null
const plugin = entry.factory((request) => {
  if (request === 'react') return React
  throw new Error(`unexpected require(${request})`)
})

const hostname = entry.id.split('/').pop()
if (entry.id !== '@local/dsh-peer') {
  console.error(`module id must equal the package name, got ${entry.id}`)
  process.exit(1)
}

plugin.apply({
  slots: {
    inject(name, callback) {
      injection = name
      callback()
    },
    register(options, component) {
      registered.push({ options, component })
      return () => {}
    },
  },
})

console.log('inject services :', JSON.stringify(plugin.inject))
console.log('slot injected   :', injection)
console.log('registrations   :', registered.map((item) => `${item.options.name}#${item.options.id}`).join(', '))
console.log('component type  :', typeof registered[0]?.component)

const ok = entry.id === '@local/dsh-peer'
  && plugin.inject?.includes('slots')
  && injection === 'shell.overlay'
  && registered.length === 1
  && typeof registered[0]?.component === 'function'
console.log(ok ? 'OK' : 'FAILED')
process.exit(ok ? 0 : 1)
