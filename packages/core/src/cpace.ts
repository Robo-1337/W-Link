import { Buffer } from 'node:buffer'
import { createHash, createPrivateKey, createPublicKey, diffieHellman, randomBytes } from 'node:crypto'

/**
 * Password-authenticated key exchange for pairing, after CPace (draft-irtf-cfrg-cpace) on X25519.
 *
 * The node shows a 6-digit code, and the user types it on the client. Both sides turn the code and the
 * channel identity (both TLS fingerprints) into a secret generator point with Elligator2, and run X25519
 * with that generator. Only a side that knows the code computes the same key. Someone who watches or
 * relays the exchange learns nothing to test codes against offline: each attempt is one online guess,
 * and the node allows only a few per code.
 *
 * Node.js has no API for curve points, but X25519 itself is "multiply this point by this scalar", and
 * Node accepts any 32-byte point and scalar as raw keys. So the generator is computed here with BigInt
 * and the scalar multiplications run in OpenSSL.
 */

const p = 2n ** 255n - 19n
const curveA = 486662n

function mod(a: bigint): bigint {
  const r = a % p
  return r < 0n ? r + p : r
}

function power(base: bigint, exponent: bigint): bigint {
  let result = 1n
  let b = mod(base)
  for (let e = exponent; e > 0n; e >>= 1n) {
    if (e & 1n)
      result = (result * b) % p
    b = (b * b) % p
  }
  return result
}

function isSquare(a: bigint): boolean {
  return a === 0n || power(a, (p - 1n) / 2n) === 1n
}

function littleEndianToBigInt(bytes: Buffer): bigint {
  return BigInt(`0x${Buffer.from(bytes).reverse().toString('hex') || '0'}`)
}

function bigIntToLittleEndian(value: bigint): Buffer {
  return Buffer.from(value.toString(16).padStart(64, '0'), 'hex').reverse()
}

/** The Montgomery u-coordinate of a point on Curve25519, x^3 + A x^2 + x. Exported for tests. */
export function curveRightSide(u: bigint): bigint {
  return mod(u * u * u + curveA * u * u + u)
}

/** Elligator2 for Curve25519 (RFC 9380, Z = 2): maps any field element to the u-coordinate of a curve point. */
export function elligator2(r: bigint): bigint {
  const denominator = mod(1n + 2n * r * r)
  const x1 = denominator === 0n ? mod(-curveA) : mod(-curveA * power(denominator, p - 2n))
  return isSquare(curveRightSide(x1)) ? x1 : mod(-x1 - curveA)
}

/** Length-prefixed concatenation, so no two different inputs hash alike. */
function lv(...parts: Array<Buffer | string>): Buffer {
  return Buffer.concat(parts.map((part) => {
    const bytes = typeof part === 'string' ? Buffer.from(part, 'utf8') : part
    const size = Buffer.alloc(4)
    size.writeUInt32BE(bytes.length)
    return Buffer.concat([size, bytes])
  }))
}

/** The secret generator for one pairing attempt: a curve point that depends on the code, the channel, and the session. */
export function generator(code: string, channel: Buffer, session: Buffer): Buffer {
  const hash = createHash('sha512').update(lv('W-Link CPace255 generator v1', code, channel, session)).digest().subarray(0, 32)
  hash[31]! &= 0x7F
  return bigIntToLittleEndian(elligator2(mod(littleEndianToBigInt(hash))))
}

const pkcs8Prefix = Buffer.from('302e020100300506032b656e04220420', 'hex')
const spkiPrefix = Buffer.from('302a300506032b656e032100', 'hex')

/** X25519 of a raw 32-byte scalar and a raw 32-byte point. Throws for a low-order point (an all-zero result). */
export function x25519(scalar: Buffer, point: Buffer): Buffer {
  if (scalar.length !== 32 || point.length !== 32)
    throw new Error('X25519 takes 32-byte values.')
  const privateKey = createPrivateKey({ key: Buffer.concat([pkcs8Prefix, scalar]), format: 'der', type: 'pkcs8' })
  const publicKey = createPublicKey({ key: Buffer.concat([spkiPrefix, point]), format: 'der', type: 'spki' })
  let shared: Buffer
  try {
    shared = diffieHellman({ privateKey, publicKey })
  }
  catch {
    throw new Error('The peer sent an invalid key share.')
  }
  if (shared.every(byte => byte === 0))
    throw new Error('The peer sent an invalid key share.')
  return shared
}

export interface KeyShare {
  /** The secret scalar. Never leaves this side. */
  secret: Buffer
  /** The public share to send to the peer. */
  share: Buffer
}

/** Makes this side's key share for a generator. */
export function keyShare(generatorPoint: Buffer): KeyShare {
  const secret = randomBytes(32)
  return { secret, share: x25519(secret, generatorPoint) }
}

/**
 * The shared session key both sides end up with, if both used the same code and saw the same channel.
 * `clientShare` and `nodeShare` are in a fixed order, so both sides hash the same transcript.
 */
export function sessionKey(own: KeyShare, peerShare: Buffer, session: Buffer, clientShare: Buffer, nodeShare: Buffer): Buffer {
  const shared = x25519(own.secret, peerShare)
  return createHash('sha512').update(lv('W-Link CPace255 session key v1', session, shared, clientShare, nodeShare)).digest().subarray(0, 32)
}
