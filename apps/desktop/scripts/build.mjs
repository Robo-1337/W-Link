// Bundles the two main processes, the preload, and the page into out/. Each app is one bundle, so it ships without node_modules.
import { copyFile, mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { build } from 'esbuild'

import { buildHelpers } from '../../../native/helpers/build.mjs'
import { publicUpdateKey } from '../../../scripts/signing.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const out = join(root, 'out')
await mkdir(out, { recursive: true })
buildHelpers()

/**
 * Electron's own `fs` shows an .asar file as a folder, so projects that contain one (any Electron app's build) could not
 * be synced: replacing the file failed. The code that handles projects' files gets the plain `fs` instead (Electron
 * keeps it as `original-fs`); the rest needs Electron's, to read this app's own files out of its app.asar.
 */
const plainFs = {
  name: 'plain-fs-for-project-files',
  setup(build) {
    const files = /[\\/]packages[\\/]core[\\/]src[\\/](?:workspace|sync-client|live-sync|boost|update|local-files|file-stream|file-pieces|manual-files)\.ts$/
    build.onResolve({ filter: /^node:fs(?:\/promises)?$/ }, args => (files.test(args.importer) ? { path: args.path, namespace: 'plain-fs' } : undefined))
    build.onLoad({ filter: /.*/, namespace: 'plain-fs' }, args => ({ contents: `module.exports = require('original-fs')${args.path.endsWith('promises') ? '.promises' : ''}`, loader: 'js' }))
  },
}
const node = { bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron', 'original-fs'], logLevel: 'warning' }
const version = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version
// The build ID tells two builds of one version apart, for node updates: the local time of the build, to the second.
const now = new Date()
const pad = n => String(n).padStart(2, '0')
const buildId = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
for (const role of ['node', 'client']) {
  await build({ ...node, plugins: [plainFs], entryPoints: [join(root, 'src/main/index.ts')], outfile: join(out, `main-${role}.cjs`), define: { __WLINK_ROLE__: JSON.stringify(role), __WLINK_BUILD__: JSON.stringify(buildId), __WLINK_VERSION__: JSON.stringify(version), __WLINK_UPDATE_KEY__: JSON.stringify(publicUpdateKey()) } })
}
await build({ ...node, entryPoints: [join(root, 'src/preload/index.ts')], outfile: join(out, 'preload.cjs') })
// The node's hidden capture window for the live view (src/capture).
await build({ ...node, entryPoints: [join(root, 'src/capture/preload.ts')], outfile: join(out, 'capture-preload.cjs') })
await build({ bundle: true, platform: 'browser', format: 'iife', target: 'chrome130', entryPoints: [join(root, 'src/capture/capture.ts')], outfile: join(out, 'capture.js'), logLevel: 'warning' })
await copyFile(join(root, 'src/capture/capture.html'), join(out, 'capture.html'))
// Sends a node update from the command line (see src/cli/push-update.ts).
await build({ ...node, entryPoints: [join(root, 'src/cli/push-update.ts')], outfile: join(out, 'wlink-push-update.cjs') })
// Switches a node to its WLinkDev session from the command line (see src/cli/session.ts).
await build({ ...node, entryPoints: [join(root, 'src/cli/session.ts')], outfile: join(out, 'wlink-session.cjs') })
await build({ ...node, entryPoints: [join(root, 'src/cli/link-check.ts')], outfile: join(out, 'wlink-check.cjs') })
await build({ ...node, entryPoints: [join(root, 'src/cli/kvm.ts')], outfile: join(out, 'wlink-kvm.cjs') })
await build({ ...node, entryPoints: [join(root, 'src/cli/remote-test.ts')], outfile: join(out, 'wlink-remote-test.cjs') })
await build({ ...node, entryPoints: [join(root, 'src/cli/job.ts')], outfile: join(out, 'wlink-job.cjs') })
await build({ ...node, entryPoints: [join(root, 'src/cli/sync.ts')], outfile: join(out, 'wlink-sync.cjs') })
await build({ ...node, entryPoints: [join(root, 'src/cli/invite.ts')], outfile: join(out, 'wlink-invite.cjs') })
await build({ ...node, entryPoints: [join(root, 'src/cli/wake.ts')], outfile: join(out, 'wlink-wake.cjs') })
await build({ ...node, entryPoints: [join(root, 'src/cli/run.ts')], outfile: join(out, 'wlink-run.cjs') })
await build({ ...node, entryPoints: [join(root, 'src/cli/forward.ts')], outfile: join(out, 'wlink-forward.cjs') })
// The MCP server for Claude Code and other AI apps: one self-contained ES module that Node.js (or the app's runtime) runs.
await build({ bundle: true, platform: 'node', format: 'esm', target: 'node22', entryPoints: [join(root, 'src/mcp/server.ts')], outfile: join(out, 'wlink-mcp.mjs'), define: { __WLINK_VERSION__: JSON.stringify(version) }, banner: { js: "import { createRequire as __wlinkRequire } from 'node:module'; const require = __wlinkRequire(import.meta.url);" }, logLevel: 'warning' })
await build({ bundle: true, platform: 'browser', format: 'iife', target: 'chrome130', entryPoints: [join(root, 'src/renderer/app.ts')], outfile: join(out, 'renderer.js'), logLevel: 'warning' })
// The live view's own window (Pop out).
await build({ bundle: true, platform: 'browser', format: 'iife', target: 'chrome130', entryPoints: [join(root, 'src/renderer/live-window.ts')], outfile: join(out, 'live.js'), logLevel: 'warning' })
for (const file of ['index.html', 'live.html', 'style.css'])
  await copyFile(join(root, 'src/renderer', file), join(out, file))
// The window and taskbar icon (made by scripts/make-icon.mjs).
await copyFile(join(root, 'build/icon.png'), join(out, 'icon.png'))
// The same icon as an .ico: the app copies it out for the taskbar and its Start menu shortcut (main/index.ts).
await copyFile(join(root, 'build/icon.ico'), join(out, 'icon.ico'))
console.info(`Built out/ (build ${buildId})`)
