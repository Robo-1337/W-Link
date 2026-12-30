/**
 * W-Link Remote GPU in the apps (native code: native/remote-gpu).
 *
 * Node: "Share this GPU (Vulkan)" runs wlink-gpu-server.exe on the node's 127.0.0.1 while Boost is on.
 * Client: "Use the node's GPU" keeps a port forward to it and writes remote-gpu.json, where the W-Link Vulkan driver
 * (wlink_vk.dll, a Vulkan ICD) finds the port. The driver is installed once, the official way: an entry under
 * HKLM\SOFTWARE\Khronos\Vulkan\Drivers, which needs one Windows admin prompt. Every Vulkan app on the PC loads it, also
 * those that run as administrator, so its files go to Program Files, where only administrators can change them.
 */
import type { ChildProcess } from 'node:child_process'
import type { Forward, JsonStore } from '@wlink/core'

import type { RemoteGpuNodeView, RemoteGpuView } from '../shared/contracts'

import process from 'node:process'

import { Buffer } from 'node:buffer'
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { connect } from 'node:net'
import { join } from 'node:path'

import { errorMessage, runElevated, system32 } from '@wlink/core'

/** The GPU server's port on the node's 127.0.0.1. */
export const remoteGpuPort = 47950
const driversKey = 'HKLM\\SOFTWARE\\Khronos\\Vulkan\\Drivers'

/** The built native files: in the packaged app resources\remote-gpu, from source native\remote-gpu\build. */
export function remoteGpuFiles(): string {
  const packaged = join(process.resourcesPath ?? '', 'remote-gpu')
  if (process.resourcesPath && existsSync(packaged))
    return packaged
  return join(__dirname, '..', '..', '..', 'native', 'remote-gpu', 'build')
}

/** The node's side: runs the GPU server while sharing is on. */
export class RemoteGpuServer {
  private child?: ChildProcess
  private gpus: string[] = []
  private listening = false
  private error?: string
  private clients = 0

  /** Starts or stops the server to match `on`. */
  sync(on: boolean): void {
    if (on && !this.child)
      this.start()
    else if (!on && this.child)
      this.stop()
  }

  private start(): void {
    const exe = join(remoteGpuFiles(), 'wlink-gpu-server.exe')
    this.gpus = []
    this.listening = false
    this.error = undefined
    if (!existsSync(exe)) {
      this.error = `The GPU server is not in this build (${exe}).`
      return
    }
    const child = spawn(exe, [String(remoteGpuPort)], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    this.child = child
    let text = ''
    child.stderr!.on('data', (chunk: Buffer) => {
      text += chunk.toString()
      let at: number
      while ((at = text.indexOf('\n')) >= 0) {
        const line = text.slice(0, at).trim()
        text = text.slice(at + 1)
        const gpu = /^GPU \d+: (.*)$/.exec(line)
        if (gpu)
          this.gpus.push(gpu[1])
        else if (line.includes('listening on'))
          this.listening = true
        else if (line === 'client connected')
          this.clients++
        else if (line.startsWith('client gone'))
          this.clients = Math.max(0, this.clients - 1)
        else if (/cannot listen|no Vulkan/.test(line))
          this.error = line
      }
    })
    child.on('error', (error) => {
      this.error = errorMessage(error)
    })
    child.on('exit', (code) => {
      if (this.child === child) {
        this.child = undefined
        this.listening = false
        this.clients = 0
        if (code)
          this.error ??= `The GPU server stopped (exit code ${code}).`
      }
    })
  }

  stop(): void {
    const child = this.child
    this.child = undefined
    this.listening = false
    this.clients = 0
    child?.kill()
  }

  view(on: boolean): RemoteGpuNodeView {
    return { on, running: this.listening, gpus: this.gpus, clients: this.clients, error: this.error }
  }
}

/** Asks the server behind 127.0.0.1:<port> for its protocol version (OP_HELLO), within a few seconds. */
export function probeRemoteGpu(port: number, timeoutMs = 8000): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port })
    const timer = setTimeout(() => socket.destroy(new Error('The node\'s GPU server did not answer. Is "Share this GPU" on, on the node?')), timeoutMs)
    let got = Buffer.alloc(0)
    socket.on('connect', () => {
      const hello = Buffer.alloc(12)
      hello.writeUInt32LE(8, 0) // length of what follows
      hello.writeUInt32LE(1, 4) // OP_HELLO
      hello.writeUInt32LE(1, 8) // FLAG_REPLY
      socket.write(hello)
    })
    socket.on('data', (chunk: Buffer) => {
      got = Buffer.concat([got, chunk])
      if (got.length >= 8) {
        clearTimeout(timer)
        socket.destroy()
        resolve(got.readUInt32LE(4))
      }
    })
    socket.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    socket.on('close', () => {
      clearTimeout(timer)
      reject(new Error('The node\'s GPU server did not answer. Is "Share this GPU" on, on the node?'))
    })
  })
}

