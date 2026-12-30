import { request } from 'node:https'

import { afterEach, describe, expect, it } from 'vitest'

import { DeviceRegistry, findDevice } from '../src/devices'
import { createIdentity, loadOrCreateIdentity } from '../src/identity'
import { inNetwork, isPrivateAddress } from '../src/node-server'
import { NodeLink, normalizeNodeUrl, pairWithNode } from '../src/node-link'
import { maxPairingAttempts } from '../src/pairing'
import { deriveKey, parseLinkKey, seal } from '../src/protocol'
import { cleanup, startNode, tempStore } from './helpers'

afterEach(cleanup)

const links: NodeLink[] = []
afterEach(() => links.splice(0).forEach(link => link.close()))

async function pairedClient(node: Awaited<ReturnType<typeof startNode>>, name = 'laptop') {
  const identity = createIdentity(name)
  const { code } = node.pairing.open()
  const saved = await pairWithNode({ address: `127.0.0.1:${node.port}`, code, identity })
  const link = new NodeLink({ ...saved, url: saved.url! }, identity)
  links.push(link)
  return { identity, saved, link }
}

/** Sends raw bytes with a client certificate, the way an attacker with a captured request could. */
function rawPost(port: number, identity: ReturnType<typeof createIdentity>, path: string, body: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port, path, method: 'POST', key: identity.keyPem, cert: identity.certPem, rejectUnauthorized: false, agent: false }, (response) => {
      response.resume()
      resolve(response.statusCode ?? 0)
    })
    r.on('error', reject)
    r.end(body)
  })
}

