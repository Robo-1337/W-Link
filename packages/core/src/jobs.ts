import type { ChildProcess } from 'node:child_process'

import type { AgentClient } from './agent'
import type { Workspace } from './workspace'

import { EventEmitter } from 'node:events'

import process from 'node:process'

import { Buffer } from 'node:buffer'
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createWriteStream, mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { errorMessage } from './errors'
import type { JobSample } from './procs'

import { jobLauncher, jobObjectName } from './job-launcher'
import { GpuSampler, sampleJob, summarizeSamples } from './procs'
import { detectPorts } from './ports'
import { system32 } from './safe-exec'
import { metaDir, normalizeRelative } from './workspace'

/**
 * CPU and GPU Boost jobs: commands that run on the node, in a project folder, with live logs.
 *
 * Each job runs under `wlink-job.exe` in its own Windows Job Object, so cancelling it, a timeout, **Stop all**,
 * or the node app exiting ends the job's whole process tree. Output (stdout and stderr together) is kept in
 * memory for live logs and written to `<project>\.wlink\jobs\<id>.log`.
 */

export type JobState = 'queued' | 'running' | 'done' | 'failed' | 'canceled' | 'timeout'

export interface JobInfo {
  id: string
  project: string
  command: string
  /** Working folder inside the project. */
  cwd: string
  profile?: string
  label?: string
  /** Who asked: a device name, and whether an AI app did. */
  requestedBy?: string
  via?: 'app' | 'claude'
  state: JobState
  exitCode?: number | null
  queuedAt: number
  startedAt?: number
  endedAt?: number
  timeoutSec: number
  logBytes: number
  /** True when the job runs inside a Job Object (false only on the fallback path). */
  jobObject?: boolean
  /** The Windows user the job runs as: the node app's user, or the agent's (WLinkDev). */
  runAs?: string
  /** Runs on the visible desktop as the node's own user (see JobRequest.onDesktop). */
  onDesktop?: boolean
  /** Ports the job said it opened (dev servers), found in its output: the client forwards them. */
  ports?: number[]
  /** Environment variables the job was given (besides the node's own). */
  env?: Record<string, string>
  /** Windows whose title contains this stay on top while the job runs. */
  keepOnTop?: string
  /** Resource samples every this many ms (0: none); read them with `stats`. */
  sampleMs?: number
  /** How the samples find the job's processes: its Job Object (all of them), or its process tree. */
  sampledVia?: 'job-object' | 'process-tree'
}

export interface JobStartOptions {
  project: string
  command: string
  cwd?: string
  profile?: string
  label?: string
  requestedBy?: string
  via?: 'app' | 'claude'
  timeoutSec?: number
  /**
   * Run on the visible desktop, as the node's signed-in user, instead of as WLinkDev in the background: for apps
   * with windows (a game or a UI under test) that desktop access should see.
   */
  onDesktop?: boolean
  /** Extra environment variables for the job's command. */
  env?: Record<string, string>
  /** Keep windows whose title contains this on top while the job runs (needs the runner's keepOnTop option). */
  keepOnTop?: string
  /** CPU, memory, and GPU samples every this many ms (default 1000, at least 100; 0 for none). */
  sampleMs?: number
}

/** Environment variable names a job may set: no '=' and nothing odd; W-Link's own WLINK_ ones are kept. */
const envName = /^[A-Za-z_][\w.()-]{0,127}$/

/** Checks a job's extra environment variables, and returns them as strings. */
export function checkJobEnv(env: Record<string, unknown> | undefined): Record<string, string> | undefined {
  if (!env)
    return undefined
  const entries = Object.entries(env)
  if (entries.length > 100)
    throw new Error('100 environment variables at most.')
  const out: Record<string, string> = {}
  for (const [name, value] of entries) {
    if (!envName.test(name))
      throw new Error(`"${name}" is not an environment variable name W-Link passes on (letters, digits, _ . ( ) -; not starting with a digit).`)
    if (/^WLINK_/i.test(name))
      throw new Error(`${name}: the WLINK_ variables are set by W-Link.`)
    const text = String(value ?? '')
    if (text.length > 32_767 || text.includes('\0'))
      throw new Error(`The value of ${name} is too long or not text.`)
    out[name] = text
  }
  return entries.length ? out : undefined
}