function run(file: string, args: string[]): Promise<{ code: number, out: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1) : 0
      resolve({ code, out: `${stdout}${stderr}` })
    })
  })
}

/** Installs or removes the driver, as administrator. Exit code 5: the installed file is in use. */
const driverScript = String.raw`
param([Parameter(Mandatory)][ValidateSet('install', 'uninstall')][string]$Mode, [Parameter(Mandatory)][string]$Source, [Parameter(Mandatory)][string]$Target, [string]$OldManifest = '')
$ErrorActionPreference = 'Stop'
$key = 'HKLM:\SOFTWARE\Khronos\Vulkan\Drivers'
$manifest = Join-Path $Target 'wlink_vk.json'
if (Test-Path $key) {
  foreach ($name in $OldManifest, $manifest) { if ($name) { Remove-ItemProperty -Path $key -Name $name -ErrorAction SilentlyContinue } }
}
try {
  if ($Mode -eq 'install') {
    # Program Files gives new folders its own rights: only administrators write there.
    New-Item -ItemType Directory -Force -Path $Target | Out-Null
    foreach ($file in 'wlink_vk.dll', 'wlink_vk.json') { Copy-Item -LiteralPath (Join-Path $Source $file) -Destination (Join-Path $Target $file) -Force }
    if (-not (Test-Path $key)) { New-Item -Path $key -Force | Out-Null }
    New-ItemProperty -Path $key -Name $manifest -Value 0 -PropertyType DWord -Force | Out-Null
  }
  elseif (Test-Path -LiteralPath $Target) { Remove-Item -LiteralPath $Target -Recurse -Force }
}
catch [System.IO.IOException] { exit 5 }
catch [System.UnauthorizedAccessException] { exit 5 }
exit 0
`

interface Saved { enabled: boolean, port?: number, node?: string, /** The node whose GPU it is. */ fingerprint?: string }

/** The client's side: the forward, remote-gpu.json for the driver, and the driver's install. */
export class RemoteGpuClient {
  private forward?: Forward
  private server?: { ok: boolean, version?: number, error?: string }
  private error?: string
  private busy?: string
  private installed = false

  constructor(private readonly store: JsonStore, private readonly deps: {
    startForward: (remotePort: number, localPort?: number, node?: string) => Promise<Forward>
    stopForward: (localPort: number) => Promise<boolean>
    /** The selected node, for turning it on; whether a node is still paired, for coming back after a restart. */
    node: () => { fingerprint: string, name: string } | undefined
    known: (fingerprint: string) => boolean
  }) {}

  /** Where the installed driver lives: Program Files\W-Link\remote-gpu. */
  get driverDir(): string {
    return join(process.env.ProgramFiles ?? 'C:\\Program Files', 'W-Link', 'remote-gpu')
  }

  /** Where versions before 2026-12-29 put it: a folder that any program of this user can change. */
  private get oldManifest(): string {
    return this.store.path(join('remote-gpu', 'wlink_vk.json'))
  }

  get manifest(): string {
    return join(this.driverDir, 'wlink_vk.json')
  }

  /** At start: if it was on, the forward comes back (apps find the same port in remote-gpu.json). */
  async init(): Promise<void> {
    this.installed = await this.readInstalled()
    if (await this.registered(this.oldManifest))
      this.error = 'The driver was installed by an older version, in a folder any program can change. Press Install driver to move it to Program Files (one Windows admin prompt).'
    const saved = await this.store.read<Saved>('remote-gpu.json')
    if (saved?.enabled)
      await this.setOn(true, saved.port, saved.fingerprint && this.deps.known(saved.fingerprint) ? { fingerprint: saved.fingerprint, name: saved.node ?? '' } : undefined).catch(() => {})
  }

