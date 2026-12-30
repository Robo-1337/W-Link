import type { Socket } from 'node:net'

import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { join } from 'node:path'
import process from 'node:process'

import { runElevated, scriptBytes, scriptHash } from './elevated'
import { helperProgram } from './helper-programs'

/**
 * The W-Link system helper (`wlink-system.exe`, native/helpers): a tiny privileged service so the node can create and
 * remove the WLinkDev account in the background, with no Windows prompt each time and nobody at the PC.
 *
 * It is installed once (one Windows administrator approval): a scheduled task runs it as the SYSTEM account at startup.
 *
 * What it does is FIXED. It runs W-Link's setup and removal scripts, which the install put with the agent's programs into a
 * folder (`%ProgramData%\W-Link\system`) that only SYSTEM and administrators can change. The caller says which of the two,
 * and names the workspace folder, which the helper checks. It takes no other path, argument, or environment variable: each
 * of them could make SYSTEM run or overwrite something else. The pipe admits only SYSTEM, administrators, and the node owner
 * (the Windows user who installed it), and nobody from the network.
 *
 * What it gives the owner's programs is therefore the WLinkDev account, an administrator they can run jobs as: that is
 * its purpose, and why installing it asks an administrator.
 */

/** Which requests the helper takes: 2 since 2026-12-29 (a script and a workspace only). An older one is replaced. */
export const systemHelperProtocol = 2

export const systemHelperTask = 'W-Link System Helper'
export const defaultSystemPipe = 'wlink-system'

export function systemHelperExe(binDir: string): string | undefined {
  return helperProgram(binDir, 'wlink-system')
}

/** Where the fixed scripts and the helper exe live: only SYSTEM and administrators may change them. */
export function systemDir(): string {
  return join(process.env.ProgramData ?? 'C:\\ProgramData', 'W-Link', 'system')
}

export interface SystemHelperInfo {
  user: string
  elevated: boolean
  pid: number
  /** Which requests it takes (systemHelperProtocol); 1 for the first version, which does not say. */
  protocol: number
  /** What is in its locked folder: a script's sha256, or which source a program was built from. */
  scripts: Record<string, string>
}

interface Handlers {
  data: (chunk: Buffer) => void
  exit: (code: number | null) => void
}

/** The node's connection to the system helper, over its named pipe. One connection carries every request. */
export class SystemHelperClient {
  private socket?: Socket
  private buffer = ''
  private readonly jobs = new Map<string, Handlers>()
  /** Pings waiting for the helper's answer: one pong answers them all. */
  private pongs: Array<(info: SystemHelperInfo) => void> = []

  constructor(private readonly pipe = defaultSystemPipe) {}

  private connecting?: Promise<Socket>
  private connect(): Promise<Socket> {
    if (this.socket && !this.socket.destroyed)
      return Promise.resolve(this.socket)
    // Two requests at once share one connection: their answers arrive on it.
    this.connecting ??= new Promise<Socket>((resolve, reject) => {
      const socket = connect(`\\\\.\\pipe\\${this.pipe}`)
      this.buffer = ''
      socket.on('connect', () => {
        this.socket = socket
        resolve(socket)
      })
      socket.on('error', reject)
      socket.on('data', chunk => this.onData(chunk))
      socket.on('close', () => {
        this.socket = undefined
        for (const job of this.jobs.values())
          job.exit(null)
        this.jobs.clear()
      })
    }).finally(() => (this.connecting = undefined))
    return this.connecting
  }

