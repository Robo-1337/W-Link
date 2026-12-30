import type { SystemHelperClient } from './node-system-helper'

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

import { runElevated, runScriptFile } from './elevated'
import { powershellExe, system32 } from './safe-exec'

/**
 * The WLinkDev account: a dedicated local administrator that runs W-Link jobs, so builds and installers can change
 * the system without touching the owner's own account or profile.
 *
 * Setup runs elevated (Windows shows a UAC prompt to the node owner) and:
 *   1. creates the local user WLinkDev with a random 32-character password, adds it to Administrators, and hides it
 *      from the sign-in screen;
 *   2. gives the password to the agent's scheduled task (step 5) and to nobody else;
 *   3. gives WLinkDev full control of the workspace folder;
 *   4. installs the agent and the job launcher into %ProgramData%\W-Link\agent, writable only by administrators and
 *      SYSTEM (an exe that runs as an administrator must not be replaceable by a normal process);
 *   5. registers the scheduled task "W-Link Agent": at startup, as WLinkDev, elevated, restarted if it stops; and
 *      starts it now.
 * Remove undoes each step, including the account's profile folder.
 * Both take -DryRun, which only lists what they would do; that is how the scripts are tested without an account.
 */

export const wlinkdevUser = 'WLinkDev'
export const agentTask = 'W-Link Agent'

/** The setup and removal script file names, as the system helper locks and runs them (node-system-helper.ts). */
export const setupScriptName = 'wlinkdev-setup.ps1'
export const removeScriptName = 'wlinkdev-remove.ps1'

const setupScript = String.raw`
param(
  [Parameter(Mandatory)][string]$OwnerSid,
  [Parameter(Mandatory)][string]$Workspace,
  [Parameter(Mandatory)][string]$AgentSource,
  [Parameter(Mandatory)][string]$LauncherSource,
  [string]$ResultFile = '',
  [string]$Pipe = 'wlink-agent',
  [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
$steps = New-Object System.Collections.Generic.List[string]
function Step([string]$what, [scriptblock]$do) {
  $steps.Add($what)
  if ($DryRun) { Write-Output "WOULD: $what" } else { Write-Output "DO: $what"; & $do }
}
$user = 'WLinkDev'
$installDir = Join-Path $env:ProgramData 'W-Link\agent'
$agent = Join-Path $installDir 'wlink-agent.exe'
$launcher = Join-Path $installDir 'wlink-job.exe'
$admins = (New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-544')).Translate([System.Security.Principal.NTAccount]).Value.Split('\')[-1]
try {
  if (-not $DryRun) {
    $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Setup must run as administrator.' }
  }
  foreach ($file in @($AgentSource, $LauncherSource)) { if (-not (Test-Path $file)) { throw "Missing file: $file" } }

  $bytes = New-Object byte[] 32
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!#%+=?@'
  $password = -join ($bytes | ForEach-Object { $alphabet[$_ % $alphabet.Length] })
  $secure = ConvertTo-SecureString $password -AsPlainText -Force

  $exists = $null -ne (Get-LocalUser -Name $user -ErrorAction SilentlyContinue)
  if ($exists) {
    Step "Set a new password for the existing local user $user" { Set-LocalUser -Name $user -Password $secure -PasswordNeverExpires $true }
  } else {
    Step "Create the local user $user (password never expires)" { New-LocalUser -Name $user -Password $secure -PasswordNeverExpires -AccountNeverExpires -Description 'W-Link automation account (runs W-Link jobs)' | Out-Null }
  }
  Step "Add $user to the local group $admins" { Add-LocalGroupMember -Group $admins -Member $user -ErrorAction SilentlyContinue }
  Step "Hide $user from the sign-in screen" {
    $key = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList'
    New-Item -Path $key -Force | Out-Null
    New-ItemProperty -Path $key -Name $user -Value 0 -PropertyType DWord -Force | Out-Null
  }
  # Only the agent's scheduled task knows the password: Windows keeps it with the task. Older versions kept a copy.
  Step "Remove the copy of the password that older versions left in Credential Manager" { $ErrorActionPreference = 'SilentlyContinue'; cmdkey /delete:"W-Link:$user" 2>&1 | Out-Null }
  Step "Give $user full control of $Workspace" {
    New-Item -ItemType Directory -Force -Path $Workspace | Out-Null
    icacls $Workspace /grant "$($user):(OI)(CI)F" /T /C /Q | Out-Null
  }
  Step "Install the agent into $installDir (writable only by administrators and SYSTEM)" {
    New-Item -ItemType Directory -Force -Path $installDir | Out-Null
    Get-Process -Name 'wlink-agent', 'wlink-job' -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$installDir\*" } | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 500
    if ((Get-Item -LiteralPath $installDir).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "$installDir is a link." }
    # Locked first, then filled: nobody can put something else in between.
    icacls $installDir /inheritance:r /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX' /Q | Out-Null
    Get-ChildItem -LiteralPath $installDir -Force | Remove-Item -Recurse -Force
    Copy-Item -LiteralPath $AgentSource -Destination $agent -Force
    Copy-Item -LiteralPath $LauncherSource -Destination $launcher -Force
  }
  Step "Register the scheduled task 'W-Link Agent' (at startup, as $user, elevated) and start it" {
    $arguments = '--pipe {0} --launcher "{1}" --allow {2}' -f $Pipe, $launcher, $OwnerSid
    $action = New-ScheduledTaskAction -Execute $agent -Argument $arguments
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName 'W-Link Agent' -Action $action -Trigger $trigger -Settings $settings -User $user -Password $password -RunLevel Highest -Force | Out-Null
    Start-ScheduledTask -TaskName 'W-Link Agent'
  }
  $sid = if ($DryRun -and -not $exists) { '' } else { (Get-LocalUser -Name $user).SID.Value }
  $result = @{ ok = $true; dryRun = [bool]$DryRun; user = $user; sid = $sid; agent = $agent; launcher = $launcher; pipe = $Pipe; task = 'W-Link Agent'; workspace = $Workspace; steps = $steps; at = (Get-Date).ToString('o') }
} catch {
  $result = @{ ok = $false; dryRun = [bool]$DryRun; error = $_.Exception.Message; steps = $steps; at = (Get-Date).ToString('o') }
}
if ($ResultFile) { $result | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $ResultFile -Encoding UTF8 }
Write-Output ('RESULT:' + ($result | ConvertTo-Json -Depth 4 -Compress))
if (-not $result.ok) { exit 1 }
`

