import { execFile, spawn } from 'node:child_process'

import { helperProgram } from './helper-programs'
import { nvidiaSmi } from './safe-exec'

/**
 * `wlink-procs.exe`: processes on the node, for the AI apps' process tools and for job samples.
 *
 * It reads every process at once with NtQuerySystemInformation (no handle to each process is needed, so it sees
 * WLinkDev's processes too): id, parent, name, CPU time, working set, private bytes, session. Three operations:
 *  - `list`: all processes (the node filters them).
 *  - `kill pids=1,2@START`: TerminateProcess; with `@START` (ms since 1970) only while the id is that process's.
 *  - `sample [job=NAME] [pid=ROOT] interval=MS`: one JSON line per interval until stdin closes: the CPU share of the
 *    whole machine, working set, private bytes, and process count of a job. With `job`, the processes are the
 *    members of that named Job Object (W-Link's launcher names it), and its CPU time includes processes that already
 *    ended; otherwise they are ROOT and its descendants.
 */
export interface ProcessInfo {
  pid: number
  ppid: number
  name: string
  cpuMs: number
  memoryMB: number
  privateMB: number
  threads: number
  session: number
  /** When it started (ms since 1970), when known. */
  started: number | null
}

export function procsHelper(binDir: string): string | undefined {
  return helperProgram(binDir, 'wlink-procs')
}

async function runProcs<T>(binDir: string, args: string[]): Promise<T> {
  const exe = procsHelper(binDir)
  if (!exe)
    throw new Error('Process tools need the W-Link helper programs on Windows.')
  return new Promise((resolve, reject) => {
    execFile(exe, args, { windowsHide: true, timeout: 30_000, maxBuffer: 64 * 2 ** 20 }, (error, stdout) => {
      let reply: { ok?: boolean, error?: string }
      try {
        reply = JSON.parse(stdout)
      }
      catch {
        return reject(new Error(error ? `The process helper failed: ${error.message}` : 'The process helper gave no answer.'))
      }
      if (!reply.ok)
        return reject(new Error(reply.error ?? 'The process helper failed.'))
      resolve(reply as T)
    })
  })
}

/** Every process on this PC. */
export async function listProcesses(binDir: string): Promise<{ cores: number, processes: ProcessInfo[] }> {
  return runProcs(binDir, ['list'])
}

/** Ends processes by id. With `started` (see ProcessInfo), only while the id still belongs to that same process. */
export async function killProcesses(binDir: string, processes: Array<number | { pid: number, started: number | null }>): Promise<{ killed: Array<{ pid: number, name: string }>, failed: Array<{ pid: number, name: string, error: string }> }> {
  return runProcs(binDir, ['kill', `pids=${processes.map(p => (typeof p === 'number' ? Math.floor(p) : `${Math.floor(p.pid)}${p.started ? `@${Math.floor(p.started)}` : ''}`)).join(',')}`])
}

/**
 * Processes that must never be ended from a paired device: Windows itself, and the W-Link node (whose own process
 * id is checked too). Lower case, without .exe.
 */
const protectedNames = new Set(['system', 'idle', 'registry', 'smss', 'csrss', 'wininit', 'winlogon', 'services', 'lsass', 'lsaiso', 'svchost', 'fontdrvhost', 'dwm', 'memory compression', 'secure system', 'sihost', 'ctfmon', 'audiodg', 'spoolsv', 'searchindexer', 'msmpeng', 'wudfhost', 'conhost'])

/** Why a process may not be ended (Windows' own, or W-Link), or undefined. */
export function killRefusal(process: Pick<ProcessInfo, 'pid' | 'name'>, ownPids: number[]): string | undefined {
  const name = process.name.toLowerCase().replace(/\.exe$/, '')
  if (process.pid <= 4 || protectedNames.has(name))
    return `${process.name} is part of Windows: W-Link does not end it.`
  if (ownPids.includes(process.pid) || /^w-link|^wlink-/.test(name))
    return `${process.name} is W-Link itself: W-Link does not end it.`
  return undefined
}

/**
 * What to end: `targets`, and with `tree` everything started under them. Windows' own processes and W-Link are left
 * alone also when they are descendants (W-Link Node is Explorer's child when it was started from there), and so is what
 * runs under W-Link. Each comes with its start time, so an id that Windows gave to a new process meanwhile is not taken
 * for the old one.
 */
export function selectKillTargets(all: ProcessInfo[], targets: ProcessInfo[], tree: boolean, ownPids: number[]): { kill: ProcessInfo[], refused: Array<{ pid: number, name: string, error: string }> } {
  const kill = new Map<number, ProcessInfo>()
  const refused = new Map<number, { pid: number, name: string, error: string }>()
  const visit = (process: ProcessInfo, under?: string) => {
    if (kill.has(process.pid) || refused.has(process.pid))
      return
    const error = killRefusal(process, ownPids) ?? under
    if (error)
      refused.set(process.pid, { pid: process.pid, name: process.name, error })
    else
      kill.set(process.pid, process)
    if (!tree)
      return
    for (const child of all) {
      // A child is younger than its parent: process ids are used again.
      if (child.ppid === process.pid && child.pid !== process.pid && (child.started ?? 0) >= (process.started ?? 0))
        visit(child, error && `${child.name} runs under ${process.name}: W-Link does not end it.`)
    }
  }
  for (const target of targets)
    visit(target)
  return { kill: [...kill.values()], refused: [...refused.values()] }
}