  private onData(chunk: Buffer): void {
    this.buffer += chunk.toString('utf8')
    let newline = this.buffer.indexOf('\n')
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline)
      this.buffer = this.buffer.slice(newline + 1)
      newline = this.buffer.indexOf('\n')
      let message: { op?: string, id?: string, data?: string, code?: number | null, error?: string, user?: string, elevated?: boolean, pid?: number, protocol?: number, scripts?: Record<string, string> }
      try {
        message = JSON.parse(line)
      }
      catch {
        continue
      }
      if (message.op === 'pong') {
        const info = { user: message.user ?? '', elevated: !!message.elevated, pid: message.pid ?? 0, protocol: message.protocol ?? 1, scripts: message.scripts ?? {} }
        for (const answer of this.pongs.splice(0))
          answer(info)
        continue
      }
      const job = message.id ? this.jobs.get(message.id) : undefined
      if (!job)
        continue
      if (message.op === 'out' && message.data)
        job.data(Buffer.from(message.data, 'base64'))
      else if (message.op === 'exit' || message.op === 'error') {
        if (message.error)
          job.data(Buffer.from(`\n[W-Link] ${message.error}\n`))
        this.jobs.delete(message.id!)
        job.exit(message.op === 'exit' ? (message.code ?? null) : null)
      }
    }
  }

  private async write(message: unknown): Promise<void> {
    const socket = await this.connect()
    socket.write(`${JSON.stringify(message)}\n`)
  }

  /** Who the helper runs as, whether it is elevated, and the scripts it holds. Throws when no helper answers. */
  async ping(timeoutMs = 3000): Promise<SystemHelperInfo> {
    let timer: ReturnType<typeof setTimeout> | undefined
    let waiting: ((info: SystemHelperInfo) => void) | undefined
    const answer = new Promise<SystemHelperInfo>((resolve, reject) => {
      timer = setTimeout(() => {
        this.pongs = this.pongs.filter(other => other !== waiting)
        reject(new Error('The W-Link system helper did not answer.'))
      }, timeoutMs)
      waiting = (info) => {
        clearTimeout(timer)
        resolve(info)
      }
      this.pongs.push(waiting)
    })
    try {
      await this.write({ op: 'ping' })
    }
    catch (error) {
      clearTimeout(timer)
      this.pongs = this.pongs.filter(other => other !== waiting)
      answer.catch(() => {})
      throw error
    }
    return answer
  }

  /** Runs one of the helper's two scripts for a workspace folder and waits for it. Resolves with its exit code and output. */
  run(script: string, workspace: string, timeoutMs = 180_000): Promise<{ code: number | null, output: string }> {
    const id = randomUUID()
    const chunks: Buffer[] = []
    return new Promise<{ code: number | null, output: string }>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.jobs.delete(id)
        void this.write({ op: 'kill', id }).catch(() => {})
        reject(new Error('The W-Link system helper did not finish in time.'))
      }, timeoutMs)
      this.jobs.set(id, {
        data: chunk => chunks.push(chunk),
        exit: (code) => {
          clearTimeout(timer)
          resolve({ code, output: Buffer.concat(chunks).toString('utf8') })
        },
      })
      this.write({ op: 'run', id, script, workspace }).catch((error) => {
        clearTimeout(timer)
        this.jobs.delete(id)
        reject(error)
      })
    })
  }

  close(): void {
    this.socket?.destroy()
    this.socket = undefined
  }
}