const removeScript = String.raw`
param(
  [Parameter(Mandatory)][string]$Workspace,
  [string]$ResultFile = '',
  [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
$steps = New-Object System.Collections.Generic.List[string]
function Step([string]$what, [scriptblock]$do) {
  $steps.Add($what)
  if ($DryRun) { Write-Output "WOULD: $what" } else { Write-Output "DO: $what"; try { & $do } catch { Write-Output "  (skipped: $($_.Exception.Message))" } }
}
$user = 'WLinkDev'
$installDir = Join-Path $env:ProgramData 'W-Link\agent'
try {
  $local = Get-LocalUser -Name $user -ErrorAction SilentlyContinue
  $sid = if ($local) { $local.SID.Value } else { '' }
  Step "Stop and unregister the scheduled task 'W-Link Agent'" {
    Stop-ScheduledTask -TaskName 'W-Link Agent' -ErrorAction SilentlyContinue
    Get-Process -Name 'wlink-agent' -ErrorAction SilentlyContinue | Stop-Process -Force
    if ($sid) {
      Get-CimInstance Win32_Process | Where-Object { (Invoke-CimMethod -InputObject $_ -MethodName GetOwnerSid -ErrorAction SilentlyContinue).Sid -eq $sid } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
      # Windows may let go of the account's profile now. Often it keeps it until a restart (see below), so not for long.
      for ($i = 0; $i -lt 10 -and (Test-Path "Registry::HKEY_USERS\$sid"); $i++) { Start-Sleep -Milliseconds 300 }
    }
    Unregister-ScheduledTask -TaskName 'W-Link Agent' -Confirm:$false -ErrorAction SilentlyContinue
  }
  Step "Remove $installDir" { Remove-Item -Recurse -Force $installDir -ErrorAction SilentlyContinue }
  Step "Remove $user's rights on $Workspace" { icacls $Workspace /remove $user /T /C /Q | Out-Null }
  Step "Remove the Credential Manager entry older versions made" { $ErrorActionPreference = 'SilentlyContinue'; cmdkey /delete:"W-Link:$user" 2>&1 | Out-Null }
  Step "Remove $user from the sign-in screen list" { Remove-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList' -Name $user -ErrorAction SilentlyContinue }
  if ($local) {
    Step "Delete $user's profile folder" {
      $profileOf = Get-CimInstance Win32_UserProfile | Where-Object { $_.SID -eq $sid }
      # What ran in the account can stay loaded until a restart, whoever started it: then the owner is told what is left.
      if ($profileOf) { try { $profileOf | Remove-CimInstance -ErrorAction Stop } catch { $script:left = $profileOf.LocalPath; throw "Windows uses $script:left until the PC restarts." } }
    }
    Step "Delete the local user $user" { Remove-LocalUser -Name $user }
  }
  $result = @{ ok = $true; dryRun = [bool]$DryRun; removed = $true; left = $script:left; steps = $steps; at = (Get-Date).ToString('o') }
} catch {
  $result = @{ ok = $false; dryRun = [bool]$DryRun; error = $_.Exception.Message; steps = $steps; at = (Get-Date).ToString('o') }
}
if ($ResultFile) { $result | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $ResultFile -Encoding UTF8 }
Write-Output ('RESULT:' + ($result | ConvertTo-Json -Depth 4 -Compress))
if (-not $result.ok) { exit 1 }
`

/** The fixed scripts the system helper is allowed to run, by file name (node-system-helper.ts install). */
export function wlinkdevHelperScripts(): Record<string, string> {
  return { [setupScriptName]: setupScript, [removeScriptName]: removeScript }
}

export interface WLinkDevResult {
  ok: boolean
  dryRun: boolean
  user?: string
  sid?: string
  agent?: string
  launcher?: string
  pipe?: string
  workspace?: string
  removed?: boolean
  /** The account's own folder, when Windows keeps it until the PC restarts. */
  left?: string
  error?: string
  steps: string[]
  at: string
}

