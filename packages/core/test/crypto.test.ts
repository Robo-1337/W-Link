import { Buffer } from 'node:buffer'
import { randomBytes, X509Certificate } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { curveRightSide, elligator2, generator, keyShare, sessionKey, x25519 } from '../src/cpace'
import { certificateFingerprint, createIdentity, shortFingerprint } from '../src/identity'
import { derInteger } from '../src/x509'
import { beginPairing, channelIdentity, createPairingCode, maxPairingAttempts, normalizePairingCode, PairingError, PairingWindow, pairingWindowMs } from '../src/pairing'

const p = 2n ** 255n - 19n
const isSquare = (a: bigint) => {
  let result = 1n
  let base = a % p
  for (let e = (p - 1n) / 2n; e > 0n; e >>= 1n) {
    if (e & 1n)
      result = (result * base) % p
    base = (base * base) % p
  }
  return a % p === 0n || result === 1n
}

describe('identity certificates', () => {
  it('makes a valid self-signed P-256 certificate with a stable fingerprint', () => {
    const identity = createIdentity('desk')
    const cert = new X509Certificate(identity.certPem)
    expect(cert.publicKey.asymmetricKeyType).toBe('ec')
    expect(cert.publicKey.asymmetricKeyDetails?.namedCurve).toBe('prime256v1')
    expect(cert.verify(cert.publicKey)).toBe(true)
    expect(cert.subject).toContain('W-Link desk')
    expect(cert.ca).toBe(true)
    expect(new Date(cert.validTo).getFullYear()).toBeGreaterThan(2100)
    expect(certificateFingerprint(cert.raw)).toBe(identity.fingerprint)
    expect(identity.fingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(shortFingerprint(identity.fingerprint)).toMatch(/^[0-9A-F]{4}( [0-9A-F]{4}){3}$/)
  })

  it('encodes DER integers minimally, as BoringSSL requires', () => {
    expect(derInteger(Buffer.from([0x00, 0x05])).toString('hex')).toBe('020105')
    expect(derInteger(Buffer.from([0x00, 0x00, 0x80])).toString('hex')).toBe('02020080')
    expect(derInteger(Buffer.from([0x80])).toString('hex')).toBe('02020080')
    expect(derInteger(Buffer.from([0x00])).toString('hex')).toBe('020100')
    expect(derInteger(2).toString('hex')).toBe('020102')
  })

  it('makes certificates that always parse (many tries, to catch rare encodings)', () => {
    for (let i = 0; i < 300; i++)
      expect(() => createIdentity('pc')).not.toThrow()
  })

  it('gives every device its own key', () => {
    expect(createIdentity('a').fingerprint).not.toBe(createIdentity('a').fingerprint)
  })
})

describe('cPace on X25519', () => {
  it('maps any field element to a point on the curve', () => {
    for (let i = 0; i < 50; i++) {
      const u = elligator2(BigInt(`0x${randomBytes(32).toString('hex')}`) % p)
      expect(isSquare(curveRightSide(u))).toBe(true)
    }
    expect(isSquare(curveRightSide(elligator2(0n)))).toBe(true)
  })

  it('agrees on a key with the same code and channel, and not otherwise', () => {
    const session = randomBytes(32)
    const channel = channelIdentity('aa'.repeat(32), 'bb'.repeat(32))
    const run = (clientCode: string, nodeCode: string, nodeChannel = channel) => {
      const client = keyShare(generator(clientCode, channel, session))
      const node = keyShare(generator(nodeCode, nodeChannel, session))
      return [
        sessionKey(client, node.share, session, client.share, node.share),
        sessionKey(node, client.share, session, client.share, node.share),
      ]
    }
    const [a, b] = run('123456', '123456')
    expect(a!.equals(b!)).toBe(true)
    const [c, d] = run('123456', '123457')
    expect(c!.equals(d!)).toBe(false)
    // A device in the middle makes each side see another certificate, so the channels differ.
    const [e, f] = run('123456', '123456', channelIdentity('cc'.repeat(32), 'bb'.repeat(32)))
    expect(e!.equals(f!)).toBe(false)
  })

  it('refuses low-order points', () => {
    expect(() => x25519(randomBytes(32), Buffer.alloc(32))).toThrow(/invalid key share/)
    const one = Buffer.alloc(32)
    one[0] = 1
    expect(() => x25519(randomBytes(32), one)).toThrow(/invalid key share/)
  })
})

describe('pairing codes', () => {
  it('makes 6-digit codes and reads them back with spaces or dashes', () => {
    for (let i = 0; i < 20; i++)
      expect(createPairingCode()).toMatch(/^\d{6}$/)
    expect(normalizePairingCode('012 345')).toBe('012345')
    expect(normalizePairingCode('012-345')).toBe('012345')
    expect(normalizePairingCode('12345')).toBeUndefined()
    expect(normalizePairingCode('12345a')).toBeUndefined()
  })
})

describe('pairing window', () => {
  const node = createIdentity('node')
  const client = createIdentity('client')
  const clientSide = { name: client.name, fingerprint: client.fingerprint }
  const clientTls = { fingerprint: client.fingerprint, certPem: client.certPem }
  const nodeTls = { fingerprint: node.fingerprint, certPem: node.certPem }

  it('pairs with the right code and gives both sides the same link key', () => {
    const window = new PairingWindow(node)
    const { code } = window.open()
    const pairing = beginPairing(code, clientSide, node.fingerprint)
    const reply = window.start(pairing.start, clientTls)
    const { finish, device: nodeOnClient } = pairing.complete(reply, nodeTls)
    const clientOnNode = window.finish(finish, clientTls)
    expect(clientOnNode.linkKey).toBe(nodeOnClient.linkKey)
    expect(clientOnNode.fingerprint).toBe(client.fingerprint)
    expect(nodeOnClient.fingerprint).toBe(node.fingerprint)
    expect(window.active).toBe(false)
  })

  it('fails on the client with a wrong code, and closes after the attempts run out', () => {
    const window = new PairingWindow(node)
    window.open('111111')
    for (let i = 0; i < maxPairingAttempts; i++) {
      const pairing = beginPairing('222222', clientSide, node.fingerprint)
      const reply = window.start(pairing.start, clientTls)
      expect(() => pairing.complete(reply, nodeTls)).toThrow(/code is wrong/)
    }
    const late = beginPairing('111111', clientSide, node.fingerprint)
    expect(() => window.start(late.start, clientTls)).toThrow(PairingError)
    expect(window.active).toBe(false)
  })

  it('refuses a client tag that does not match', () => {
    const window = new PairingWindow(node)
    const { code } = window.open()
    const pairing = beginPairing(code, clientSide, node.fingerprint)
    window.start(pairing.start, clientTls)
    expect(() => window.finish({ session: pairing.start.session, clientTag: Buffer.alloc(32).toString('base64url') }, clientTls)).toThrow(/code is wrong/)
  })

  it('detects a different certificate on either side', () => {
    const window = new PairingWindow(node)
    const { code } = window.open()
    // A device in the middle: the client sees the middle device's certificate, the node sees the real client's.
    // The reply is relayed unchanged, and the code is right, yet the keys differ.
    const middle = createIdentity('middle')
    const pairing = beginPairing(code, clientSide, middle.fingerprint)
    const reply = window.start(pairing.start, clientTls)
    expect(() => pairing.complete(reply, { fingerprint: middle.fingerprint, certPem: middle.certPem })).toThrow(/code is wrong/)
  })

  it('expires after two minutes', () => {
    let now = 1_000_000
    const window = new PairingWindow(node, () => now)
    const { code } = window.open()
    now += pairingWindowMs + 1
    expect(window.active).toBe(false)
    expect(() => window.start(beginPairing(code, clientSide, node.fingerprint).start, clientTls)).toThrow(/not open/)
  })
})
