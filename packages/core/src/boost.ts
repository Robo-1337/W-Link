import type { AuditLog } from './audit'
import type { BoostRequest } from './commands'
import type { KnownDevice } from './devices'
import type { JobRunner } from './jobs'
import type { Transfers } from './transfers'
import type { Workspace } from './workspace'

import type { Duplex } from 'node:stream'

import process from 'node:process'

import { Buffer } from 'node:buffer'
import { rm } from 'node:fs/promises'
import { dirname } from 'node:path'

import { errorMessage } from './errors'
import { checkFileLimit, checkRoom } from './file-limit'
import { answerPieces, pieceBytes, PieceReceiver, pieceWindow, takePieces } from './file-pieces'
import { ConnectionLost, FileReceiver, sendFile } from './file-stream'
import { shortFingerprint } from './identity'
import { killProcesses, listProcesses, selectKillTargets } from './procs'
import { system32 } from './safe-exec'
import { peIdentity, readSystemFile } from './system-files'
import { readToolchain } from './toolchain'

/** What the node owner is asked to approve before a job starts, when approvals are on. */
export interface ApprovalRequest {
  device: string
  via: 'app' | 'claude'
  project: string
  command: string
  cwd: string
  /** Extra environment variables the job asks for. */
  env?: Record<string, string>
  /** On the visible desktop, as the node's own user. */
  onDesktop?: boolean
  timeoutSec?: number
  /** Whether it runs as another account than the node's user: WLinkDev, an administrator. */
  asAgent?: boolean
}

/** A streamed transfer's request, sealed in the upgrade request (see BoostHost.stream). */
export interface StreamRequest {
  op: 'put' | 'get'
  project: string
  path: string
  /** put: the file's size and SHA-256. */
  size: number
  hash?: string
  /** get: what the whole Get files will fetch, for the node's progress bar. */
  expect?: { bytes: number, files: number }
  /** put by an upload, not a sync: a later sync leaves it alone. */
  upload?: boolean
  /** get: where to start. put: the transfer's name, to go on after its connection broke. */
  offset?: number
  resume?: string
  cancel?: boolean
  via?: 'app' | 'claude'
}

/** A file that is coming in. */
interface Incoming {
  target: { rel: string, file: string, partial: string }
  receiver: FileReceiver
  /** Its connection just now, and the work on it. */
  socket?: Duplex
  busy?: Promise<void>
  done?: boolean
  forget?: ReturnType<typeof setTimeout>
}

/** A file that is coming in over several connections. */
interface SharedIncoming {
  target: { rel: string, file: string, partial: string }
  receiver: PieceReceiver
  sockets: Set<Duplex>
  answer?: { ok: boolean, error?: string }
  done?: boolean
  dropped?: boolean
  forget?: ReturnType<typeof setTimeout>
}

export interface PiecesRequest {
  op: 'pieces'
  direction: 'get' | 'put'
  project: string
  path: string
  size: number
  hash?: string
  expect?: { bytes: number, files: number }
  upload?: boolean
  resume?: string
  cancel?: boolean
  via?: 'app' | 'claude'
}

/** How long a broken upload may come back. */
const keepIncomingMs = 10 * 60_000

export interface BoostHostOptions {
  workspace: Workspace
  jobs: JobRunner
  /** The node's **CPU/GPU Boost** switch. Read on every request. */
  enabled: () => boolean
  /** The node's **AI Access** switch. */
  claudeAccess: () => boolean
  /** Whether `git push` may run. Off unless the node owner turns it on. */
  allowPush?: () => boolean
  /** Asks the node owner before a job runs. Without it, jobs run without asking. */
  approve?: (request: ApprovalRequest) => Promise<boolean>
  /** Whether the owner is asked before each job just now. Then nothing else may run a project's programs either (git hooks). */
  asksFirst?: () => boolean
  audit?: AuditLog
  /** Progress of files coming in and going out, for the node window. */
  transfers?: Transfers
  /** The largest file that may come in or go out, in bytes. Undefined: no limit. Read on every request. */
  maxFileBytes?: () => number | undefined
  /** Where W-Link's helper programs are (proc-list, proc-kill). */
  binDir?: string
}