describe('pairing over the network', () => {
  it('pairs with the 6-digit code, pins both sides, and then talks over pinned mTLS', async () => {
    const node = await startNode()
    const { identity, saved, link } = await pairedClient(node)

    expect(saved.fingerprint).toBe(node.identity.fingerprint)
    expect(saved.name).toBe('test-node')
    expect(saved.url).toBe(node.url)
    expect(node.devices.get(identity.fingerprint)?.name).toBe('laptop')
    expect(node.devices.get(identity.fingerprint)?.linkKey).toBe(saved.linkKey)
    expect(node.pairing.active).toBe(false)

    expect(await link.call({ cmd: 'ping' })).toMatchObject({ pong: true, node: 'test-node' })
    expect(await link.call({ cmd: 'status' })).toEqual({ gpus: [{ name: 'Test GPU' }] })

    // The registry survives a restart.
    const reloaded = await new DeviceRegistry(node.store, 'devices.json').load()
    expect(reloaded.get(identity.fingerprint)?.linkKey).toBe(saved.linkKey)
    await node.audit.flush()
    expect(await node.store.read('devices.json')).toBeTruthy()
  })

  it('fails with a wrong code and stops accepting codes after the attempts run out', async () => {
    const node = await startNode()
    const identity = createIdentity('guesser')
    const { code } = node.pairing.open()
    const wrong = code === '000000' ? '000001' : '000000'
    for (let i = 0; i < maxPairingAttempts; i++)
      await expect(pairWithNode({ address: node.url, code: wrong, identity })).rejects.toThrow(/code is wrong/)
    // The window closed, so even the right code no longer works and the connection is dropped at the handshake.
    await expect(pairWithNode({ address: node.url, code, identity })).rejects.toThrow(/Pair a device/)
    expect(node.devices.list()).toEqual([])
  })

  it('drops unpaired devices at the TLS handshake while pairing is closed', async () => {
    const node = await startNode()
    await expect(pairWithNode({ address: node.url, code: '123456', identity: createIdentity('stranger') })).rejects.toThrow(/Pair a device/)
    await expect(rawPost(node.port, createIdentity('stranger'), '/v1', '{}')).rejects.toThrow(/socket hang up|ECONNRESET/)
  })

  it('refuses a node whose identity differs from the pin', async () => {
    const node = await startNode()
    const { identity, saved } = await pairedClient(node)
    const impostor = await startNode()
    const link = new NodeLink({ ...saved, url: impostor.url }, identity)
    links.push(link)
    await expect(link.call({ cmd: 'ping' })).rejects.toThrow(/not the paired node/)
  })

  it('rejects a replayed request', async () => {
    const node = await startNode()
    const { identity, saved } = await pairedClient(node)
    const envelope = JSON.stringify(seal(deriveKey(parseLinkKey(saved.linkKey)), 'request', { cmd: 'ping' }))
    expect(await rawPost(node.port, identity, '/v1', envelope)).toBe(200)
    expect(await rawPost(node.port, identity, '/v1', envelope)).toBe(401)
  })

  it('rejects a request sealed with another device\'s key', async () => {
    const node = await startNode()
    const first = await pairedClient(node, 'first')
    const second = await pairedClient(node, 'second')
    const envelope = JSON.stringify(seal(deriveKey(parseLinkKey(first.saved.linkKey)), 'request', { cmd: 'ping' }))
    expect(await rawPost(node.port, second.identity, '/v1', envelope)).toBe(401)
    expect(await second.link.call({ cmd: 'ping' })).toMatchObject({ pong: true })
  })

  it('forgets a device: open connections drop and it must pair again', async () => {
    const node = await startNode()
    const { identity, link } = await pairedClient(node)
    expect(await link.call({ cmd: 'ping' })).toMatchObject({ pong: true })

    await node.devices.forget(identity.fingerprint)
    node.node.disconnect(identity.fingerprint)
    await expect(link.call({ cmd: 'ping' })).rejects.toThrow(/forgotten|not paired/)
    expect(await new DeviceRegistry(node.store, 'devices.json').load().then(r => r.list())).toEqual([])

    // Pairing again with a new code works, with a new link key.
    const again = await pairedClient(node)
    expect(await again.link.call({ cmd: 'ping' })).toMatchObject({ pong: true })
  })

  it('drops the pin on the node when the client asks to be forgotten', async () => {
    const node = await startNode()
    const { identity, link } = await pairedClient(node)
    expect(await link.call({ cmd: 'forget-me' })).toEqual({ forgotten: true })
    expect(node.devices.get(identity.fingerprint)).toBeUndefined()
    await expect(link.call({ cmd: 'ping' })).rejects.toThrow(/forgotten|not paired/)
  })

  it('answers unknown commands with an error, and other paths with a bare 404', async () => {
    const node = await startNode()
    const { identity, link } = await pairedClient(node)
    // @ts-expect-error an unknown command, as a newer client could send
    const reply = await link.send({ cmd: 'exec', code: 'rm' })
    expect(reply.ok).toBe(false)
    expect(await rawPost(node.port, identity, '/nope', '{}')).toBe(404)
  })

  it('refuses senders outside the allow list and limits the request rate', async () => {
    const listed = await startNode({ allowIps: ['192.0.2.10'] })
    listed.pairing.open()
    await expect(pairWithNode({ address: listed.url, code: '123456', identity: createIdentity('x') })).rejects.toThrow(/closed the connection/)

    const limited = await startNode({ rateLimitPerMinute: 2 })
    const { link } = await pairedClient(limited)
    await link.call({ cmd: 'ping' })
    await link.call({ cmd: 'ping' })
    await expect(link.call({ cmd: 'ping' })).rejects.toThrow(/Too many/)
  })

  it('writes pairing and rejections to the audit log', async () => {
    const node = await startNode()
    await pairedClient(node)
    await rawPost(node.port, createIdentity('stranger'), '/v1', '{}').catch(() => {})
    await node.audit.flush()
    const { readFile } = await import('node:fs/promises')
    const lines = (await readFile(node.store.path('audit.log'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    expect(lines.map(line => line.action)).toEqual(['pair-attempt', 'pair', 'reject'])
    expect(lines[1].device).toMatch(/^laptop \(/)
  })
})

describe('identity storage', () => {
  it('keeps the same identity across starts', async () => {
    const store = tempStore()
    const first = await loadOrCreateIdentity(store, 'pc')
    const second = await loadOrCreateIdentity(store, 'other-name')
    expect(second.fingerprint).toBe(first.fingerprint)
    expect(second.name).toBe('pc')
  })

  it('refuses an identity file whose certificate does not match its key', async () => {
    const store = tempStore()
    const a = createIdentity('a')
    const b = createIdentity('b')
    await store.write('identity.json', { version: 1, name: 'a', keyPem: a.keyPem, certPem: b.certPem })
    await expect(loadOrCreateIdentity(store)).rejects.toThrow(/damaged/)
  })
})

describe('addresses', () => {
  it('accepts loopback and private ranges only', () => {
    for (const address of ['127.0.0.1', '::1', '::ffff:192.168.1.20', '10.0.0.5', '172.16.0.1', '172.31.255.1'])
      expect(isPrivateAddress(address)).toBe(true)
    for (const address of ['8.8.8.8', '172.32.0.1', '198.51.100.7', '::ffff:203.0.113.9', 'fe80::1'])
      expect(isPrivateAddress(address)).toBe(false)
  })

  it('accepts addresses inside a VPN network (CIDR), and nothing outside it', () => {
    expect(inNetwork('10.6.0.2', '10.6.0.0/24')).toBe(true)
    expect(inNetwork('::ffff:10.6.0.254', '10.6.0.0/24')).toBe(true)
    expect(inNetwork('10.6.1.2', '10.6.0.0/24')).toBe(false)
    expect(inNetwork('100.64.3.4', '100.64.0.0/10')).toBe(true)
    expect(inNetwork('100.128.0.1', '100.64.0.0/10')).toBe(false)
    expect(inNetwork('203.0.113.9', '203.0.113.9')).toBe(true)
    expect(inNetwork('203.0.113.8', '203.0.113.9/32')).toBe(false)
    for (const bad of ['10.6.0.0/33', 'nonsense', '10.6.0/24', ''])
      expect(inNetwork('10.6.0.2', bad)).toBe(false)
    expect(inNetwork('fe80::1', '10.0.0.0/8')).toBe(false)
  })

  it('normalizes node addresses to https with the default port', () => {
    expect(normalizeNodeUrl('192.168.1.20')).toBe('https://192.168.1.20:47900')
    expect(normalizeNodeUrl(' 192.168.1.20:5000 ')).toBe('https://192.168.1.20:5000')
    expect(normalizeNodeUrl('http://desk.local')).toBe('https://desk.local:47900')
    expect(() => normalizeNodeUrl('')).toThrow()
  })
})

describe('finding a paired node by name or ID', () => {
  const nodes = [
    { name: 'DESKTOP-ABC1234', fingerprint: '0a1b2c3d0a1b2c3d0a1b2c3d0a1b2c3d0a1b2c3d0a1b2c3d0a1b2c3d0a1b2c3d' },
    { name: 'Galaxy S22', fingerprint: '4e5f60718293a4b54e5f60718293a4b54e5f60718293a4b54e5f60718293a4b5' },
  ]
  it('matches names with spaces, in any case, and IDs as shown or squeezed', () => {
    expect(findDevice(nodes, 'Galaxy S22')?.name).toBe('Galaxy S22')
    expect(findDevice(nodes, ' galaxy s22 ')?.name).toBe('Galaxy S22')
    expect(findDevice(nodes, 'GalaxyS22')?.name).toBe('Galaxy S22')
    expect(findDevice(nodes, 'desktop-abc1234')?.name).toBe('DESKTOP-ABC1234')
    expect(findDevice(nodes, '4E5F 6071 8293 A4B5')?.name).toBe('Galaxy S22')
    expect(findDevice(nodes, '0a1b2c3d')?.name).toBe('DESKTOP-ABC1234')
  })
  it('finds nothing for short, empty, or unknown queries', () => {
    expect(findDevice(nodes, 'e6b')).toBeUndefined()
    expect(findDevice(nodes, '  ')).toBeUndefined()
    expect(findDevice(nodes, 'Galaxy')).toBeUndefined()
  })
})
