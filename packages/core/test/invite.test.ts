import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { DeviceRegistry } from '../src/devices'
import { startAdvertising } from '../src/discovery'
import { createIdentity } from '../src/identity'
import { createInvite, pairInvitedNodes, dropInviteFile, pendingInvites, readInvite, saveInvite, writeInvite } from '../src/invite'
import { NodeLink, pairWithNode } from '../src/node-link'
import { cleanup, removeTemp, startNode, tempStore } from './helpers'

const dirs: string[] = []
afterEach(async () => {
  await cleanup()
  for (const dir of dirs.splice(0))
    removeTemp(dir)
})

describe('pre-paired nodes', () => {
  it('comes with its invite in a file next to an unchanged exe; an older one, at the exe\'s end, still counts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wlink-invite-'))
    dirs.push(dir)
    const exe = join(dir, 'W-Link-Node.exe')
    writeFileSync(exe, Buffer.concat([Buffer.from('MZ'), randomBytes(100_000)]))
    const invite = createInvite(createIdentity('laptop'), { settings: { boost: true } })
    expect(invite.secret).toMatch(/^wl-[\w-]{22,}$/)
    const out = join(dir, 'W-Link-Node-paired.exe')
    expect(await readInvite(exe)).toBeUndefined()
    const file = await writeInvite(exe, invite, out)
    expect(readFileSync(out).equals(readFileSync(exe))).toBe(true)
    expect(await readInvite(out)).toEqual(invite)
    await dropInviteFile(out, 'another')
    expect(existsSync(file)).toBe(true)
    await dropInviteFile(out, invite.id)
    expect(existsSync(file)).toBe(false)
    expect(await readInvite(out)).toBeUndefined()

    const json = Buffer.from(JSON.stringify(invite))
    const length = Buffer.alloc(4)
    length.writeUInt32LE(json.length)
    const old = join(dir, 'old.exe')
    writeFileSync(old, Buffer.concat([readFileSync(exe), json, length, Buffer.from('WLINKINV')]))
    expect(await readInvite(old)).toEqual(invite)
    await expect(writeInvite(old, invite, join(dir, 'again.exe'))).rejects.toThrow(/already carries an invite/)
  })

  it('pairs by itself through discovery, for the client that made it and no other', async () => {
    const client = createIdentity('laptop')
    const store = tempStore()
    const invite = createInvite(client)
    await saveInvite(store, invite)
    // The node side, as a pre-paired node starts: pairing open for that client, with the invite's ID advertised.
    const node = await startNode()
    node.pairing.open(invite.secret, { durationMs: 60_000, attempts: 20, onlyFingerprint: client.fingerprint })
    expect(node.pairing.status).toMatchObject({ invite: true, code: '' })
    const ad = await startAdvertising(() => ({ name: 'test-node', port: node.port, fingerprint: node.identity.fingerprint, addresses: ['127.0.0.1'], invite: invite.id }))
    try {
      // Another device cannot use it, even with the secret.
      await expect(pairWithNode({ address: node.url, code: invite.secret, identity: createIdentity('stranger') })).rejects.toThrow(/made for another device/)
      const nodes = await new DeviceRegistry(store, 'nodes.json').load()
      const paired = await pairInvitedNodes(store, client, nodes, { timeoutMs: 1200 })
      expect(paired.map(p => p.fingerprint)).toEqual([node.identity.fingerprint])
      expect(nodes.get(node.identity.fingerprint)).toBeTruthy()
      expect(await pendingInvites(store)).toEqual([])
      expect(node.pairing.active).toBe(false)
      // The new pairing works like any other.
      const saved = nodes.get(node.identity.fingerprint)!
      const link = new NodeLink({ ...saved, url: saved.url! }, client)
      expect(await link.call({ cmd: 'ping' })).toMatchObject({ pong: true })
      link.close()
    }
    finally {
      ad.stop()
    }
  })
})