/** Installs (or updates) the system helper: locks the scripts and the exe into systemDir, registers the SYSTEM task. */
const installScript = String.raw`
param(
  [Parameter(Mandatory)][string]$HelperSource,
  [Parameter(Mandatory)][string]$ScriptsDir,
  [Parameter(Mandatory)][string]$OwnerSid,
  [Parameter(Mandatory)][string]$Pipe,
  [Parameter(Mandatory)][string]$ScriptSpec,
  [Parameter(Mandatory)][string]$ResultFile
)
$ErrorActionPreference = 'Stop'
try {
  $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Install must run as administrator.' }
  $helper = Join-Path $ScriptsDir 'wlink-system.exe'
  New-Item -ItemType Directory -Force -Path $ScriptsDir | Out-Null
  # Only SYSTEM and administrators may change this folder; the owner may read and run.
  if ((Get-Item -LiteralPath $ScriptsDir).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "$ScriptsDir is a link." }
  icacls $ScriptsDir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' "*$($OwnerSid):(OI)(CI)RX" /Q | Out-Null
  Get-ScheduledTask -TaskName 'W-Link System Helper' -ErrorAction SilentlyContinue | Stop-ScheduledTask -ErrorAction SilentlyContinue
  Get-Process -Name 'wlink-system' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 400
  # Nothing of an older version stays, and nothing anyone else put there.
  Get-ChildItem -LiteralPath $ScriptsDir -Force | Remove-Item -Recurse -Force
  Copy-Item -LiteralPath $HelperSource -Destination $helper -Force
  # Each 'name|sourcePath' in ScriptSpec: copy the fixed script or program into the locked folder.
  foreach ($entry in $ScriptSpec -split ';') {
    if (-not $entry) { continue }
    $parts = $entry -split '\|', 2
    Copy-Item -LiteralPath $parts[1] -Destination (Join-Path $ScriptsDir $parts[0]) -Force
  }
  $arguments = '--pipe {0} --scripts "{1}" --allow {2}' -f $Pipe, $ScriptsDir, $OwnerSid
  $action = New-ScheduledTaskAction -Execute $helper -Argument $arguments
  $trigger = New-ScheduledTaskTrigger -AtStartup
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
  $principalDef = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\SYSTEM' -LogonType ServiceAccount -RunLevel Highest
  Register-ScheduledTask -TaskName 'W-Link System Helper' -Action $action -Trigger $trigger -Settings $settings -Principal $principalDef -Force | Out-Null
  Start-ScheduledTask -TaskName 'W-Link System Helper'
  @{ ok = $true; scriptsDir = $ScriptsDir; pipe = $Pipe; at = (Get-Date).ToString('o') } | ConvertTo-Json | Set-Content -Path $ResultFile -Encoding UTF8
} catch {
  @{ ok = $false; error = $_.Exception.Message; at = (Get-Date).ToString('o') } | ConvertTo-Json | Set-Content -Path $ResultFile -Encoding UTF8
  exit 1
}
`

const uninstallScript = String.raw`
param([Parameter(Mandatory)][string]$ScriptsDir, [Parameter(Mandatory)][string]$ResultFile)
$ErrorActionPreference = 'Stop'
try {
  Get-ScheduledTask -TaskName 'W-Link System Helper' -ErrorAction SilentlyContinue | ForEach-Object {
    Stop-ScheduledTask -TaskName $_.TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $_.TaskName -Confirm:$false -ErrorAction SilentlyContinue
  }
  Get-Process -Name 'wlink-system' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Remove-Item -Recurse -Force $ScriptsDir -ErrorAction SilentlyContinue
  # W-Link's folder around it, when nothing else is in it.
  $around = Split-Path $ScriptsDir
  if ((Split-Path $around -Leaf) -eq 'W-Link' -and (Test-Path -LiteralPath $around) -and -not (Get-ChildItem -LiteralPath $around -Force)) { Remove-Item -LiteralPath $around -Force -ErrorAction SilentlyContinue }
  @{ ok = $true; at = (Get-Date).ToString('o') } | ConvertTo-Json | Set-Content -Path $ResultFile -Encoding UTF8
} catch {
  @{ ok = $false; error = $_.Exception.Message; at = (Get-Date).ToString('o') } | ConvertTo-Json | Set-Content -Path $ResultFile -Encoding UTF8
  exit 1
}
`

export interface SystemHelperMarker {
  pipe: string
  scriptsDir: string
  ownerSid: string
  /** The sha256 of each script this node would install, so a build whose scripts changed can re-lock them. */
  scripts: Record<string, string>
  at: string
}

export interface InstallSystemHelperOptions {
  dataDir: string
  ownerSid: string
  helperExe: string
  /** The fixed scripts to lock into the helper's folder: file name → its content. */
  scripts: Record<string, string>
  /** The programs the setup script installs, locked in with it: file name → where it is now. */
  programs: Record<string, string>
  pipe?: string
}

