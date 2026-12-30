/**
 * Writes THIRD-PARTY-NOTICES.txt: the packages of others that end up in W-Link's apps, with their licenses, as the
 * bundler sees them. Run it after a dependency changed.   node scripts/notices.mjs [--check]
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const desktop = join(root, 'apps', 'desktop')
const { build } = createRequire(join(desktop, 'package.json'))('esbuild')
const { metafile } = await build({
  entryPoints: ['main/index.ts', 'preload/index.ts', 'capture/capture.ts', 'capture/preload.ts', 'mcp/server.ts', 'renderer/app.ts', 'renderer/live-window.ts'].map(file => join(desktop, 'src', file)),
  bundle: true,
  write: false,
  metafile: true,
  platform: 'node',
  outdir: join(root, 'unused'),
  external: ['electron', 'original-fs'],
  logLevel: 'error',
  absWorkingDir: root,
})
const packages = new Map()
for (const input of Object.keys(metafile.inputs)) {
  const at = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input)?.[1]
  if (!at)
    continue
  const dir = join(root, at)
  const about = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  packages.set(`${about.name} ${about.version}`, { dir, about })
}
const parts = [
  'W-Link: notices for software of others',
  '',
  'W-Link\'s own code is in this repository. Its apps also contain the software below, each under its own license.',
  '',
  '- Electron (MIT) and Chromium with its components, in the Windows apps: see LICENSE.electron.txt and LICENSES.chromium.html,',
  '  which every app unpacks next to its program. FFmpeg (ffmpeg.dll, LGPL 2.1 or later) comes with Electron.',
  '- NSIS (zlib/libpng license), whose stub unpacks the portable exes.',
  '- Kotlin standard library (Apache License 2.0), in the Android apps.',
  '- The Gradle wrapper (Apache License 2.0), in this repository, to build the Android apps.',
  '- The Vulkan headers (Apache License 2.0 or MIT), used to build native/remote-gpu.',
  '',
  `Packages bundled into the Windows apps (${packages.size}):`,
]
for (const [name, { dir, about }] of [...packages].sort(([a], [b]) => a.localeCompare(b, 'en'))) {
  const file = readdirSync(dir).find(entry => /^licen[cs]e/i.test(entry))
  parts.push('', '-'.repeat(100), `${name} (${typeof about.license === 'string' ? about.license : 'see below'})`, '', file ? readFileSync(join(dir, file), 'utf8').replace(/\r\n/g, '\n').trim() : `No license file in the package. ${about.homepage ?? ''}`)
}
const text = `${parts.join('\n')}\n`
const target = join(root, 'THIRD-PARTY-NOTICES.txt')
if (process.argv.includes('--check')) {
  if (!existsSync(target) || readFileSync(target, 'utf8').replace(/\r\n/g, '\n') !== text) {
    console.error('THIRD-PARTY-NOTICES.txt is out of date: run node scripts/notices.mjs')
    process.exit(1)
  }
}
else {
  writeFileSync(target, text)
}
console.info(`${packages.size} packages: ${[...packages.keys()].sort().join(', ')}`)