export interface WLinkDevOptions {
  /** Where the scripts and their result files go: the node's settings folder. */
  dataDir: string
  ownerSid: string
  workspace: string
  agentExe: string
  launcherExe: string
  pipe?: string
}

/** The result a script printed as its `RESULT:` line, or wrote to its result file. */
function parseResult(text: string): WLinkDevResult | undefined {
  try {
    const result = JSON.parse(text.replace(/^\uFEFF/, '')) as WLinkDevResult
    result.steps = Array.isArray(result.steps) ? result.steps : result.steps ? [String(result.steps)] : []
    return result
  }
  catch {
    return undefined
  }
}

function resultOf(output: string): WLinkDevResult | undefined {
  const line = output.split(/\r?\n/).findLast(text => text.startsWith('RESULT:'))
  return line ? parseResult(line.slice('RESULT:'.length)) : undefined
}

const unfinished = (dryRun: boolean, error: string): WLinkDevResult => ({ ok: false, dryRun, error, steps: [], at: new Date().toISOString() })

/** Runs a script: elevated through a UAC prompt, or (dry run) as the current user without any prompt. */
async function runScript(file: string, script: string, args: Record<string, string | boolean>, resultFile: string, dryRun: boolean, uses: string[] = []): Promise<WLinkDevResult> {
  if (dryRun) {
    const { output } = await runScriptFile(file, script, { ...args, DryRun: true })
    return resultOf(output) ?? unfinished(true, `The script did not finish: ${output.trim().slice(0, 500)}`)
  }
  await rm(resultFile, { force: true })
  const { output, declined } = await runElevated(file, script, { ...args, ResultFile: resultFile }, uses)
  const result = existsSync(resultFile) ? parseResult(await readFile(resultFile, 'utf8')) : undefined
  return result ?? unfinished(false, declined ? 'The Windows administrator prompt was declined, so nothing was changed.' : `The script did not finish: ${output.trim().slice(0, 500)}`)
}

/**
 * Sets up WLinkDev through the SYSTEM helper (no Windows prompt). The helper runs its locked copy of the setup script, with
 * its own copies of the agent's programs; from here it takes the workspace folder only.
 */
export async function setUpWLinkDevViaHelper(helper: SystemHelperClient, options: { dataDir: string, workspace: string }): Promise<WLinkDevResult> {
  await rm(join(options.dataDir, 'wlinkdev.json'), { force: true })
  const { code, output } = await helper.run(setupScriptName, options.workspace)
  const result = resultOf(output) ?? unfinished(false, `The script did not finish (exit ${code}): ${output.trim().slice(0, 500)}`)
  if (result.ok)
    await writeFile(join(options.dataDir, 'wlinkdev.json'), JSON.stringify(result, null, 2), 'utf8')
  return result
}

/** Removes WLinkDev through the SYSTEM helper (no Windows prompt). */
export async function removeWLinkDevViaHelper(helper: SystemHelperClient, options: { dataDir: string, workspace: string }): Promise<WLinkDevResult> {
  const { code, output } = await helper.run(removeScriptName, options.workspace)
  const result = resultOf(output) ?? unfinished(false, `The script did not finish (exit ${code}): ${output.trim().slice(0, 500)}`)
  if (result.ok)
    await rm(join(options.dataDir, 'wlinkdev.json'), { force: true })
  return result
}

/** Sets up WLinkDev. `dryRun` lists the steps without a UAC prompt and without changing anything. */
export function setUpWLinkDev(options: WLinkDevOptions, dryRun = false): Promise<WLinkDevResult> {
  return runScript(join(options.dataDir, 'setup', setupScriptName), setupScript, {
    OwnerSid: options.ownerSid,
    Workspace: options.workspace,
    AgentSource: options.agentExe,
    LauncherSource: options.launcherExe,
    Pipe: options.pipe ?? 'wlink-agent',
  }, join(options.dataDir, 'wlinkdev.json'), dryRun, [options.agentExe, options.launcherExe])
}

/** Removes WLinkDev and everything setup made. `dryRun` lists the steps only. */
export async function removeWLinkDev(options: { dataDir: string, workspace: string }, dryRun = false): Promise<WLinkDevResult> {
  const result = await runScript(join(options.dataDir, 'setup', removeScriptName), removeScript, { Workspace: options.workspace }, join(options.dataDir, 'wlinkdev-removed.json'), dryRun)
  if (result.ok && !dryRun)
    await rm(join(options.dataDir, 'wlinkdev.json'), { force: true })
  return result
}

/** What setup left: the account and agent details, or undefined when WLinkDev is not set up. */
export async function readWLinkDev(dataDir: string): Promise<WLinkDevResult | undefined> {
  const file = join(dataDir, 'wlinkdev.json')
  if (!existsSync(file))
    return undefined
  try {
    const result = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, '')) as WLinkDevResult
    return result.ok && !result.dryRun ? result : undefined
  }
  catch {
    return undefined
  }
}

/** The Windows SID of the user running this process. */
export function currentUserSid(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(system32('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { windowsHide: true }, (error, stdout) => {
      const sid = stdout.trim().split(',').pop()?.replace(/"/g, '')
      if (error || !sid?.startsWith('S-1-'))
        return reject(new Error('Could not read this user\'s Windows SID.'))
      resolve(sid)
    })
  })
}

// ---------------- The WLinkDev session ----------------

