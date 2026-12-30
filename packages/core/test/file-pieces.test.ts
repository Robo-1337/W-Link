import type { AddressInfo, Socket } from 'node:net'
import type { NetworkPath } from '../src/network-paths'

import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, truncateSync, writeFileSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { BoostHost, createIdentity, JobRunner, NetworkPaths, NodeLink, pairWithNode, PathChooser, pullPath, pushFolder, sharedNetworks, uploadFile, Workspace } from '../src/index'
import { helpersDir } from '../src/helper-programs'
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
  const dir = mkdtempSync(join(tmpdir(), 'wlink-pieces-'))
  dirs.push(dir)
  return dir
}

const MB = 2 ** 20

/** One way to the node, with its own speed, that can break. */
async function road(target: string, megabytesPerSecond: number) {
  const { hostname, port } = new URL(target)
  const state = { speed: megabytesPerSecond, down: false, cutAfter: 0, moved: 0, breaks: 0, open: new Set<Socket>() }
  const server = createServer((client: Socket) => {
    if (state.down)
      return void client.resetAndDestroy()
    const node = createConnection(Number(port), hostname)
    const pump = (from: Socket, to: Socket) => {
      from.on('data', (chunk) => {
        state.moved += chunk.length
        if (state.cutAfter && state.moved >= state.cutAfter) {
          state.cutAfter = 0
          state.breaks++
          client.resetAndDestroy()
          return void node.resetAndDestroy()
        }
        from.pause()
        const passed = () => setTimeout(() => from.resume(), chunk.length / MB / state.speed * 1000)
        if (to.write(chunk))
          passed()
        else
          to.once('drain', passed)
      }).on('error', () => to.destroy()).on('close', () => {
        state.open.delete(from)
        to.destroy()
      })
      state.open.add(from)
    }
    pump(client, node)
    pump(node, client)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  closers.push(() => new Promise(resolve => server.close(resolve)))
  return { state, url: `https://127.0.0.1:${(server.address() as AddressInfo).port}` }
}

async function setup(...speeds: number[]) {
  const root = temp()
  const workspace = new Workspace(root)
  const limits: { max?: number } = {}
  const boost = new BoostHost({ workspace, jobs: new JobRunner({ workspace, binDir: helpersDir() }), enabled: () => true, claudeAccess: () => true, maxFileBytes: () => limits.max })
  const node = await startNode({ boost, claudeAccess: () => true })
  const identity = createIdentity('laptop')
  const { code } = node.pairing.open()
  const saved = await pairWithNode({ address: node.url, code, identity })
  const link = new NodeLink({ ...saved, url: saved.url! }, identity)
  const roads = await Promise.all(speeds.map(speed => road(node.url, speed)))
  const list: NetworkPath[] = roads.map(({ url }, i) => ({ name: `road ${i}`, localAddress: '', address: '', link: new NodeLink({ ...saved, url }, identity) }))
  link.paths = new class extends NetworkPaths {
    override ready() {
      return Promise.resolve(list)
    }
  }(link)
  closers.unshift(() => {
    link.close()
    list.forEach(path => path.link.close())
  })
  await link.call({ cmd: 'project-create', project: 'app' })
  return { link, boost, limits, roads: roads.map(r => r.state), nodeDir: join(root, 'app') }
}

const partials = (dir: string) => readdirSync(dir).filter(name => name.includes('wlink-part'))
const later = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

describe('one file over several connections', () => {
  it('goes over both, both ways, byte for byte, with progress; the faster one carries more', async () => {
    const { link, roads, nodeDir } = await setup(120, 40)
    const local = temp()
    const data = randomBytes(90 * MB + 12_345)
    writeFileSync(join(local, 'big.bin'), data)
    writeFileSync(join(local, 'small.txt'), 'small')
    const seen: number[] = []
    await pushFolder(link, local, 'app', { onProgress: p => p.phase === 'transfer' && seen.push(p.bytes) })
    expect([readFileSync(join(nodeDir, 'big.bin')).equals(data), partials(nodeDir), seen.at(-1)]).toEqual([true, [], data.length + 5])
    expect(roads.every(r => r.moved > 5 * MB)).toBe(true)
    const back = temp()
    const result = await pullPath(link, 'app', '', back)
    expect([readFileSync(join(back, 'big.bin')).equals(data), readdirSync(back).sort(), result.bytes]).toEqual([true, ['big.bin', 'small.txt'], data.length + 5])
  }, 60_000)

  it('one that breaks for good leaves the work to the other; one that comes back helps again', async () => {
    const { link, roads, nodeDir } = await setup(80, 80)
    const local = join(temp(), 'big.bin')
    const data = randomBytes(80 * MB)
    writeFileSync(local, data)
    const file = { path: 'big.bin', size: data.length, hash: createHash('sha256').update(data).digest('hex') }
    roads[0]!.cutAfter = 9 * MB
    const sent = uploadFile(link, 'app', 'big.bin', local, file)
    while (!roads[0]!.breaks)
      await later(5)
    roads[0]!.down = true
    await sent
    expect(readFileSync(join(nodeDir, 'big.bin')).equals(data)).toBe(true)
    roads[0]!.down = false
    roads[1]!.moved = 0
    roads[1]!.cutAfter = 9 * MB
    const back = temp()
    await pullPath(link, 'app', 'big.bin', back)
    expect([readFileSync(join(back, 'big.bin')).equals(data), roads[1]!.breaks]).toEqual([true, 1])
  }, 60_000)

  it('outlasts all of them being gone for a while, and gives up with the reason when they stay away', async () => {
    const { link, roads, nodeDir, boost } = await setup(60, 60)
    const local = join(temp(), 'big.bin')
    const data = randomBytes(64 * MB)
    writeFileSync(local, data)
    const file = { path: 'big.bin', size: data.length, hash: createHash('sha256').update(data).digest('hex') }
    const cut = () => roads.forEach((r) => {
      r.down = true
      r.open.forEach(socket => socket.resetAndDestroy())
    })
    const sent = uploadFile(link, 'app', 'big.bin', local, file)
    await later(400)
    cut()
    await later(1200)
    roads.forEach(r => (r.down = false))
    await sent
    expect(readFileSync(join(nodeDir, 'big.bin')).equals(data)).toBe(true)
    link.patienceMs = 800
    const failed = expect(uploadFile(link, 'app', 'other.bin', local, { ...file, path: 'other.bin' })).rejects.toThrow(/closed the connection|does not answer|lost/)
    await later(400)
    cut()
    await failed
    expect(partials(nodeDir)).toHaveLength(1)
    await boost.dropIncoming()
    expect(partials(nodeDir)).toEqual([])
  }, 60_000)

  it('errors come through at once, and leave nothing behind', async () => {
    const { link, limits, nodeDir } = await setup(100, 100)
    const dir = temp()
    const local = join(dir, 'big.bin')
    writeFileSync(local, randomBytes(48 * MB))
    const file = { path: 'big.bin', size: 48 * MB, hash: '0'.repeat(64) }
    await expect(uploadFile(link, 'app', 'big.bin', local, file)).rejects.toThrow(/arrived damaged/)
    truncateSync(local, 40 * MB)
    await expect(uploadFile(link, 'app', 'big.bin', local, file)).rejects.toThrow(/changed while it was being sent/)
    limits.max = 33 * MB
    await expect(uploadFile(link, 'app', 'big.bin', local, file)).rejects.toThrow(/the node's file size limit of 33 MB/)
    await later(300)
    expect(readdirSync(nodeDir).filter(name => name !== '.wlink')).toEqual([])
  }, 60_000)
})

describe('choosing connections', () => {
  /** Runs a chooser against connections with given rates, in steps of 50 ms. `rate`: what each carries when these are used. */
  function choose(names: string[], rate: (active: string[]) => Record<string, number>, seconds = 20) {
    let now = 0
    const chooser = new PathChooser(names, () => now)
    for (; now < seconds * 1000; now += 50) {
      const active = chooser.active()
      for (const [name, r] of Object.entries(rate(active)))
        chooser.count(name, r * 0.05)
    }
    return chooser.result.chosen
  }
  const only = (rates: Record<string, number>) => (active: string[]) => Object.fromEntries(active.map(name => [name, rates[name]!]))

  it('uses all when they add up, one when they disturb each other or one is hardly any help', () => {
    expect(choose(['cable', 'wifi'], only({ cable: 33e6, wifi: 30e6 }))).toEqual(['cable', 'wifi'])
    // The 4060 PC, for sending: 349 alone, 267 with both.
    expect(choose(['cable', 'wifi'], active => (active.length === 2 ? { cable: 28e6, wifi: 5e6 } : only({ cable: 43e6, wifi: 15e6 })(active)))).toEqual(['cable'])
    expect(choose(['cable', 'wifi'], only({ cable: 100e6, wifi: 5e6 }))).toEqual(['cable'])
    // The 4060 PC, for getting: Wi-Fi carries more while both are used, but the cable alone is best.
    expect(choose(['cable', 'wifi'], active => (active.length === 2 ? { cable: 3e6, wifi: 8e6 } : only({ cable: 15e6, wifi: 11e6 })(active)))).toEqual(['cable'])
    expect(choose(['a', 'b', 'c'], active => (active.length === 3 ? { a: 10e6, b: 10e6, c: 10e6 } : only({ a: 30e6, b: 30e6, c: 9e6 })(active)))).toEqual(['a', 'b'])
    expect(choose(['cable', 'dead'], only({ cable: 30e6, dead: 0 }))).toEqual(['cable'])
    expect(choose(['cable'], only({ cable: 30e6 }))).toEqual(['cable'])
  })

  it('measures again when the chosen one gets much slower', () => {
    let now = 0
    let cable = 40e6
    const chooser = new PathChooser(['cable', 'wifi'], () => now)
    const run = (seconds: number) => {
      for (const end = now + seconds * 1000; now < end; now += 50) {
        const active = chooser.active()
        // Together they are no better than one.
        for (const name of active)
          chooser.count(name, (name === 'cable' ? cable : 20e6) / active.length * 0.05)
      }
      return chooser.result.chosen
    }
    expect(run(20)).toEqual(['cable'])
    cable = 5e6
    expect(run(25)).toEqual(['wifi'])
  })

  it('never waits for one that is broken', () => {
    let now = 0
    const chooser = new PathChooser(['cable', 'wifi'], () => now)
    chooser.down('cable')
    for (; now < 20_000; now += 50) {
      expect(chooser.active()).toEqual(['wifi'])
      chooser.count('wifi', 1e6)
    }
    chooser.up('cable')
    chooser.down('wifi')
    expect(chooser.active()).toEqual(['cable'])
  })

  it('pairs each of this PC\'s interfaces with the node\'s address on the same network', () => {
    const mine = [
      { name: 'Ethernet 2', address: '192.168.1.27', netmask: '255.255.255.0' },
      { name: 'Wi-Fi', address: '192.168.1.39', netmask: '255.255.255.0' },
      { name: 'Phone', address: '10.20.30.254', netmask: '255.255.255.0' },
      { name: 'VMnet', address: '192.168.216.1', netmask: '255.255.255.0' },
    ]
    expect(sharedNetworks(mine, ['192.168.1.36']).map(p => p.name)).toEqual(['Ethernet 2', 'Wi-Fi'])
    expect(sharedNetworks(mine, ['10.20.30.135', '192.168.1.2']).map(p => [p.name, p.address])).toEqual([['Ethernet 2', '192.168.1.2'], ['Wi-Fi', '192.168.1.2'], ['Phone', '10.20.30.135']])
    expect(sharedNetworks(mine, ['8.8.8.8', 'node.local'])).toEqual([])
  })
})