/** One sample of a job: ms since the job started, CPU share of the whole machine, memory, processes, and the GPU. */
export interface JobSample {
  t: number
  cpu: number
  cpuMs: number
  memoryMB: number
  privateMB: number
  procs: number
  top?: string | null
  gpu?: number
  vramMB?: number
}

/**
 * Samples a running job until `stop`: the members of its named Job Object (or a process and its descendants) every
 * `intervalMs`. Resolves once the sampler runs; samples arrive at `onSample`.
 */
export async function sampleJob(binDir: string, target: { jobObject?: string, pid?: number }, intervalMs: number, onSample: (sample: JobSample) => void): Promise<{ stop: () => Promise<void>, jobObject: boolean }> {
  const exe = procsHelper(binDir)
  if (!exe)
    throw new Error('Job samples need the W-Link helper programs on Windows.')
  const args = ['sample', `interval=${Math.max(100, Math.round(intervalMs))}`]
  if (target.jobObject)
    args.push(`job=${target.jobObject}`)
  if (target.pid)
    args.push(`pid=${target.pid}`)
  const child = spawn(exe, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  let text = ''
  let jobObject = false
  const started = new Promise<void>((resolve) => {
    child.once('exit', () => resolve())
    child.once('error', () => resolve())
    setTimeout(resolve, 5000).unref?.()
    child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
      text += chunk
      const lines = text.split('\n')
      text = lines.pop()!
      for (const line of lines) {
        try {
          const message = JSON.parse(line) as JobSample & { start?: boolean, jobObject?: boolean }
          if (message.start) {
            jobObject = !!message.jobObject
            resolve()
          }
          else if (typeof message.t === 'number') {
            onSample(message)
          }
        }
        catch {}
      }
    })
  })
  child.stdin!.on('error', () => {})
  const exited = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null)
      return resolve()
    child.once('exit', () => resolve())
    child.once('error', () => resolve())
  })
  await started
  return {
    jobObject,
    /** Resolves once the sampler has exited (it is killed after 3 s). */
    stop: () => {
      child.stdin!.end()
      const timer = setTimeout(() => child.kill(), 3000)
      void exited.then(() => clearTimeout(timer))
      return exited
    },
  }
}

/**
 * The GPU's load and memory over time, for job samples: one `nvidia-smi -lms` for as long as any job is sampled.
 * Whole-GPU values (Windows gives no per-process GPU load to an ordinary user).
 */
export class GpuSampler {
  private child?: ReturnType<typeof spawn>
  private users = 0
  latest?: { gpu: number, vramMB: number, at: number }

  start(intervalMs: number): void {
    this.users++
    if (this.child)
      return
    const smi = nvidiaSmi()
    if (!smi)
      return
    try {
      // `-i 0`: the first GPU's lines only.
      const child = spawn(smi, ['-i', '0', '--query-gpu=utilization.gpu,memory.used', '--format=csv,noheader,nounits', `-lms=${Math.max(100, Math.round(intervalMs))}`], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
      this.child = child
      let text = ''
      child.on('error', () => {
        if (this.child === child)
          this.child = undefined
      })
      child.on('exit', () => {
        if (this.child === child)
          this.child = undefined
      })
      child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
        text += chunk
        const lines = text.split(/\r?\n/)
        text = lines.pop()!
        // One line per GPU each time: the first GPU's.
        for (const line of lines) {
          const [gpu, vram] = line.split(',').map(part => Number(part.trim()))
          if (Number.isFinite(gpu) && Number.isFinite(vram))
            this.latest = { gpu: gpu!, vramMB: vram!, at: Date.now() }
        }
      })
    }
    catch {}
  }

  stop(): void {
    this.users = Math.max(0, this.users - 1)
    if (this.users === 0 && this.child) {
      this.child.kill()
      this.child = undefined
      this.latest = undefined
    }
  }

  /** The last reading, when it is fresh. */
  now(): { gpu: number, vramMB: number } | undefined {
    return this.latest && Date.now() - this.latest.at < 5000 ? { gpu: this.latest.gpu, vramMB: this.latest.vramMB } : undefined
  }
}

/** Peaks and averages of a job's samples. */
export function summarizeSamples(samples: JobSample[]): Record<string, number | undefined> {
  if (!samples.length)
    return {}
  const peak = (pick: (s: JobSample) => number | undefined) => {
    const values = samples.map(pick).filter((v): v is number => typeof v === 'number')
    return values.length ? Math.max(...values) : undefined
  }
  const average = (pick: (s: JobSample) => number | undefined) => {
    const values = samples.map(pick).filter((v): v is number => typeof v === 'number')
    return values.length ? Math.round(values.reduce((a, b) => a + b, 0) / values.length * 10) / 10 : undefined
  }
  // The first sample has no CPU share yet (nothing to compare with).
  const busy = samples.slice(1)
  return {
    samples: samples.length,
    durationMs: samples[samples.length - 1]!.t,
    cpuPeak: busy.length ? Math.max(...busy.map(s => s.cpu)) : undefined,
    cpuAverage: busy.length ? Math.round(busy.reduce((a, s) => a + s.cpu, 0) / busy.length * 10) / 10 : undefined,
    cpuSeconds: Math.round(samples[samples.length - 1]!.cpuMs / 100) / 10,
    memoryPeakMB: peak(s => s.memoryMB),
    privatePeakMB: peak(s => s.privateMB),
    procsPeak: peak(s => s.procs),
    gpuPeak: peak(s => s.gpu),
    gpuAverage: average(s => s.gpu),
    vramPeakMB: peak(s => s.vramMB),
  }
}