/**
 * The node can hand the PC to WLinkDev: Windows signs the owner out, signs in to WLinkDev by itself once, and
 * W-Link Node starts in WLinkDev's own desktop, so the client's jobs and desktop access work in that account. Windows
 * (outside Server) runs one desktop session at a time, so this is the way to give WLinkDev a real desktop.
 *
 * The switch needs no Windows prompt: the W-Link agent, which setup made and which runs as WLinkDev elevated, does
 * the administrator steps (switchScript). The node then signs its owner out. When WLinkDev signs in, a scheduled task
 * starts the node from the shared folder. While the PC is in WLinkDev's hands, Windows signs in to WLinkDev at every
 * start, so the node comes back after a restart; "return to owner" (returnToOwnerScript) turns that off. To get the PC back, the owner signs in at it; WLinkDev stays signed in behind them, so the node
 * keeps answering the client, though its desktop cannot be seen until the owner leaves.
 *
 * Both nodes use one folder, `%ProgramData%\W-Link\node` (sharedNodeDir), readable by the owner, WLinkDev,
 * administrators, and SYSTEM only: the same identity and pairings, so the client sees one node either way.
 */
export const sessionTask = 'W-Link Node (WLinkDev)'

export function sharedNodeDir(): string {
  return join(process.env.ProgramData ?? 'C:\\ProgramData', 'W-Link', 'node')
}

/** C#: stores or deletes an LSA secret (the automatic sign-in password lives in the LSA secret DefaultPassword). */
const lsaSource = String.raw`
using System; using System.Runtime.InteropServices;
public static class WLinkLsa {
  [StructLayout(LayoutKind.Sequential)] struct LsaString { public ushort Length; public ushort MaximumLength; public IntPtr Buffer; }
  [StructLayout(LayoutKind.Sequential)] struct LsaAttributes { public int Length; public IntPtr RootDirectory; public IntPtr ObjectName; public uint Attributes; public IntPtr SecurityDescriptor; public IntPtr SecurityQualityOfService; }
  [DllImport("advapi32.dll")] static extern uint LsaOpenPolicy(IntPtr system, ref LsaAttributes attributes, uint access, out IntPtr policy);
  [DllImport("advapi32.dll")] static extern uint LsaStorePrivateData(IntPtr policy, ref LsaString key, IntPtr data);
  [DllImport("advapi32.dll", EntryPoint = "LsaStorePrivateData")] static extern uint LsaStoreString(IntPtr policy, ref LsaString key, ref LsaString data);
  [DllImport("advapi32.dll")] static extern uint LsaClose(IntPtr policy);
  [DllImport("advapi32.dll")] static extern uint LsaNtStatusToWinError(uint status);
  static LsaString Make(string text) { var s = new LsaString(); s.Buffer = Marshal.StringToHGlobalUni(text); s.Length = (ushort)(text.Length * 2); s.MaximumLength = (ushort)(text.Length * 2 + 2); return s; }
  public static void Store(string name, string value) {
    var attributes = new LsaAttributes(); attributes.Length = Marshal.SizeOf(attributes);
    IntPtr policy; uint status = LsaOpenPolicy(IntPtr.Zero, ref attributes, 0x000F0FFF, out policy);
    if (status != 0) throw new Exception("LsaOpenPolicy failed: " + LsaNtStatusToWinError(status));
    var key = Make(name);
    try {
      if (value == null) { Remove(policy, key); return; }
      var data = Make(value);
      try { status = LsaStoreString(policy, ref key, ref data); } finally { Marshal.FreeHGlobal(data.Buffer); }
      if (status != 0) throw new Exception("LsaStorePrivateData failed: " + LsaNtStatusToWinError(status));
    } finally { Marshal.FreeHGlobal(key.Buffer); LsaClose(policy); }
  }
  // Its own method: PowerShell turns $null into "" for a string parameter, so Store(name, $null) would store an empty
  // secret instead of deleting it.
  public static void Delete(string name) {
    var attributes = new LsaAttributes(); attributes.Length = Marshal.SizeOf(attributes);
    IntPtr policy; uint status = LsaOpenPolicy(IntPtr.Zero, ref attributes, 0x000F0FFF, out policy);
    if (status != 0) throw new Exception("LsaOpenPolicy failed: " + LsaNtStatusToWinError(status));
    var key = Make(name);
    try { Remove(policy, key); } finally { Marshal.FreeHGlobal(key.Buffer); LsaClose(policy); }
  }
  static void Remove(IntPtr policy, LsaString key) {
    uint status = LsaStorePrivateData(policy, ref key, IntPtr.Zero);
    // 0xC0000034: there was none.
    if (status != 0 && status != 0xC0000034) throw new Exception("Deleting the secret failed: " + LsaNtStatusToWinError(status));
  }
}
`

/**
 * Run by the agent (as WLinkDev, elevated). Its inputs come in environment variables: WLINK_OWNER_SID,
 * WLINK_SOURCE_DIR (the owner's node folder), WLINK_NODE_EXE (the running W-Link Node exe), WLINK_SHARED_DIR,
 * WLINK_NODE_PORT (for the firewall: the node in WLinkDev's account runs from another path, and nobody is there to
 * answer Windows' firewall question). No password comes in: the script gives WLinkDev a new one that exists only
 * inside it, hands it to the agent's scheduled task and to the one-time automatic sign-in (an LSA secret), and
 * nowhere else. (An account the SYSTEM helper made has its password in SYSTEM's own vault, out of the node's reach.)
 */
