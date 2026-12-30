// Runs the core tests inside Electron's own runtime. Electron uses BoringSSL, not OpenSSL, and TLS that
// works under plain Node can fail there (Ed25519 certificates did), so the shipped runtime is tested too.
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const electron = require('electron')
const core = join(dirname(fileURLToPath(import.meta.url)), '../../../packages/core')
const vitest = join(core, 'node_modules/vitest/vitest.mjs')
const result = spawnSync(electron, [vitest, 'run'], { cwd: core, stdio: 'inherit', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })
process.exit(result.status ?? 1)
