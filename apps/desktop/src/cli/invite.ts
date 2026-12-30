/**
 * Makes a pre-paired W-Link Node (the exe, and its invite file next to it) from the command line, for this PC's W-Link Client (see invite.ts):
 *
 *   node out/wlink-invite.cjs make <W-Link-Node.exe> <out.exe> [--testing]
 *   node out/wlink-invite.cjs list
 *
 * W-Link Client (open on this PC) pairs with the node by itself once it runs on the network. --testing gives it
 * first settings for a test PC: Boost, AI Access, desktop access, updates, and No limits on; approvals off.
 */
import process from 'node:process'

import { existsSync } from 'node:fs'

import { createInvite, JsonStore, loadOrCreateIdentity, pendingInvites, saveInvite, writeInvite } from '@wlink/core'

import { exitWith } from './common'

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const testing = args.includes('--testing')
  const [command, source, out] = args.filter(arg => arg !== '--testing')
  const store = new JsonStore()
  if (!existsSync(store.path('client-identity.json')))
    throw new Error(`No W-Link Client identity in ${store.dir}. Start W-Link Client once first.`)
  if (command === 'make' && source && out) {
    const identity = await loadOrCreateIdentity(store, undefined, 'client-identity.json')
    const invite = createInvite(identity, { settings: testing ? { boost: true, claudeAccess: true, askBeforeJobs: false, desktopAccess: true, allowUpdates: true, noLimits: true } : undefined })
    const file = await writeInvite(source, invite, out)
    await saveInvite(store, invite)
    console.info(`Made ${out} and ${file} (copy both into one folder on the node PC): pre-paired for ${identity.name}, invite ${invite.id}, valid until ${new Date(invite.expiresAt).toLocaleString()}${testing ? ', with the testing setup' : ''}.`)
  }
  else if (command === 'list') {
    for (const invite of await pendingInvites(store))
      console.info(`${invite.id}  until ${new Date(invite.expiresAt).toLocaleString()}${invite.settings ? '  (testing setup)' : ''}`)
  }
  else {
    throw new Error('Usage: wlink-invite make <W-Link-Node.exe> <out.exe> [--testing] | list')
  }
}

main().catch(exitWith)
