import type { DeviceRegistry, KnownDevice } from './devices'
import type { Identity } from './identity'
import type { JsonStore } from './store'

import { Buffer } from 'node:buffer'
import { randomBytes } from 'node:crypto'
import { copyFile, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

import { discoverNodes } from './discovery'
import { errorMessage } from './errors'
import { pairWithNode } from './node-link'

/**
 * Pre-paired nodes: a client makes a W-Link Node that pairs with it by itself, so the node PC needs no typing.
 *
 * The invite (a one-time 128-bit secret, the client's name and fingerprint, an expiry, and optional first settings)
 * is a small file (`.wlink-invite`) next to a copy of the Node exe: both go to the node PC, into one folder. (Until
 * 2026-12-29 it was appended to the exe itself, which breaks the exe's signature; such an exe still works.) On its first
 * start the node reads it, opens pairing for that client only, with the secret in place of a 6-digit code,
 * and advertises the invite's ID on the network. The client that made it finds that ID through discovery and pairs.
 * Pairing is the usual one (the secret is the CPace password, bound to both TLS fingerprints), so the secret never
 * travels, and a used or expired invite does nothing.
 */

export interface Invite {
  v: 1
  /** Shown in discovery (`inv=`): public. */
  id: string
  /** The pairing secret: never shown or sent. */
  secret: string
  client: { name: string, fingerprint: string }
  createdAt: number
  expiresAt: number
  /** Node settings to start with, on a node that has none yet (such as Boost on for a test PC). */
  settings?: Record<string, unknown>
}

/** Days an invite stays valid. */
export const inviteDays = 7
const magic = Buffer.from('WLINKINV', 'latin1')

export function createInvite(identity: Identity, options: { days?: number, settings?: Record<string, unknown> } = {}): Invite {
  const now = Date.now()
  return {
    v: 1,
    id: randomBytes(6).toString('base64url'),
    secret: `wl-${randomBytes(16).toString('base64url')}`,
    client: { name: identity.name, fingerprint: identity.fingerprint },
    createdAt: now,
    expiresAt: now + (options.days ?? inviteDays) * 86_400_000,
    settings: options.settings,
  }
}

/** The invite file's ending. */
export const inviteExtension = '.wlink-invite'

/** Copies `nodeExe`, unchanged, to `outFile`, and writes the invite next to it. Returns the invite's file. */
export async function writeInvite(nodeExe: string, invite: Invite, outFile: string): Promise<string> {
  if (await readAppendedInvite(nodeExe))
    throw new Error('That exe already carries an invite. Use the plain W-Link Node exe.')
  await copyFile(nodeExe, outFile)
  const file = `${outFile.replace(/\.exe$/i, '')}${inviteExtension}`
  await writeFile(file, `${JSON.stringify(invite, null, 2)}\n`, 'utf8')
  return file
}

function asInvite(text: string): Invite | undefined {
  try {
    const invite = JSON.parse(text) as Invite
    return invite.v === 1 && typeof invite.secret === 'string' && typeof invite.id === 'string' && typeof invite.client?.fingerprint === 'string' && typeof invite.expiresAt === 'number' ? invite : undefined
  }
  catch {
    return undefined
  }
}

/** The invite files in an exe's folder: its own first (same name), then any other. */
async function inviteFiles(exe: string): Promise<string[]> {
  const own = `${basename(exe).replace(/\.exe$/i, '')}${inviteExtension}`.toLowerCase()
  const names = (await readdir(dirname(exe)).catch(() => [])).filter(name => name.toLowerCase().endsWith(inviteExtension))
  return names.sort((a, b) => Number(b.toLowerCase() === own) - Number(a.toLowerCase() === own)).map(name => join(dirname(exe), name))
}

/** The invite an exe came with: next to it, or at its end (older ones). Undefined when it has none that still counts. */
export async function readInvite(exe: string): Promise<Invite | undefined> {
  for (const file of await inviteFiles(exe)) {
    const invite = asInvite(await readFile(file, 'utf8').catch(() => ''))
    if (invite && invite.expiresAt > Date.now())
      return invite
  }
  return readAppendedInvite(exe)
}

/** Removes a used invite's file: its secret has done its work. */
export async function dropInviteFile(exe: string, id: string): Promise<void> {
  for (const file of await inviteFiles(exe)) {
    if (asInvite(await readFile(file, 'utf8').catch(() => ''))?.id === id)
      await rm(file, { force: true }).catch(() => {})
  }
}

/** The invite at the end of an exe, as W-Link made them before 2026-12-29: [invite JSON][4-byte length][WLINKINV]. */
export async function readAppendedInvite(file: string): Promise<Invite | undefined> {
  const { size } = await stat(file)
  if (size < 12)
    return undefined
  const handle = await open(file, 'r')
  try {
    const tail = Buffer.alloc(12)
    await handle.read(tail, 0, 12, size - 12)
    if (!tail.subarray(4).equals(magic))
      return undefined
    const length = tail.readUInt32LE(0)
    if (length > 64 * 1024 || length > size - 12)
      return undefined
    const json = Buffer.alloc(length)
    await handle.read(json, 0, length, size - 12 - length)
    return asInvite(json.toString('utf8'))
  }
  catch {
    return undefined
  }
  finally {
    await handle.close()
  }
}

/** The invites a client made that no node has used yet, kept in `invites.json`. */
export async function pendingInvites(store: JsonStore): Promise<Invite[]> {
  const now = Date.now()
  return ((await store.read<Invite[]>('invites.json').catch(() => undefined)) ?? []).filter(invite => invite.expiresAt > now)
}

export async function saveInvite(store: JsonStore, invite: Invite): Promise<void> {
  await store.write('invites.json', [...await pendingInvites(store), invite])
}

async function dropInvite(store: JsonStore, id: string): Promise<void> {
  await store.write('invites.json', (await pendingInvites(store)).filter(invite => invite.id !== id))
}

/**
 * Looks for pre-paired nodes of this client's pending invites on the network, and pairs with each one found.
 * Returns the nodes paired (already saved in `nodes`). Errors for one node do not stop the others.
 */
export async function pairInvitedNodes(store: JsonStore, identity: Identity, nodes: DeviceRegistry, options: { timeoutMs?: number, log?: (line: string) => void } = {}): Promise<KnownDevice[]> {
  const invites = await pendingInvites(store)
  if (!invites.length)
    return []
  const found = await discoverNodes(options.timeoutMs ?? 1500)
  const paired: KnownDevice[] = []
  for (const node of found) {
    const invite = invites.find(i => i.id === node.invite)
    if (!invite || nodes.get(node.fingerprint))
      continue
    for (const address of node.addresses) {
      try {
        const device = await pairWithNode({ address: `${address}:${node.port}`, code: invite.secret, identity })
        await nodes.add(device)
        await dropInvite(store, invite.id)
        paired.push(device)
        options.log?.(`paired with ${device.name} at ${address} (invite ${invite.id})`)
        break
      }
      catch (error) {
        options.log?.(`pairing with ${node.name} at ${address} failed: ${errorMessage(error)}`)
      }
    }
  }
  return paired
}
