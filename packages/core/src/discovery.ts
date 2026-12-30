import type { RemoteInfo, Socket } from 'node:dgram'
import type { NetworkInterfaceInfo } from 'node:os'

import { Buffer } from 'node:buffer'
import { createSocket } from 'node:dgram'
import { randomInt } from 'node:crypto'
import { networkInterfaces } from 'node:os'

import { shortFingerprint } from './identity'

/**
 * LAN discovery over mDNS (DNS-SD): nodes answer for `_wlink._tcp.local`, clients ask and list what answers.
 *
 * Only what discovery needs is here: PTR, SRV, TXT, and A records, queries and answers, and name compression when
 * reading. Discovery is a convenience: it only fills in the address. Pairing (the code) and the pinned key decide
 * whom a client trusts, so a forged answer cannot get anywhere. The node ID is shown so it can be compared.
 */

export const serviceType = '_wlink._tcp.local'
const group = '224.0.0.251'
const mdnsPort = 5353
const TYPE = { A: 1, PTR: 12, TXT: 16, SRV: 33, ANY: 255 } as const
const CLASS_IN = 1
const CACHE_FLUSH = 0x8000

export interface Advertisement {
  /** Shown in the client's list, such as the PC name. */
  name: string
  port: number
  fingerprint: string
  /** IPv4 addresses the node listens on. */
  addresses: string[]
  /** A pre-paired node waiting for its client: the invite's public ID. */
  invite?: string
}

export interface DiscoveredNode {
  name: string
  id: string
  fingerprint: string
  port: number
  addresses: string[]
  /** Set while a pre-paired node waits for the client that made it. */
  invite?: string
}

// ---------------- DNS messages ----------------

function encodeName(name: string): Buffer {
  const parts = name.replace(/\.$/, '').split('.').map((label) => {
    const bytes = Buffer.from(label, 'utf8').subarray(0, 63)
    return Buffer.concat([Buffer.from([bytes.length]), bytes])
  })
  return Buffer.concat([...parts, Buffer.from([0])])
}

/** Reads a (possibly compressed) name at `offset`. Returns the name and the offset after it. */
function decodeName(message: Buffer, offset: number): { name: string, next: number } {
  const labels: string[] = []
  let position = offset
  let next = -1
  for (let jumps = 0; jumps < 64; jumps++) {
    const length = message[position]
    if (length === undefined)
      throw new Error('truncated name')
    if (length === 0) {
      position++
      break
    }
    if ((length & 0xC0) === 0xC0) {
      if (next < 0)
        next = position + 2
      position = ((length & 0x3F) << 8) | message[position + 1]!
      continue
    }
    labels.push(message.toString('utf8', position + 1, position + 1 + length))
    position += 1 + length
  }
  return { name: labels.join('.'), next: next < 0 ? position : next }
}

interface DnsRecord {
  name: string
  type: number
  ttl: number
  data: Buffer
  /** Offset of `data` inside the message, to read compressed names in it. */
  dataOffset: number
  cacheFlush?: boolean
}

function encodeRecord(record: Omit<DnsRecord, 'dataOffset'>): Buffer {
  const header = Buffer.alloc(10)
  header.writeUInt16BE(record.type, 0)
  header.writeUInt16BE(CLASS_IN | (record.cacheFlush ? CACHE_FLUSH : 0), 2)
  header.writeUInt32BE(record.ttl, 4)
  header.writeUInt16BE(record.data.length, 8)
  return Buffer.concat([encodeName(record.name), header, record.data])
}

function encodeMessage(options: { id?: number, response: boolean, questions?: Array<{ name: string, type: number }>, answers?: Array<Omit<DnsRecord, 'dataOffset'>> }): Buffer {
  const header = Buffer.alloc(12)
  header.writeUInt16BE(options.id ?? 0, 0)
  header.writeUInt16BE(options.response ? 0x8400 : 0, 2)
  header.writeUInt16BE(options.questions?.length ?? 0, 4)
  header.writeUInt16BE(options.answers?.length ?? 0, 6)
  const questions = (options.questions ?? []).map((q) => {
    const tail = Buffer.alloc(4)
    tail.writeUInt16BE(q.type, 0)
    tail.writeUInt16BE(CLASS_IN, 2)
    return Buffer.concat([encodeName(q.name), tail])
  })
  return Buffer.concat([header, ...questions, ...(options.answers ?? []).map(encodeRecord)])
}

