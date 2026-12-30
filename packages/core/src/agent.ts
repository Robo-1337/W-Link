import type { Socket } from 'node:net'

import { Buffer } from 'node:buffer'
import { connect } from 'node:net'

import { helperProgram } from './helper-programs'

/**
 * The W-Link agent (`wlink-agent.exe`): runs jobs for the node as another Windows user, normally the dedicated
 * WLinkDev administrator account. Windows starts it as that user (a scheduled task the WLinkDev setup registers),
 * and the node talks to it over a named pipe whose access list admits only the node owner, the agent's own user,
 * and SYSTEM.
 *
 * Protocol: one JSON object per line, both ways.
 *   node → agent: { op: "ping" } | { op: "run", id, command, cwd, env? } | { op: "kill", id }
 *   agent → node: { op: "pong", user, elevated, pid } | { op: "started", id, pid } | { op: "out", id, data (base64) }
 *                 | { op: "exit", id, code } | { op: "error", id?, error }
 * Each job runs under `wlink-job.exe` in its own Job Object. Killing it, or the node's connection closing, ends the
 * job's whole process tree.
 */
export function agentExe(binDir: string): string | undefined {
  return helperProgram(binDir, 'wlink-agent')
}

export const defaultAgentPipe = 'wlink-agent'

export interface AgentInfo {
  user: string
  domain: string
  elevated: boolean
  pid: number
}

interface JobHandlers {
  data: (chunk: Buffer) => void
  exit: (code: number | null) => void
  /** The job's process started, with this id (as the agent's user). */
  started?: (pid: number) => void
}

/** The node's connection to the agent. One pipe connection carries every job. */
export class AgentClient {
  private socket?: Socket
  private connecting?: Promise<Socket>
  private pending = ''
  private readonly jobs = new Map<string, JobHandlers>()
  /** Everyone waiting for the agent's answer to a ping: the window's regular check and a switch can ask together. */
  private readonly pongs = new Set<(info: AgentInfo) => void>()

  constructor(readonly pipe = defaultAgentPipe) {}

  private connect(): Promise<Socket> {
    if (this.socket && !this.socket.destroyed)
      return Promise.resolve(this.socket)
    this.connecting ??= new Promise<Socket>((resolve, reject) => {
      const socket = connect(`\\\\.\\pipe\\${this.pipe}`)
      socket.once('connect', () => {
        this.socket = socket
        this.connecting = undefined
        resolve(socket)
      })
      socket.once('error', (error) => {
        this.connecting = undefined
        reject(Object.assign(new Error(`The W-Link agent is not running (${(error as NodeJS.ErrnoException).code ?? error.message}).`), { code: 'WLINK_NO_AGENT' }))
      })
      socket.on('data', chunk => this.receive(chunk))
      socket.on('close', () => {
        this.socket = undefined
        // The agent ended its jobs when the pipe closed; report them as ended.
        for (const [id, handlers] of this.jobs) {
          handlers.data(Buffer.from('\n[W-Link] The connection to the W-Link agent closed.\n'))
          handlers.exit(null)
          this.jobs.delete(id)
        }
      })
    })
    return this.connecting
  }

  private receive(chunk: Buffer) {
    this.pending += chunk.toString('utf8')
    const lines = this.pending.split('\n')
    this.pending = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.trim())
        continue
      let message: { op: string, id?: string, data?: string, code?: number, error?: string } & Partial<AgentInfo>
      try {
        message = JSON.parse(line)
      }
      catch {
        continue
      }
      if (message.op === 'pong') {
        const info = { user: message.user ?? '', domain: message.domain ?? '', elevated: !!message.elevated, pid: message.pid ?? 0 }
        for (const waiting of this.pongs)
          waiting(info)
        continue
      }
      const job = message.id ? this.jobs.get(message.id) : undefined
      if (!job)
        continue
      if (message.op === 'started' && typeof message.pid === 'number')
        job.started?.(message.pid)
      else if (message.op === 'out' && message.data)
        job.data(Buffer.from(message.data, 'base64'))
      else if (message.op === 'exit' || message.op === 'error') {
        if (message.error)
          job.data(Buffer.from(`\n[W-Link] ${message.error}\n`))
        this.jobs.delete(message.id!)
        job.exit(message.op === 'exit' ? (message.code ?? null) : null)
      }
    }
  }

  private async send(message: unknown) {
    const socket = await this.connect()
    socket.write(`${JSON.stringify(message)}\n`)
  }

  /** Which user the agent runs as, and whether it is elevated. Throws when no agent answers. */
  async ping(timeoutMs = 3000): Promise<AgentInfo> {
    let timer: ReturnType<typeof setTimeout> | undefined
    let heard!: (info: AgentInfo) => void
    const answer = new Promise<AgentInfo>((resolve, reject) => {
      timer = setTimeout(() => {
        this.pongs.delete(heard)
        reject(new Error('The W-Link agent did not answer.'))
      }, timeoutMs)
      heard = (info) => {
        clearTimeout(timer)
        this.pongs.delete(heard)
        resolve(info)
      }
      this.pongs.add(heard)
    })
    try {
      await this.send({ op: 'ping' })
    }
    catch (error) {
      // No agent to ask: no answer will come, so the timer must not reject later on its own.
      clearTimeout(timer)
      this.pongs.delete(heard)
      answer.catch(() => {})
      throw error
    }
    return answer
  }

  /** Starts a job through the agent. Resolves once it was sent; output and the end arrive at `handlers`. */
  async run(id: string, command: string, cwd: string, env: Record<string, string>, handlers: JobHandlers): Promise<{ kill: () => void }> {
    this.jobs.set(id, handlers)
    try {
      await this.send({ op: 'run', id, command, cwd, env })
    }
    catch (error) {
      this.jobs.delete(id)
      throw error
    }
    return { kill: () => void this.send({ op: 'kill', id }).catch(() => {}) }
  }

  close(): void {
    this.socket?.destroy()
    this.socket = undefined
  }
}
