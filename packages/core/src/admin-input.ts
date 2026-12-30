import type { Socket } from 'node:net'

import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import process from 'node:process'

import { runElevated } from './elevated'
import { system32 } from './safe-exec'

/**
 * Live view input for windows that run as administrator.
 *
 * Windows ignores mouse and keyboard input from a normal program while an administrator's window is in front: even the
 * pointer stands still. So the owner can allow, with one Windows prompt, a small program that only does the live view's
 * input (`wlink-input.exe`, in Program Files, where only administrators write) to run as administrator: a scheduled task
 * starts it when a live view opens, and it ends with the view.
 *
 * The node waits for it on a pipe with a random name, which only a file of the owner's says, with a secret that the
 * program has to repeat. What this means for the PC is in SECURITY.md: people at paired PCs can then use administrator
 * windows, and so can any program that runs as the owner.
 */

/** Installs or removes the program and its task. Runs as administrator. */
const setupScript = String.raw`
param([Parameter(Mandatory)][ValidateSet('install', 'remove')][string]$Mode, [Parameter(Mandatory)][string]$Source, [Parameter(Mandatory)][string]$Target, [Parameter(Mandatory)][string]$Task, [Parameter(Mandatory)][string]$OwnerSid, [Parameter(Mandatory)][string]$RequestFile, [Parameter(Mandatory)][string]$ResultFile)
$ErrorActionPreference = 'Stop'
try {
  $exe = Join-Path $Target 'wlink-input.exe'
  Get-Process -Name 'wlink-input' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe } | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 300
  if ($Mode -eq 'install') {
    # Program Files gives new folders its own rights: only administrators write there.
    New-Item -ItemType Directory -Force -Path $Target | Out-Null
    if ((Get-Item -LiteralPath $Target).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "$Target is a link." }
    Copy-Item -LiteralPath $Source -Destination $exe -Force
    $user = (New-Object Security.Principal.SecurityIdentifier($OwnerSid)).Translate([Security.Principal.NTAccount]).Value
    $action = New-ScheduledTaskAction -Execute $exe -Argument ('"{0}"' -f $RequestFile)
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances Parallel -Priority 4
    Register-ScheduledTask -TaskName $Task -Description "W-Link: live view input for administrator windows ($user)" -Action $action -Principal $principal -Settings $settings -Force | Out-Null
    # The owner may start it and see it. Only administrators may change what it runs.
    $service = New-Object -ComObject Schedule.Service
    $service.Connect()
    $service.GetFolder('\').GetTask($Task).SetSecurityDescriptor("D:P(A;;FA;;;BA)(A;;FA;;;SY)(A;;GRGX;;;$OwnerSid)", 0)
  }
  else {
    Unregister-ScheduledTask -TaskName $Task -Confirm:$false -ErrorAction SilentlyContinue
    # Another person on this PC may still use the program.
    if (-not (Get-ScheduledTask -TaskName 'W-Link Input *' -ErrorAction SilentlyContinue)) { Remove-Item -LiteralPath $Target -Recurse -Force -ErrorAction SilentlyContinue }
  }
  'ok' | Set-Content -LiteralPath $ResultFile -Encoding UTF8
}
catch { $_.Exception.Message | Set-Content -LiteralPath $ResultFile -Encoding UTF8; exit 1 }
`

export interface AdminInputOptions {
  /** The owner's W-Link folder. */
  dataDir: string
  /** The wlink-input.exe that comes with this node. */
  program: string | undefined
  ownerSid: string
  /** Where the program is installed. Default: Program Files\W-Link\input. */
  programDir?: string
}

const connectMs = 10_000

function schtasks(...args: string[]): Promise<boolean> {
  return new Promise(resolve => execFile(system32('schtasks.exe'), args, { windowsHide: true, timeout: 15_000 }, error => resolve(!error)))
}

export class AdminInput {
  private last: Promise<unknown> = Promise.resolve()
  private readonly open = new Set<Socket>()

  constructor(private readonly options: AdminInputOptions) {}

  get task(): string {
    return `W-Link Input ${this.options.ownerSid}`
  }

  get programDir(): string {
    return this.options.programDir ?? join(process.env.ProgramFiles ?? 'C:\\Program Files', 'W-Link', 'input')
  }

  private get exe(): string {
    return join(this.programDir, 'wlink-input.exe')
  }

  private get requestFile(): string {
    return join(this.options.dataDir, 'input-request.txt')
  }

