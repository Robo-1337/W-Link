import type { AddressInfo } from 'node:net'
import type { TLSSocket } from 'node:tls'

import { X509Certificate } from 'node:crypto'
import { createServer as createTlsServer } from 'node:tls'

import { afterEach, describe, expect, it } from 'vitest'

import { createIdentity } from '../src/identity'
import { NodeLink, pairWithNode } from '../src/node-link'
import { cleanup, startNode } from './helpers'

// A node is trusted by its pinned public key, never because its certificate can act as a CA. Electron's BoringSSL
// refuses a self-signed trust anchor whose keyUsage lacks keyCertSign, and the Android Keystore makes exactly that
// (a Galaxy S22: "Key Usage: critical, Digital Signature"). These run under plain Node and inside Electron.

afterEach(cleanup)
const links: NodeLink[] = []
afterEach(() => links.splice(0).forEach(link => link.close()))

describe.each([
  ['digitalSignature-only keyUsage (Android Keystore)', 'signature'],
  ['no extensions', 'none'],
  ['CA:TRUE and keyCertSign (W-Link desktop)', 'anchor'],
] as const)('a node whose certificate has %s', (_label, extensions) => {
  it('pairs and links: commands, tunnels, and the pin check', async () => {
    const identity = createIdentity('android-node', extensions)
    const cert = new X509Certificate(identity.certPem)
    expect(cert.ca).toBe(extensions === 'anchor')
    const node = await startNode({ identity })
    const client = createIdentity('laptop')
    const { code } = node.pairing.open()
    const saved = await pairWithNode({ address: `127.0.0.1:${node.port}`, code, identity: client })
    expect(saved.fingerprint).toBe(identity.fingerprint)
    const link = new NodeLink({ ...saved, url: saved.url! }, client)
    links.push(link)
    expect(await link.call({ cmd: 'ping' })).toMatchObject({ pong: true })
    // Kept-alive connection, then a new one.
    expect(await link.call({ cmd: 'ping' })).toMatchObject({ pong: true })
    link.close()
    expect(await link.call({ cmd: 'ping' })).toMatchObject({ pong: true })
    // A tunnel's own connection: the node answers (Boost is off here), so the TLS and pin check passed.
    await expect(link.openTunnel(1)).rejects.toThrow(/Boost/)
  })
})

/** A TLS server with its own key that records whether any request bytes reach it. */
async function impostor(extensions: 'signature' | 'anchor') {
  const identity = createIdentity('impostor', extensions)
  const received: Buffer[] = []
  const server = createTlsServer({ key: identity.keyPem, cert: identity.certPem, minVersion: 'TLSv1.3', requestCert: true, rejectUnauthorized: false }, (socket: TLSSocket) => {
    socket.on('data', chunk => received.push(chunk))
    socket.on('error', () => {})
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return { url: `https://127.0.0.1:${(server.address() as AddressInfo).port}`, received, close: () => new Promise(resolve => server.close(resolve)) }
}

describe('a device that is not the pinned node', () => {
  it.each(['signature', 'anchor'] as const)('is refused before any request is sent (%s certificate)', async (extensions) => {
    const node = await startNode({ identity: createIdentity('real-node', 'signature') })
    const client = createIdentity('laptop')
    const { code } = node.pairing.open()
    const saved = await pairWithNode({ address: `127.0.0.1:${node.port}`, code, identity: client })
    const fake = await impostor(extensions)
    try {
      const link = new NodeLink({ ...saved, url: fake.url }, client)
      links.push(link)
      await expect(link.call({ cmd: 'ping' })).rejects.toThrow(/not the paired node/)
      await expect(link.openTunnel(80)).rejects.toThrow(/not the paired node/)
      await expect(link.openLive({})).rejects.toThrow(/not the paired node/)
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(Buffer.concat(fake.received).length).toBe(0)
    }
    finally {
      await fake.close()
    }
  })
})