/** Commands that only poll, and would flood the audit log if each one were recorded. */
const quiet = new Set(['jobs', 'job-logs', 'job-stats', 'toolchain', 'projects', 'changed', 'live-changes'])

/**
 * The node side of CPU/GPU Boost and of the remote development tools for AI apps: one handler for every Boost command.
 * The node server checks the switches before it calls `handle`.
 */
export class BoostHost {
  constructor(public options: BoostHostOptions) {}

  /**
   * A streamed file (see node-server's /v1/stream): `put` receives exactly `size` raw bytes into the project and
   * checks them against `hash`; `get` sends a one-line JSON header with the size, then the raw bytes. The bytes go
   * straight through the pinned TLS connection, without base64 or per-chunk requests: several times faster for
   * large files. Answers 101 itself, or throws before anything was written to the socket.
   */
  async stream(ask: StreamRequest, device: KnownDevice, socket: Duplex, head: Buffer): Promise<void> {
    const { workspace } = this.options
    const switching = 'HTTP/1.1 101 Switching Protocols\r\nupgrade: wlink-stream\r\nconnection: Upgrade\r\n\r\n'
    if (ask.op === 'get') {
      const { file, size } = await workspace.downloadTarget(ask.project, ask.path)
      this.checkSize(ask.path, size)
      this.record(device, { cmd: 'file-get', project: ask.project, path: ask.path, offset: 0, via: ask.via }, `${ask.project}/${ask.path} (streamed, ${size} bytes)`)
      const id = this.transferId(device, ask.project, 'send')
      const info = { direction: 'send' as const, label: `Sending ${ask.project}`, device: device.name }
      if (ask.expect && !this.options.transfers?.has(id))
        this.options.transfers?.begin(id, { ...info, totalBytes: ask.expect.bytes, totalFiles: ask.expect.files })
      const from = ask.offset ?? 0
      if (from > size)
        throw new Error(`"${ask.path}" changed while it was being sent. Try again.`)
      socket.on('error', () => {})
      socket.write(switching)
      socket.write(`${JSON.stringify({ size, offset: from || undefined })}\n`)
      try {
        // The size that was announced, also when the file is still growing.
        await sendFile(socket, file, from, size, n => this.options.transfers?.progress(id, n, false, info))
        this.options.transfers?.progress(id, 0, true, info)
        socket.end()
      }
      catch {
        // Cut off: the client sees that it is not whole, and goes on with another connection.
        socket.destroy()
      }
      return
    }
    // The same transfer again, after its connection broke (here, or only seen there): it goes on where it stopped.
    const key = ask.resume && JSON.stringify([device.fingerprint, ask.project, ask.path, ask.size, ask.hash, ask.resume])
    let entry = key ? this.incoming.get(key) : undefined
    while (entry?.busy) {
      entry.socket?.destroy()
      await entry.busy
      entry = this.incoming.get(key!)
    }
    if (ask.cancel) {
      if (entry)
        await this.drop(entry, key!)
      socket.end(switching)
      return
    }
    if (!entry) {
      this.checkSize(ask.path, ask.size)
      const target = await workspace.uploadTarget(ask.project, ask.path)
      await checkRoom(dirname(target.file), ask.path, ask.size)
      entry = { target, receiver: await FileReceiver.open(target.partial, ask.size) }
      if (key)
        this.incoming.set(key, entry)
    }
    const incoming = entry
    clearTimeout(incoming.forget)
    incoming.socket = socket
    socket.on('error', () => {})
    socket.write(switching.replace(/\r\n$/, `x-wlink-offset: ${incoming.receiver.offset}\r\n\r\n`))
    incoming.busy = this.takeIn(ask, incoming, key, device, socket, head).finally(() => {
      incoming.busy = undefined
      incoming.socket = undefined
    })
    await incoming.busy
  }