function decodeMessage(message: Buffer): { id: number, response: boolean, questions: Array<{ name: string, type: number }>, records: DnsRecord[] } {
  const id = message.readUInt16BE(0)
  const response = (message.readUInt16BE(2) & 0x8000) !== 0
  const counts = [4, 6, 8, 10].map(at => message.readUInt16BE(at))
  let offset = 12
  const questions: Array<{ name: string, type: number }> = []
  for (let i = 0; i < counts[0]!; i++) {
    const { name, next } = decodeName(message, offset)
    questions.push({ name, type: message.readUInt16BE(next) })
    offset = next + 4
  }
  const records: DnsRecord[] = []
  const total = counts[1]! + counts[2]! + counts[3]!
  for (let i = 0; i < total; i++) {
    const { name, next } = decodeName(message, offset)
    const type = message.readUInt16BE(next)
    const ttl = message.readUInt32BE(next + 4)
    const length = message.readUInt16BE(next + 8)
    const dataOffset = next + 10
    records.push({ name, type, ttl, data: message.subarray(dataOffset, dataOffset + length), dataOffset })
    offset = dataOffset + length
  }
  return { id, response, questions, records }
}

const same = (a: string, b: string) => a.toLowerCase().replace(/\.$/, '') === b.toLowerCase().replace(/\.$/, '')

// ---------------- the node: answering ----------------

function label(text: string): string {
  return text.replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'node'
}

function answersFor(ad: Advertisement): Array<Omit<DnsRecord, 'dataOffset'>> {
  const instance = `${label(ad.name)}-${ad.fingerprint.slice(0, 8)}.${serviceType}`
  const host = `wlink-${ad.fingerprint.slice(0, 12)}.local`
  const srv = Buffer.alloc(6)
  srv.writeUInt16BE(0, 0)
  srv.writeUInt16BE(0, 2)
  srv.writeUInt16BE(ad.port, 4)
  const txt = Buffer.concat(['v=1', `name=${ad.name}`, `fp=${ad.fingerprint}`, ...(ad.invite ? [`inv=${ad.invite}`] : [])].map((entry) => {
    const bytes = Buffer.from(entry, 'utf8').subarray(0, 255)
    return Buffer.concat([Buffer.from([bytes.length]), bytes])
  }))
  return [
    { name: serviceType, type: TYPE.PTR, ttl: 120, data: encodeName(instance) },
    { name: instance, type: TYPE.SRV, ttl: 120, data: Buffer.concat([srv, encodeName(host)]), cacheFlush: true },
    { name: instance, type: TYPE.TXT, ttl: 120, data: txt, cacheFlush: true },
    ...ad.addresses.map(address => ({ name: host, type: TYPE.A, ttl: 120, data: Buffer.from(address.split('.').map(Number)), cacheFlush: true })),
  ]
}

/** Adapters that are not the home network: virtual machines, containers, VPNs, and Bluetooth. */
const virtualAdapter = /vmware|virtualbox|vbox|hyper-v|vethernet|\bwsl\b|docker|tailscale|zerotier|wireguard|openvpn|\btap\b|tap-windows|npcap|bluetooth|loopback/i

/**
 * This PC's IPv4 addresses on the home network, for the node window, "Copy address", and discovery. Addresses of
 * virtual adapters (VMware, Hyper-V, VPNs, …) are left out, unless there is nothing else.
 */
export function lanAddresses(interfaces: Record<string, NetworkInterfaceInfo[] | undefined> = networkInterfaces()): string[] {
  const all = Object.entries(interfaces).flatMap(([name, addresses]) => (addresses ?? [])
    .filter(address => address.family === 'IPv4' && !address.internal)
    .map(address => ({ name, address: address.address })))
  const real = all.filter(entry => !virtualAdapter.test(entry.name))
  return (real.length ? real : all).map(entry => entry.address)
}

/**
 * Answers mDNS queries for W-Link on this PC. It shares UDP 5353 with Windows' own mDNS. `advertisement` is read for
 * each answer, so a port change shows at once; return undefined to stay quiet. `onQuery` hears
 * about each W-Link query, for the node's discovery status.
 */
/**
 * Sends one multicast packet out of each of `interfaces` (IPv4 addresses of this PC), one after the other: the
 * outgoing interface is a socket setting, so each send must finish before the next one changes it. Without
 * interfaces, it sends once, out of the default one.
 */
function sendOnEach(socket: Socket, message: Buffer, interfaces: string[]): void {
  const next = (index: number) => {
    if (index >= Math.max(interfaces.length, 1))
      return
    try {
      if (interfaces[index])
        socket.setMulticastInterface(interfaces[index]!)
      socket.send(message, mdnsPort, group, () => next(index + 1))
    }
    catch {
      next(index + 1)
    }
  }
  next(0)
}