/** Samples kept per job; past that, every second one is dropped, so a long job keeps its whole curve. */
const maxSamples = 20_000

const maxLogBytes = 16 * 2 ** 20
const maxJobsKept = 200

class LogBuffer {
  private buffer = Buffer.alloc(64 * 1024)
  private length = 0
  /** Bytes dropped from the front to stay under the limit, so offsets stay absolute. */
  private dropped = 0

  append(chunk: Buffer): void {
    if (this.length + chunk.length > this.buffer.length) {
      const next = Buffer.alloc(Math.min(Math.max(this.buffer.length * 2, this.length + chunk.length), maxLogBytes + chunk.length))
      this.buffer.copy(next, 0, 0, this.length)
      this.buffer = next
    }
    chunk.copy(this.buffer, this.length)
    this.length += chunk.length
    if (this.length > maxLogBytes) {
      const cut = this.length - maxLogBytes
      this.buffer.copy(this.buffer, 0, cut, this.length)
      this.length -= cut
      this.dropped += cut
    }
  }

  get total(): number {
    return this.dropped + this.length
  }

  read(offset: number, max: number): { text: string, offset: number, skipped: number } {
    const start = Math.max(offset, this.dropped)
    const from = start - this.dropped
    let end = Math.min(this.length, from + max)
    // Never cut a UTF-8 character in half: step back over continuation bytes.
    while (end < this.length && end > from && (this.buffer[end]! & 0xC0) === 0x80)
      end--
    return { text: this.buffer.subarray(from, end).toString('utf8'), offset: this.dropped + end, skipped: start - offset }
  }
}

interface RunningJob {
  info: JobInfo
  log: LogBuffer
  child?: ChildProcess
  timer?: ReturnType<typeof setTimeout>
  canceled?: JobState
  /** The end of the output so far, so an address split across two chunks is still found. */
  tail?: string
  done: Promise<void>
  finish: () => void
  /** Each with its number since the job began, which stays when older samples are thinned out. */
  samples?: Array<JobSample & { n: number }>
  sampleCount?: number
  /** Ends the sampler, the GPU reading, and the keep-on-top helper. */
  stopWatchers?: Array<() => unknown>
  /** The sampler, while it is being started. */
  starting?: Promise<unknown>
  /** The job ended: helpers that start now stop at once. */
  stopping?: boolean
}

/** A job running in the agent, shaped like a child process for the runner. */
async function agentChild(agent: AgentClient, id: string, command: string, cwd: string, env: Record<string, string>): Promise<ChildProcess> {
  const child = new EventEmitter() as ChildProcess & EventEmitter
  const stdout = new EventEmitter()
  Object.assign(child, { stdout, stderr: new EventEmitter(), pid: 1 })
  const handle = await agent.run(id, command, cwd, env, {
    data: chunk => stdout.emit('data', chunk),
    exit: code => child.emit('close', code),
    // The real process, as WLinkDev: what the job's samples follow.
    started: pid => child.emit('agent-started', pid),
  })
  child.kill = () => {
    handle.kill()
    return true
  }
  return child
}

