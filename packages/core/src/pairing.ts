import { Buffer } from 'node:buffer'
import { createHmac, hkdfSync, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'

import * as v from 'valibot'

import { generator, keyShare, sessionKey } from './cpace'

/**
 * Pairing: the node shows a 6-digit code for 2 minutes, the user types it on the client, and the two
 * devices agree on a link key and pin each other's public key. Three messages, over a TLS connection
 * whose certificates are not trusted yet:
 *
 *   client → node   start   { session, clientShare, clientName }
 *   node → client           { nodeShare, nodeName, nodeTag }
 *   client → node   finish  { session, clientTag }
 *
 * The channel identity that the code is bound to is both TLS fingerprints, as each side sees them. A device
 * in the middle shows each side a different certificate, so the two sides compute different keys and the
 * tags fail. Each `start` uses one of the code's few attempts, because its reply lets a guesser test one code.
 */

export const pairingCodeDigits = 6
export const pairingWindowMs = 2 * 60_000
export const maxPairingAttempts = 3

const base64url32 = v.pipe(v.string(), v.regex(/^[\w-]{43}$/))
/** Shown in questions and logs: no line breaks, control characters, or marks that turn the direction of the text. */
// eslint-disable-next-line no-control-regex
const hiddenCharacters = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/
const deviceName = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(64), v.check(name => !hiddenCharacters.test(name), 'A device name is plain text.'))

export const pairStartSchema = v.object({
  session: base64url32,
  clientShare: base64url32,
  clientName: deviceName,
})
export const pairStartReplySchema = v.object({
  nodeShare: base64url32,
  nodeName: deviceName,
  nodeTag: base64url32,
})
export const pairFinishSchema = v.object({
  session: base64url32,
  clientTag: base64url32,
})

export type PairStart = v.InferOutput<typeof pairStartSchema>
export type PairStartReply = v.InferOutput<typeof pairStartReplySchema>
export type PairFinish = v.InferOutput<typeof pairFinishSchema>

/** A new random 6-digit code, with leading zeros. */
export function createPairingCode(): string {
  return String(randomInt(0, 10 ** pairingCodeDigits)).padStart(pairingCodeDigits, '0')
}

/** A pre-paired node's secret (see invite.ts): "wl-" and 22 or more base64url characters (128 bits or more). */
export const inviteCodePattern = /^wl-[\w-]{22,}$/

/** Accepts "123456", "123 456", or "123-456", or an invite secret. Returns undefined for anything else. */
export function normalizePairingCode(text: string): string | undefined {
  if (inviteCodePattern.test(text.trim()))
    return text.trim()
  const digits = text.replace(/[\s-]/g, '')
  return new RegExp(`^\\d{${pairingCodeDigits}}$`).test(digits) ? digits : undefined
}

/** The channel identity: what both sides must agree on, so a device in the middle is caught. */
export function channelIdentity(nodeFingerprint: string, clientFingerprint: string): Buffer {
  return Buffer.concat([Buffer.from('W-Link pairing v1|'), Buffer.from(nodeFingerprint, 'hex'), Buffer.from(clientFingerprint, 'hex')])
}

interface Transcript {
  session: Buffer
  clientShare: Buffer
  nodeShare: Buffer
  clientName: string
  nodeName: string
  nodeFingerprint: string
  clientFingerprint: string
}

function tag(key: Buffer, role: 'node' | 'client', t: Transcript): Buffer {
  return createHmac('sha256', key)
    .update(`W-Link pairing confirm v1|${role}|`)
    .update(t.session)
    .update(t.clientShare)
    .update(t.nodeShare)
    .update(`|${t.nodeFingerprint}|${t.clientFingerprint}|${t.nodeName}|${t.clientName}`)
    .digest()
}

/** The long-term key both devices keep after pairing. It keys the sealed messages inside TLS. */
function linkKeyFrom(key: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', key, 'W-Link', 'link key v1', 32))
}

function equalTags(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b)
}

/** Raised when pairing fails. The message is safe to show to the user. */
export class PairingError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PairingError'
  }
}

export interface PairedDevice {
  name: string
  fingerprint: string
  certPem: string
  /** base64url */
  linkKey: string
  pairedAt: number
}

interface PendingAttempt {
  key: Buffer
  transcript: Transcript
  certPem: string
}

/**
 * The node's side of pairing. The node opens it when the user presses **Pair a device**, and it closes
 * after one successful pairing, after `maxPairingAttempts` attempts, or after `pairingWindowMs`.
 */
export class PairingWindow {
  private code?: string
  private expiresAt = 0
  private attempts = 0
  private maxAttempts = maxPairingAttempts
  /** A pre-paired node's window: only this client may pair, and the node shows no code. */
  private onlyFingerprint?: string
  private readonly pending = new Map<string, PendingAttempt>()

  constructor(private readonly node: { name: string, fingerprint: string }, private readonly now = () => Date.now()) {}

  /**
   * Opens the window with a new code. A second call replaces the code and resets the attempts. An invite (a
   * pre-paired node) passes its secret, how long it stays open, more attempts, and the one client it is for.
   */
  open(code = createPairingCode(), options: { durationMs?: number, attempts?: number, onlyFingerprint?: string } = {}): { code: string, expiresAt: number } {
    this.code = code
    this.expiresAt = this.now() + (options.durationMs ?? pairingWindowMs)
    this.attempts = 0
    this.maxAttempts = options.attempts ?? maxPairingAttempts
    this.onlyFingerprint = options.onlyFingerprint
    this.pending.clear()
    return { code, expiresAt: this.expiresAt }
  }

