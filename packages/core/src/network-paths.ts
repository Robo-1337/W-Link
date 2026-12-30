/**
 * Every way this PC can reach a node at once: its network cable and its Wi-Fi, say, or a phone's USB link and Wi-Fi.
 *
 * A large file can go over all of them together (file-pieces.ts). Whether that is faster depends on the network: two
 * devices on the same Wi-Fi only take each other's air. So it is measured, for each node and direction, while real files
 * go: all connections, each one alone, and the best of them stays for a while.
 */
import type { NodeLink } from './node-link'
import type { Telemetry } from './telemetry'

import { networkInterfaces } from 'node:os'

export interface NetworkPath {
  /** This PC's network interface, by the name the system gives it ("Wi-Fi"). */
  name: string
  localAddress: string
  /** The node's address on the same network. */
  address: string
  link: NodeLink
}

type Direction = 'get' | 'put'

const toNumber = (ip: string) => ip.split('.').reduce((n, part) => n * 256 + Number(part), 0)
const isIPv4 = (ip: string) => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)

/** One pair of addresses for each of this PC's interfaces that is on a network with the node. */
export function sharedNetworks(mine: Array<{ name: string, address: string, netmask: string }>, node: string[]): Array<{ name: string, localAddress: string, address: string }> {
  const out: Array<{ name: string, localAddress: string, address: string }> = []
  for (const { name, address, netmask } of mine) {
    const mask = toNumber(netmask)
    const there = node.find(ip => isIPv4(ip) && ip !== address && Math.floor(toNumber(ip) / (2 ** 32 - mask)) === Math.floor(toNumber(address) / (2 ** 32 - mask)))
    if (there && mask && !out.some(path => path.name === name))
      out.push({ name, localAddress: address, address: there })
  }
  return out
}

const warmUpMs = 300
const measureMs = 1000
const stageLimitMs = 2500
/** How long a measured choice counts. Networks change, but measuring costs a few seconds at less than full speed. */
const choiceMs = 3 * 60_000
/** All together must be this much faster than the best one alone: they also cost more work. */
const worthIt = 1.1
/** Below this share of its measured speed, twice in a row, a choice is measured again. */
const slowed = 0.6

/**
 * Finds the fastest set of connections for one direction, from the bytes that go over them: first all together, then
 * the best of them alone (and, of three or more, the two best). Only when they disturb each other, the next best is tried
 * alone too. When the chosen ones get much slower later, it measures again.
 */
export class PathChooser {
  private readonly rates = new Map<string, number>()
  private stages: string[][] = []
  private stage = 0
  private startedAt = 0
  private measuredFrom = 0
  private readonly bytes = new Map<string, number>()
  private chosen?: string[]
  private chosenAt = 0
  /** The connections by what they carried together, the best first. */
  private order: string[] = []
  private expected = 0
  private slow = 0
  /** Broken just now: not used, whatever was chosen, until they are back. */
  private readonly broken = new Set<string>()

  constructor(private readonly names: string[], private readonly now: () => number = () => performance.now()) {
    this.begin()
  }

  /** The connections that may be given work now. */
  active(): string[] {
    this.tick()
    const set = this.chosen ?? this.stages[this.stage]!
    const usable = set.filter(name => !this.broken.has(name))
    const others = usable.length ? usable : this.names.filter(name => !this.broken.has(name))
    // All broken: each may try to come back.
    return others.length ? others : this.names
  }

  /** What was found: the choice, and each measured rate in bytes a second. */
  get result(): { chosen?: string[], rates: Record<string, number> } {
    return { chosen: this.chosen, rates: Object.fromEntries(this.rates) }
  }

  /** Files begin to go again after a pause: a measurement that was under way starts over. */
  resume(): void {
    this.startedAt = this.now()
    this.measuredFrom = 0
    this.bytes.clear()
  }

  down(name: string): void {
    this.broken.add(name)
  }

  up(name: string): void {
    this.broken.delete(name)
  }

  count(name: string, bytes: number): void {
    this.tick()
    if (this.chosen || (this.measuredFrom && this.stages[this.stage]!.includes(name)))
      this.bytes.set(name, (this.bytes.get(name) ?? 0) + bytes)
  }

  private choose(set: string[], rate: number): void {
    this.chosen = set
    this.chosenAt = this.now()
    this.expected = rate
    this.slow = 0
    this.resume()
  }

  /** While a choice is in use: whether it still carries about what it did when it was measured. */
  private watch(now: number): void {
    if (now - this.startedAt < 2000)
      return
    const rate = [...this.bytes.values()].reduce((a, b) => a + b, 0) / ((now - this.startedAt) / 1000)
    this.resume()
    this.slow = rate < slowed * this.expected ? this.slow + 1 : 0
    if (this.slow >= 2 && now - this.chosenAt > 15_000)
      this.begin()
  }

  private begin(): void {
    this.stages = [this.names]
    this.stage = 0
    this.rates.clear()
    this.chosen = this.names.length > 1 ? undefined : this.names
    this.chosenAt = this.now()
    this.resume()
  }