function killTree(pid: number): Promise<void> {
  return new Promise(resolve => execFile(system32('taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve()))
}

export class JobRunner {
  private readonly jobs = new Map<string, RunningJob>()
  private readonly queue: string[] = []

  constructor(private readonly options: {
    workspace: Workspace
    /** Where W-Link's helper programs are (helper-programs.ts). */
    binDir: string
    maxConcurrent?: number
    defaultTimeoutSec?: number
    /** The node's **No limits** switch: no concurrency limit, and no time limit unless a job asks for one. */
    unlimited?: () => boolean
    onChange?: (job: JobInfo) => void
    /**
     * Where jobs run. Undefined: as the node app's own user. An agent: as the agent's user (WLinkDev); when the agent
     * cannot be reached, the job fails, and never quietly runs as the node's user instead.
     */
    runAs?: () => { agent: AgentClient, user: string, /** Throws unless the agent that answers is the right one. */ verify?: () => Promise<void> } | undefined
    /**
     * Keeps windows with this title on top until `release` (a job's keepOnTop). The node checks its Desktop access
     * switch here; without this option keepOnTop is refused.
     */
    keepOnTop?: (title: string) => Promise<{ release: () => void }>
  }) {}

  private readonly gpu = new GpuSampler()

  /** Whether background jobs run as another account (WLinkDev, through the agent) just now. */
  runsAsAgent(): boolean {
    return !!this.options.runAs?.()
  }

  /** The Job Object launcher, when it is there. */
  launcher(): string | undefined {
    return jobLauncher(this.options.binDir)
  }

  list(): JobInfo[] {
    return [...this.jobs.values()].map(job => ({ ...job.info, logBytes: job.log.total })).sort((a, b) => b.queuedAt - a.queuedAt)
  }

  get(id: string): JobInfo | undefined {
    const job = this.jobs.get(id)
    return job && { ...job.info, logBytes: job.log.total }
  }

  get active(): number {
    return [...this.jobs.values()].filter(job => job.info.state === 'running' || job.info.state === 'queued').length
  }

  async start(request: JobStartOptions): Promise<JobInfo> {
    const command = request.command.trim()
    if (!command)
      throw new Error('The command is empty.')
    if (command.length > 8000)
      throw new Error('The command is too long (8000 characters at most).')
    // Checks the project and the folder (inside the project) before anything runs.
    const cwd = normalizeRelative(request.cwd ?? '')
    await this.options.workspace.resolve(request.project, cwd)
    const env = checkJobEnv(request.env)
    const keepOnTop = request.keepOnTop?.trim() || undefined
    if (keepOnTop && !this.options.keepOnTop)
      throw new Error('This node cannot keep windows on top.')
    if (keepOnTop && keepOnTop.length > 200)
      throw new Error('keepOnTop is part of a window title: 200 characters at most.')
    const sampleMs = request.sampleMs === 0 ? 0 : Math.min(Math.max(Math.round(request.sampleMs ?? 1000), 100), 60_000)
    const id = `${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}-${randomBytes(3).toString('hex')}`
    let finish!: () => void
    const done = new Promise<void>(resolve => (finish = resolve))
    const job: RunningJob = {
      info: {
        id,
        project: request.project,
        command,
        cwd,
        profile: request.profile,
        label: request.label,
        requestedBy: request.requestedBy,
        via: request.via,
        onDesktop: request.onDesktop || undefined,
        env,
        keepOnTop,
        sampleMs: process.platform === 'win32' ? sampleMs : 0,
        state: 'queued',
        queuedAt: Date.now(),
        // 0: no time limit (No limits on, and the job did not ask for one).
        timeoutSec: request.timeoutSec ?? (this.options.unlimited?.() ? 0 : this.options.defaultTimeoutSec ?? 4 * 3600),
        logBytes: 0,
      },
      log: new LogBuffer(),
      done,
      finish,
    }
    this.jobs.set(id, job)
    this.trim()
    this.queue.push(id)
    this.options.onChange?.({ ...job.info })
    void this.pump()
    return { ...job.info }
  }

  private trim() {
    const finished = [...this.jobs.values()].filter(job => job.info.endedAt).sort((a, b) => a.info.queuedAt - b.info.queuedAt)
    while (this.jobs.size > maxJobsKept && finished.length)
      this.jobs.delete(finished.shift()!.info.id)
  }

  private async pump() {
    const running = [...this.jobs.values()].filter(job => job.info.state === 'running').length
    if (!this.options.unlimited?.() && running >= (this.options.maxConcurrent ?? 2))
      return
    const id = this.queue.shift()
    if (!id)
      return
    const job = this.jobs.get(id)
    if (!job || job.info.state !== 'queued')
      return void this.pump()
    // Taken now, before any await, so jobs started at the same moment respect the limit.
    job.info.state = 'running'
    void this.pump()
    try {
      await this.launch(job)
    }
    catch (error) {
      // Such as a log folder that cannot be made: the job must not stay "running" for ever.
      if (!job.info.endedAt)
        this.end(job, 'failed', null, `[W-Link] Could not start: ${errorMessage(error)}\n`)
    }
  }

  private async launch(job: RunningJob) {
    const { info, log } = job
    const cwd = await this.options.workspace.resolve(info.project, info.cwd).catch(() => undefined)
    if (!cwd) {
      this.end(job, 'failed', null, 'The project folder is gone.\n')
      return
    }
    const logDir = await this.options.workspace.resolve(info.project, `${metaDir}/jobs`)
    mkdirSync(logDir, { recursive: true })
    const file = createWriteStream(join(logDir, `${info.id}.log`))
    // The log file is a copy. When it cannot be written (a full disk, say), the job goes on with its log in memory.
    let fileFailed = false
    file.on('error', (error) => {
      if (!fileFailed)
        log.append(Buffer.from(`\n[W-Link] The log file cannot be written: ${errorMessage(error)}\n`))
      fileFailed = true
    })
    /** Ends the log file, then the job; also when the file already failed (its end would never be called back). */
    const closeLog = (then: () => void) => {
      if (fileFailed)
        return then()
      let done = false
      const once = () => {
        if (!done) {
          done = true
          then()
        }
      }
      file.once('error', once)
      file.end(once)
    }
    const write = (chunk: Buffer) => {
      log.append(chunk)
      if (!fileFailed)
        file.write(chunk)
      const text = (job.tail ?? '') + chunk.toString('utf8')
      job.tail = text.slice(-200)
      const ports = detectPorts(text).filter(port => !info.ports?.includes(port))
      if (ports.length && (info.ports?.length ?? 0) < 8) {
        info.ports = [...info.ports ?? [], ...ports].slice(0, 8)
        this.options.onChange?.({ ...info, logBytes: log.total })
      }
    }
    write(Buffer.from(`> ${info.command}\n`))

    // UTF-8 output from cmd and most tools, instead of the console's old code page.
    // By full path: cmd looks in the project folder first.
    const commandLine = `${system32('chcp.com')} 65001 >nul & ${info.command}`
    // The job's own variables first: W-Link's (job id, UTF-8 for Python) on top of them.
    const jobEnv = { ...info.env, WLINK_JOB_ID: info.id, WLINK_PROJECT: info.project, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' }
    const remote = info.onDesktop ? undefined : this.options.runAs?.()
    let launcher: string | undefined
    let child: ChildProcess
    try {
      if (remote) {
        await remote.verify?.()
        child = await agentChild(remote.agent, info.id, commandLine, cwd, jobEnv)
        info.runAs = remote.user
        launcher = 'agent'
      }
      else {
        launcher = jobLauncher(this.options.binDir)
        const env = { ...process.env, ...jobEnv }
        child = launcher
          ? spawn(launcher, [], { cwd, env: { ...env, WLINK_JOB_COMMAND: commandLine, WLINK_PARENT_PID: String(process.pid) }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
          : spawn(system32('cmd.exe'), ['/d', '/s', '/c', `"${commandLine}"`], { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], windowsVerbatimArguments: true })
        info.runAs = process.env.USERNAME
      }
    }
    catch (error) {
      write(Buffer.from(`[W-Link] Could not start: ${errorMessage(error)}\n`))
      closeLog(() => this.end(job, 'failed', null))
      return
    }
    job.child = child
    info.jobObject = !!launcher
    if (job.canceled) {
      // Canceled while it was starting.
      child.kill()
    }
    info.state = 'running'
    info.startedAt = Date.now()
    this.options.onChange?.({ ...info })
    this.watch(job, child, launcher, write)
    child.stdout!.on('data', write)
    child.stderr!.on('data', write)
    if (info.timeoutSec > 0)
      job.timer = setTimeout(() => void this.stop(job, 'timeout'), info.timeoutSec * 1000)
    child.on('error', (error) => {
      write(Buffer.from(`\n[W-Link] ${errorMessage(error)}\n`))
      // The process never started, so no 'close' follows.
      if (!child.pid && !job.info.endedAt) {
        clearTimeout(job.timer)
        closeLog(() => this.end(job, 'failed', null))
      }
    })
    child.on('close', (rawCode) => {
      if (job.info.endedAt)
        return
      // Windows exit codes are 32-bit; a negative one (ffmpeg's -40) arrives as 4294967256.
      const code = rawCode !== null && rawCode > 0x7FFFFFFF ? rawCode - 0x100000000 : rawCode
      clearTimeout(job.timer)
      const state: JobState = job.canceled ?? (code === 0 ? 'done' : 'failed')
      const note = job.canceled === 'timeout' ? `\n[W-Link] Stopped after ${info.timeoutSec} s (timeout).\n` : job.canceled === 'canceled' ? '\n[W-Link] Canceled.\n' : `\n[W-Link] Exit code ${code}.\n`
      write(Buffer.from(note))
      // The job counts as ended once its log file is closed and its helpers (samples, keep on top) have exited, so
      // its folder can be moved or deleted at once.
      void this.stopWatchers(job).then(() => closeLog(() => this.end(job, state, code)))
    })
  }

  /** Starts what runs alongside a job: its resource samples, and windows kept on top. */
  private watch(job: RunningJob, child: ChildProcess, launcher: string | undefined, write: (chunk: Buffer) => void): void {
    const { info } = job
    job.stopWatchers = []
    const stillRunning = () => !info.endedAt && !job.stopping
    if (info.keepOnTop && this.options.keepOnTop) {
      this.options.keepOnTop(info.keepOnTop).then((keeper) => {
        if (stillRunning())
          job.stopWatchers!.push(keeper.release)
        else
          keeper.release()
      }, error => write(Buffer.from(`[W-Link] Cannot keep "${info.keepOnTop}" on top: ${errorMessage(error)}\n`)))
    }
    if (!info.sampleMs)
      return
    job.samples = []
    const startedAt = info.startedAt ?? Date.now()
    const begin = (target: { jobObject?: string, pid?: number }) => {
      this.gpu.start(info.sampleMs!)
      const stopGpu = () => this.gpu.stop()
      job.stopWatchers!.push(stopGpu)
      job.starting = sampleJob(this.options.binDir, target, info.sampleMs!, (sample) => {
        const gpu = this.gpu.now()
        const samples = job.samples!
        job.sampleCount = (job.sampleCount ?? 0) + 1
        samples.push({ ...sample, n: job.sampleCount - 1, t: Date.now() - startedAt, ...(gpu ? { gpu: gpu.gpu, vramMB: gpu.vramMB } : {}) })
        if (samples.length > maxSamples)
          job.samples = samples.filter((_, i) => i % 2 === 0)
      }).then((sampler) => {
        info.sampledVia = sampler.jobObject ? 'job-object' : 'process-tree'
        if (stillRunning())
          job.stopWatchers!.push(sampler.stop)
        else
          return sampler.stop()
      }, () => {})
    }
    if (launcher === 'agent')
      child.once('agent-started', (pid: number) => stillRunning() && begin({ pid }))
    else if (launcher)
      begin({ jobObject: jobObjectName(info.id), pid: child.pid })
    else if (child.pid)
      begin({ pid: child.pid })
  }

  /** A job's resource samples from sample `from` on, with peaks and averages of all of them. */
  stats(id: string, from = 0): { id: string, state: JobState, sampleMs: number, via?: string, columns: string[], samples: Array<Array<number | string | null>>, next: number, summary: Record<string, number | undefined> } {
    const job = this.jobs.get(id)
    if (!job)
      throw new Error(`There is no job ${id}.`)
    const samples = job.samples ?? []
    const columns = ['t', 'cpu', 'memoryMB', 'privateMB', 'procs', 'gpu', 'vramMB', 'top']
    return {
      id,
      state: job.info.state,
      sampleMs: job.info.sampleMs ?? 0,
      via: job.info.sampledVia,
      columns,
      samples: samples.filter(s => s.n >= from).map(s => [s.t, s.cpu, s.memoryMB, s.privateMB, s.procs, s.gpu ?? null, s.vramMB ?? null, s.top ?? null]),
      next: job.sampleCount ?? 0,
      summary: summarizeSamples(samples),
    }
  }

  /** Ends a job's helpers; resolves once they exited (at most a few seconds). */
  private async stopWatchers(job: RunningJob): Promise<void> {
    job.stopping = true
    const waits: unknown[] = []
    // A sampler still starting is stopped as soon as it runs (see watch), and waited for here.
    if (job.starting)
      waits.push(job.starting)
    for (const stop of job.stopWatchers?.splice(0) ?? []) {
      try {
        waits.push(stop())
      }
      catch {}
    }
    await Promise.race([Promise.all(waits.map(w => Promise.resolve(w).catch(() => {}))), new Promise(resolve => setTimeout(resolve, 4000))])
  }

  private end(job: RunningJob, state: JobState, code: number | null, note?: string) {
    if (note)
      job.log.append(Buffer.from(note))
    void this.stopWatchers(job)
    job.info.state = state
    job.info.exitCode = code
    job.info.endedAt = Date.now()
    job.child = undefined
    job.finish()
    this.options.onChange?.({ ...job.info, logBytes: job.log.total })
    void this.pump()
  }

  private async stop(job: RunningJob, reason: 'canceled' | 'timeout') {
    if (job.info.state === 'queued') {
      job.canceled = reason
      this.end(job, reason, null, reason === 'canceled' ? '[W-Link] Canceled before it started.\n' : '')
      return
    }
    if (job.info.state !== 'running')
      return
    job.canceled = reason
    if (!job.child) {
      // Still starting: launch() sees `canceled` and ends it right after the process exists.
      await Promise.race([job.done, new Promise(resolve => setTimeout(resolve, 5000))])
      return
    }
    const pid = job.child.pid
    // With the launcher, ending it closes the Job Object, and Windows ends every process in the job.
    // Without it, taskkill /T ends the tree it can still see.
    if (job.info.jobObject)
      job.child.kill()
    else if (pid)
      await killTree(pid)
    await Promise.race([job.done, new Promise(resolve => setTimeout(resolve, 5000))])
  }

  /** Reads the log from `offset` (bytes). `done` is true once the job ended and everything was read. */
  logs(id: string, offset = 0, max = 256 * 1024): { id: string, text: string, offset: number, state: JobState, exitCode?: number | null, done: boolean, skipped: number } {
    const job = this.jobs.get(id)
    if (!job)
      throw new Error(`There is no job ${id}.`)
    const part = job.log.read(offset, Math.min(Math.max(max, 1024), 2 * 2 ** 20))
    const ended = !!job.info.endedAt
    return { id, text: part.text, offset: part.offset, state: job.info.state, exitCode: job.info.exitCode, done: ended && part.offset >= job.log.total, skipped: part.skipped }
  }

  async cancel(id: string): Promise<JobInfo> {
    const job = this.jobs.get(id)
    if (!job)
      throw new Error(`There is no job ${id}.`)
    await this.stop(job, 'canceled')
    return { ...job.info, logBytes: job.log.total }
  }

  /** Stop all: cancels every queued and running job and waits until they ended. */
  async stopAll(): Promise<number> {
    const active = [...this.jobs.values()].filter(job => job.info.state === 'queued' || job.info.state === 'running')
    this.queue.length = 0
    await Promise.all(active.map(job => this.stop(job, 'canceled')))
    return active.length
  }

  /** Waits for a job to end, for tests and for short commands. */
  async wait(id: string, timeoutMs = 60_000): Promise<JobInfo> {
    const job = this.jobs.get(id)
    if (!job)
      throw new Error(`There is no job ${id}.`)
    await Promise.race([job.done, new Promise(resolve => setTimeout(resolve, timeoutMs))])
    return { ...job.info, logBytes: job.log.total }
  }
}
