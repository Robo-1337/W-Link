import process from 'node:process'

import { execFile } from 'node:child_process'
import { cpus, freemem, hostname, platform, release, totalmem, uptime } from 'node:os'
import { promisify } from 'node:util'

import { errorMessage } from './errors'
import { nvidiaSmi } from './safe-exec'
import { networkAdapters } from './wake'

const run = promisify(execFile)

export interface GpuTelemetry {
  name: string
  utilizationPercent: number
  memoryUsedMB: number
  memoryTotalMB: number
  temperatureC: number
}

export interface OllamaTelemetry {
  up: boolean
  version?: string
  loaded?: Array<{ name: string, sizeMB: number, onGpuPercent: number, expiresAt?: string }>
  installed?: string[]
  error?: string
}

/** What an Android node adds to its status (W-Link Node for Android). */
export interface AndroidTelemetry {
  sdk: number
  release: string
  manufacturer: string
  model: string
  device: string
  abis: string[]
  battery: { percent: number, charging: boolean }
  storage: { freeMB: number, totalMB: number }
  addresses: string[]
  /** The node's port forwarding switch (the ADB bridge). */
  forwarding: boolean
  /** The device's own adbd: forward `connectPort` and `adb connect` to it through W-Link. */
  adb: { developerOptions: boolean, usbDebugging: boolean, wirelessDebugging: boolean, connectPort: number | null, pairingPort: number | null, tcpPort: number | null, canToggle: boolean }
}

export interface Telemetry {
  host: string
  os: string
  cpu: { model?: string, cores: number, percent: number }
  memory: { usedMB: number, totalMB: number }
  gpus: GpuTelemetry[]
  ollama: OllamaTelemetry
  uptimeHours: number
  app: { node: string, uptimeSeconds: number }
  /** The node's real network adapters, so a client can wake it later (Wake-on-LAN). */
  network?: Array<{ address: string, mac: string }>
  /** The node's switches and Boost state, added by the node app. */
  /** Only from an Android node. */
  android?: AndroidTelemetry
  node?: { shareAi: boolean, boost: boolean, claudeAccess: boolean, askBeforeJobs: boolean, activeJobs: number, workspace: string, version?: string, build?: string, allowUpdates?: boolean, /** The owner's own file size limit; none when missing. */ maxFileBytes?: number, canUpdate?: boolean, startedAt?: number, discovery?: { advertising: boolean, error?: string, queries: number, lastQuery?: string, interfaces?: string[] }, lastUpdate?: { ok: boolean, mode: string, message: string, at: number }, account?: { on: boolean, busy?: string, error?: string }, session?: 'in' | 'returning', /** The node serves live views over /v1/live, and may send sound. */ live?: { video: boolean, audio: boolean } }
}

async function cpuBusyPercent(sampleMs = 400): Promise<number> {
  const total = () => cpus().reduce((sum, cpu) => {
    const times = Object.values(cpu.times).reduce((a, b) => a + b, 0)
    return { idle: sum.idle + cpu.times.idle, all: sum.all + times }
  }, { idle: 0, all: 0 })
  const before = total()
  await new Promise(resolve => setTimeout(resolve, sampleMs))
  const after = total()
  const all = after.all - before.all
  return all > 0 ? Math.round((1 - (after.idle - before.idle) / all) * 100) : 0
}

/** NVIDIA GPUs through nvidia-smi, which the NVIDIA driver installs. An empty list without an NVIDIA GPU. */
export async function readGpus(): Promise<GpuTelemetry[]> {
  const smi = nvidiaSmi()
  if (!smi)
    return []
  try {
    const { stdout } = await run(smi, ['--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu', '--format=csv,noheader,nounits'], { timeout: 5000, windowsHide: true })
    return parseNvidiaSmi(stdout)
  }
  catch {
    return []
  }
}

export function parseNvidiaSmi(stdout: string): GpuTelemetry[] {
  return stdout.trim().split(/\r?\n/).filter(Boolean).map((line) => {
    const [name = '', utilization, memoryUsed, memoryTotal, temperature] = line.split(',').map(part => part.trim())
    return { name, utilizationPercent: Number(utilization), memoryUsedMB: Number(memoryUsed), memoryTotalMB: Number(memoryTotal), temperatureC: Number(temperature) }
  })
}

/** This PC's Ollama: version, loaded models with their share on the GPU, and installed models. */
export async function readOllama(baseUrl = 'http://127.0.0.1:11434'): Promise<OllamaTelemetry> {
  const get = async (path: string) => (await fetch(`${baseUrl}${path}`, { signal: AbortSignal.timeout(3000) })).json() as Promise<Record<string, unknown>>
  try {
    const [version, ps, tags] = await Promise.all([get('/api/version'), get('/api/ps'), get('/api/tags')])
    const loaded = (ps.models as Array<{ name: string, size: number, size_vram: number, expires_at?: string }> ?? []).map(model => ({
      name: model.name,
      sizeMB: Math.round(model.size / 2 ** 20),
      onGpuPercent: model.size > 0 ? Math.round((model.size_vram / model.size) * 100) : 0,
      expiresAt: model.expires_at,
    }))
    const installed = (tags.models as Array<{ name: string }> ?? []).map(model => model.name)
    return { up: true, version: version.version as string | undefined, loaded, installed }
  }
  catch (error) {
    return { up: false, error: errorMessage(error) }
  }
}

/** A full snapshot of this PC, for the Node window and for paired clients. */
export async function readTelemetry(ollamaUrl?: string): Promise<Telemetry> {
  const [percent, gpus, ollama] = await Promise.all([cpuBusyPercent(), readGpus(), readOllama(ollamaUrl)])
  return {
    host: hostname(),
    network: networkAdapters().map(a => ({ address: a.address, mac: a.mac })),
    os: `${platform()} ${release()}`,
    cpu: { model: cpus()[0]?.model.trim(), cores: cpus().length, percent },
    memory: { usedMB: Math.round((totalmem() - freemem()) / 2 ** 20), totalMB: Math.round(totalmem() / 2 ** 20) },
    gpus,
    ollama,
    uptimeHours: Math.round(uptime() / 360) / 10,
    app: { node: process.version, uptimeSeconds: Math.round(process.uptime()) },
  }
}
