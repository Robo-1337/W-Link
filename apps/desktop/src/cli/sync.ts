/**
 * Sends a local folder to a project on a paired node, or gets a path back, as this PC's W-Link Client:
 *
 *   node out/wlink-sync.cjs push <local folder> <project> [--keep]   (--keep: do not remove node files missing here)
 *   node out/wlink-sync.cjs pull <project> <path on the node> <local folder>
 *   node out/wlink-sync.cjs live <local folder> <project>      (keeps both the same, both ways, until Ctrl+C)
 */
import type { SyncProgress } from '@wlink/core'

import process from 'node:process'

import { join } from 'node:path'

import { JsonStore, LiveSync, pullPath, pushFolder } from '@wlink/core'

import { exitWith, openLink } from './common'

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const { link } = await openLink(args)
  const keep = args.includes('--keep')
  const [mode, a, b, c] = args.filter(arg => arg !== '--keep')
  const started = Date.now()
  let last = 0
  const onProgress = (p: SyncProgress) => {
    if (Date.now() - last < 10_000)
      return
    last = Date.now()
    console.info(`  ${JSON.stringify(p)}  ${Math.round((Date.now() - started) / 1000)} s`)
  }
  if (mode === 'live' && a && b) {
    const store = new JsonStore()
    const sync = new LiveSync({
      link: () => link,
      project: b,
      dir: a,
      stateFile: store.path(join('live-sync', `cli-${link.node.fingerprint.slice(0, 16)}-${b}.json`)),
      onEvent: event => console.info(`${event.kind}: ${event.message}`),
    })
    await link.call({ cmd: 'project-create', project: b })
    await sync.start()
    console.info(`Live sync: ${sync.dir} <-> ${link.node.name} ${b} (Ctrl+C to stop)`)
    let last = ''
    const timer = setInterval(() => {
      const s = sync.status
      const line = `${s.state}: ${s.files} files, ${s.sent} sent, ${s.received} received, ${s.deleted} deleted, ${s.conflicts} conflicts${s.last ? ` (${s.last})` : ''}${s.error ? ` - ${s.error}` : ''}`
      if (line !== last)
        console.info(line)
      last = line
    }, 500)
    const stop = () => void sync.stop().finally(() => {
      clearInterval(timer)
      link.close()
      process.exit(0)
    })
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
    return
  }
  try {
    if (mode === 'push' && a && b) {
      const result = await pushFolder(link, a, b, { removeMissing: !keep, onProgress })
      console.info(`sent ${result.sent.length} of ${result.files} files (${(result.bytes / 1024 / 1024).toFixed(0)} MB), ${result.unchanged} unchanged, ${result.removed.length} removed${result.unreadable?.length ? ` (left out, not readable: ${result.unreadable.join(', ')}; nothing was removed on the node)` : ''}${result.tooLarge ? ` (left out, over the file size limit: ${result.tooLarge.join(', ')})` : ''}, in ${Math.round((Date.now() - started) / 1000)} s`)
    }
    else if (mode === 'pull' && a && b && c) {
      const result = await pullPath(link, a, b, c, { onProgress })
      console.info(`received ${result.received.length} files (${(result.bytes / 1024 / 1024).toFixed(1)} MB), ${result.unchanged} unchanged${result.tooLarge ? ` (left out, over the file size limit: ${result.tooLarge.join(', ')})` : ''}, in ${Math.round((Date.now() - started) / 1000)} s`)
    }
    else {
      throw new Error('Usage: wlink-sync push <local folder> <project> [--keep] | pull <project> <path> <local folder> | live <local folder> <project>')
    }
  }
  finally {
    link.close()
  }
}

main().catch(exitWith)