const switchScript = String.raw`
$ErrorActionPreference = 'Stop'
$user = 'WLinkDev'
$shared = $env:WLINK_SHARED_DIR
$source = $env:WLINK_SOURCE_DIR
$owner = $env:WLINK_OWNER_SID
$exe = $env:WLINK_NODE_EXE
Write-Output "Share the node folder $shared with the owner and $user"
New-Item -ItemType Directory -Force -Path $shared | Out-Null
icacls $shared /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' "*$($owner):(OI)(CI)F" "$($user):(OI)(CI)F" /Q | Out-Null
if ($source -and ($source -ne $shared) -and -not (Test-Path (Join-Path $shared 'node-identity.json'))) {
  Write-Output "Copy the node's identity, pairings, and settings from $source"
  robocopy $source $shared /E /R:1 /W:1 /NFL /NDL /NJH /NJS /NP /XD updates | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "Copying $source failed (robocopy $LASTEXITCODE)." }
}
$target = Join-Path $shared 'W-Link-Node.exe'
# Started again from inside the session (re-arming a return), the running exe is that copy already.
if (-not (Test-Path -LiteralPath $target) -or (Get-Item -LiteralPath $exe).FullName -ne (Get-Item -LiteralPath $target).FullName) {
  Write-Output "Copy W-Link Node to $shared"
  Copy-Item $exe $target -Force
}
Write-Output "Register the scheduled task '${'W-Link Node (WLinkDev)'}': starts W-Link Node when $user signs in"
$action = New-ScheduledTaskAction -Execute (Join-Path $shared 'W-Link-Node.exe') -Argument ('--shared-dir "{0}" --wlinkdev-session' -f $shared)
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName 'W-Link Node (WLinkDev)' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Write-Output "Let the local network reach W-Link Node in any account (TCP $($env:WLINK_NODE_PORT), discovery on UDP 5353 and 47901)"
$rules = @(
  @{ Name = 'W-Link Node (TCP)'; Protocol = 'TCP'; Port = $env:WLINK_NODE_PORT },
  @{ Name = 'W-Link Node discovery (mDNS)'; Protocol = 'UDP'; Port = '5353' },
  @{ Name = 'W-Link Node discovery (broadcast)'; Protocol = 'UDP'; Port = '47901' }
)
# The local network, and the VPN networks the node accepts (WireGuard clients from outside the home), if any.
$remote = @('LocalSubnet') + @(($env:WLINK_VPN_NETWORKS -split '[\s,;]+') | Where-Object { $_ })
foreach ($rule in $rules) {
  Remove-NetFirewallRule -DisplayName $rule.Name -ErrorAction SilentlyContinue
  New-NetFirewallRule -DisplayName $rule.Name -Direction Inbound -Action Allow -Protocol $rule.Protocol -LocalPort $rule.Port -RemoteAddress $remote -Profile Any | Out-Null
}
Write-Output "Give $user a new password, known only to the agent's task and the one-time sign-in"
$bytes = New-Object byte[] 32
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
$alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!#%+=?@'
$secret = -join ($bytes | ForEach-Object { $alphabet[$_ % $alphabet.Length] })
Set-LocalUser -Name $user -Password (ConvertTo-SecureString $secret -AsPlainText -Force)
# The agent's task signs in as WLinkDev with a stored password: give it the new one, or it could not start again.
Set-ScheduledTask -TaskName 'W-Link Agent' -User $user -Password $secret | Out-Null
Write-Output "Sign in to $user automatically: right after this sign-out, and at every start while the PC is in WLinkDev's hands"
Add-Type -TypeDefinition @'
${lsaSource}
'@
[WLinkLsa]::Store('DefaultPassword', $secret)
$winlogon = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
Remove-ItemProperty -Path $winlogon -Name 'DefaultPassword' -ErrorAction SilentlyContinue
# No AutoLogonCount: it counts restarts, so a Windows Update restart before the sign-in used it up and turned the
# automatic sign-in off. Returning the PC to its owner turns it off instead.
Remove-ItemProperty -Path $winlogon -Name 'AutoLogonCount' -ErrorAction SilentlyContinue
Set-ItemProperty -Path $winlogon -Name 'DefaultUserName' -Value $user
Set-ItemProperty -Path $winlogon -Name 'DefaultDomainName' -Value $env:COMPUTERNAME
Set-ItemProperty -Path $winlogon -Name 'AutoAdminLogon' -Value '1'
# Windows signs in automatically only at the first sign-in after a start; after a sign-out, only with ForceAutoLogon.
# The node in WLinkDev's account turns it off again as it starts (settleAutoLogonScript).
Set-ItemProperty -Path $winlogon -Name 'ForceAutoLogon' -Value '1'
Write-Output 'READY'
`

/**
 * Run by the node in the WLinkDev session (elevated) when it starts. The sign-in after the switch happened: stop
 * forcing it, so signing WLinkDev out on purpose sticks. The automatic sign-in at each start stays on while the PC is
 * in WLinkDev's hands, so a restart (Windows Update's too) brings WLinkDev and the node back by themselves.
 */
