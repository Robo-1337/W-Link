/**
 * The client's development helpers around the node:
 *
 * - **Notifications**: a Windows notification when a job this PC started (or an AI app did, through it) ends.
 * - **Automatic port forwarding**: a port a running job says it opened (see core's detectPorts) is forwarded here at
 *   once, and closed when the job ends.
 * - **Reverse forwarding**: the node's 127.0.0.1:<port> reaches a port on this PC.
 * - **Live sync**: a linked folder and its node project kept the same in both directions (core's LiveSync).
 */
import type { Forward, JobInfo, JsonStore, LiveSyncEvent, NodeLink, ReverseForward } from '@wlink/core'

import type { DevToolsView } from '../shared/contracts'

import { join } from 'node:path'

import { errorMessage, LiveSync, startReverse } from '@wlink/core'

export interface DevSettings {
  /** Notify when jobs end. On unless turned off. */
  notify?: boolean
  /** Forward ports that jobs open. On unless turned off. */
  autoForward?: boolean
  /** Live-synced projects: `<node fingerprint>:<project>`, like folder links. */
  live?: string[]
  reverses?: Array<{ node: string, nodePort: number, localPort: number }>
}

export interface Notice {
  title: string
  body: string
  /** What a click opens: a URL in the browser, or a job's output in the window. */
  open?: { url: string } | { jobId: string }
}

const running = new Set(['queued', 'running'])

export class DevTools {
  private notifier?: (notice: Notice) => void
  private seen?: Map<string, string>
  private readonly tried = new Set<string>()
  private readonly autos = new Map<number, { jobId: string, remotePort: number }>()
  private readonly reverses = new Map<number, ReverseForward>()
  private readonly reverseErrors = new Map<number, string>()
  private reverseTryAt = 0
  private readonly lives = new Map<string, LiveSync>()
  private error?: string

  constructor(private readonly store: JsonStore, private readonly deps: {
    /** The selected node's link while it answers. */
    link: () => NodeLink | undefined
    node: () => { fingerprint: string, name: string } | undefined
    /** This PC's device name, as the node records who started a job. */
    me: () => string
    settings: () => DevSettings
    save: (change: DevSettings) => Promise<void>
    folder: (project: string) => string | undefined
    forwards: () => Forward[]
    forward: (remotePort: number, localPort?: number) => Promise<Forward>
    unforward: (localPort: number) => Promise<boolean>
  }) {}

  setNotifier(notify: (notice: Notice) => void): void {
    this.notifier = notify
  }

  private notify(notice: Notice) {
    if (this.deps.settings().notify !== false)
      this.notifier?.(notice)
  }

  /** At start, and when another node is selected: live syncs and reverse forwards for that node. */
  async useNode(): Promise<void> {
    await this.stopNodeThings()
    this.seen = undefined
    this.tried.clear()
    const node = this.deps.node()
    if (!node)
      return
    for (const key of this.deps.settings().live ?? []) {
      if (key.startsWith(`${node.fingerprint}:`))
        await this.startLive(key.slice(node.fingerprint.length + 1)).catch(() => {})
    }
    this.reverseTryAt = 0
  }

  private async stopNodeThings(): Promise<void> {
    for (const live of this.lives.values())
      await live.stop()
    this.lives.clear()
    for (const reverse of this.reverses.values())
      await reverse.close()
    this.reverses.clear()
    this.reverseErrors.clear()
    for (const [local] of this.autos)
      await this.deps.unforward(local).catch(() => {})
    this.autos.clear()
  }

  /** Called with each refresh of the node's job list. */
  async onJobs(jobs: JobInfo[]): Promise<void> {
    const node = this.deps.node()
    const me = this.deps.me()
    const mine = jobs.filter(job => job.requestedBy === me)
    // Notifications: a job of ours that was running and is not any more, or that started and ended between refreshes.
    if (this.seen) {
      for (const job of mine) {
        const before = this.seen.get(job.id)
        if ((before === undefined || running.has(before)) && !running.has(job.state) && job.endedAt) {
          const seconds = job.startedAt ? Math.round((job.endedAt - job.startedAt) / 1000) : 0
          const took = seconds >= 60 ? `${Math.floor(seconds / 60)} min ${seconds % 60} s` : `${seconds} s`
          const what = job.label || job.command
          const how = job.state === 'done' ? 'finished' : job.state === 'failed' ? `failed (exit code ${job.exitCode})` : job.state === 'timeout' ? 'stopped: time limit' : 'was canceled'
          this.notify({ title: `Job ${how} on ${node?.name ?? 'the node'}`, body: `${what.length > 120 ? `${what.slice(0, 117)}…` : what}\n${job.project} · ${took}`, open: { jobId: job.id } })
        }
      }
    }
    this.seen = new Map(jobs.map(job => [job.id, job.state]))

    // Ports of running jobs: forwarded here while the job runs.
    const live = new Set(mine.filter(job => running.has(job.state)).map(job => job.id))
    for (const [local, auto] of this.autos) {
      if (!live.has(auto.jobId)) {
        this.autos.delete(local)
        await this.deps.unforward(local).catch(() => {})
      }
    }
    if (this.deps.settings().autoForward === false)
      return
    for (const job of mine) {
      if (!live.has(job.id))
        continue
      for (const port of job.ports ?? []) {
        const key = `${job.id}:${port}`
        if (this.tried.has(key))
          continue
        this.tried.add(key)
        // A forward the user made stays theirs: it is neither announced again nor closed with the job.
        if (this.deps.forwards().some(f => f.remotePort === port))
          continue
        try {
          const forward = await this.deps.forward(port)
          this.autos.set(forward.localPort, { jobId: job.id, remotePort: port })
          const url = `http://127.0.0.1:${forward.localPort}/`
          this.notify({ title: `Dev server on ${node?.name ?? 'the node'}`, body: `Port ${port} of "${job.label || job.command}" is on ${url}`, open: { url } })
        }
        catch (error) {
          this.error = `Could not forward port ${port}: ${errorMessage(error)}`
        }
      }
    }
  }

