import type { KnownDevice } from '@wlink/core'

import process from 'node:process'

import { existsSync } from 'node:fs'

import { DeviceRegistry, findDevice, JsonStore, limitBytes, NetworkPaths, loadOrCreateIdentity, NodeLink, shortFingerprint } from '@wlink/core'

/** Opens a link to a paired node with this PC's W-Link Client pairing: `--node <name or ID>`, else the selected node. */
export async function openLink(args: string[]): Promise<{ link: NodeLink, node: KnownDevice }> {
  const at = args.indexOf('--node')
  const wanted = at >= 0 ? args.splice(at, 2)[1] : undefined
  const store = new JsonStore()
  if (!existsSync(store.path('client-identity.json')))
    throw new Error(`No W-Link Client pairing in ${store.dir}. Pair this PC with the node in W-Link Client first.`)
  const identity = await loadOrCreateIdentity(store, undefined, 'client-identity.json')
  const nodes = (await new DeviceRegistry(store, 'nodes.json').load()).list()
  const settings = await store.read<{ selected?: string, maxFileMB?: number, allConnections?: boolean }>('client-settings.json')
  const selected = settings?.selected
  const node = wanted
    ? findDevice(nodes, wanted)
    : nodes.find(n => n.fingerprint === selected) ?? (nodes.length === 1 ? nodes[0] : undefined)
  if (!node?.url)
    throw new Error(nodes.length ? `Which node? Paired: ${nodes.map(n => `${n.name} (${shortFingerprint(n.fingerprint)})`).join(', ')}. Use --node.` : 'This PC is not paired with any node.')
  const link = new NodeLink({ ...node, url: node.url }, identity)
  // W-Link Client's own file size limit counts here too.
  link.maxFileBytes = () => limitBytes(settings?.maxFileMB)
  link.paths = new NetworkPaths(link, () => settings?.allConnections !== false)
  return { link, node }
}

export function option(args: string[], name: string): string | undefined {
  const at = args.indexOf(name)
  return at >= 0 ? args.splice(at, 2)[1] : undefined
}

export function exitWith(error: unknown): void {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