  /** Uploads whose connection may come back (`resume`), and those that are done, for a client that did not hear it. */
  private readonly incoming = new Map<string, Incoming>()

  /** Receives a file over one connection, and puts it in place when it is whole. */
  private async takeIn(ask: StreamRequest, entry: Incoming, key: string | undefined, device: KnownDevice, socket: Duplex, head: Buffer): Promise<void> {
    const { workspace } = this.options
    const { target, receiver } = entry
    const id = this.transferId(device, ask.project, 'receive')
    const info = { direction: 'receive' as const, label: `Receiving ${ask.project}`, device: device.name }
    const forget = () => this.drop(entry, key)
    const keep = () => {
      entry.forget = setTimeout(() => void forget(), keepIncomingMs)
      entry.forget.unref()
    }
    try {
      if (!entry.done) {
        await receiver.receive(socket, head, n => this.options.transfers?.progress(id, n, false, info))
        const hash = await receiver.finish()
        await workspace.commitUpload(target, receiver.offset, hash, { size: ask.size, hash: ask.hash ?? '' })
        entry.done = true
        if (ask.upload)
          await workspace.forgetSynced(ask.project, target.rel)
        this.options.transfers?.progress(id, 0, true, info)
        this.record(device, { cmd: 'file-put', project: ask.project, path: ask.path, offset: 0, data: '', done: { size: ask.size, hash: ask.hash ?? '' }, via: ask.via }, `${ask.project}/${target.rel} (streamed, ${ask.size} bytes)`)
      }
      if (key)
        keep()
      socket.end(`${JSON.stringify({ ok: true })}\n`)
    }
    catch (error) {
      if (error instanceof ConnectionLost && key) {
        keep()
        return
      }
      await forget()
      socket.end(`${JSON.stringify({ ok: false, error: errorMessage(error) })}\n`)
    }
  }

  /** Drops what broken uploads left, for example when the app ends. */
  async dropIncoming(): Promise<void> {
    for (const [key, opening] of [...this.shared]) {
      const entry = await opening.catch(() => undefined)
      entry?.sockets.forEach(socket => socket.destroy())
      if (entry)
        await this.dropShared(key, entry)
    }
    for (const [key, entry] of [...this.incoming]) {
      entry.socket?.destroy()
      await entry.busy?.catch(() => {})
      await this.drop(entry, key)
    }
  }