const settleAutoLogonScript = String.raw`
$ErrorActionPreference = 'Stop'
$winlogon = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
Set-ItemProperty -Path $winlogon -Name 'ForceAutoLogon' -Value '0'
Remove-ItemProperty -Path $winlogon -Name 'AutoLogonCount' -ErrorAction SilentlyContinue
Write-Output 'SETTLED'
`

/**
 * Returns the PC to its owner (run elevated, by the node in the WLinkDev session): no more automatic sign-in, the
 * password gone from the LSA store, and no node started at WLinkDev's sign-in. The caller then signs WLinkDev out.
 */
const returnToOwnerScript = String.raw`
param([string]$OwnerSid = '')
$ErrorActionPreference = 'Stop'
$winlogon = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
Set-ItemProperty -Path $winlogon -Name 'AutoAdminLogon' -Value '0'
# The owner is the default user again (the switch made it WLinkDev), so the sign-in screen offers the owner.
if ($OwnerSid) {
  try {
    $account = (New-Object Security.Principal.SecurityIdentifier $OwnerSid).Translate([Security.Principal.NTAccount]).Value
    $domain, $name = $account -split '\\', 2
    Set-ItemProperty -Path $winlogon -Name 'DefaultUserName' -Value $name
    Set-ItemProperty -Path $winlogon -Name 'DefaultDomainName' -Value $domain
  } catch { Write-Output "Could not name the owner's account: $($_.Exception.Message)" }
}
Remove-ItemProperty -Path $winlogon -Name 'ForceAutoLogon' -ErrorAction SilentlyContinue
Remove-ItemProperty -Path $winlogon -Name 'AutoLogonCount' -ErrorAction SilentlyContinue
Remove-ItemProperty -Path $winlogon -Name 'DefaultPassword' -ErrorAction SilentlyContinue
Add-Type -TypeDefinition @'
${lsaSource}
'@
[WLinkLsa]::Delete('DefaultPassword')
Unregister-ScheduledTask -TaskName 'W-Link Node (WLinkDev)' -Confirm:$false -ErrorAction SilentlyContinue
Write-Output 'RETURNED'
`

/**
 * Lets the local network reach this exe (run elevated, by the node in the WLinkDev session, before it listens).
 * There, the node runs from WLinkDev's own temporary folder, and nobody is at the PC to answer Windows' "allow this
 * app?" question, which blocks the app while it waits. Block rules a dismissed question left are removed first, since
 * a block rule wins over an allow rule.
 */
const allowProgramScript = String.raw`
param([Parameter(Mandatory)][string]$Program, [string]$Networks = '')
$ErrorActionPreference = 'Stop'
$remote = @('LocalSubnet') + @(($Networks -split '[\s,;]+') | Where-Object { $_ })
Get-NetFirewallApplicationFilter -Program $Program -ErrorAction SilentlyContinue | Get-NetFirewallRule -ErrorAction SilentlyContinue | Where-Object { $_.Action -eq 'Block' -and $_.Direction -eq 'Inbound' } | Remove-NetFirewallRule -ErrorAction SilentlyContinue
Remove-NetFirewallRule -DisplayName 'W-Link Node (WLinkDev app)' -ErrorAction SilentlyContinue
New-NetFirewallRule -DisplayName 'W-Link Node (WLinkDev app)' -Direction Inbound -Action Allow -Program $Program -RemoteAddress $remote -Profile Any | Out-Null
Write-Output 'ALLOWED'
`

/** Runs a script from a temporary file (Windows PowerShell 5.1 mishandles multi-line here-strings read from stdin). */
async function runPowerShell(script: string, args: string[] = [], timeoutMs = 60_000): Promise<{ code: number, output: string }> {
  const file = join(tmpdir(), `wlink-${randomUUID()}.ps1`)
  await writeFile(file, `\uFEFF${script}`, 'utf8')
  try {
    return await new Promise((resolve) => {
      execFile(powershellExe(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...args], { windowsHide: true, timeout: timeoutMs }, (error, stdout, stderr) => {
        resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, output: `${stdout}${stderr}` })
      })
    })
  }
  finally {
    await rm(file, { force: true })
  }
}

/** In the WLinkDev session, as the node starts: stop forcing the sign-in (see settleAutoLogonScript). Elevated. */
export async function settleAutoLogon(): Promise<void> {
  const { code, output } = await runPowerShell(settleAutoLogonScript)
  if (code !== 0 || !output.includes('SETTLED'))
    throw new Error(`Could not settle the automatic sign-in: ${output.trim().slice(0, 300)}`)
}

/** In the WLinkDev session: undo the switch (see returnToOwnerScript). Elevated. The caller signs WLinkDev out. */
export async function returnPcToOwner(ownerSid?: string): Promise<void> {
  const { code, output } = await runPowerShell(returnToOwnerScript, ownerSid ? ['-OwnerSid', ownerSid] : [])
  if (code !== 0 || !output.includes('RETURNED'))
    throw new Error(`Could not return the PC to its owner: ${output.trim().slice(0, 300)}`)
}