export async function startAdvertising(advertisement: () => Advertisement | undefined, onQuery?: (from: string) => void, options: { broadcastPort?: number } = {}): Promise<{ stop: () => void, interfaces: string[] }> {
  const socket: Socket = createSocket({ type: 'udp4', reuseAddr: true })
  const joined: string[] = []
  socket.on('error', () => {})
  socket.on('message', (message: Buffer, from: RemoteInfo) => {
    let query: ReturnType<typeof decodeMessage>
    try {
      query = decodeMessage(message)
    }
    catch {
      return
    }
    if (query.response || !query.questions.some(q => same(q.name, serviceType) && (q.type === TYPE.PTR || q.type === TYPE.ANY)))
      return
    onQuery?.(`${from.address}:${from.port}`)
    const ad = advertisement()
    if (!ad)
      return
    // A query from another port than 5353 is a simple ("legacy unicast") query: answer it directly, with its ID.
    if (from.port !== mdnsPort) {
      const reply = encodeMessage({ id: query.id, response: true, questions: [{ name: serviceType, type: TYPE.PTR }], answers: answersFor(ad) })
      socket.send(reply, from.port, from.address)
    }
    else {
      sendOnEach(socket, encodeMessage({ response: true, answers: answersFor(ad) }), joined)
    }
  })
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject)
    socket.bind(mdnsPort, () => {
      socket.off('error', reject)
      resolve()
    })
  })
  // Join the group on every home-network adapter. Without an interface, Windows picks one, and on a PC with
  // VMware or Hyper-V adapters that is often a virtual one, so queries from the real network never arrive.
  for (const address of lanAddresses()) {
    try {
      socket.addMembership(group, address)
      joined.push(address)
    }
    catch {}
  }
  try {
    if (!joined.length)
      socket.addMembership(group)
    socket.setMulticastTTL(255)
  }
  catch {}
  // Announce once at start, so clients that are listening see the node at once.
  const ad = advertisement()
  if (ad)
    sendOnEach(socket, encodeMessage({ response: true, answers: answersFor(ad) }), joined)
  // The broadcast fallback: a probe on UDP 47901 gets the same facts back as JSON, for
  // networks that filter multicast. A port already in use (a second node on this PC) only costs the fallback.
  const probe: Socket = createSocket({ type: 'udp4', reuseAddr: true })
  probe.on('error', () => {})
  probe.on('message', (message: Buffer, from: RemoteInfo) => {
    if (message.toString('utf8') !== broadcastProbe)
      return
    onQuery?.(`${from.address}:${from.port} (broadcast)`)
    const ad = advertisement()
    if (ad)
      probe.send(Buffer.from(JSON.stringify({ wlink: 1, name: ad.name, port: ad.port, fp: ad.fingerprint, addresses: ad.addresses, inv: ad.invite })), from.port, from.address)
  })
  // A port that cannot be opened (reserved by Windows, say) reports an error and never calls back: do not wait for it.
  await new Promise<void>((resolve) => {
    probe.once('error', () => resolve())
    probe.bind(options.broadcastPort ?? broadcastPort, () => resolve())
  })
  // The PC's network can change while the node runs (another Wi-Fi, a new address, waking up): join it there too.
  const follow = setInterval(() => {
    const now = lanAddresses()
    let changed = false
    for (const address of now.filter(a => !joined.includes(a))) {
      try {
        socket.addMembership(group, address)
        joined.push(address)
        changed = true
      }
      catch {}
    }
    for (const gone of joined.filter(a => !now.includes(a)))
      joined.splice(joined.indexOf(gone), 1)
    const current = advertisement()
    if (changed && current)
      sendOnEach(socket, encodeMessage({ response: true, answers: answersFor(current) }), joined)
  }, 15_000)
  follow.unref?.()
  return { stop: () => {
    clearInterval(follow)
    socket.close()
    try {
      probe.close()
    }
    catch {}
  }, interfaces: joined }
}

// ---------------- the client: asking ----------------

/** Asks the LAN which W-Link nodes there are, and collects answers for `timeoutMs`. */
/** The broadcast fallback's UDP port and probe. */
export const broadcastPort = 47901
const broadcastProbe = 'WLINK-DISCOVER 1'

