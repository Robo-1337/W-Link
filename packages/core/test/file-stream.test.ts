import type { AddressInfo, Socket } from 'node:net'

import { Buffer } from 'node:buffer'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { BoostHost, createIdentity, JobRunner, NodeLink, pairWithNode, pullPath, pushFolder, testSpeed, uploadFile, Workspace } from '../src/index'
import { FileReceiver, sendFile } from '../src/file-stream'
import { helpersDir } from '../src/helper-programs'
import { speedHint } from '../src/speed-test'
import { cleanup, removeTemp, startNode } from './helpers'

const dirs: string[] = []
const closers: Array<() => Promise<unknown> | unknown> = []
afterEach(async () => {
  for (const close of closers.splice(0))
    await close()
  await cleanup()
  for (const dir of dirs.splice(0))
    removeTemp(dir)
})

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wlink-stream-'))
  dirs.push(dir)
  return dir
}

/** A network that can break: every connection to the node goes through it. */
async function badNetwork(target: string) {
  const { hostname, port } = new URL(target)
  const net = { /** Cut the next connection after this many bytes, for each entry. */ cuts: [] as number[], down: false, breaks: 0, bytes: 0, connections: 0 }
  const server = createServer((client: Socket) => {
    if (net.down)
      return void client.resetAndDestroy()
    net.connections++
    const node = createConnection(Number(port), hostname)
    let moved = 0
    const cut = () => {
      net.breaks++
      client.resetAndDestroy()
      node.resetAndDestroy()
    }
    const count = (n: number) => {
      net.bytes += n
      moved += n
      // Only connections that carry a file reach so far.
      if (net.cuts.length && moved >= net.cuts[0]!) {
        net.cuts.shift()
        cut()
      }
    }
    client.on('data', (d) => {
      node.write(d) || (client.pause(), node.once('drain', () => client.resume()))
      count(d.length)
    }).on('error', () => node.destroy()).on('close', () => node.destroy())
    node.on('data', (d) => {
      client.write(d) || (node.pause(), client.once('drain', () => node.resume()))
      count(d.length)
    }).on('error', () => client.destroy()).on('close', () => client.destroy())
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  closers.push(() => new Promise(resolve => server.close(resolve)))
  return { net, url: `https://127.0.0.1:${(server.address() as AddressInfo).port}` }
}

async function setup() {
  const root = temp()
  const workspace = new Workspace(root)
  const boost = new BoostHost({ workspace, jobs: new JobRunner({ workspace, binDir: helpersDir() }), enabled: () => true, claudeAccess: () => true })
  const node = await startNode({ boost, claudeAccess: () => true })
  const { net, url } = await badNetwork(node.url)
  const identity = createIdentity('laptop')
  const { code } = node.pairing.open()
  const saved = await pairWithNode({ address: node.url, code, identity })
  const link = new NodeLink({ ...saved, url }, identity)
  closers.unshift(() => link.close())
  await link.call({ cmd: 'project-create', project: 'app' })
  return { link, net, boost, nodeDir: join(root, 'app') }
}

const MB = 2 ** 20
const partials = (dir: string) => readdirSync(dir).filter(name => name.includes('wlink-part'))

describe('file streams', () => {
  it('a receiver puts files of every length together, however the pieces are cut', async () => {
    const { PassThrough } = await import('node:stream')
    const dir = temp()
    for (const size of [0, 1, MB - 1, MB, MB + 1, 9 * MB + 5]) {
      const data = randomBytes(size)
      writeFileSync(join(dir, 'in'), data)
      const pipe = new PassThrough({ highWaterMark: 70_000 })
      const receiver = await FileReceiver.open(join(dir, 'out'), size)
      await Promise.all([receiver.receive(pipe), sendFile(pipe, join(dir, 'in'), 0, size)])
      expect([await receiver.finish(), readFileSync(join(dir, 'out')).equals(data)], String(size)).toEqual([createHash('sha256').update(data).digest('hex'), true])
    }
  })

  it('goes on where a broken connection stopped, both ways, and sends little twice', async () => {
    const { link, net, nodeDir } = await setup()
    const local = temp()
    const data = randomBytes(40 * MB)
    writeFileSync(join(local, 'big.bin'), data)
    net.cuts = [8 * MB, 11 * MB, 6 * MB]
    const seen: number[] = []
    await pushFolder(link, local, 'app', { onProgress: p => p.phase === 'transfer' && seen.push(p.bytes) })
    expect([net.breaks, readFileSync(join(nodeDir, 'big.bin')).equals(data), partials(nodeDir), seen.at(-1)]).toEqual([3, true, [], 40 * MB])
    // What was in the network's buffers when it broke goes again, not the whole file.
    expect(net.bytes).toBeLessThan(70 * MB)
    net.bytes = 0
    net.cuts = [9 * MB, 9 * MB]
    const back = temp()
    const got: number[] = []
    const result = await pullPath(link, 'app', 'big.bin', back, { onProgress: p => p.phase === 'transfer' && got.push(p.bytes) })
    expect([net.breaks, readFileSync(join(back, 'big.bin')).equals(data), readdirSync(back), result.bytes, got.at(-1)]).toEqual([5, true, ['big.bin'], 40 * MB, 40 * MB])
    expect(net.bytes).toBeLessThan(65 * MB)
  }, 40_000)

  it('waits for a network that is gone for a while; many small files get through too', async () => {
    const { link, net, nodeDir } = await setup()
    const local = temp()
    writeFileSync(join(local, 'big.bin'), randomBytes(20 * MB))
    for (let i = 0; i < 60; i++)
      writeFileSync(join(local, `small${i}.bin`), randomBytes(100_000))
    net.cuts = [3 * MB]
    const sent = pushFolder(link, local, 'app')
    while (!net.breaks)
      await new Promise(resolve => setTimeout(resolve, 5))
    net.down = true
    await new Promise(resolve => setTimeout(resolve, 1500))
    net.down = false
    expect((await sent).sent).toHaveLength(61)
    for (const name of readdirSync(local))
      expect(readFileSync(join(nodeDir, name)).equals(readFileSync(join(local, name))), name).toBe(true)
  }, 40_000)

  it('gives up after its patience, with the reason, and the node drops what it kept when the client says so', async () => {
    const { link, net, nodeDir, boost } = await setup()
    const local = join(temp(), 'big.bin')
    writeFileSync(local, randomBytes(20 * MB))
    const file = { path: 'big.bin', size: 20 * MB, hash: createHash('sha256').update(readFileSync(local)).digest('hex') }
    link.patienceMs = 700
    net.cuts = [5 * MB]
    const failed = expect(uploadFile(link, 'app', 'big.bin', local, file)).rejects.toThrow(/closed the connection|does not answer|closed the stream|lost/)
    while (!net.breaks)
      await new Promise(resolve => setTimeout(resolve, 5))
    net.down = true
    await failed
    expect([existsSync(join(nodeDir, 'big.bin')), partials(nodeDir).length]).toEqual([false, 1])
    await boost.dropIncoming()
    expect(partials(nodeDir)).toEqual([])
    // The file got shorter meanwhile: an error at once, and nothing is kept for later.
    net.down = false
    truncateSync(local, 10 * MB)
    await expect(uploadFile(link, 'app', 'big.bin', local, file)).rejects.toThrow(/changed while it was being sent/)
    for (let i = 0; i < 40 && partials(nodeDir).length; i++)
      await new Promise(resolve => setTimeout(resolve, 50))
    expect(partials(nodeDir)).toEqual([])
  }, 30_000)

  it('a file that changes on the node during a break is not put together from two versions', async () => {
    const { link, net, nodeDir } = await setup()
    writeFileSync(join(nodeDir, 'big.bin'), randomBytes(20 * MB))
    net.cuts = [6 * MB]
    const got = pullPath(link, 'app', 'big.bin', temp())
    const checked = expect(got).rejects.toThrow(/changed on the node|arrived damaged/)
    while (!net.breaks)
      await new Promise(resolve => setTimeout(resolve, 2))
    writeFileSync(join(nodeDir, 'big.bin'), randomBytes(20 * MB))
    await checked
  }, 30_000)

  it('measures the connection, and names a slow adapter', async () => {
    const { link } = await setup()
    const result = await testSpeed(link, 300)
    expect(result.downMbps).toBeGreaterThan(50)
    expect(result.upMbps).toBeGreaterThan(50)
    expect(result.pingMs).toBeLessThan(100)
    const usb = { description: 'ASIX USB to Gigabit Ethernet Family Adapter', linkMbps: 1000 }
    const cable = { description: 'Intel(R) Ethernet Connection', linkMbps: 1000 }
    const wifi = { description: 'Intel(R) Wi-Fi 7 BE200', linkMbps: 1100, wireless: true }
    expect(speedHint({ downMbps: 265, upMbps: 355, pingMs: 1, here: usb, node: cable })).toMatch(/^This PC .*USB 2 speed/)
    expect(speedHint({ downMbps: 100, upMbps: 300, pingMs: 4, here: cable, node: wifi })).toMatch(/Wi-Fi .*the node/)
    expect(speedHint({ downMbps: 940, upMbps: 930, pingMs: 1, here: usb, node: cable })).toBeUndefined()
    expect(speedHint({ downMbps: 94, upMbps: 94, pingMs: 1, here: { ...cable, linkMbps: 100 }, node: cable })).toMatch(/100 Mbit/)
  }, 30_000)

  it('empty files and a very small one still go', async () => {
    const { link, nodeDir } = await setup()
    const local = temp()
    writeFileSync(join(local, 'empty'), Buffer.alloc(0))
    writeFileSync(join(local, 'one'), 'x')
    await pushFolder(link, local, 'app')
    expect([statSync(join(nodeDir, 'empty')).size, readFileSync(join(nodeDir, 'one'), 'utf8')]).toEqual([0, 'x'])
  })
})