/** Lets the local network reach `program` through Windows' firewall (see allowProgramScript). Elevated. */
export async function allowProgramInFirewall(program: string, networks: string[] = []): Promise<void> {
  const { code, output } = await runPowerShell(allowProgramScript, ['-Program', program, '-Networks', networks.join(',')])
  if (code !== 0 || !output.includes('ALLOWED'))
    throw new Error(`Could not open the firewall for ${program}: ${output.trim().slice(0, 300)}`)
}

/**
 * Windows Remote Desktop for a person at a paired PC (the client launches mstsc).
 * No temporary account, since WLinkDev is there already. Run by the agent (as WLinkDev, elevated).
 * It gives WLinkDev a new password (the agent's task, and the automatic sign-in when it is on, get it too), turns
 * Remote Desktop on, and lets the local network reach it. The password is printed once for the node, which hands it
 * to the client over the paired link; closing gives WLinkDev another new one, so it is good for one session only.
 */
const rotatePasswordPs = String.raw`
function Set-WLinkDevPassword([string]$user) {
  $bytes = New-Object byte[] 32
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!#%+=?@'
  $secret = -join ($bytes | ForEach-Object { $alphabet[$_ % $alphabet.Length] })
  Set-LocalUser -Name $user -Password (ConvertTo-SecureString $secret -AsPlainText -Force)
  Set-ScheduledTask -TaskName 'W-Link Agent' -User $user -Password $secret | Out-Null
  # The PC signs in to WLinkDev at every start (the session): that sign-in needs the new password too.
  $winlogon = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
  if ($winlogon.AutoAdminLogon -eq '1' -and $winlogon.DefaultUserName -eq $user) {
    Add-Type -TypeDefinition @'
${lsaSource}
'@
    [WLinkLsa]::Store('DefaultPassword', $secret)
  }
  return $secret
}
`

const remoteDesktopOpenScript = String.raw`
$ErrorActionPreference = 'Stop'
$user = $env:WLINK_USER
$os = Get-CimInstance Win32_OperatingSystem
# Windows Home has no Remote Desktop server: only Pro, Enterprise, and Education accept connections.
if ($os.Caption -match 'Home') { throw "$($os.Caption) cannot accept Windows Remote Desktop connections (only Pro, Enterprise, and Education can). Use W-Link's own Remote desktop view instead." }
${rotatePasswordPs}
$ts = 'HKLM:\System\CurrentControlSet\Control\Terminal Server'
$previous = (Get-ItemProperty $ts -Name fDenyTSConnections -ErrorAction SilentlyContinue).fDenyTSConnections
if ($null -eq $previous) { $previous = 1 }
$secret = Set-WLinkDevPassword $user
Set-ItemProperty $ts -Name fDenyTSConnections -Value 0
Set-Service TermService -StartupType Manual -ErrorAction SilentlyContinue
Start-Service TermService -ErrorAction SilentlyContinue
# Only the local network, and only while the session lasts (its own rule, not Windows' "Remote Desktop" group).
Remove-NetFirewallRule -DisplayName 'W-Link Remote Desktop' -ErrorAction SilentlyContinue
New-NetFirewallRule -DisplayName 'W-Link Remote Desktop' -Direction Inbound -Action Allow -Protocol TCP -LocalPort 3389 -RemoteAddress LocalSubnet -Profile Any | Out-Null
Write-Output "PREVIOUS:$previous"
Write-Output "SECRET:$secret"
Write-Output 'RDP-OPEN'
`

const remoteDesktopCloseScript = String.raw`
$ErrorActionPreference = 'Stop'
$user = $env:WLINK_USER
${rotatePasswordPs}
Remove-NetFirewallRule -DisplayName 'W-Link Remote Desktop' -ErrorAction SilentlyContinue
$previous = if ($env:WLINK_RDP_PREVIOUS) { [int]$env:WLINK_RDP_PREVIOUS } else { 1 }
Set-ItemProperty 'HKLM:\System\CurrentControlSet\Control\Terminal Server' -Name fDenyTSConnections -Value $previous
# The password the client had is no good any more.
$null = Set-WLinkDevPassword $user
# A Remote Desktop session leaves WLinkDev's desktop disconnected, and a disconnected desktop shows nothing to
# screenshots: put it back on the PC's own screen, so the node's desktop tools keep working.
$line = (query session 2>$null) | Where-Object { $_ -match ('\b' + [regex]::Escape($user) + '\b') } | Select-Object -First 1
if ($line -and $line -notmatch '^\s*>?console\s') {
  $id = ([regex]::Match($line, '\s(\d+)\s')).Groups[1].Value
  if ($id) { tscon $id /dest:console 2>&1 | Out-Null }
}
Write-Output 'RDP-CLOSED'
`

async function runAgentScript(name: string, script: string, options: { dataDir: string, runAsAgent: SessionSwitchOptions['runAsAgent'] }, env: Record<string, string>): Promise<string> {
  const dir = join(options.dataDir, 'setup')
  await mkdir(dir, { recursive: true })
  const file = join(dir, name)
  await writeFile(file, `\uFEFF${script}`, 'utf8')
  const { code, output } = await options.runAsAgent(`${powershellExe()} -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${file}"`, process.env.SystemRoot ?? 'C:\\Windows', env)
  if (code !== 0)
    throw new Error(output.split(/\r?\n/).filter(line => line.trim() && !line.startsWith('SECRET:')).slice(-6).join(' ').slice(-500) || `exit ${code}`)
  return output
}

