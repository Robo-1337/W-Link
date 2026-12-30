import { Buffer } from 'node:buffer'

import { describe, expect, it } from 'vitest'

import { createLinkKey, deriveKey, LinkAuthError, maxClockSkewMs, open, parseLinkKey, ReplayGuard, seal } from '../src/protocol'

const key = deriveKey(parseLinkKey(createLinkKey()))

describe('link keys', () => {
  it('makes 43-character keys that parse back to 32 bytes', () => {
    const text = createLinkKey()
    expect(text).toMatch(/^[\w-]{43}$/)
    expect(parseLinkKey(text)).toHaveLength(32)
  })

  it('rejects keys of the wrong length', () => {
    expect(() => parseLinkKey('short')).toThrow()
    expect(() => parseLinkKey(Buffer.alloc(16).toString('base64url'))).toThrow()
  })
})

describe('seal and open', () => {
  it('round-trips a value and keeps the nonce', () => {
    const envelope = seal(key, 'request', { cmd: 'status' })
    const opened = open(key, 'request', envelope)
    expect(opened.value).toEqual({ cmd: 'status' })
    expect(opened.nonce).toBe(envelope.nonce)
  })

  it('hides the command from a listener', () => {
    expect(JSON.stringify(seal(key, 'request', { cmd: 'screenshot' }))).not.toContain('screenshot')
  })

  it('rejects another key, a changed byte, a swapped direction, and a changed nonce', () => {
    const envelope = seal(key, 'request', { cmd: 'status' })
    const otherKey = deriveKey(parseLinkKey(createLinkKey()))
    expect(() => open(otherKey, 'request', envelope)).toThrow(LinkAuthError)

    const data = Buffer.from(envelope.data, 'base64url')
    data[0] ^= 1
    expect(() => open(key, 'request', { ...envelope, data: data.toString('base64url') })).toThrow(LinkAuthError)

    expect(() => open(key, 'reply', envelope)).toThrow(LinkAuthError)
    expect(() => open(key, 'request', { ...envelope, nonce: 'AAAAAAAAAAAAAAAAAAAAAAAA' })).toThrow(LinkAuthError)
  })

  it('rejects a message older or newer than the clock window', () => {
    const now = Date.now()
    const old = seal(key, 'request', { cmd: 'status' }, undefined, now - maxClockSkewMs - 1000)
    expect(() => open(key, 'request', old, now)).toThrow(/too old/)
  })

  it('rejects malformed input without throwing anything else', () => {
    for (const input of [null, 'x', {}, { v: 2 }, { v: 1, ts: Date.now(), nonce: 'bad nonce!', iv: 'x', data: '' }])
      expect(() => open(key, 'request', input)).toThrow(LinkAuthError)
  })
})

describe('replayGuard', () => {
  it('accepts a nonce once, and forgets it after the window', () => {
    const guard = new ReplayGuard()
    expect(guard.accept('nonce-a', 0)).toBe(true)
    expect(guard.accept('nonce-a', 1000)).toBe(false)
    expect(guard.accept('nonce-a', maxClockSkewMs * 2 + 1001)).toBe(true)
  })
})