  private async drop(entry: Incoming, key: string | undefined): Promise<void> {
    if (key)
      this.incoming.delete(key)
    clearTimeout(entry.forget)
    if (!entry.done) {
      await entry.receiver.close()
      await rm(entry.target.partial, { force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
    }
  }

  /** One of the connections that carry one file together (file-pieces.ts). */
  async pieces(ask: PiecesRequest, device: KnownDevice, socket: Duplex, head: Buffer): Promise<void> {
    const { workspace } = this.options
    const switching = 'HTTP/1.1 101 Switching Protocols\r\nupgrade: wlink-stream\r\nconnection: Upgrade\r\n\r\n'
    if (ask.direction === 'get') {
      const { file, size, modified } = await workspace.downloadTarget(ask.project, ask.path)
      this.checkSize(ask.path, size)
      const id = this.transferId(device, ask.project, 'send')
      const info = { direction: 'send' as const, label: `Sending ${ask.project}`, device: device.name }
      if (ask.expect && !this.options.transfers?.has(id))
        this.options.transfers?.begin(id, { ...info, totalBytes: ask.expect.bytes, totalFiles: ask.expect.files })
      // Several connections, one file: recorded once, and done when all of it went.
      const key = `${id} ${ask.path} ${size} ${modified}`
      const now = Date.now()
      for (const [other, going] of this.going) {
        if (!going.connections && now - going.at > 10_000)
          this.going.delete(other)
      }
      let going = this.going.get(key)
      if (!going) {
        this.going.set(key, going = { sent: 0, connections: 0, at: now })
        this.record(device, { cmd: 'file-get', project: ask.project, path: ask.path, offset: 0, via: ask.via }, `${ask.project}/${ask.path} (streamed over several connections, ${size} bytes)`)
      }
      const goingFile = going
      goingFile.connections++
      socket.on('error', () => {})
      socket.write(switching)
      socket.write(`${JSON.stringify({ size, modified })}\n`)
      await answerPieces(socket, head, file, size, (n) => {
        // A piece can go twice: no more than the file is counted.
        const more = Math.min(n, size - goingFile.sent)
        if (!more)
          return
        goingFile.sent += more
        this.options.transfers?.progress(id, more, goingFile.sent === size, info)
      }).catch(() => {})
      goingFile.connections--
      goingFile.at = Date.now()
      return
    }
    if (!ask.resume || !ask.hash)
      throw new Error('The stream request is invalid.')
    const key = JSON.stringify([device.fingerprint, ask.project, ask.path, ask.size, ask.hash, ask.resume])
    if (ask.cancel) {
      const entry = await this.shared.get(key)?.catch(() => undefined)
      if (entry)
        await this.dropShared(key, entry)
      socket.end(switching)
      return
    }
    let opening = this.shared.get(key)
    if (!opening) {
      opening = this.openShared(ask, key, device)
      this.shared.set(key, opening)
      opening.catch(() => this.shared.delete(key))
    }
    const entry = await opening
    clearTimeout(entry.forget)
    entry.sockets.add(socket)
    socket.on('error', () => {})
    socket.write(switching)
    socket.write(`${JSON.stringify({ next: entry.receiver.next, window: pieceWindow, ...entry.answer })}\n`)
    await takePieces(socket, head, entry.receiver)
    entry.sockets.delete(socket)
    if (!entry.sockets.size) {
      entry.forget = setTimeout(() => void this.dropShared(key, entry), keepIncomingMs)
      entry.forget.unref()
    }
  }

  /** Files that go out over several connections. */
  private readonly going = new Map<string, { sent: number, connections: number, at: number }>()
  /** Files that come over several connections, by their transfer. */
  private readonly shared = new Map<string, Promise<SharedIncoming>>()

  private async openShared(ask: PiecesRequest, key: string, device: KnownDevice): Promise<SharedIncoming> {
    const { workspace } = this.options
    this.checkSize(ask.path, ask.size)
    const target = await workspace.uploadTarget(ask.project, ask.path)
    await checkRoom(dirname(target.file), ask.path, ask.size)
    const receiver = await PieceReceiver.open(target.partial, ask.size)
    const entry: SharedIncoming = { target, receiver, sockets: new Set() }
    const id = this.transferId(device, ask.project, 'receive')
    const info = { direction: 'receive' as const, label: `Receiving ${ask.project}`, device: device.name }
    const say = (value: object) => entry.sockets.forEach(socket => socket.write(`${JSON.stringify(value)}\n`))
    let told = 0
    let ending = false
    const end = async () => {
      try {
        if (receiver.failed)
          throw receiver.failed
        await workspace.commitUpload(target, ask.size, await receiver.finish(), { size: ask.size, hash: ask.hash! })
        entry.done = true
        if (ask.upload)
          await workspace.forgetSynced(ask.project, target.rel)
        this.options.transfers?.progress(id, 0, true, info)
        this.record(device, { cmd: 'file-put', project: ask.project, path: ask.path, offset: 0, data: '', done: { size: ask.size, hash: ask.hash! }, via: ask.via }, `${ask.project}/${target.rel} (streamed over several connections, ${ask.size} bytes)`)
        entry.answer = { ok: true }
      }
      catch (error) {
        entry.answer = { ok: false, error: errorMessage(error) }
      }
      say(entry.answer)
      if (!entry.done)
        await this.dropShared(key, entry)
    }
    receiver.onChange = () => {
      if (receiver.next > told) {
        this.options.transfers?.progress(id, Math.min(ask.size, receiver.next * pieceBytes) - told * pieceBytes, false, info)
        told = receiver.next
        say({ next: told })
      }
      if (!ending && !entry.dropped && (receiver.failed || receiver.next === receiver.count)) {
        ending = true
        void end()
      }
    }
    return entry
  }

  private async dropShared(key: string, entry: SharedIncoming): Promise<void> {
    this.shared.delete(key)
    clearTimeout(entry.forget)
    if (entry.done || entry.dropped)
      return
    entry.dropped = true
    await entry.receiver.close()
    await rm(entry.target.partial, { force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
  }

  private transferId(device: KnownDevice, project: string, direction: 'receive' | 'send'): string {
    return `${device.fingerprint}:${project}:${direction}`
  }

  /** The owner's own limit, when there is one. */
  private checkSize(path: string, size: number): void {
    checkFileLimit(path, size, this.options.maxFileBytes?.(), 'the node')
  }

  private binDir(): string {
    if (!this.options.binDir)
      throw new Error('Process tools are not available on this node.')
    return this.options.binDir
  }

  /** Why a request may not run now, or undefined when it may. */
  refusal(via: 'app' | 'claude' | undefined): string | undefined {
    if (!this.options.enabled())
      return 'CPU/GPU Boost is off on the node. Turn it on in W-Link Node.'
    if (via === 'claude' && !this.options.claudeAccess())
      return 'AI Access is off on the node. Turn it on in W-Link Node.'
    return undefined
  }

  private record(device: KnownDevice, request: BoostRequest, detail: string) {
    if (quiet.has(request.cmd))
      return
    if (request.cmd === 'file-put' && !request.done)
      return
    if (request.cmd === 'file-get' && request.offset > 0)
      return
    this.options.audit?.record({ action: request.cmd, device: `${device.name} (${shortFingerprint(device.fingerprint)})${request.via === 'claude' ? ' via AI' : ''}`, detail })
  }

  async handle(request: BoostRequest, device: KnownDevice): Promise<unknown> {
    const { workspace, jobs } = this.options
    switch (request.cmd) {
      case 'toolchain':
        return { tools: await readToolchain(request.refresh), workspace: workspace.root }
      case 'projects':
        return { root: workspace.root, projects: await workspace.projects() }
      case 'project-create':
        this.record(device, request, request.project)
        return workspace.createProject(request.project)
      case 'list':
        this.record(device, request, `${request.project}/${request.path ?? ''}`)
        return { entries: await workspace.list(request.project, request.path) }
      case 'read':
        this.record(device, request, `${request.project}/${request.path}`)
        return workspace.read(request.project, request.path, { offset: request.offset, limit: request.limit })
      case 'write':
        this.checkSize(request.path, Buffer.byteLength(request.content))
        this.record(device, request, `${request.project}/${request.path} (${Buffer.byteLength(request.content)} bytes)`)
        return workspace.write(request.project, request.path, request.content)
      case 'edit':
        this.record(device, request, `${request.project}/${request.path}`)
        return workspace.edit(request.project, request.path, request.oldText, request.newText, request.replaceAll)
      case 'search':
        this.record(device, request, `${request.project}: ${request.pattern}`)
        return workspace.search(request.project, request.pattern, { path: request.path, glob: request.glob, ignoreCase: request.ignoreCase, maxResults: request.maxResults })
      case 'git':
        this.record(device, request, `${request.project}: git ${request.command} ${(request.args ?? []).join(' ')}`.slice(0, 300))
        return workspace.git(request.project, request.command, request.args, this.options.allowPush?.() ?? false, !(this.options.asksFirst?.() ?? false))
      case 'changed':
        return { base: '', files: await workspace.changedSince(request.project, request.since) }
      case 'live-changes':
        return workspace.liveChanges(request.project, request.cursor, request.check)
      case 'file-delete':
        this.record(device, request, `${request.project}/${request.path}`)
        return workspace.removeFile(request.project, request.path, request.expect, request.folder)
      case 'folder-create':
        this.record(device, request, `${request.project}/${request.path}`)
        return workspace.createFolder(request.project, request.path)
      case 'manifest':
        this.record(device, request, `${request.project}/${request.path ?? ''}`)
        return workspace.manifestAt(request.project, request.path)
      case 'sync-plan': {
        const plan = await workspace.syncPlan(request.project, request.files, request.removeMissing ?? true, request.keep)
        this.record(device, request, `${request.project}: ${request.files.length} files, ${plan.need.length} to send, ${plan.removed.length} removed${plan.kept.length ? `, ${plan.kept.length} kept (changed on the node)` : ''}`)
        if (plan.need.length) {
          const need = new Set(plan.need)
          const totalBytes = request.files.reduce((sum, file) => sum + (need.has(file.path) ? file.size : 0), 0)
          this.options.transfers?.begin(this.transferId(device, request.project, 'receive'), { direction: 'receive', label: `Receiving ${request.project}`, device: device.name, totalBytes, totalFiles: plan.need.length })
        }
        return plan
      }
      case 'file-put': {
        const data = Buffer.from(request.data, 'base64')
        this.checkSize(request.path, Math.max(request.offset + data.length, request.done?.size ?? 0))
        const result = await workspace.putChunk(request.project, request.path, request.offset, data, request.done)
        if (result.complete && request.upload)
          await workspace.forgetSynced(request.project, result.path)
        this.record(device, request, `${request.project}/${request.path} (${request.done?.size ?? 0} bytes)`)
        this.options.transfers?.progress(this.transferId(device, request.project, 'receive'), data.length, !!request.done, { direction: 'receive', label: `Receiving ${request.project}`, device: device.name })
        return result
      }
      case 'file-get': {
        this.record(device, request, `${request.project}/${request.path}`)
        const chunk = await workspace.getChunk(request.project, request.path, request.offset, request.length ?? 2 * 1024 * 1024)
        this.checkSize(request.path, chunk.size)
        const id = this.transferId(device, request.project, 'send')
        const info = { direction: 'send' as const, label: `Sending ${request.project}`, device: device.name }
        if (request.expect && !this.options.transfers?.has(id))
          this.options.transfers?.begin(id, { ...info, totalBytes: request.expect.bytes, totalFiles: request.expect.files })
        this.options.transfers?.progress(id, chunk.data.length, chunk.eof || chunk.data.length === 0, info)
        return { data: chunk.data.toString('base64'), size: chunk.size, eof: chunk.eof }
      }
      case 'job-run': {
        const via = request.via ?? 'app'
        if (this.options.approve) {
          const allowed = await this.options.approve({ device: device.name, via, project: request.project, command: request.command, cwd: request.cwd ?? '', env: request.env, onDesktop: request.onDesktop, timeoutSec: request.timeoutSec, asAgent: !request.onDesktop && jobs.runsAsAgent() })
          if (!allowed) {
            this.options.audit?.record({ action: 'job-denied', device: device.name, detail: `${request.project}: ${request.command}`.slice(0, 500) })
            throw new Error('The node owner did not approve this job.')
          }
        }
        const job = await jobs.start({ project: request.project, command: request.command, cwd: request.cwd, profile: request.profile, label: request.label, timeoutSec: request.timeoutSec, requestedBy: device.name, via, onDesktop: request.onDesktop, env: request.env, keepOnTop: request.keepOnTop, sampleMs: request.sampleMs })
        const env = job.env ? ` (env ${Object.entries(job.env).map(([k, v]) => `${k}=${v}`).join(' ')})` : ''
        this.record(device, request, `${job.id} in ${request.project}: ${request.command}${env}${job.keepOnTop ? ` (keeps "${job.keepOnTop}" on top)` : ''}`.slice(0, 800))
        return job
      }
      case 'job-stats':
        return jobs.stats(request.id, request.from ?? 0)
      case 'proc-list': {
        const { cores, processes } = await listProcesses(this.binDir())
        const want = request.name?.toLowerCase()
        const found = processes.filter(p => !want || p.name.toLowerCase().includes(want)).sort((a, b) => b.memoryMB - a.memoryMB)
        this.record(device, request, want ? `named like "${request.name}": ${found.length}` : `${found.length} processes`)
        return { cores, count: found.length, processes: found.slice(0, request.max ?? 300) }
      }
      case 'proc-kill': {
        if (!request.name && !request.pid)
          throw new Error('Name the process (name, such as game.exe) or give its pid.')
        const { processes } = await listProcesses(this.binDir())
        const want = request.name?.toLowerCase().replace(/\.exe$/, '')
        const targets = processes.filter(p => (request.pid ? p.pid === request.pid : p.name.toLowerCase().replace(/\.exe$/, '') === want))
        if (!targets.length)
          return { killed: [], failed: [], refused: [], note: request.pid ? `No process ${request.pid}.` : `No process named ${request.name}.` }
        const { kill: allowed, refused } = selectKillTargets(processes, targets, request.tree === true, [process.pid, process.ppid])
        const result: { killed: Array<{ pid: number, name: string, as?: string }>, failed: Array<{ pid: number, name: string, error: string }> } = allowed.length ? await killProcesses(this.binDir(), allowed) : { killed: [], failed: [] }
        // Processes of background jobs run as WLinkDev (elevated), which this app's user may not end: WLinkDev may.
        const denied = result.failed.filter(f => /denied/i.test(f.error))
        const fallbackProject = request.project ?? (await workspace.projects().catch(() => []))[0]?.name
        if (denied.length && jobs.runsAsAgent() && fallbackProject) {
          // By full path: this runs as an administrator in a project folder, where a taskkill.exe could lie. Without /T,
          // which would also end what was refused above.
          const command = `${system32('taskkill.exe')} /F ${denied.map(d => `/PID ${d.pid}`).join(' ')}`
          const job = await jobs.start({ project: fallbackProject, command, label: 'proc-kill as WLinkDev', requestedBy: device.name, via: request.via, sampleMs: 0 }).catch(() => undefined)
          if (job) {
            await jobs.wait(job.id, 20_000)
            const still = new Set((await listProcesses(this.binDir())).processes.map(p => p.pid))
            for (const d of denied) {
              if (!still.has(d.pid)) {
                result.failed.splice(result.failed.indexOf(d), 1)
                result.killed.push({ pid: d.pid, name: d.name, as: 'WLinkDev' })
              }
            }
          }
        }
        this.record(device, request, `${request.name ?? `pid ${request.pid}`}${request.tree ? ' and descendants' : ''}: ${result.killed.length} ended, ${result.failed.length} failed, ${refused.length} refused`)
        return { ...result, refused }
      }
      case 'sys-file-get': {
        const chunk = await readSystemFile(request.path, request.offset, request.length ?? 2 * 1024 * 1024)
        this.checkSize(request.path, chunk.size)
        if (request.offset === 0)
          this.record(device, request, `${chunk.path} (${chunk.size} bytes, read only)`)
        return { path: chunk.path, size: chunk.size, modified: chunk.modified, data: chunk.data.toString('base64'), eof: chunk.eof, ...(request.offset === 0 ? { pe: peIdentity(chunk.data) } : {}) }
      }
      case 'jobs':
        return { jobs: jobs.list() }
      case 'job-logs':
        return jobs.logs(request.id, request.offset ?? 0, request.max)
      case 'job-cancel':
        this.record(device, request, request.id)
        return jobs.cancel(request.id)
    }
  }
}
