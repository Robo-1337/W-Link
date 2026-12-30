import type { KeyObject } from 'node:crypto'

import { Buffer } from 'node:buffer'
import { randomBytes, sign } from 'node:crypto'

/**
 * A minimal DER writer for one thing only: a self-signed ECDSA P-256 X.509 certificate.
 *
 * P-256, not Ed25519: Electron uses BoringSSL, which refuses Ed25519 certificates in TLS handshakes.
 * ECDSA P-256 works with every TLS stack. (Pairing itself still uses X25519.)
 *
 * Node.js can parse certificates but not make them, and W-Link needs one per device for mutual TLS.
 * Nobody checks these certificates against a CA. Each side pins the other's public key at pairing time,
 * so the certificate is only a container that TLS requires around that key.
 */

const ecdsaWithSha256Oid = '1.2.840.10045.4.3.2'
const commonNameOid = '2.5.4.3'
const basicConstraintsOid = '2.5.29.19'
const keyUsageOid = '2.5.29.15'

function length(n: number): Buffer {
  if (n < 0x80)
    return Buffer.from([n])
  const bytes: number[] = []
  for (let rest = n; rest > 0; rest >>= 8)
    bytes.unshift(rest & 0xFF)
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function tlv(tag: number, ...content: Buffer[]): Buffer {
  const body = Buffer.concat(content)
  return Buffer.concat([Buffer.from([tag]), length(body.length), body])
}

const sequence = (...items: Buffer[]) => tlv(0x30, ...items)
const set = (...items: Buffer[]) => tlv(0x31, ...items)

/** A non-negative DER INTEGER in its one valid (minimal) encoding. Exported for tests. */
export function derInteger(value: Buffer | number): Buffer {
  let bytes = typeof value === 'number' ? Buffer.from([value]) : value
  // Minimal: no leading zero bytes. BoringSSL (Electron) rejects a certificate that has one; OpenSSL lets it pass.
  let start = 0
  while (start < bytes.length - 1 && bytes[start] === 0)
    start++
  bytes = bytes.subarray(start)
  // DER integers are signed: a leading 1 bit needs a zero byte in front to stay positive.
  if (bytes[0]! & 0x80)
    bytes = Buffer.concat([Buffer.from([0]), bytes])
  return tlv(0x02, bytes)
}

const integer = derInteger

function oid(text: string): Buffer {
  const [first, second, ...rest] = text.split('.').map(Number)
  const bytes = [first! * 40 + second!]
  for (const part of rest) {
    const chunk = [part & 0x7F]
    for (let n = part >> 7; n > 0; n >>= 7)
      chunk.unshift((n & 0x7F) | 0x80)
    bytes.push(...chunk)
  }
  return tlv(0x06, Buffer.from(bytes))
}

const utf8 = (text: string) => tlv(0x0C, Buffer.from(text, 'utf8'))
const bitString = (bytes: Buffer) => tlv(0x03, Buffer.from([0]), bytes)
const octetString = (bytes: Buffer) => tlv(0x04, bytes)
const boolean = (value: boolean) => tlv(0x01, Buffer.from([value ? 0xFF : 0]))

/** UTCTime for 1950 to 2049, GeneralizedTime after, as RFC 5280 requires. */
function time(date: Date): Buffer {
  const iso = date.toISOString().replace(/[-:T]/g, '').slice(0, 14)
  return date.getUTCFullYear() < 2050 ? tlv(0x17, Buffer.from(`${iso.slice(2)}Z`)) : tlv(0x18, Buffer.from(`${iso}Z`))
}

function name(commonName: string): Buffer {
  return sequence(set(sequence(oid(commonNameOid), utf8(commonName))))
}

function extension(id: string, critical: boolean, value: Buffer): Buffer {
  return sequence(oid(id), boolean(critical), octetString(value))
}

export interface SelfSignedOptions {
  privateKey: KeyObject
  publicKey: KeyObject
  commonName: string
  /** Defaults to one day ago, so a small clock difference never makes a new certificate "not yet valid". */
  notBefore?: Date
  /** Defaults to 100 years after `notBefore`. A pinned key needs no expiry: forgetting the device revokes it. */
  notAfter?: Date
  /**
   * Which extensions the certificate carries. `anchor` (the default, what W-Link apps make): CA:TRUE and keyUsage
   * digitalSignature + keyCertSign. The other two are what other stacks make, for tests: `signature` is a critical
   * keyUsage of digitalSignature only (the Android Keystore on a Galaxy S22), `none` has no extensions at all.
   */
  extensions?: 'anchor' | 'signature' | 'none'
}

/** Makes a self-signed ECDSA P-256 certificate and returns it as DER. */
export function createSelfSignedCertificate(options: SelfSignedOptions): Buffer {
  const notBefore = options.notBefore ?? new Date(Date.now() - 24 * 3600_000)
  const notAfter = options.notAfter ?? new Date(notBefore.getTime() + 100 * 365.25 * 24 * 3600_000)
  const serial = randomBytes(16)
  // Positive and never zero-led, so the serial always takes exactly 16 bytes.
  serial[0] = (serial[0]! & 0x7F) | 0x40
  if (options.privateKey.asymmetricKeyType !== 'ec')
    throw new Error('Device certificates use ECDSA P-256 keys.')
  const algorithm = sequence(oid(ecdsaWithSha256Oid))
  // Peers check the pinned key, not a chain (node-link.ts), so these extensions matter to nobody in W-Link. They stay
  // as they were (CA:TRUE, keyUsage digitalSignature (bit 0) and keyCertSign (bit 5)) so older builds that still
  // used the certificate as a trust anchor keep accepting it.
  const profile = options.extensions ?? 'anchor'
  const extensions = profile === 'none'
    ? Buffer.alloc(0)
    : tlv(0xA3, sequence(...(profile === 'anchor'
        ? [extension(basicConstraintsOid, true, sequence(boolean(true))), extension(keyUsageOid, true, tlv(0x03, Buffer.from([0x02, 0x84])))]
        : [extension(keyUsageOid, true, tlv(0x03, Buffer.from([0x07, 0x80])))])))
  const tbs = sequence(
    tlv(0xA0, integer(2)),
    integer(serial),
    algorithm,
    name(options.commonName),
    sequence(time(notBefore), time(notAfter)),
    name(options.commonName),
    options.publicKey.export({ type: 'spki', format: 'der' }),
    extensions,
  )
  return sequence(tbs, algorithm, bitString(sign('sha256', tbs, { key: options.privateKey, dsaEncoding: 'der' })))
}

/** DER to PEM text. */
export function derToPem(der: Buffer, label = 'CERTIFICATE'): string {
  const lines = der.toString('base64').match(/.{1,64}/g) ?? []
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`
}