  /** Reverse forwards that should be open, opened (or tried again every few seconds while the node is away). */
  async tick(): Promise<void> {
    const node = this.deps.node()
    if (!node || !this.deps.link() || Date.now() - this.reverseTryAt < 5000)
      return
    this.reverseTryAt = Date.now()
    for (const wanted of this.deps.settings().reverses ?? []) {
      if (wanted.node !== node.fingerprint || this.reverses.has(wanted.nodePort))
        continue
      try {
        this.reverses.set(wanted.nodePort, await startReverse(this.deps.link, wanted.nodePort, wanted.localPort))
        this.reverseErrors.delete(wanted.nodePort)
      }
      catch (error) {
        this.reverseErrors.set(wanted.nodePort, errorMessage(error))
      }
    }
  }

  async setPrefs(change: { notify?: boolean, autoForward?: boolean }): Promise<void> {
    await this.deps.save({ ...change })
    if (change.autoForward === false) {
      for (const [local] of this.autos)
        await this.deps.unforward(local).catch(() => {})
      this.autos.clear()
    }
    if (change.autoForward)
      this.tried.clear()
  }

  async addReverse(nodePort: number, localPort: number): Promise<void> {
    const node = this.deps.node()
    if (!node)
      throw new Error('No node is selected.')
    if (!Number.isInteger(nodePort) || nodePort < 1024 || nodePort > 65535 || !Number.isInteger(localPort) || localPort < 1 || localPort > 65535)
      throw new Error('Use a node port from 1024 to 65535 and a port of this PC.')
    const reverse = await startReverse(this.deps.link, nodePort, localPort)
    this.reverses.set(nodePort, reverse)
    const list = (this.deps.settings().reverses ?? []).filter(r => !(r.node === node.fingerprint && r.nodePort === nodePort))
    await this.deps.save({ reverses: [...list, { node: node.fingerprint, nodePort, localPort }] })
  }

  /** The selected node's reverse forwards that are open now. */
  reverseList(): Array<{ nodePort: number, localPort: number }> {
    return [...this.reverses.values()].map(r => ({ nodePort: r.nodePort, localPort: r.localPort }))
  }

  async removeReverse(nodePort: number): Promise<void> {
    const node = this.deps.node()
    await this.reverses.get(nodePort)?.close()
    this.reverses.delete(nodePort)
    this.reverseErrors.delete(nodePort)
    await this.deps.save({ reverses: (this.deps.settings().reverses ?? []).filter(r => !(r.node === node?.fingerprint && r.nodePort === nodePort)) })
  }

  private async startLive(project: string): Promise<void> {
    const node = this.deps.node()
    const dir = this.deps.folder(project)
    if (!node || !dir)
      throw new Error('Link a local folder to this project first.')
    const sync = new LiveSync({
      link: this.deps.link,
      project,
      dir,
      stateFile: this.store.path(join('live-sync', `${node.fingerprint.slice(0, 16)}-${project}.json`)),
      onEvent: (event: LiveSyncEvent) => this.notify({
        title: event.kind === 'conflict' ? `Sync conflict in ${project}` : event.kind === 'error' ? `Live sync of ${project} stopped` : `Live sync of ${project} is back`,
        body: event.message,
      }),
    })
    await sync.start()
    this.lives.set(project, sync)
  }

  async setLive(project: string, on: boolean): Promise<void> {
    const node = this.deps.node()
    if (!node)
      throw new Error('No node is selected.')
    const key = `${node.fingerprint}:${project}`
    await this.lives.get(project)?.stop()
    this.lives.delete(project)
    if (on)
      await this.startLive(project)
    const list = (this.deps.settings().live ?? []).filter(k => k !== key)
    await this.deps.save({ live: on ? [...list, key] : list })
  }

  /** The person said that the many deletes sync asked about are meant. */
  confirmLive(project: string): void {
    this.lives.get(project)?.confirmDeletes()
  }

  /** A linked folder changed or went away: its live sync follows. */
  async folderChanged(project: string): Promise<void> {
    if (!this.lives.has(project))
      return
    await this.lives.get(project)!.stop()
    this.lives.delete(project)
    if (this.deps.folder(project))
      await this.startLive(project).catch(() => {})
    else
      await this.setLive(project, false)
  }

  async stop(): Promise<void> {
    await this.stopNodeThings()
  }

  view(): DevToolsView {
    const settings = this.deps.settings()
    const node = this.deps.node()
    return {
      notify: settings.notify !== false,
      autoForward: settings.autoForward !== false,
      autoForwards: [...this.autos].map(([localPort, a]) => ({ ...a, localPort })),
      reverses: (settings.reverses ?? []).filter(r => r.node === node?.fingerprint).map((r) => {
        const open = this.reverses.get(r.nodePort)
        return { nodePort: r.nodePort, localPort: r.localPort, state: open?.state ?? 'closed', connections: open?.connections ?? 0, error: open?.error ?? this.reverseErrors.get(r.nodePort) }
      }),
      live: Object.fromEntries([...this.lives].map(([project, sync]) => [project, { ...sync.status, dir: sync.dir }])),
      error: this.error,
    }
  }
}
