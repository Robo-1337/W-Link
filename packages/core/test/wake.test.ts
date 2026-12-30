import { createSocket } from 'node:dgram'

import { describe, expect, it } from 'vitest'

import { broadcastOf, magicPacket, wakeOnLan } from '../src/wake'

describe('wake-on-LAN', () => {
  it('builds the magic packet: 6 x FF, then the MAC 16 times', () => {
    const packet = magicPacket('A1-B2-C3-D4-E5-F6')
    expect(packet.length).toBe(102)
    expect(packet.subarray(0, 6).toString('hex')).toBe('ffffffffffff')
    expect(packet.subarray(6, 12).toString('hex')).toBe('a1b2c3d4e5f6')
    expect(packet.subarray(96).toString('hex')).toBe('a1b2c3d4e5f6')
    expect(() => magicPacket('nope')).toThrow(/not a MAC/)
  })

  it('works out broadcast addresses, and sends the packet', async () => {
    expect(broadcastOf('192.168.1.236', '255.255.255.0')).toBe('192.168.1.255')
    expect(broadcastOf('10.1.2.3', '255.255.0.0')).toBe('10.1.255.255')
    // A listener on port 9 of this PC sees the packet (sent to the general broadcast address).
    const listener = createSocket({ type: 'udp4', reuseAddr: true })
    const got = new Promise<Buffer>(resolve => listener.once('message', resolve))
    await new Promise<void>(resolve => listener.bind(9, () => resolve()))
    try {
      const sent = await wakeOnLan(['a1:b2:c3:d4:e5:f6'], { nodeAddress: '192.168.1.236' })
      expect(sent).toContain('192.168.1.255')
      const packet = await Promise.race([got, new Promise<Buffer>((_, reject) => setTimeout(() => reject(new Error('no packet')), 3000))])
      expect(packet.equals(magicPacket('a1:b2:c3:d4:e5:f6'))).toBe(true)
    }
    finally {
      listener.close()
    }
    await expect(wakeOnLan([])).rejects.toThrow(/not known yet/)
  })
})
