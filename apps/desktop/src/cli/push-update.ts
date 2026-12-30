/**
 * Sends a new W-Link Node (the exe for a PC, the APK for an Android node) to a paired node from the command line, as
 * this PC's W-Link Client:
 *
 *   node out/wlink-push-update.cjs <W-Link-Node.exe | W-Link-Node.apk> [--node <name or ID>]
 *   node out/wlink-push-update.cjs --rollback [--node <name or ID>]
 *
 * It uses the client's pairing in the W-Link settings folder (WLINK_DATA_DIR overrides it), so this PC must be paired
 * with the node, and the node's "Allow updates from paired devices" switch must be on.
 */
import type { Telemetry } from '@wlink/core'

import process from 'node:process'

import { existsSync } from 'node:fs'
import { basename } from 'node:path'

import { DeviceRegistry, errorMessage, findDevice, JsonStore, loadOrCreateIdentity, NodeLink, sendUpdate, shortFingerprint, waitForRestart } from '@wlink/core'

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const option = (name: string) => {
    const at = args.indexOf(name)
    return at >= 0 ? args.splice(at, 2)[1] : undefined
  }
  const nodeName = option('--node')
  const rollback = args.includes('--rollback')
  const file = args.find(arg => !arg.startsWith('--'))
  if (!rollback && !file)
    throw new Error('Usage: wlink-push-update <W-Link-Node.exe> [--node <name or ID>] | --rollback [--node <name or ID>]')
  if (file && !existsSync(file))
    throw new Error(`${file} does not exist.`)

  const store = new JsonStore()
  if (!existsSync(store.path('client-identity.json')))
    throw new Error(`No W-Link Client pairing in ${store.dir}. Pair this PC with the node in W-Link Client first.`)
  const identity = await loadOrCreateIdentity(store, undefined, 'client-identity.json')
  const nodes = (await new DeviceRegistry(store, 'nodes.json').load()).list()
  const selected = (await store.read<{ selected?: string }>('client-settings.json'))?.selected
  const wanted = nodeName
  const node = wanted
    ? findDevice(nodes, wanted)
    : nodes.find(n => n.fingerprint === selected) ?? (nodes.length === 1 ? nodes[0] : undefined)
  if (!node?.url)
    throw new Error(nodes.length ? `Which node? Paired: ${nodes.map(n => `${n.name} (${shortFingerprint(n.fingerprint)})`).join(', ')}. Use --node.` : 'This PC is not paired with any node.')

  const link = new NodeLink({ ...node, url: node.url }, identity)
  try {
    const before = (await link.call<Telemetry>({ cmd: 'status' })).node
    console.info(`${node.name} at ${node.url}: version ${before?.version ?? '?'}, build ${before?.build ?? '?'}`)
    if (rollback) {
      const reply = await link.call<{ message: string }>({ cmd: 'update-rollback' })
      console.info(reply.message)
    }
    else {
      let shown = -1
      const sent = await sendUpdate(link, file!, {
        label: basename(file!),
        onProgress: ({ sent, total }) => {
          const percent = Math.floor(sent / total * 10) * 10
          if (percent !== shown) {
            shown = percent
            console.info(`  sent ${percent}% (${(sent / 1024 / 1024).toFixed(1)} of ${(total / 1024 / 1024).toFixed(1)} MB)`)
          }
        },
      })
      console.info(`${sent.message} (sha256 ${sent.hash.slice(0, 16)})`)
    }
    console.info('Waiting for the node to answer again…')
    const after = await waitForRestart(link, before?.startedAt, undefined, before)
    const outcome = after.lastUpdate?.message ?? 'The node restarted.'
    console.info(`${outcome} Now version ${after.version ?? '?'}, build ${after.build ?? '?'}.`)
    if (after.lastUpdate && !after.lastUpdate.ok)
      process.exitCode = 1
  }
  finally {
    link.close()
  }
}

main().catch((error) => {
  console.error(errorMessage(error))
  process.exitCode = 1
})