  async setOn(on: boolean, port?: number, node = this.deps.node()): Promise<void> {
    this.error = undefined
    if (!on) {
      if (this.forward)
        await this.deps.stopForward(this.forward.localPort)
      this.forward = undefined
      this.server = undefined
      await this.store.write('remote-gpu.json', { enabled: false } satisfies Saved)
      return
    }
    this.busy = 'Connecting to the node\'s GPU…'
    try {
      if (!this.forward)
        this.forward = await this.deps.startForward(remoteGpuPort, port ?? remoteGpuPort, node?.fingerprint).catch(() => this.deps.startForward(remoteGpuPort, undefined, node?.fingerprint))
      await this.store.write('remote-gpu.json', { enabled: true, port: this.forward.localPort, node: node?.name, fingerprint: node?.fingerprint } satisfies Saved)
      await this.check()
    }
    catch (error) {
      this.error = errorMessage(error)
    }
    finally {
      this.busy = undefined
    }
  }

  /** Is the node's GPU server answering through the forward? */
  async check(): Promise<void> {
    if (!this.forward)
      return
    try {
      const version = await probeRemoteGpu(this.forward.localPort)
      this.server = { ok: version === 1, version, error: version === 1 ? undefined : `The node's GPU server speaks version ${version}; this driver speaks 1. Update both apps.` }
    }
    catch (error) {
      this.server = { ok: false, error: errorMessage(error) }
    }
  }

  private async registered(manifest: string): Promise<boolean> {
    return (await run(system32('reg.exe'), ['query', driversKey, '/v', manifest])).code === 0
  }

  /** Whether this version's driver is installed and registered. */
  private async readInstalled(): Promise<boolean> {
    if (!await this.registered(this.manifest))
      return false
    try {
      const [built, there] = await Promise.all([readFile(join(remoteGpuFiles(), 'wlink_vk.dll')), readFile(join(this.driverDir, 'wlink_vk.dll'))])
      return Buffer.compare(built, there) === 0
    }
    catch {
      return false
    }
  }

  private async elevated(mode: 'install' | 'uninstall'): Promise<boolean> {
    const from = remoteGpuFiles()
    const files = ['wlink_vk.dll', 'wlink_vk.json'].map(file => join(from, file))
    const missing = mode === 'install' && files.find(file => !existsSync(file))
    if (missing)
      throw new Error(`The driver is not in this build (${missing}).`)
    const { code } = await runElevated(this.store.path(join('setup', 'remote-gpu-driver.ps1')), driverScript, { Mode: mode, Source: from, Target: this.driverDir, OldManifest: this.oldManifest }, mode === 'install' ? files : [])
    if (code === 5)
      throw new Error('The driver is in use: close the apps that use Vulkan (games, browsers) and try again.')
    return code === 0
  }

  /** Puts the driver in Program Files and registers it with the Vulkan loader (one admin prompt). */
  async install(): Promise<void> {
    this.error = undefined
    this.busy = 'Installing the W-Link Vulkan driver…'
    try {
      if (!await this.readInstalled() || await this.registered(this.oldManifest)) {
        if (!await this.elevated('install') || !await this.readInstalled())
          throw new Error('The driver was not installed (the Windows admin prompt was declined or failed).')
        await rm(this.store.path('remote-gpu'), { recursive: true, force: true }).catch(() => {})
      }
      this.installed = true
    }
    catch (error) {
      this.error = errorMessage(error)
    }
    finally {
      this.busy = undefined
    }
  }

  /** Removes the registration and the files (one admin prompt). */
  async uninstall(): Promise<void> {
    this.error = undefined
    try {
      if (await this.registered(this.manifest) || await this.registered(this.oldManifest))
        await this.elevated('uninstall')
      this.installed = await this.readInstalled()
      if (await this.registered(this.manifest) || await this.registered(this.oldManifest))
        this.error = 'The driver is still registered (the Windows admin prompt was declined or failed).'
    }
    catch (error) {
      this.error = errorMessage(error)
    }
  }

  view(): RemoteGpuView {
    return {
      on: !!this.forward,
      port: this.forward?.localPort,
      server: this.server,
      installed: this.installed,
      manifest: this.manifest,
      busy: this.busy,
      error: this.error,
    }
  }
}