/** Installs or updates the helper. Shows one Windows administrator prompt. Resolves with the saved marker. */
export async function installSystemHelper(options: InstallSystemHelperOptions): Promise<SystemHelperMarker> {
  const dir = join(options.dataDir, 'setup')
  await mkdir(dir, { recursive: true })
  const scriptsDir = systemDir()
  const pipe = options.pipe ?? defaultSystemPipe
  // Write each fixed script to a staging file the elevated install copies into the locked folder.
  const spec: string[] = Object.entries(options.programs).map(([name, file]) => `${name}|${file}`)
  const staging: string[] = [options.helperExe, ...Object.values(options.programs)]
  const hashes: Record<string, string> = {}
  for (const [name, content] of Object.entries(options.scripts)) {
    const staged = join(dir, name)
    await writeFile(staged, scriptBytes(content), 'utf8')
    staging.push(staged)
    spec.push(`${name}|${staged}`)
    hashes[name] = scriptHash(content)
  }
  const resultFile = join(options.dataDir, 'system.json')
  await rm(resultFile, { force: true })
  const { code, output, declined } = await runElevated(join(dir, 'system-install.ps1'), installScript, { HelperSource: options.helperExe, ScriptsDir: scriptsDir, OwnerSid: options.ownerSid, Pipe: pipe, ScriptSpec: spec.join(';'), ResultFile: resultFile }, staging)
  if (!existsSync(resultFile)) {
    throw new Error(declined ? 'The Windows administrator prompt was declined, so nothing was changed.' : `The W-Link helper could not be installed (exit ${code}): ${output.trim().slice(-400)}`)
  }
  const result = JSON.parse((await readFile(resultFile, 'utf8')).replace(/^\uFEFF/, '')) as { ok: boolean, error?: string }
  if (!result.ok)
    throw new Error(`The W-Link helper could not be installed: ${result.error ?? 'unknown error'}`)
  const marker: SystemHelperMarker = { pipe, scriptsDir, ownerSid: options.ownerSid, scripts: hashes, at: new Date().toISOString() }
  await writeFile(join(options.dataDir, 'system-helper.json'), JSON.stringify(marker, null, 2), 'utf8')
  return marker
}

/** Removes the helper, its task, and its locked folder. Shows one Windows administrator prompt. */
export async function removeSystemHelper(dataDir: string): Promise<void> {
  const dir = join(dataDir, 'setup')
  const resultFile = join(dataDir, 'system-removed.json')
  await rm(resultFile, { force: true })
  const { code, output, declined } = await runElevated(join(dir, 'system-uninstall.ps1'), uninstallScript, { ScriptsDir: systemDir(), ResultFile: resultFile })
  // Forget the helper only once it is really gone: a declined prompt or a failure leaves it installed.
  if (!existsSync(resultFile)) {
    throw new Error(declined ? 'The Windows administrator prompt was declined, so nothing was changed.' : `The W-Link helper could not be removed (exit ${code}): ${output.trim().slice(-400)}`)
  }
  const result = JSON.parse((await readFile(resultFile, 'utf8')).replace(/^\uFEFF/, '')) as { ok: boolean, error?: string }
  if (!result.ok)
    throw new Error(`The W-Link helper could not be removed: ${result.error ?? 'unknown error'}`)
  await rm(join(dataDir, 'system-helper.json'), { force: true })
}

/** The saved marker when the helper has been installed, or undefined. */
export async function readSystemHelper(dataDir: string): Promise<SystemHelperMarker | undefined> {
  const file = join(dataDir, 'system-helper.json')
  if (!existsSync(file))
    return undefined
  try {
    return JSON.parse(await readFile(file, 'utf8')) as SystemHelperMarker
  }
  catch {
    return undefined
  }
}
