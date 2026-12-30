/**
 * How fast the connection between this PC and a node really is: random bytes from memory, encrypted like every file,
 * without any disk. With each side's network adapter, so that a slow one can be named.
 */
import type { Duplex } from 'node:stream'
import type { NodeLink } from './node-link'

import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { isIPv4 } from 'node:net'
import process from 'node:process'

import { powershellExe } from './safe-exec'

/** The network adapter a connection uses. */
export interface SpeedAdapter {
  description: string
  /** Its link speed in Mbit/s, as Windows reports it: what cable or Wi-Fi could carry at best. */
  linkMbps?: number
  wireless?: boolean
}

export interface SpeedResult {
  /** Mbit/s from the node to this PC, and to the node. */
  downMbps: number
  upMbps: number
  /** A round trip, in ms (median). */
  pingMs: number
  here?: SpeedAdapter
  node?: SpeedAdapter
  /** With several connections to the node: each one alone, and all at once. */
  connections?: Array<{ name: string, downMbps: number, upMbps: number }>
  together?: { downMbps: number, upMbps: number }
  /** What probably holds the speed back, and what would help. */
  hint?: string
}

const block = () => randomBytes(2 ** 20)
const mbps = (bytes: number, ms: number) => Math.round(bytes * 8 / 1000 / Math.max(1, ms))

/** The adapter that has this address, from Windows. Undefined elsewhere, or when it does not say. */
export function adapterOf(address: string | undefined): Promise<SpeedAdapter | undefined> {
  const ip = address?.replace(/^::ffff:/, '')
  if (process.platform !== 'win32' || !ip || !isIPv4(ip) || ip.startsWith('127.'))
    return Promise.resolve(undefined)
  const script = `$a = Get-NetIPAddress -IPAddress '${ip}' | Get-NetAdapter; @{ d = $a.InterfaceDescription; s = [string]$a.ReceiveLinkSpeed; w = $a.NdisPhysicalMedium -eq 9 } | ConvertTo-Json -Compress`
  return new Promise((resolve) => {
    execFile(powershellExe(), ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 15_000 }, (_error, stdout) => {
      try {
        const found = JSON.parse(stdout) as { d?: string, s?: string, w?: boolean }
        resolve(found.d ? { description: found.d, linkMbps: Number(found.s) ? Math.round(Number(found.s) / 1e6) : undefined, wireless: !!found.w } : undefined)
      }
      catch {
        resolve(undefined)
      }
    })
  })
}

/** Writes random bytes for `ms`, several pieces ahead. */
async function pour(socket: Duplex, ms: number): Promise<void> {
  const piece = block()
  const end = performance.now() + ms
  while (performance.now() < end && !socket.destroyed) {
    if (!socket.write(piece) && socket.writableLength > 4 * piece.length) {
      await new Promise<void>((resolve) => {
        const go = () => {
          socket.off('drain', go).off('close', go)
          resolve()
        }
        socket.on('drain', go).on('close', go)
      })
    }
  }
}

/** The node's side (after the 101): sends for a while, or counts what comes and says how much it was. */
export async function answerSpeedTest(ask: { direction: 'get' | 'put', ms: number }, socket: Duplex, head: Buffer): Promise<void> {
  socket.on('error', () => {})
  if (ask.direction === 'get') {
    // Before the bytes, not between them: asking Windows takes a moment.
    const adapter = await adapterOf((socket as Duplex & { localAddress?: string }).localAddress)
    socket.write(`${JSON.stringify({ adapter })}\n`)
    await pour(socket, ask.ms)
    socket.end()
    return
  }
  let bytes = 0
  let first = 0
  // A client that never sends must not hold the connection.
  const timer = setTimeout(() => socket.destroy(), ask.ms + 30_000)
  timer.unref()
  socket.once('close', () => clearTimeout(timer))
  const count = (chunk: Buffer) => {
    if (!first) {
      first = performance.now()
      // After the time is up the answer goes, while the client still sends: nothing depends on a half-closed connection.
      setTimeout(() => socket.write(`${JSON.stringify({ bytes, ms: performance.now() - first })}\n`), ask.ms).unref()
    }
    bytes += chunk.length
  }
  socket.on('data', count)
  if (head.length)
    count(head)
}

const plain = (n: number) => (n >= 1000 ? `${Number((n / 1000).toFixed(1))} Gbit/s` : `${n} Mbit/s`)