/** Turns Windows Remote Desktop on for WLinkDev, with a new password good for this one session. */
export async function openWindowsRemoteDesktop(options: { dataDir: string, user: string, runAsAgent: SessionSwitchOptions['runAsAgent'] }): Promise<{ password: string, previous: number }> {
  const output = await runAgentScript('wlink-rdp-open.ps1', remoteDesktopOpenScript, options, { WLINK_USER: options.user })
  const password = /^SECRET:(.+)$/m.exec(output)?.[1]?.trim()
  const previous = Number(/^PREVIOUS:(\d)/m.exec(output)?.[1] ?? '1')
  if (!output.includes('RDP-OPEN') || !password)
    throw new Error('Windows Remote Desktop could not be turned on.')
  return { password, previous }
}

/** Turns Windows Remote Desktop back off (as it was), changes WLinkDev's password again, and puts its desktop back on the PC's screen. */
export async function closeWindowsRemoteDesktop(options: { dataDir: string, user: string, previous: number, runAsAgent: SessionSwitchOptions['runAsAgent'] }): Promise<void> {
  const output = await runAgentScript('wlink-rdp-close.ps1', remoteDesktopCloseScript, options, { WLINK_USER: options.user, WLINK_RDP_PREVIOUS: String(options.previous) })
  if (!output.includes('RDP-CLOSED'))
    throw new Error('Windows Remote Desktop could not be turned off.')
}

/**
 * Puts this build's agent and job launcher in place of the installed ones, run by the installed agent itself (as WLinkDev,
 * elevated), so an update of W-Link Node reaches them without a prompt. A running program can be renamed but not replaced:
 * the new agent serves from the PC's next start on, the new launcher from the next job.
 */
const refreshAgentScript = String.raw`
$ErrorActionPreference = 'Stop'
$dir = Join-Path $env:ProgramData 'W-Link\agent'
Get-ChildItem -LiteralPath $dir -Filter '*.old' -Force | Remove-Item -Force -ErrorAction SilentlyContinue
foreach ($name in 'wlink-agent.exe', 'wlink-job.exe') {
  $source = Join-Path $env:WLINK_HELPERS $name
  $target = Join-Path $dir $name
  if ((Get-FileHash -LiteralPath $source).Hash -eq (Get-FileHash -LiteralPath $target).Hash) { continue }
  Copy-Item -LiteralPath $source -Destination "$target.new" -Force
  Move-Item -LiteralPath $target -Destination ("$target." + [Guid]::NewGuid().ToString('N') + '.old') -Force
  Move-Item -LiteralPath "$target.new" -Destination $target -Force
}
Write-Output 'REFRESHED'
`

export async function refreshAgentPrograms(options: { dataDir: string, helpers: string, runAsAgent: SessionSwitchOptions['runAsAgent'] }): Promise<void> {
  const output = await runAgentScript('wlink-agent-refresh.ps1', refreshAgentScript, options, { WLINK_HELPERS: options.helpers })
  if (!output.includes('REFRESHED'))
    throw new Error('The W-Link agent could not be updated.')
}

/** The agent's side of the switch: where its script goes, and what it needs. */
export interface SessionSwitchOptions {
  /** The owner's node folder now: the script is written there, and it is copied once to the shared folder. */
  dataDir: string
  ownerSid: string
  /** The running W-Link Node exe. */
  exe: string
  /** The node's port, opened to the local network in the firewall. */
  port: number
  sharedDir?: string
  /** VPN networks the node accepts besides the local one (CIDR ranges), for the firewall rules. */
  vpnNetworks?: string[]
  /** Runs a command through the W-Link agent with these environment variables; resolves with its exit code and output. */
  runAsAgent: (command: string, cwd: string, env: Record<string, string>) => Promise<{ code: number | null, output: string }>
}

/** Prepares the switch to the WLinkDev session (see above). Resolves once Windows will sign in to WLinkDev next. */
export async function prepareWLinkDevSession(options: SessionSwitchOptions): Promise<{ sharedDir: string, steps: string[] }> {
  const sharedDir = options.sharedDir ?? sharedNodeDir()
  const dir = join(options.dataDir, 'setup')
  await mkdir(dir, { recursive: true })
  const script = join(dir, 'wlinkdev-session.ps1')
  await writeFile(script, `\uFEFF${switchScript}`, 'utf8')
  const { code, output } = await options.runAsAgent(`${powershellExe()} -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${script}"`, process.env.SystemRoot ?? 'C:\\Windows', {
    WLINK_OWNER_SID: options.ownerSid,
    WLINK_SOURCE_DIR: options.dataDir,
    WLINK_NODE_EXE: options.exe,
    WLINK_SHARED_DIR: sharedDir,
    WLINK_NODE_PORT: String(options.port),
    WLINK_VPN_NETWORKS: (options.vpnNetworks ?? []).join(','),
  })
  const steps = output.split(/\r?\n/).map(line => line.trim()).filter(line => line && line !== 'READY' && !line.startsWith('[W-Link]'))
  if (code !== 0 || !output.includes('READY'))
    throw new Error(`The switch to WLinkDev failed: ${output.trim().slice(-600)}`)
  return { sharedDir, steps }
}
