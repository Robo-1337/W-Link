import type { NetworkInterfaceInfo } from 'node:os'

import { Buffer } from 'node:buffer'
import { createSocket } from 'node:dgram'
import { networkInterfaces } from 'node:os'

/**
 * Wake-on-LAN: the client wakes a node PC that sleeps or is off (when its network adapter and BIOS allow it) with
 * the standard "magic packet": 6 bytes of 0xFF, then the adapter's MAC address 16 times, by UDP broadcast. The node
 * reports its adapters' MAC addresses in its telemetry, and the client keeps them for when it no longer answers.
 */

/** Adapters that are not the home network (as in discovery). */
const virtualAdapter = /vmware|virtualbox|vbox|hyper-v|vethernet|\bwsl\b|docker|tailscale|zerotier|wireguard|openvpn|\btap\b|tap-windows|npcap|bluetooth|loopback/i

export interface NetworkAdapter {
  name: string
  address: string
  netmask: string
  mac: string
}

/** This PC's real network adapters (IPv4) with their MAC addresses. */
export function networkAdapters(interfaces: Record<string, NetworkInterfaceInfo[] | undefined> = networkInterfaces()): NetworkAdapter[] {
  return Object.entries(interfaces)
    .filter(([name]) => !virtualAdapter.test(name))
    .flatMap(([name, list]) => (list ?? [])
      .filter(info => info.family === 'IPv4' && !info.internal && info.mac && info.mac !== '00:00:00:00:00:00')
      .map(info => ({ name, address: info.address, netmask: info.netmask, mac: info.mac.toLowerCase() })))
}

/** The magic packet for one MAC address (such as "a1:b2:c3:d4:e5:f6" or "A1-B2-..."). */
export function magicPacket(mac: string): Buffer {
  const hex = mac.replace(/[^0-9a-f]/gi, '')
  if (hex.length !== 12)
    throw new Error(`"${mac}" is not a MAC address.`)
  const address = Buffer.from(hex, 'hex')
  return Buffer.concat([Buffer.alloc(6, 0xFF), ...Array.from({ length: 16 }, () => address)])
}

/** The broadcast address of an IPv4 address and netmask, such as 192.168.1.255. */
export function broadcastOf(address: string, netmask: string): string {
  const a = address.split('.').map(Number)
  const m = netmask.split('.').map(Number)
  return a.map((part, i) => (part | (~m[i]! & 255)) & 255).join('.')
}

/**
 * Sends the magic packet for each MAC address to every broadcast address that can reach the node: the general
 * one, each of this PC's adapters' networks, and the network of the node's last known address. Ports 9 and 7.
 * Returns where it was sent.
 */
export async function wakeOnLan(macs: string[], options: { nodeAddress?: string } = {}): Promise<string[]> {
  if (!macs.length)
    throw new Error('The node\'s network address (MAC) is not known yet: it is learned while the node is on.')
  const targets = new Set<string>(['255.255.255.255'])
  for (const adapter of networkAdapters())
    targets.add(broadcastOf(adapter.address, adapter.netmask))
  if (options.nodeAddress && /^\d+\.\d+\.\d+\.\d+$/.test(options.nodeAddress))
    targets.add(broadcastOf(options.nodeAddress, '255.255.255.0'))
  const socket = createSocket('udp4')
  await new Promise<void>(resolve => socket.bind(0, () => resolve()))
  socket.setBroadcast(true)
  try {
    for (const mac of macs) {
      const packet = magicPacket(mac)
      for (const target of targets) {
        for (const port of [9, 7]) {
          await new Promise<void>(resolve => socket.send(packet, port, target, () => resolve()))
        }
      }
    }
  }
  finally {
    socket.close()
  }
  return [...targets]
}