/** What probably limits the speed. Only said when the adapters make it clear. */
export function speedHint(result: Omit<SpeedResult, 'hint'>): string | undefined {
  const best = Math.max(result.downMbps, result.upMbps)
  for (const [adapter, whose] of [[result.here, 'This PC'], [result.node, 'The node']] as const) {
    // A USB 2 port carries 480 Mbit/s on paper, and 250 to 380 in practice, whatever the adapter reports.
    if (adapter && /\bUSB\b/i.test(adapter.description) && !adapter.wireless && (adapter.linkMbps ?? 0) >= 900 && best < 420)
      return `${whose} is connected through a USB network adapter that reports ${plain(adapter.linkMbps!)} but does not reach it. It is probably running at USB 2 speed: use a USB 3 port (often blue) and plug it in firmly, or the PC's own network port.`
  }
  const links = [result.here?.linkMbps, result.node?.linkMbps].filter((n): n is number => !!n)
  const wireless = [result.here?.wireless && 'this PC', result.node?.wireless && 'the node'].filter(Boolean)
  if (wireless.length && (!links.length || best < 0.7 * Math.min(...links)))
    return `Wi-Fi is on the way (${wireless.join(' and ')}). It reaches about half of what it reports, less with distance and walls: a cable is faster and steadier.`
  if (links.length && Math.min(...links) <= 100)
    return 'One side is connected at only 100 Mbit/s: an old cable, switch, or port. A Cat 5e cable and gigabit ports give ten times that.'
  return undefined
}

const lost = () => new Error('The connection was lost during the test.')

/** Mbit/s from the node over one link, with this PC's address on it and the node's adapter. */
async function measureDown(link: NodeLink, ms: number): Promise<{ mbps: number, localAddress?: string, node?: SpeedAdapter }> {
  const down = await link.openStream({ op: 'speed', direction: 'get', ms })
  const { localAddress } = down as Duplex & { localAddress?: string }
  let node: SpeedAdapter | undefined
  try {
    const speed = await new Promise<number>((resolve, reject) => {
      let line: Buffer | undefined = Buffer.alloc(0)
      let bytes = 0
      let start = 0
      down.on('data', (chunk: Buffer) => {
        if (line) {
          line = Buffer.concat([line, chunk])
          const at = line.indexOf(10)
          if (at < 0)
            return
          node = (JSON.parse(line.subarray(0, at).toString('utf8')) as { adapter?: SpeedAdapter }).adapter
          bytes = line.length - at - 1
          line = undefined
          start = performance.now()
          return
        }
        bytes += chunk.length
      })
      down.once('end', () => resolve(mbps(bytes, performance.now() - start)))
      down.once('error', () => reject(lost()))
      down.once('close', () => reject(lost()))
    })
    return { mbps: speed, localAddress, node }
  }
  finally {
    down.destroy()
  }
}

/** Mbit/s to the node over one link, as the node counted it. */
async function measureUp(link: NodeLink, ms: number): Promise<number> {
  const up = await link.openStream({ op: 'speed', direction: 'put', ms })
  try {
    return await new Promise<number>((resolve, reject) => {
      let text = ''
      up.on('data', (chunk: Buffer) => {
        text += chunk.toString('utf8')
        if (!text.includes('\n'))
          return
        const counted = JSON.parse(text) as { bytes: number, ms: number }
        resolve(mbps(counted.bytes, counted.ms))
      })
      up.on('error', () => reject(lost()))
      up.once('close', () => reject(lost()))
      // Until the node answers, with room for a slow start.
      void pour(up, ms + 20_000)
    })
  }
  finally {
    up.destroy()
  }
}

/** Measures the connection to a node, both ways; with several connections (link.paths), each of them and all at once. */
export async function testSpeed(link: NodeLink, ms = 3000): Promise<SpeedResult> {
  const pings: number[] = []
  for (let i = 0; i < 11; i++) {
    const start = performance.now()
    await link.call({ cmd: 'ping' })
    pings.push(performance.now() - start)
  }
  const down = await measureDown(link, ms).catch((error) => {
    throw (error as { status?: number }).status === 400 ? new Error('This node cannot test its speed yet. Update W-Link on it first.') : error
  })
  const here = adapterOf(down.localAddress)
  const upMbps = await measureUp(link, ms)
  const result: Omit<SpeedResult, 'hint'> = { downMbps: down.mbps, upMbps, pingMs: Number(pings.slice(1).sort((a, b) => a - b)[5]!.toFixed(1)), here: await here, node: down.node }
  const paths = await link.paths?.ready() ?? []
  if (paths.length > 1) {
    const short = Math.min(ms, 2000)
    result.connections = []
    for (const path of paths)
      result.connections.push({ name: path.name, downMbps: (await measureDown(path.link, short)).mbps, upMbps: await measureUp(path.link, short) })
    const sum = (all: number[]) => all.reduce((a, b) => a + b, 0)
    result.together = {
      downMbps: sum((await Promise.all(paths.map(path => measureDown(path.link, short)))).map(one => one.mbps)),
      upMbps: sum(await Promise.all(paths.map(path => measureUp(path.link, short)))),
    }
  }
  return { ...result, hint: speedHint(result) }
}
