/**
 * Builds the portable exes into dist/:
 *
 *   node scripts/dist.mjs [node] [client] [--no-scan]
 *
 * 1. W-Link's Windows helpers (native/helpers) and the bundles (build.mjs); 2. the exes, everything in them signed when
 * this builder has a certificate; 3. a seal next to the Node exe (`.sig`), so nodes take it as an update; 4. a scan with
 * Microsoft Defender, when it is there: a detection fails the build.
 *
 * Works from a fresh clone: the update key is made when there is none (see scripts/signing.mjs).
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { buildHelpers, helpersOut } from '../../../native/helpers/build.mjs'
import { ensureUpdateKey, sealUpdate, signFiles, signingDir } from '../../../scripts/signing.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const roles = ['node', 'client'].filter(role => args.includes(role) || !args.some(a => a === 'node' || a === 'client'))
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

function run(file, parameters) {
  const result = spawnSync(file, parameters, { cwd: root, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' })
  process.stdout.write(result.stdout ?? '')
  if (result.status !== 0)
    throw new Error(`${parameters[0]} failed${result.error ? `: ${result.error.message}` : ''}.`)
  return result.stdout
}

if (ensureUpdateKey())
  console.info(`Made a key for node updates in ${signingDir}. Keep a copy of it: nodes built with it take updates from you only.`)
buildHelpers({ log: line => console.info(line) })
const native = join(root, '..', '..', 'native', 'remote-gpu', 'build')
const programs = [
  ...readdirSync(helpersOut).filter(name => name.endsWith('.exe')).map(name => join(helpersOut, name)),
  ...['wlink-gpu-server.exe', 'wlink_vk.dll'].map(name => join(native, name)).filter(existsSync),
]
const signed = signFiles(programs)
console.info(signed === undefined ? 'No code-signing certificate: the exes stay unsigned (node scripts/signing.mjs init makes one).' : `Signed ${signed} helper programs.`)

const build = /build ([\d-]+ [\d:]+)/.exec(run(process.execPath, [join(root, 'scripts', 'build.mjs')]))?.[1]
for (const role of roles)
  run(process.execPath, [join(root, 'node_modules', 'electron-builder', 'cli.js'), '--config', `electron-builder.${role}.json`, '--publish', 'never'])

const exes = roles.map(role => join(root, 'dist', `W-Link-${role === 'node' ? 'Node' : 'Client'}-${version}.exe`))
for (const exe of exes.filter(file => /Node/.test(file))) {
  const sha256 = createHash('sha256').update(readFileSync(exe)).digest('hex')
  writeFileSync(`${exe}.sig`, `${JSON.stringify(sealUpdate({ build, size: statSync(exe).size, sha256 }), null, 2)}\n`)
}

const defender = join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Windows Defender', 'MpCmdRun.exe')
if (existsSync(defender) && !args.includes('--no-scan')) {
  for (const target of [helpersOut, ...exes]) {
    // Only looks: nothing is quarantined, and no exclusion is made.
    const scan = spawnSync(defender, ['-Scan', '-ScanType', '3', '-File', target, '-DisableRemediation'], { encoding: 'utf8', windowsHide: true })
    if (/found no threats/i.test(scan.stdout))
      console.info(`Defender: no threats in ${target}`)
    else if (scan.status === 2 && /threat/i.test(scan.stdout))
      throw new Error(`Defender found something in ${target}:\n${scan.stdout}`)
    else
      console.warn(`Defender could not scan ${target} (code ${scan.status}): ${scan.stdout?.trim().split('\n').at(-1) ?? ''}`)
  }
}
console.info(`Done: ${exes.join(', ')} (build ${build})`)
