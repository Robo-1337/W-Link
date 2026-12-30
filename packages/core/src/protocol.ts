import { Buffer } from 'node:buffer'
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'

import * as v from 'valibot'

/**
 * The sealed messages inside the TLS connection.
 *
 * TLS already encrypts the connection. This second layer adds two things TLS does not:
 * every request carries a time and a nonce that the node checks (stale or repeated requests fail), and every
 * reply and stream frame is bound to its request and its position, so a cut stream never looks complete.
 *
 * Each paired device has its own 32-byte link key, agreed during pairing. Messages are sealed with
 * AES-256-GCM under a key derived from it.
 */

export const protocolVersion = 1
/** Largest difference between the clocks of the two PCs, in milliseconds. */
export const maxClockSkewMs = 60_000

/**
 * The largest sealed message, as its encrypted text. JavaScript keeps a message as one string, which has a limit of its
 * own near 512 MB. About 190 MB of JSON fits: the file list of a project with a million files. Files have no limit:
 * they go as streams or in 2 MB chunks.
 */
export const maxMessageBytes = 256 * 1024 * 1024

const envelopeSchema = v.object({
  v: v.literal(protocolVersion),
  /** Sender time in milliseconds since the epoch. */
  ts: v.number(),
  /** The request nonce, base64url. A reply repeats the nonce of its request. */
  nonce: v.pipe(v.string(), v.regex(/^[\w-]{16,64}$/)),
  iv: v.pipe(v.string(), v.regex(/^[\w-]{16}$/)),
  /** Cipher text and the 16-byte tag, base64url. */
  data: v.pipe(v.string(), v.maxLength(maxMessageBytes)),
})

export type Envelope = v.InferOutput<typeof envelopeSchema>
export type Direction = 'request' | 'reply'

/** Reads a stored link key. Throws when the text is not 32 bytes of base64url. */
export function parseLinkKey(text: string): Buffer {
  const key = Buffer.from(text.trim(), 'base64url')
  if (key.length !== 32 || key.toString('base64url') !== text.trim())
    throw new Error('The link key must be 43 characters of base64url text.')
  return key
}

/** Derives the cipher key from the link key, so the link key itself never keys a cipher. */
export function deriveKey(linkKey: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', linkKey, 'W-Link', 'v1 aes-256-gcm', 32))
}

/** A random key in the link key format, for tests and tools. */
export function createLinkKey(): string {
  return randomBytes(32).toString('base64url')
}

function additionalData(direction: Direction, ts: number, nonce: string): Buffer {
  return Buffer.from(`W-Link/v${protocolVersion}|${direction}|${ts}|${nonce}`)
}

/** Seals a JSON value. A request gets a new nonce. A reply passes the nonce of its request. */
export function seal(key: Buffer, direction: Direction, value: unknown, nonce = randomBytes(18).toString('base64url'), now = Date.now()): Envelope {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(additionalData(direction, now, nonce))
  const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final(), cipher.getAuthTag()])
  return { v: protocolVersion, ts: now, nonce, iv: iv.toString('base64url'), data: body.toString('base64url') }
}

/** Raised for any envelope that is malformed, forged, stale, or sealed with another key. */
export class LinkAuthError extends Error {
  constructor(message = 'The message is not authentic.') {
    super(message)
    this.name = 'LinkAuthError'
  }
}

/**
 * Opens an envelope and returns its JSON value and nonce.
 * Throws `LinkAuthError` for a bad envelope, a wrong key, a changed byte, or a clock difference above `maxClockSkewMs`.
 */
export function open(key: Buffer, direction: Direction, input: unknown, now = Date.now()): { value: unknown, nonce: string, ts: number } {
  const parsed = v.safeParse(envelopeSchema, input)
  if (!parsed.success)
    throw new LinkAuthError('The message is malformed.')
  const envelope = parsed.output
  if (Math.abs(now - envelope.ts) > maxClockSkewMs)
    throw new LinkAuthError('The message is too old. Check that the clocks of both PCs are right.')
  const body = Buffer.from(envelope.data, 'base64url')
  if (body.length < 16)
    throw new LinkAuthError()
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64url'))
    decipher.setAAD(additionalData(direction, envelope.ts, envelope.nonce))
    decipher.setAuthTag(body.subarray(body.length - 16))
    const text = Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()]).toString('utf8')
    return { value: JSON.parse(text), nonce: envelope.nonce, ts: envelope.ts }
  }
  catch {
    throw new LinkAuthError()
  }
}

/** Remembers request nonces for twice the clock window, so a captured request cannot be sent again. */
export class ReplayGuard {
  private readonly seen = new Map<string, number>()

  /** Returns false when the nonce was already used. */
  accept(nonce: string, now = Date.now()): boolean {
    // Oldest first (a Map keeps the order of arrival): stop at the first one that still counts.
    for (const [old, at] of this.seen) {
      if (now - at <= maxClockSkewMs * 2)
        break
      this.seen.delete(old)
    }
    if (this.seen.has(nonce))
      return false
    this.seen.set(nonce, now)
    return true
  }
}
