import { describe, expect, it } from 'vitest'

import { discoverNodes, lanAddresses, startAdvertising } from '../src/discovery'

describe('lAN discovery over mDNS', () => {
  it('finds advertised nodes with their port, addresses, and fingerprint', async () => {
    const a = await startAdvertising(() => ({ name: 'Desk 3070 Ti', port: 47999, fingerprint: 'ab'.repeat(32), addresses: ['127.0.0.1'] }))
    let port = 47998
    const b = await startAdvertising(() => ({ name: 'Laptop 4060', port, fingerprint: 'cd'.repeat(32), addresses: ['127.0.0.1'] }))
    try {
      const found = await discoverNodes(1200)
      const mine = found.filter(n => n.fingerprint === 'ab'.repeat(32) || n.fingerprint === 'cd'.repeat(32))
      expect(mine.map(n => [n.name, n.port, n.addresses])).toEqual([['Desk 3070 Ti', 47999, ['127.0.0.1']], ['Laptop 4060', 47998, ['127.0.0.1']]])
      expect(mine[0]!.id).toBe('ABAB ABAB ABAB ABAB')
      // The answer is built per query, so a changed port shows at once.
      port = 47997
      const again = await discoverNodes(1000)
      expect(again.find(n => n.fingerprint === 'cd'.repeat(32))?.port).toBe(47997)
    }
    finally {
      a.stop()
      b.stop()
    }
  })
})

describe('the broadcast fallback (for networks that filter multicast)', () => {
  it('finds a node by UDP broadcast alone, with its invite', async () => {
    const ad = await startAdvertising(() => ({ name: 'Broadcast node', port: 47996, fingerprint: 'ef'.repeat(32), addresses: ['127.0.0.1'], invite: 'inv123' }))
    try {
      const found = await discoverNodes(1200, { mdns: false })
      const mine = found.find(n => n.fingerprint === 'ef'.repeat(32))
      expect(mine).toMatchObject({ name: 'Broadcast node', port: 47996, invite: 'inv123' })
      expect(mine!.addresses).toContain('127.0.0.1')
    }
    finally {
      ad.stop()
    }
  })
})

describe('the node\'s addresses', () => {
  const v4 = (address: string, internal = false) => ({ address, family: 'IPv4' as const, internal, netmask: '255.255.255.0', mac: '00:00:00:00:00:00', cidr: `${address}/24` })
  it('leaves out virtual adapters, as on a PC with VMware Workstation', () => {
    expect(lanAddresses({
      'Wi-Fi': [v4('192.168.1.68'), { ...v4('fe80::1'), family: 'IPv6' as const, scopeid: 0 }],
      'VMware Network Adapter VMnet1': [v4('192.168.150.1')],
      'VMware Network Adapter VMnet8': [v4('192.168.151.1')],
      'vEthernet (WSL (Hyper-V firewall))': [v4('172.20.0.1')],
      'Loopback Pseudo-Interface 1': [v4('127.0.0.1', true)],
    })).toEqual(['192.168.1.68'])
  })
  it('keeps virtual addresses when there is nothing else', () => {
    expect(lanAddresses({ 'VMware Network Adapter VMnet1': [v4('192.168.150.1')] })).toEqual(['192.168.150.1'])
  })
})
