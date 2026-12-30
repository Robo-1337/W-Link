/**
 * Asks a paired node to hand its PC to the WLinkDev account (the WLinkDev session), as this PC's W-Link Client, and
 * waits until it answers again from there:
 *
 *   node out/wlink-session.cjs [--node <name or ID>]            switch the node PC to WLinkDev
 *   node out/wlink-session.cjs --return [--node <name or ID>]   give it back to its owner: sign WLinkDev out now
 *   node out/wlink-session.cjs --return --keep [--node …]       give it back at the next restart; keeps answering
 *   node out/wlink-session.cjs --rearm [--node <name or ID>]    undo a return that waits for the next restart
 *
 * The node must allow it: WLinkDev set up, "Allow updates" and "Let paired devices switch this PC to WLinkDev" on.
 * Whoever uses the node PC is signed out.
 */
import type { Telemetry } from '@wlink/core'

import process from 'node:process'

import { existsSync } from 'node:fs'

import { DeviceRegistry, errorMessage, findDevice, JsonStore, loadOrCreateIdentity, NodeLink, shortFingerprint, waitForRestart } from '@wlink/core'

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const at = args.indexOf('--node')
  const wanted = at >= 0 ? args[at + 1] : undefined
  const store = new JsonStore()
  if (!existsSync(store.path('client-identity.json')))
    throw new Error(`No W-Link Client pairing in ${store.dir}. Pair this PC with the node in W-Link Client first.`)
  const identity = await loadOrCreateIdentity(store, undefined, 'client-identity.json')
  const nodes = (await new DeviceRegistry(store, 'nodes.json').load()).list()
  const selected = (await store.read<{ selected?: string }>('client-settings.json'))?.selected
  const node = wanted
    ? findDevice(nodes, wanted)
    : nodes.find(n => n.fingerprint === selected) ?? (nodes.length === 1 ? nodes[0] : undefined)
  if (!node?.url)
    throw new Error(nodes.length ? `Which node? Paired: ${nodes.map(n => `${n.name} (${shortFingerprint(n.fingerprint)})`).join(', ')}. Use --node.` : 'This PC is not paired with any node.')
  const link = new NodeLink({ ...node, url: node.url }, identity)
  try {
    const before = (await link.call<Telemetry>({ cmd: 'status' })).node
    console.info(`${node.name} at ${node.url}: build ${before?.build ?? '?'}`)
    if (args.includes('--return')) {
      const back = await link.call<{ message: string }>({ cmd: 'session-return', signOut: !args.includes('--keep') })
      console.info(back.message)
      return
    }
    if (args.includes('--rearm')) {
      const kept = await link.call<{ message: string }>({ cmd: 'session-rearm' })
      console.info(kept.message)
      return
    }
    const reply = await link.call<{ message: string }>({ cmd: 'session-switch' })
    console.info(reply.message)
    console.info('Waiting for the node to answer again…')
    const after = await waitForRestart(link, before?.startedAt, 5 * 60_000)
    console.info(`The node answers again (build ${after.build ?? '?'}).`)
  }
  finally {
    link.close()
  }
}

main().catch((error) => {
  console.error(errorMessage(error))
  process.exitCode = 1
})
