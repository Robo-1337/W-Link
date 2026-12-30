import type { FirewallFacts } from '../src/firewall'

import process from 'node:process'

import { describe, expect, it } from 'vitest'

import { blockedNetworks, readFirewall } from '../src/firewall'

const own = (allow: boolean, profiles: number) => ({ allow, profiles, protocol: 6, ports: '*', program: true })
const facts = (change: Partial<FirewallFacts> = {}): FirewallFacts => ({ networks: [{ name: 'Wi-Fi', profile: 2, addresses: ['192.168.1.5'] }], on: 7, refuseAll: 0, rules: [], ...change })
const blocked = (f: FirewallFacts) => blockedNetworks(f, 47900, ['192.168.1.5', '192.168.1.6'])

describe('whether other PCs can get through Windows\' firewall', () => {
  const wifiPublic = [{ name: 'Wi-Fi', profile: 4, addresses: ['192.168.1.5'] }]

  it('needs a rule for the kind of network this PC is on', () => {
    expect(blocked(facts())).toEqual([{ name: 'Wi-Fi', public: false }])
    expect(blocked(facts({ rules: [own(true, 2)] }))).toEqual([])
    // The usual new PC: private networks were allowed, and Windows calls this one public.
    expect(blocked(facts({ rules: [own(true, 2)], networks: wifiPublic }))).toEqual([{ name: 'Wi-Fi', public: true }])
    expect(blocked(facts({ rules: [own(true, 7)], networks: wifiPublic }))).toEqual([])
  })

  it('a rule that blocks wins, and a firewall that is off blocks nothing', () => {
    expect(blocked(facts({ rules: [own(true, 7), own(false, 2)] }))).toHaveLength(1)
    expect(blocked(facts({ on: 5 }))).toEqual([])
    expect(blocked(facts({ rules: [own(true, 7)], refuseAll: 2 }))).toHaveLength(1)
  })

  it('knows rules for ports, and ignores other networks, protocols and Windows\' own open rules', () => {
    const any = (ports: string, protocol = 6) => facts({ rules: [{ allow: true, profiles: 7, protocol, ports, program: false }] })
    expect(blocked(any('80,47900'))).toEqual([])
    expect(blocked(any('47000-48000'))).toEqual([])
    expect(blocked(any('8080'))).toHaveLength(1)
    expect(blocked(any('*'))).toHaveLength(1)
    expect(blocked(any('47900', 17))).toHaveLength(1)
    // One network that lets others in is enough; one without an address of ours does not count.
    expect(blocked(facts({ rules: [own(true, 2)], networks: [...wifiPublic, { name: 'Cable', profile: 2, addresses: ['192.168.1.6'] }] }))).toEqual([])
    expect(blocked(facts({ networks: [{ name: 'Virtual', profile: 4, addresses: ['172.20.0.1'] }] }))).toEqual([])
  })

  it.runIf(process.platform === 'win32')('reads what Windows says, also for a path with a quote', async () => {
    const found = await readFirewall('C:\\No\'where\\none.exe')
    expect(found).toBeDefined()
    expect(found!.on & ~7).toBe(0)
    expect(Array.isArray(found!.rules) && Array.isArray(found!.networks)).toBe(true)
    expect(found!.rules.every(rule => !rule.program)).toBe(true)
  }, 40_000)
})
