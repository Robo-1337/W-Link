import { execFile } from 'node:child_process'
import { join } from 'node:path'
import process from 'node:process'

import { runElevated } from './elevated'
import { powershellExe } from './safe-exec'

/**
 * Whether Windows' firewall lets other PCs reach this program, and opening it.
 *
 * Windows asks about a program that listens, and the usual answer allows private networks only. But Windows calls many
 * new networks "Public", and someone who dismissed the question left a rule that blocks. Either way, other PCs get no
 * answer and nothing here says why. Reading the rules needs no administrator rights; changing them does.
 */
export interface FirewallFacts {
  /** Connected networks: Windows' profile bit (1 domain, 2 private, 4 public) and this PC's addresses there. */
  networks: Array<{ name: string, profile: number, addresses: string[] }>
  /** The profiles whose firewall is on, as bits, and those that refuse everything whatever the rules say. */
  on: number
  refuseAll: number
  /** Enabled rules for incoming connections: for this program, or for ports of any program. */
  rules: Array<{ allow: boolean, profiles: number, protocol: number, ports: string, program: boolean }>
}

/** The networks where other PCs cannot reach this program. Empty when at least one of this PC's networks lets them in. */
export function blockedNetworks(facts: FirewallFacts, port: number, addresses: string[]): Array<{ name: string, public: boolean }> {
  const networks = facts.networks.filter(n => n.addresses.some(a => addresses.includes(a)))
  const matches = (rule: FirewallFacts['rules'][number], profile: number) => {
    if (!(rule.profiles & profile) || ![6, 256].includes(rule.protocol))
      return false
    const ports = (rule.ports ?? '').trim()
    // Rules for any program and any port are those of Windows' own store apps and services: they say nothing here.
    if (!ports || ports === '*')
      return rule.program
    return ports.split(',').some((part) => {
      const [from, to = from] = part.trim().split('-').map(Number)
      return port >= from! && port <= to!
    })
  }
  const open = (profile: number) => {
    if (!(facts.on & profile))
      return true
    if (facts.refuseAll & profile)
      return false
    const rules = facts.rules.filter(rule => matches(rule, profile))
    return rules.some(rule => rule.allow) && !rules.some(rule => !rule.allow)
  }
  return networks.some(n => open(n.profile)) ? [] : networks.map(n => ({ name: n.name, public: n.profile === 4 }))
}

const readScript = (program: string) => String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$program = '${program.replace(/'/g, '\'\'')}'
$policy = New-Object -ComObject HNetCfg.FwPolicy2
$on = 0; $refuseAll = 0
foreach ($bit in 1, 2, 4) { if ($policy.FirewallEnabled($bit)) { $on = $on -bor $bit }; if ($policy.BlockAllInboundTraffic($bit)) { $refuseAll = $refuseAll -bor $bit } }
$rules = @(foreach ($r in $policy.Rules) {
  if ($r.Direction -ne 1 -or -not $r.Enabled) { continue }
  $own = $r.ApplicationName -and [Environment]::ExpandEnvironmentVariables($r.ApplicationName) -eq $program
  if ($own -or (-not $r.ApplicationName -and -not $r.ServiceName -and $r.Protocol -eq 6 -and $r.LocalPorts -match '\d')) { @{ allow = $r.Action -eq 1; profiles = [int]($r.Profiles -band 7); protocol = [int]$r.Protocol; ports = [string]$r.LocalPorts; program = [bool]$own } }
})
$networks = @(foreach ($n in Get-NetConnectionProfile) {
  $bit = switch ([int]$n.NetworkCategory) { 0 { 4 } 1 { 2 } default { 1 } }
  @{ name = [string]$n.InterfaceAlias; profile = $bit; addresses = @(Get-NetIPAddress -InterfaceIndex $n.InterfaceIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue | ForEach-Object { [string]$_.IPAddress }) }
})
@{ on = $on; refuseAll = $refuseAll; rules = $rules; networks = $networks } | ConvertTo-Json -Compress -Depth 4
`

/** What Windows says. Undefined when it does not (not Windows, or a policy forbids asking). */
export function readFirewall(program: string): Promise<FirewallFacts | undefined> {
  if (process.platform !== 'win32')
    return Promise.resolve(undefined)
  return new Promise((resolve) => {
    execFile(powershellExe(), ['-NoProfile', '-NonInteractive', '-Command', readScript(program)], { windowsHide: true, timeout: 30_000, maxBuffer: 8 * 2 ** 20 }, (_error, stdout) => {
      try {
        resolve(JSON.parse(stdout.slice(stdout.indexOf('{'))) as FirewallFacts)
      }
      catch {
        resolve(undefined)
      }
    })
  })
}

/** Lets the local network in, on any network, and removes what a dismissed question left. Runs as administrator. */
const openScript = String.raw`
param([Parameter(Mandatory)][string]$Program, [string]$Networks = '')
$ErrorActionPreference = 'Stop'
$remote = @('LocalSubnet') + @(($Networks -split '[\s,;]+') | Where-Object { $_ })
Get-NetFirewallApplicationFilter -Program $Program -ErrorAction SilentlyContinue | Get-NetFirewallRule -ErrorAction SilentlyContinue | Where-Object { $_.Action -eq 'Block' -and $_.Direction -eq 'Inbound' } | Remove-NetFirewallRule -ErrorAction SilentlyContinue
Remove-NetFirewallRule -DisplayName 'W-Link Node (local network)' -ErrorAction SilentlyContinue
New-NetFirewallRule -DisplayName 'W-Link Node (local network)' -Direction Inbound -Action Allow -Program $Program -RemoteAddress $remote -Profile Any | Out-Null
`

/** Opens Windows' firewall for `program` to devices on the same network and `networks` (VPN ranges). One Windows prompt. */
export async function openFirewall(dataDir: string, program: string, networks: string[] = []): Promise<void> {
  const { code, output, declined } = await runElevated(join(dataDir, 'setup', 'firewall.ps1'), openScript, { Program: program, ...(networks.length ? { Networks: networks.join(',') } : {}) })
  if (declined)
    throw new Error('The Windows prompt was declined, so nothing changed.')
  if (code !== 0)
    throw new Error(`Windows did not change its firewall.${output.trim() ? ` ${output.trim().slice(0, 300)}` : ''}`)
}