  private tick(): void {
    const now = this.now()
    if (this.chosen) {
      if (this.names.length > 1) {
        if (now - this.chosenAt > choiceMs)
          this.begin()
        else
          this.watch(now)
      }
      return
    }
    if (!this.measuredFrom) {
      if (now - this.startedAt < warmUpMs)
        return
      this.measuredFrom = now
      this.bytes.clear()
      return
    }
    // A connection that carries nothing would never be measured to its end by its bytes: the clock ends it.
    if (now - this.measuredFrom < (this.bytes.size ? measureMs : stageLimitMs - warmUpMs))
      return
    const seconds = (now - this.measuredFrom) / 1000
    const set = this.stages[this.stage]!
    this.rates.set(set.join('+'), [...this.bytes.values()].reduce((a, b) => a + b, 0) / seconds)
    if (!this.stage) {
      const best = [...this.names].sort((a, b) => (this.bytes.get(b) ?? 0) - (this.bytes.get(a) ?? 0))
      this.order = best
      this.stages.push([best[0]!])
      if (best.length > 2)
        this.stages.push(this.names.filter(name => name === best[0] || name === best[1]))
    }
    this.stage++
    if (this.stage >= this.stages.length) {
      const rate = (of: string[]) => this.rates.get(of.join('+')) ?? 0
      const alone = this.stages[1]!
      const together = this.stages.filter(of => of.length > 1).sort((a, b) => rate(b) - rate(a))[0]!
      if (rate(together) >= worthIt * rate(alone)) {
        this.choose(together, rate(together))
        return
      }
      // They disturb each other, so what each carried among the others says little about it alone.
      const second = this.order[1]!
      if (!this.rates.has(second)) {
        this.stages.push([second])
        this.resume()
        return
      }
      const best = rate([second]) > rate(alone) ? [second] : alone
      this.choose(best, rate(best))
      return
    }
    this.resume()
  }
}

/** The connections to one node, looked for again when this PC's networks change. */
export class NetworkPaths {
  private found: NetworkPath[] = []
  private seen = ''
  private foundAt = 0
  private looking?: Promise<NetworkPath[]>
  private readonly choosers = new Map<Direction, PathChooser>()
  private turn: Promise<unknown> = Promise.resolve()

  /** `enabled`: the owner's switch, read each time. */
  constructor(private readonly link: NodeLink, private readonly enabled: () => boolean = () => true, private readonly interfaces: () => Array<{ name: string, address: string, netmask: string }> = localInterfaces) {}

  /** The connections found last, for the window. */
  get list(): NetworkPath[] {
    return this.found
  }

  choice(direction: Direction): PathChooser['result'] | undefined {
    return this.choosers.get(direction)?.result
  }

  /** The connections that work now. Fewer than two: there is nothing to share, or the node cannot. */
  ready(): Promise<NetworkPath[]> {
    if (!this.enabled())
      return Promise.resolve([])
    const now = JSON.stringify(this.interfaces())
    if (now === this.seen && Date.now() - this.foundAt < 60_000)
      return Promise.resolve(this.found)
    this.looking ??= this.look(now).finally(() => {
      this.looking = undefined
    })
    return this.looking
  }

  /** Looks again before the next file, for example after a connection failed. */
  forget(): void {
    this.foundAt = 0
  }

  chooser(direction: Direction, paths: NetworkPath[]): PathChooser {
    const names = paths.map(path => path.name)
    const known = this.choosers.get(direction)
    if (known && this.choosersFor === names.join('+'))
      return known
    if (this.choosersFor !== names.join('+'))
      this.choosers.clear()
    this.choosersFor = names.join('+')
    const chooser = new PathChooser(names)
    this.choosers.set(direction, chooser)
    return chooser
  }

  private choosersFor = ''

  /** One large file at a time: it already gets everything there is, and disks like files in order. */
  inTurn<T>(work: () => Promise<T>): Promise<T> {
    const next = this.turn.then(work, work)
    this.turn = next.catch(() => {})
    return next
  }

  close(): void {
    this.found.forEach(path => path.link.close())
    this.found = []
    this.foundAt = 0
  }

  private async look(seen: string): Promise<NetworkPath[]> {
    let next: NetworkPath[] = []
    try {
      const { features } = await this.link.call<{ features?: string[] }>({ cmd: 'ping' })
      if (features?.includes('file-pieces')) {
        const status = await this.link.call<Telemetry>({ cmd: 'status' })
        const known = new URL(this.link.node.url).hostname
        const addresses = [known, ...(status.android?.addresses ?? []), ...(status.network ?? []).map(n => n.address)]
        const candidates = sharedNetworks(this.interfaces(), addresses)
        if (candidates.length > 1) {
          const tried = await Promise.all(candidates.map(async (candidate) => {
            const before = this.found.find(path => path.localAddress === candidate.localAddress && path.address === candidate.address)
            const link = before?.link ?? this.link.via(candidate.address, candidate.localAddress)
            // The pinned key decides whether it is the node. An address that does not answer soon is not used.
            const works = await Promise.race([link.call({ cmd: 'ping' }).then(() => true, () => false), new Promise<boolean>(resolve => setTimeout(resolve, 4000, false).unref())])
            if (!works)
              link.close()
            return works ? { ...candidate, link } : undefined
          }))
          next = tried.filter(path => path !== undefined)
        }
      }
    }
    catch {}
    for (const path of this.found) {
      if (!next.some(other => other.link === path.link))
        path.link.close()
    }
    this.found = next
    this.seen = seen
    this.foundAt = Date.now()
    return next
  }
}

export function localInterfaces(): Array<{ name: string, address: string, netmask: string }> {
  return Object.entries(networkInterfaces()).flatMap(([name, list]) => (list ?? [])
    .filter(info => info.family === 'IPv4' && !info.internal && !info.address.startsWith('169.254.'))
    .map(info => ({ name, address: info.address, netmask: info.netmask })))
}