  close(): void {
    this.code = undefined
    this.expiresAt = 0
    this.onlyFingerprint = undefined
    this.pending.clear()
  }

  /** Whether the open window is a pre-paired node's, waiting for its one client. */
  get forInvite(): boolean {
    return this.active && !!this.onlyFingerprint
  }

  get active(): boolean {
    if (this.code && this.now() > this.expiresAt)
      this.close()
    return this.code !== undefined
  }

  /** What the node window shows while the window is open. */
  get status(): { code: string, expiresAt: number, attemptsLeft: number, invite?: boolean } | undefined {
    if (!this.active)
      return undefined
    // An invite's secret is never shown: it is not something to type.
    return this.onlyFingerprint
      ? { code: '', expiresAt: this.expiresAt, attemptsLeft: this.maxAttempts - this.attempts, invite: true }
      : { code: this.code!, expiresAt: this.expiresAt, attemptsLeft: this.maxAttempts - this.attempts }
  }

  /** Step 1 on the node. `client` is what TLS says about the connecting device. */
  start(message: PairStart, client: { fingerprint: string, certPem: string }): PairStartReply {
    if (!this.active)
      throw new PairingError('Pairing is not open on the node. Press "Pair a device" there first.')
    if (this.onlyFingerprint && client.fingerprint !== this.onlyFingerprint)
      throw new PairingError('This node was made for another device. Press "Pair a device" on the node to pair this one.')
    this.attempts++
    if (this.attempts > this.maxAttempts) {
      this.close()
      throw new PairingError('Too many pairing attempts. Press "Pair a device" on the node for a new code.')
    }
    const session = Buffer.from(message.session, 'base64url')
    const clientShare = Buffer.from(message.clientShare, 'base64url')
    const point = generator(this.code!, channelIdentity(this.node.fingerprint, client.fingerprint), session)
    const own = keyShare(point)
    const key = sessionKey(own, clientShare, session, clientShare, own.share)
    const transcript: Transcript = {
      session,
      clientShare,
      nodeShare: own.share,
      clientName: message.clientName,
      nodeName: this.node.name,
      nodeFingerprint: this.node.fingerprint,
      clientFingerprint: client.fingerprint,
    }
    this.pending.set(`${message.session}|${client.fingerprint}`, { key, transcript, certPem: client.certPem })
    return { nodeShare: own.share.toString('base64url'), nodeName: this.node.name, nodeTag: tag(key, 'node', transcript).toString('base64url') }
  }

  /** Step 3 on the node. Returns the new device to pin, and closes the window. */
  finish(message: PairFinish, client: { fingerprint: string }): PairedDevice {
    const attempt = this.active ? this.pending.get(`${message.session}|${client.fingerprint}`) : undefined
    if (!attempt)
      throw new PairingError('This pairing attempt is unknown or has expired. Try again with a new code.')
    this.pending.delete(`${message.session}|${client.fingerprint}`)
    if (!equalTags(tag(attempt.key, 'client', attempt.transcript), Buffer.from(message.clientTag, 'base64url'))) {
      if (this.attempts >= this.maxAttempts)
        this.close()
      throw new PairingError('The code is wrong.')
    }
    this.close()
    return {
      name: attempt.transcript.clientName,
      fingerprint: client.fingerprint,
      certPem: attempt.certPem,
      linkKey: linkKeyFrom(attempt.key).toString('base64url'),
      pairedAt: this.now(),
    }
  }
}

/**
 * The client's side of pairing, as two steps around the network calls.
 * `begin` makes the start message, `complete` checks the node's reply and makes the finish message.
 */
export function beginPairing(code: string, client: { name: string, fingerprint: string }, nodeFingerprint: string) {
  const session = randomBytes(32)
  const own = keyShare(generator(code, channelIdentity(nodeFingerprint, client.fingerprint), session))
  const start: PairStart = { session: session.toString('base64url'), clientShare: own.share.toString('base64url'), clientName: client.name }

  function complete(reply: PairStartReply, node: { fingerprint: string, certPem: string }): { finish: PairFinish, device: PairedDevice } {
    if (node.fingerprint !== nodeFingerprint)
      throw new PairingError('The node changed its identity during pairing.')
    const nodeShare = Buffer.from(reply.nodeShare, 'base64url')
    let key: Buffer
    try {
      key = sessionKey(own, nodeShare, session, own.share, nodeShare)
    }
    catch {
      throw new PairingError('The node sent an invalid pairing reply.')
    }
    const transcript: Transcript = {
      session,
      clientShare: own.share,
      nodeShare,
      clientName: client.name,
      nodeName: reply.nodeName,
      nodeFingerprint,
      clientFingerprint: client.fingerprint,
    }
    if (!equalTags(tag(key, 'node', transcript), Buffer.from(reply.nodeTag, 'base64url')))
      throw new PairingError('The code is wrong, or something between the two PCs changed the connection.')
    return {
      finish: { session: start.session, clientTag: tag(key, 'client', transcript).toString('base64url') },
      device: { name: reply.nodeName, fingerprint: node.fingerprint, certPem: node.certPem, linkKey: linkKeyFrom(key).toString('base64url'), pairedAt: Date.now() },
    }
  }

  return { start, complete }
}
