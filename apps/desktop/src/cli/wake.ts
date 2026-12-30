/**
 * Wakes a paired node PC (Wake-on-LAN) from the command line, with what this PC's W-Link Client learned about it:
 *
 *   node out/wlink-wake.cjs [--node <name or ID>]
 */
import process from 'node:process'

import { JsonStore, wakeOnLan } from '@wlink/core'

import { exitWith, openLink } from './common'

async function main(): Promise<void> {
  const { link, node } = await openLink(process.argv.slice(2))
  link.close()
  const settings = await new JsonStore().read<{ wake?: Record<string, { macs: string[], address?: string }> }>('client-settings.json')
  const known = settings?.wake?.[node.fingerprint]
  const sent = await wakeOnLan(known?.macs ?? [], { nodeAddress: known?.address ?? new URL(node.url!).hostname })
  console.info(`Sent the wake-up for ${node.name} (${known?.macs.join(', ')}) to ${sent.join(', ')}.`)
}

main().catch(exitWith)