  /** Whether Windows has the task: from then on, the owner's programs can start the input program. */
  async installed(): Promise<boolean> {
    return process.platform === 'win32' && schtasks('/query', '/tn', this.task)
  }

  /** Whether the installed program is the one that comes with this node. */
  async current(): Promise<boolean> {
    try {
      const [ours, there] = await Promise.all([readFile(this.options.program!), readFile(this.exe)])
      return ours.equals(there)
    }
    catch {
      return false
    }
  }

  /** Installs it (one Windows prompt) and checks that it answers with administrator rights. */
  async install(): Promise<void> {
    if (!this.options.program || !existsSync(this.options.program))
      throw new Error('This W-Link Node came without wlink-input.exe.')
    await this.setup('install')
    try {
      (await this.connect()).destroy()
    }
    catch (error) {
      await this.setup('remove').catch(() => {})
      throw error
    }
  }

  /** Removes the program and its task (one Windows prompt), and ends what runs. */
  async remove(): Promise<void> {
    this.endAll()
    await this.setup('remove')
  }

  endAll(): void {
    for (const socket of this.open)
      socket.destroy()
  }

  private async setup(mode: 'install' | 'remove'): Promise<void> {
    const dir = join(this.options.dataDir, 'setup')
    const result = join(dir, 'admin-input-result.txt')
    await rm(result, { force: true })
    const { output, declined } = await runElevated(join(dir, 'admin-input.ps1'), setupScript, { Mode: mode, Source: this.options.program ?? 'none', Target: this.programDir, Task: this.task, OwnerSid: this.options.ownerSid, RequestFile: this.requestFile, ResultFile: result }, mode === 'install' ? [this.options.program!] : [])
    if (declined)
      throw new Error('The Windows prompt was declined, so nothing changed.')
    const said = (await readFile(result, 'utf8').catch(() => '')).replace(/^\uFEFF/, '').trim()
    if (said !== 'ok')
      throw new Error(`Windows did not ${mode} it: ${said || output.trim() || 'no answer from the setup'}`)
  }

  /** Starts the program and resolves with the connection to it. One at a time: they share the request file. */
  connect(): Promise<Socket> {
    const next = this.last.then(() => this.connectNow())
    this.last = next.catch(() => {})
    return next
  }

  private async connectNow(): Promise<Socket> {
    const name = `wlink-input-${randomBytes(16).toString('hex')}`
    const secret = randomBytes(32).toString('hex')
    const server = createServer()
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(`\\\\.\\pipe\\${name}`, resolve)
      })
      const found = new Promise<Socket>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('The input program for administrator windows did not start.')), connectMs)
        server.on('connection', (socket) => {
          socket.on('error', () => {})
          void hello(socket, secret).then((admin) => {
            clearTimeout(timer)
            if (admin)
              return resolve(socket)
            socket.destroy()
            reject(new Error('This Windows account is not an administrator, so the input program does not get administrator rights.'))
          }, () => socket.destroy())
        })
      })
      found.catch(() => {})
      await mkdir(this.options.dataDir, { recursive: true })
      await writeFile(this.requestFile, `${name}\n${secret}\n`, { encoding: 'utf8', mode: 0o600 })
      if (!await schtasks('/run', '/tn', this.task))
        throw new Error('Windows did not start the input program for administrator windows.')
      const socket = await found
      this.open.add(socket)
      socket.once('close', () => this.open.delete(socket))
      return socket
    }
    finally {
      server.close()
      await rm(this.requestFile, { force: true }).catch(() => {})
    }
  }
}

/** Reads the program's first line: the secret, and whether it has administrator rights. Refuses anyone else. */
export function hello(socket: Socket, secret: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    let got = Buffer.alloc(0)
    const over = () => reject(new Error('The connection ended.'))
    socket.once('close', over)
    const read = (chunk: Buffer) => {
      got = Buffer.concat([got, chunk])
      const end = got.indexOf(10)
      if (end < 0) {
        if (got.length > 1000)
          reject(new Error('Not the input program.'))
        return
      }
      socket.off('data', read)
      socket.off('close', over)
      socket.pause()
      if (got.length > end + 1)
        socket.unshift(got.subarray(end + 1))
      try {
        const message = JSON.parse(got.subarray(0, end).toString('utf8')) as { hello?: unknown, admin?: unknown }
        const given = Buffer.from(String(message.hello))
        if (given.length !== secret.length || !timingSafeEqual(given, Buffer.from(secret)))
          throw new Error('Not the input program.')
        resolve(message.admin === true)
      }
      catch (error) {
        reject(error as Error)
      }
    }
    socket.on('data', read)
  })
}