export async function discoverNodes(timeoutMs = 1500, options: { mdns?: boolean, broadcast?: boolean } = {}): Promise<DiscoveredNode[]> {
  const socket = createSocket({ type: 'udp4', reuseAddr: true })
  const found = new Map<string, DiscoveredNode>()
  const id = randomInt(1, 0xFFFF)
  socket.on('error', () => {})
  socket.on('message', (message: Buffer) => {
    let reply: ReturnType<typeof decodeMessage>
    try {
      reply = decodeMessage(message)
    }
    catch {
      return
    }
    if (!reply.response)
      return
    const instances = reply.records.filter(r => r.type === TYPE.PTR && same(r.name, serviceType)).map(r => decodeName(message, r.dataOffset).name)
    for (const instance of instances) {
      const srv = reply.records.find(r => r.type === TYPE.SRV && same(r.name, instance))
      const txt = reply.records.find(r => r.type === TYPE.TXT && same(r.name, instance))
      if (!srv || !txt)
        continue
      const port = srv.data.readUInt16BE(4)
      const host = decodeName(message, srv.dataOffset + 6).name
      const entries: Record<string, string> = {}
      for (let at = 0; at < txt.data.length;) {
        const length = txt.data[at]!
        const entry = txt.data.toString('utf8', at + 1, at + 1 + length)
        const eq = entry.indexOf('=')
        if (eq > 0)
          entries[entry.slice(0, eq)] = entry.slice(eq + 1)
        at += 1 + length
      }
      const fingerprint = entries.fp ?? ''
      if (!/^[0-9a-f]{64}$/.test(fingerprint) || !port)
        continue
      const addresses = reply.records.filter(r => r.type === TYPE.A && same(r.name, host) && r.data.length === 4).map(r => [...r.data].join('.'))
      const previous = found.get(fingerprint)
      found.set(fingerprint, {
        name: entries.name || instance.split('.')[0]!,
        id: shortFingerprint(fingerprint),
        fingerprint,
        port,
        addresses: [...new Set([...(previous?.addresses ?? []), ...addresses])],
        invite: entries.inv || previous?.invite,
      })
    }
  })
  await new Promise<void>(resolve => socket.bind(0, () => resolve()))
  try {
    socket.setMulticastTTL(255)
  }
  catch {}
  const query = encodeMessage({ id, response: false, questions: [{ name: serviceType, type: TYPE.PTR }] })
  // Ask on every home-network adapter, not only the one Windows picks; nodes answer this port directly.
  const interfaces = lanAddresses()
  if (options.mdns !== false) {
    sendOnEach(socket, query, interfaces)
    // Ask a second time: a single packet can be lost on Wi-Fi.
    setTimeout(() => sendOnEach(socket, query, interfaces), Math.min(500, timeoutMs / 2))
  }
  // The broadcast fallback: the probe to every network of this PC (and the general broadcast address); nodes answer
  // this socket directly with JSON.
  let probe: Socket | undefined
  if (options.broadcast !== false) {
    probe = createSocket({ type: 'udp4' })
    probe.on('error', () => {})
    probe.on('message', (message: Buffer, from: RemoteInfo) => {
      let reply: { wlink?: number, name?: string, port?: number, fp?: string, addresses?: string[], inv?: string }
      try {
        reply = JSON.parse(message.toString('utf8'))
      }
      catch {
        return
      }
      const fingerprint = reply.fp ?? ''
      if (reply.wlink !== 1 || !/^[0-9a-f]{64}$/.test(fingerprint) || !reply.port)
        return
      const previous = found.get(fingerprint)
      // The node's own list (it knows where it listens); the sender's address only when it gives none.
      const addresses = (reply.addresses?.length ? reply.addresses : [from.address]).filter(a => /^\d+\.\d+\.\d+\.\d+$/.test(a))
      found.set(fingerprint, {
        name: reply.name || previous?.name || from.address,
        id: shortFingerprint(fingerprint),
        fingerprint,
        port: reply.port,
        addresses: [...new Set([...(previous?.addresses ?? []), ...addresses])],
        invite: reply.inv || previous?.invite,
      })
    })
    await new Promise<void>(resolve => probe!.bind(0, () => resolve()))
    probe.setBroadcast(true)
    const targets = new Set(['255.255.255.255', '127.0.0.1'])
    for (const info of Object.values(networkInterfaces()).flat()) {
      if (info && info.family === 'IPv4' && !info.internal)
        targets.add(info.address.split('.').map((part, i) => (Number(part) | (~Number(info.netmask.split('.')[i]) & 255)) & 255).join('.'))
    }
    const message = Buffer.from(broadcastProbe)
    for (const target of targets)
      probe.send(message, broadcastPort, target)
  }
  await new Promise(resolve => setTimeout(resolve, timeoutMs))
  socket.close()
  probe?.close()
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name))
}
