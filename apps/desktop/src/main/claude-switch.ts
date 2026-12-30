import type { IncomingMessage, Server } from 'node:http'

import type { AiServer, Forward, JobInfo, JsonStore, NodeLink, Telemetry, UiElement } from '@wlink/core'

import process from 'node:process'

import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, open as openFile, rename, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'

import { aiApps, aiFolders, aiSetup, checkFileLimit, connectAiApp, errorMessage, findCommand, hashFile, listenLocal, localFiles, pullPath, pushFolder, runUiBatch, screenshotNote, system32, uiPixels, uiScreenshot, uiScreenWait, uploadFile } from '@wlink/core'

const run = promisify(execFile)

/** The name AI apps know the W-Link tools by: in Claude Code they appear as `mcp__wlink__<tool>`. */
export const mcpName = 'wlink'
/** The file the MCP server reads to find this app. Removed when the switch is off. */
export const controlFile = 'claude-switch.json'

export interface ClaudeHost {
  /** The link to a paired node by name or ID, else to the selected one. Throws for a name no node has. */
  link: (node?: string) => NodeLink | undefined
  nodes: () => Array<{ name: string, id: string, url: string, selected: boolean, reachable: boolean }>
  /** Every forward, with the node it goes to (its fingerprint). */
  forwards: () => Array<Forward & { node: string, nodeName: string }>
  startForward: (remotePort: number, localPort: number | undefined, via: 'claude', node: string) => Promise<Forward>
  stopForward: (localPort: number) => Promise<boolean>
  /** Wake-on-LAN for a paired node by name or ID (the selected one when not given). Resolves with what happened. */
  wake: (node?: string) => Promise<string>
  /** Reverse forwards of a node (its fingerprint): its 127.0.0.1:<nodePort> reaches this PC's <localPort>. */
  reverses: (node: string) => Array<{ nodePort: number, localPort: number }>
  startReverse: (nodePort: number, localPort: number, node: string) => Promise<void>
  stopReverse: (nodePort: number, node: string) => Promise<void>
}

/** adb on this PC: the Android SDK's platform-tools (ANDROID_HOME, ANDROID_SDK_ROOT, the usual folder), else PATH. */
function adbPath(): string {
  const exe = process.platform === 'win32' ? 'adb.exe' : 'adb'
  const homes = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Android', 'Sdk')]
  for (const home of homes) {
    if (home && existsSync(join(home, 'platform-tools', exe)))
      return join(home, 'platform-tools', exe)
  }
  return exe
}

function requireString(args: Record<string, unknown>, name: string): string {
  const value = args[name]
  if (typeof value !== 'string' || !value.trim())
    throw new Error(`"${name}" is required.`)
  return value
}

const optionalNumber = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
const optionalString = (value: unknown) => (typeof value === 'string' && value ? value : undefined)

/** Commands that only nodes of 2026-12-22 or later know, and what to call them in an error. */
const newCommands: Record<string, string> = {
  'kvm-pixel': 'pixel reads',
  'kvm-wait': 'waiting on screen pixels',
  'kvm-topmost': 'always-on-top windows',
  'job-stats': 'job resource samples',
  'proc-list': 'process lists',
  'proc-kill': 'ending processes',
  'sys-file-get': 'reading system files',
}

/** A region argument ({x, y, width, height}) when one was given. */
function regionOf(value: unknown): { x: number, y: number, width: number, height: number } | undefined {
  if (!value || typeof value !== 'object')
    return undefined
  const r = value as Record<string, unknown>
  const [x, y, width, height] = [r.x, r.y, r.width, r.height].map(optionalNumber)
  if (x === undefined || y === undefined || !width || !height)
    throw new Error('A region is {x, y, width, height}.')
  return { x, y, width, height }
}

/** points as [[x, y], ...] (or [{x, y}]), else x and y. */
function pointsOf(args: Record<string, unknown>): Array<[number, number]> {
  if (Array.isArray(args.points) && args.points.length) {
    return args.points.map((p) => {
      const [x, y] = Array.isArray(p) ? p : [(p as { x?: unknown }).x, (p as { y?: unknown }).y]
      if (typeof x !== 'number' || typeof y !== 'number')
        throw new Error('points are [x, y] pairs.')
      return [x, y] as [number, number]
    })
  }
  const x = optionalNumber(args.x)
  const y = optionalNumber(args.y)
  if (x === undefined || y === undefined)
    throw new Error('Give x and y, or points.')
  return [[x, y]]
}
/** The control fields of a UI tool call. */
const uiTargetOf = (args: Record<string, unknown>) => ({
  id: typeof args.id === 'string' && args.id ? args.id : undefined,
  name: typeof args.name === 'string' ? args.name : undefined,
  type: typeof args.type === 'string' && args.type ? args.type : undefined,
  automationId: typeof args.automationId === 'string' ? args.automationId : undefined,
  index: optionalNumber(args.index),
})

/** Claude Code's ID in the list of AI apps. It is connected with its own command, not through a settings file. */
export const claudeCode = 'claude-code'

/** One AI app, for the window. */
export interface AiAppView {
  id: string
  name: string
  /** The app is on this PC. */
  found: boolean
  chosen: boolean
  /** W-Link's tools are in its settings. */
  registered: boolean
  error?: string
}

/**
 * The client side of the AI Switch (called AI Switch at first; the file and the `claude` tag keep that name, so
 * apps and nodes of different versions work together).
 *
 * ON: a control endpoint on 127.0.0.1 (random port, random token, written to `%APPDATA%\W-Link\claude-switch.json`,
 * which only this Windows user can read) and the `wlink` MCP server in the settings of each AI app that was chosen. The
 * AI app starts the MCP server, which forwards each tool call here; this app runs it against the selected node with
 * `via: "claude"` (an AI asked, whichever), so the node's AI Access switch and audit log apply.
 *
 * OFF: the endpoint stops, the control file goes (a running MCP server sees that and exits), and W-Link is taken out of
 * the AI apps' settings. Every tool call is refused.
 */
export class ClaudeSwitch {
  private server?: Server
  private token = ''
  private readonly apps = new Map<string, { registered: boolean, error?: string }>()
  private claudeFound = false
  /** Switching and choosing apps, one after the other: they change the same files. */
  private turn: Promise<unknown> = Promise.resolve()
  on = false
  /** For an app that is not in the list: its settings, and Claude Code's command. */
  setup?: string
  manualCommand?: string
  calls = 0
  lastCall?: string
  lastError?: string

  constructor(private readonly store: JsonStore, private readonly host: ClaudeHost, private readonly mcpSource: string, private readonly chosen: () => string[]) {}

  /** Looks for Claude Code once, for the list in the window. */
  init(): void {
    this.claudeFound = !!findCommand('claude')
  }

  view(): AiAppView[] {
    const at = aiFolders()
    const chosen = this.chosen()
    return [
      { id: claudeCode, name: 'Claude Code', found: this.claudeFound },
      ...aiApps.map(app => ({ id: app.id, name: app.name, found: existsSync(app.folder(at)) })),
    ].map(app => ({ ...app, chosen: chosen.includes(app.id), registered: false, ...this.apps.get(app.id) }))
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const next = this.turn.then(work, work)
    this.turn = next.catch(() => {})
    return next
  }

  setOn(on: boolean): Promise<void> {
    return this.inTurn(() => (on ? this.start() : this.halt(true)))
  }

  /** An app was chosen, or no longer is: with the switch on, it is connected or disconnected at once. */
  setApp(id: string): Promise<void> {
    return this.inTurn(async () => {
      if (this.on)
        await this.connect(id, this.chosen().includes(id) ? await this.mcpServer() : undefined)
    })
  }

  private async start(): Promise<void> {
    await this.halt(false)
    this.token = randomBytes(32).toString('base64url')
    const server = createServer((request, response) => {
      void this.handle(request).then(
        result => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result })),
        (error) => {
          const status = (error as { status?: number }).status ?? 200
          response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, error: errorMessage(error) }))
        },
      )
    })
    await listenLocal(server, 0)
    this.server = server
    this.on = true
    const port = (server.address() as { port: number }).port
    await this.store.write(controlFile, { port, token: this.token, pid: process.pid })
    const mcp = await this.mcpServer()
    for (const id of this.chosen())
      await this.connect(id, mcp)
  }

  /** Stops the endpoint. `unregister` also takes W-Link out of the AI apps (switch turned off). */
  stop(unregister: boolean): Promise<void> {
    return this.inTurn(() => this.halt(unregister))
  }

  private async halt(unregister: boolean): Promise<void> {
    const server = this.server
    this.server = undefined
    this.on = false
    this.token = ''
    await this.store.remove(controlFile).catch(() => {})
    if (server) {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
    if (unregister) {
      for (const id of this.chosen())
        await this.connect(id, undefined)
    }
  }

  /** Copies the MCP server out of the app (the portable exe unpacks to a temporary folder), and says how to start it. */
  private async mcpServer(): Promise<AiServer> {
    const target = this.store.path(join('mcp', 'wlink-mcp.mjs'))
    await mkdir(this.store.path('mcp'), { recursive: true })
    await copyFile(this.mcpSource, target)
    const node = findCommand('node')
    // Prefer Node.js on PATH (a stable path). Without it, the app's own runtime runs the server as Node.js.
    const env: Record<string, string> = {
      ...(node ? {} : { ELECTRON_RUN_AS_NODE: '1' }),
      ...(process.env.WLINK_DATA_DIR ? { WLINK_DATA_DIR: process.env.WLINK_DATA_DIR } : {}),
    }
    const server: AiServer = { command: node ?? process.execPath, args: [target], ...(Object.keys(env).length ? { env } : {}) }
    this.setup = aiSetup(server)
    this.manualCommand = `claude ${claudeAdd(server).map(arg => (/[\s"]/.test(arg) ? `"${arg}"` : arg)).join(' ')}`
    return server
  }

  /** Puts W-Link into an AI app's settings, or (no `server`) takes it out. What goes wrong is shown with the app. */
  private async connect(id: string, server: AiServer | undefined): Promise<void> {
    try {
      if (id === claudeCode) {
        await (server ? this.addToClaudeCode(server) : this.removeFromClaudeCode())
      }
      else {
        const app = aiApps.find(a => a.id === id)
        if (!app)
          return
        if (!existsSync(app.folder(aiFolders()))) {
          if (server)
            throw new Error(`${app.name} was not found on this PC.`)
        }
        else {
          await connectAiApp(app, server && app.splitsAtSpaces ? { ...server, command: await shortPath(server.command), args: await Promise.all(server.args.map(shortPath)) } : server)
        }
      }
      this.apps.set(id, { registered: !!server })
    }
    catch (error) {
      // Taking it out failed: it is still in there, though its tools are refused while the switch is off.
      this.apps.set(id, { registered: !server, error: errorMessage(error) })
    }
  }

  private async addToClaudeCode(server: AiServer): Promise<void> {
    const claude = findCommand('claude')
    this.claudeFound = !!claude
    if (!claude)
      throw new Error('Claude Code (the claude command) was not found. Run the command below once in a terminal.')
    try {
      await runClaude(claude, ['mcp', 'remove', '--scope', 'user', mcpName]).catch(() => {})
      await runClaude(claude, claudeAdd(server))
    }
    catch (error) {
      const detail = String((error as { stderr?: string }).stderr ?? '').trim().split('\n')[0] || errorMessage(error).split('\n')[0]
      throw new Error(`Registering with Claude Code failed: ${detail}`)
    }
  }

  private async removeFromClaudeCode(): Promise<void> {
    const claude = findCommand('claude')
    this.claudeFound = !!claude
    if (!claude)
      return
    try {
      await runClaude(claude, ['mcp', 'remove', '--scope', 'user', mcpName])
    }
    catch (error) {
      const detail = String((error as { stderr?: string }).stderr ?? '').trim().split('\n')[0] || errorMessage(error)
      // "not found" means it is already gone, which is what OFF wants.
      if (!/not found|No MCP server/i.test(detail))
        throw new Error(`Could not remove W-Link from Claude Code: ${detail}. Run: claude mcp remove --scope user ${mcpName}`)
    }
  }

  private async handle(request: IncomingMessage): Promise<unknown> {
    // Only the MCP server, with the token. A web page in a browser sends an Origin and cannot read the token.
    if (request.method !== 'POST' || request.url !== '/call' || request.headers.origin)
      throw Object.assign(new Error('Refused.'), { status: 403 })
    const given = Buffer.from(String(request.headers.authorization ?? '').replace(/^Bearer /, ''))
    const expected = Buffer.from(this.token)
    if (!this.token || given.length !== expected.length || !timingSafeEqual(given, expected))
      throw Object.assign(new Error('Refused.'), { status: 401 })
    const chunks: Buffer[] = []
    for await (const chunk of request)
      chunks.push(chunk as Buffer)
    const { tool, args, app } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { tool: string, args?: Record<string, unknown>, app?: unknown }
    this.calls++
    // The name the AI app gives itself: worth showing, not proof.
    const by = typeof app === 'string' ? app.replace(/[^\w .()/-]/g, '').slice(0, 40).trim() : ''
    this.lastCall = `${new Date().toLocaleTimeString()} ${tool}${by ? ` (${by})` : ''}`
    try {
      const result = await this.execute(tool, args ?? {})
      this.lastError = undefined
      return result
    }
    catch (error) {
      this.lastError = `${tool}: ${errorMessage(error)}`
      throw error
    }
  }

  /**
   * Runs one tool on the node it names, or else on the selected one. The node is settled once, here: picking another
   * node in the window while a tool waits (for a job, say) does not move the tool there. The answer names the node.
   */
  async execute(tool: string, args: Record<string, unknown>): Promise<unknown> {
    // Waking takes the node's name itself: it does not need to answer.
    if (tool === 'wlink_wake')
      return { result: await this.host.wake(typeof args.node === 'string' && args.node ? args.node : undefined) }
    // A plain pause between steps: no node, no job.
    if (tool === 'wlink_wait' && args.kind === 'sleep') {
      const seconds = Math.min(Math.max(optionalNumber(args.seconds) ?? optionalNumber(args.timeoutSec) ?? 1, 0), 3600)
      const started = Date.now()
      await new Promise(resolve => setTimeout(resolve, seconds * 1000))
      return { met: true, ms: Date.now() - started }
    }
    const link = this.host.link(typeof args.node === 'string' && args.node.trim() ? args.node.trim() : undefined)
    if (!link)
      throw new Error('W-Link Client is not paired with a node. Pair one in the W-Link Client window.')
    const result = await this.run(link, tool, args)
    return result && typeof result === 'object' && !Array.isArray(result) ? { node: link.node.name, ...result } : { node: link.node.name, result }
  }

  /** What each node said it can do (its ping), for a few minutes. */
  private readonly featureCache = new WeakMap<NodeLink, { at: number, features: string[] }>()

  /** Throws a clear error when the node's W-Link Node is older than `feature` (it would silently ignore the request). */
  async requireFeature(link: NodeLink, feature: string, what: string): Promise<void> {
    let known = this.featureCache.get(link)
    if (!known || Date.now() - known.at > 5 * 60_000 || !known.features.includes(feature)) {
      const pong = await link.call<{ features?: string[] }>({ cmd: 'ping', via: 'claude' })
      known = { at: Date.now(), features: Array.isArray(pong.features) ? pong.features : [] }
      this.featureCache.set(link, known)
    }
    if (!known.features.includes(feature))
      throw new Error(`${link.node.name} runs an older W-Link Node without ${what}. Update it (W-Link Client > the node > Update), then try again.`)
  }

  /** Every node request carries `via: "claude"`. */
  private async run(link: NodeLink, tool: string, args: Record<string, unknown>): Promise<unknown> {
    const via = 'claude' as const
    const node = link.node.fingerprint
    const call = async <T>(request: Record<string, unknown>) => {
      try {
        return await link.call<T>({ ...request, via } as never)
      }
      catch (error) {
        const what = newCommands[String(request.cmd)] ?? (request.cmd === 'kvm-input' && request.action === 'drag' ? 'drag input' : undefined)
        if (what && /Unknown or invalid command/.test(errorMessage(error)))
          throw new Error(`${link.node.name} runs an older W-Link Node without ${what}. Update it (W-Link Client > the node > Update), then try again.`)
        throw error
      }
    }
    const forwards = () => this.host.forwards().filter(f => f.node === node)
    switch (tool) {
      case 'wlink_status': {
        // A node that does not answer still leaves the list of nodes: another one may.
        const status = await call<Telemetry>({ cmd: 'status' }).catch(error => ({ error: errorMessage(error) }))
        return { nodes: this.host.nodes(), [args.node ? 'status' : 'selected']: status, forwards: this.host.forwards().map(f => ({ node: f.nodeName, remotePort: f.remotePort, localPort: f.localPort })) }
      }
      case 'wlink_models': {
        await call({ cmd: 'ping' })
        const [tags, ps] = await Promise.all([this.ai(link, 'GET', '/api/tags'), this.ai(link, 'GET', '/api/ps')])
        return { installed: (tags as { models?: Array<{ name: string, size: number, details?: unknown }> }).models?.map(m => ({ name: m.name, sizeGB: Math.round(m.size / 2 ** 30 * 10) / 10, details: m.details })), loaded: (ps as { models?: unknown[] }).models }
      }
      case 'wlink_generate': {
        await call({ cmd: 'ping' })
        const reply = await this.ai(link, 'POST', '/api/generate', {
          model: requireString(args, 'model'),
          prompt: requireString(args, 'prompt'),
          system: typeof args.system === 'string' ? args.system : undefined,
          stream: false,
          options: optionalNumber(args.maxTokens) ? { num_predict: optionalNumber(args.maxTokens) } : undefined,
        }) as { response?: string, total_duration?: number, eval_count?: number }
        return { response: reply.response, seconds: reply.total_duration ? Math.round(reply.total_duration / 1e7) / 100 : undefined, tokens: reply.eval_count }
      }
      case 'wlink_toolchain':
        return call({ cmd: 'toolchain', refresh: args.refresh === true })
      case 'wlink_projects':
        if (args.action === 'create')
          return call({ cmd: 'project-create', project: requireString(args, 'name') })
        return call({ cmd: 'projects' })
      case 'wlink_list':
        return call({ cmd: 'list', project: requireString(args, 'project'), path: args.path ?? '' })
      case 'wlink_read':
        return call({ cmd: 'read', project: requireString(args, 'project'), path: requireString(args, 'path'), offset: optionalNumber(args.offset), limit: optionalNumber(args.limit) })
      case 'wlink_write':
        return call({ cmd: 'write', project: requireString(args, 'project'), path: requireString(args, 'path'), content: String(args.content ?? '') })
      case 'wlink_edit':
        return call({ cmd: 'edit', project: requireString(args, 'project'), path: requireString(args, 'path'), oldText: requireString(args, 'oldText'), newText: String(args.newText ?? ''), replaceAll: args.replaceAll === true })
      case 'wlink_search':
        return call({ cmd: 'search', project: requireString(args, 'project'), pattern: requireString(args, 'pattern'), path: args.path, glob: args.glob, ignoreCase: args.ignoreCase === true, maxResults: optionalNumber(args.maxResults) })
      case 'wlink_git':
        return call({ cmd: 'git', project: requireString(args, 'project'), command: requireString(args, 'command'), args: Array.isArray(args.args) ? args.args.map(String) : [] })
      case 'wlink_sync': {
        const keep = Array.isArray(args.keep) ? args.keep.map(String).filter(Boolean) : []
        if (keep.length)
          await this.requireFeature(link, 'sync-keep', 'sync keep rules')
        const result = await pushFolder(link, requireString(args, 'localDir'), requireString(args, 'project'), { removeMissing: args.removeMissing !== false, via, keep, rehash: args.rehash === true, cacheDir: this.store.path('sync-cache') })
        return { ...result, sent: result.sent.slice(0, 200), sentCount: result.sent.length, removed: result.removed.slice(0, 200), removedCount: result.removed.length, kept: result.kept?.slice(0, 200), keptCount: result.kept?.length }
      }
      case 'wlink_upload':
        return this.upload(link, requireString(args, 'localPath'), requireString(args, 'project'), typeof args.remotePath === 'string' ? args.remotePath : '')
      case 'wlink_download': {
        const result = await pullPath(link, requireString(args, 'project'), requireString(args, 'remotePath'), requireString(args, 'localDir'), { via })
        return { ...result, received: result.received.slice(0, 200), receivedCount: result.received.length }
      }
      case 'wlink_run': {
        const env = args.env && typeof args.env === 'object' && !Array.isArray(args.env) && Object.keys(args.env).length ? Object.fromEntries(Object.entries(args.env as Record<string, unknown>).map(([k, v]) => [k, String(v ?? '')])) : undefined
        const keepOnTop = optionalString(args.keepOnTop)
        // An older node would run the job without them, silently: refuse first.
        if (env)
          await this.requireFeature(link, 'job-env', 'job environment variables')
        if (keepOnTop)
          await this.requireFeature(link, 'job-top', 'keeping a job\'s window on top')
        const sampleMs = optionalNumber(args.sampleMs)
        const job = await call<JobInfo>({ cmd: 'job-run', project: requireString(args, 'project'), command: requireString(args, 'command'), cwd: args.cwd, profile: args.profile, label: args.label, timeoutSec: optionalNumber(args.timeoutSec), onDesktop: args.onDesktop === true ? true : undefined, env, keepOnTop, sampleMs })
        const wait = Math.min(Math.max(optionalNumber(args.waitSeconds) ?? 0, 0), 600)
        if (!wait)
          return { job, note: 'Started. Read its output with wlink_job_logs.' }
        return this.waitForJob(link, job.id, wait)
      }
      case 'wlink_jobs':
        return call({ cmd: 'jobs' })
      case 'wlink_job_stats': {
        await this.requireFeature(link, 'job-samples', 'job resource samples')
        const stats = await call<{ columns: string[], samples: unknown[][], summary: Record<string, unknown> }>({ cmd: 'job-stats', id: requireString(args, 'id'), from: optionalNumber(args.from) })
        // Long series: every n-th sample, so the answer stays readable (summary is over all of them).
        const most = Math.min(Math.max(optionalNumber(args.maxSamples) ?? 300, 0), 5000)
        const step = stats.samples.length > most && most > 0 ? Math.ceil(stats.samples.length / most) : 1
        return { ...stats, samples: most === 0 ? [] : stats.samples.filter((_, i) => i % step === 0 || i === stats.samples.length - 1), ...(step > 1 ? { thinned: `one sample in ${step} of ${stats.samples.length} (the summary is over all)` } : {}) }
      }
      case 'wlink_processes': {
        await this.requireFeature(link, 'procs', 'process lists')
        const action = args.action === 'kill' ? 'kill' : 'list'
        if (action === 'kill')
          return call({ cmd: 'proc-kill', name: optionalString(args.name), pid: optionalNumber(args.pid), tree: args.tree === true || undefined, project: optionalString(args.project) })
        const list = await call<{ cores: number, count: number, processes: Array<{ pid: number, ppid: number, name: string, cpuMs: number, memoryMB: number, session: number }> }>({ cmd: 'proc-list', name: optionalString(args.name), max: optionalNumber(args.max) })
        return { cores: list.cores, count: list.count, processes: list.processes.map(p => `${p.pid}\t${p.name}\t${Math.round(p.memoryMB)} MB\tcpu ${Math.round(p.cpuMs / 1000)} s\tparent ${p.ppid}\tsession ${p.session}`).join('\n') }
      }
      case 'wlink_system_file':
        await this.requireFeature(link, 'system-files', 'reading system files')
        return this.fetchSystemFile(link, call, requireString(args, 'path'), requireString(args, 'localDir'))
      case 'wlink_job_logs':
        return call({ cmd: 'job-logs', id: requireString(args, 'id'), offset: optionalNumber(args.offset) ?? 0, max: optionalNumber(args.maxBytes) })
      case 'wlink_job_cancel':
        return call({ cmd: 'job-cancel', id: requireString(args, 'id') })
      case 'wlink_forward': {
        const action = args.action ?? 'start'
        if (action === 'list')
          return { forwards: this.host.forwards().map(f => ({ node: f.nodeName, remotePort: f.remotePort, localPort: f.localPort, url: `http://127.0.0.1:${f.localPort}/` })) }
        if (action === 'stop')
        {
          // By this PC's port, or by the node's port on that node.
          const port = Number(args.localPort ?? args.remotePort)
          const forward = this.host.forwards().find(f => f.localPort === port) ?? forwards().find(f => f.remotePort === port)
          return { stopped: !!forward && await this.host.stopForward(forward.localPort) }
        }
        const remotePort = Number(args.remotePort)
        if (!Number.isInteger(remotePort))
          throw new Error('"remotePort" is required.')
        const forward = await this.host.startForward(remotePort, optionalNumber(args.localPort), via, node)
        return { remotePort, localPort: forward.localPort, url: `http://127.0.0.1:${forward.localPort}/` }
      }
      case 'wlink_windows':
        return call({ cmd: 'kvm-windows' })
      case 'wlink_screenshot': {
        const region = regionOf(args.region)
        const zoom = optionalNumber(args.zoom)
        const shot = await uiScreenshot(call, { hwnd: optionalString(args.hwnd), region, scale: optionalNumber(args.scale), zoom, maxWidth: optionalNumber(args.maxWidth) ?? (region ? 1600 : undefined) })
        // The MCP server turns `image` into an image the model sees.
        return {
          image: { data: shot.png, mimeType: 'image/png' },
          width: shot.width,
          height: shot.height,
          scale: shot.scale,
          ...(shot.regionAsked ? { region: { ...shot.regionAsked, width: shot.originalWidth, height: shot.originalHeight } } : {}),
          note: screenshotNote(shot, args.hwnd ? 'window' : 'desktop'),
        }
      }
      case 'wlink_ui_input': {
        const action = requireString(args, 'action')
        return call({
          cmd: 'kvm-input',
          hwnd: optionalString(args.hwnd),
          action,
          mode: args.mode,
          x: optionalNumber(args.x),
          y: optionalNumber(args.y),
          scale: optionalNumber(args.scale),
          text: typeof args.text === 'string' ? args.text : undefined,
          key: typeof args.key === 'string' ? args.key : undefined,
          delta: optionalNumber(args.delta),
          x2: optionalNumber(args.x2),
          y2: optionalNumber(args.y2),
          durationMs: optionalNumber(args.durationMs),
          holdMs: optionalNumber(args.holdMs),
          button: args.button === 'right' || args.button === 'middle' || args.button === 'left' ? args.button : undefined,
        })
      }
      case 'wlink_pixel': {
        const reply = await uiPixels(call, { hwnd: optionalString(args.hwnd), points: pointsOf(args), scale: optionalNumber(args.scale) })
        return reply.pixels.length === 1 ? { color: reply.pixels[0]!.color, x: reply.pixels[0]!.x, y: reply.pixels[0]!.y, ms: reply.ms } : reply
      }
      case 'wlink_topmost':
        return call({ cmd: 'kvm-topmost', hwnd: requireString(args, 'hwnd'), on: args.on !== false, front: args.front === true || undefined })
      case 'wlink_ui_batch': {
        if (!Array.isArray(args.steps))
          throw new Error('"steps" is required: a list of steps.')
        const result = await runUiBatch(call, args.steps as never, {
          defaults: { hwnd: optionalString(args.hwnd), scale: optionalNumber(args.scale), mode: args.mode === 'post' || args.mode === 'send' ? args.mode : undefined },
          stopOnFail: args.stopOnFail !== false,
        })
        const { images, ...rest } = result
        // The MCP server turns `images` into images the model sees, in step order.
        return images.length ? { ...rest, images } : rest
      }
      case 'wlink_ui_tree': {
        const tree = await call<{ elements: UiElement[], truncated: boolean, minimized?: boolean }>({ cmd: 'ui-tree', hwnd: requireString(args, 'hwnd'), filter: args.filter === 'all' ? 'all' : undefined, max: optionalNumber(args.max) })
        // One line per control: compact for the model, everything it needs to act.
        const lines = tree.elements.map(e => `${'  '.repeat(Math.min(e.depth ?? 0, 20))}${e.type}${e.name ? ` "${e.name}"` : ''}${e.value !== undefined ? ` = "${e.value}"` : ''}${e.toggled ? ` [${e.toggled}]` : ''}${e.selected ? ' [selected]' : ''}${e.expanded ? ` [${e.expanded}]` : ''}${e.enabled === false ? ' [disabled]' : ''}${e.focused ? ' [focused]' : ''}${e.actions?.length ? ` {${e.actions.join(',')}}` : ''} id=${e.id}`)
        return { controls: lines.join('\n'), count: tree.elements.length, truncated: tree.truncated, minimized: tree.minimized }
      }
      case 'wlink_ui_act':
        return call({
          cmd: 'ui-act',
          hwnd: requireString(args, 'hwnd'),
          ...uiTargetOf(args),
          action: requireString(args, 'action'),
          value: typeof args.value === 'string' ? args.value : undefined,
          state: args.state === 'on' || args.state === 'off' ? args.state : undefined,
        })
      case 'wlink_wait': {
        const kind = requireString(args, 'kind')
        const timeoutMs = (optionalNumber(args.timeoutSec) ?? 30) * 1000
        if (kind === 'pixel' || kind === 'change' || kind === 'stable') {
          const reply = await uiScreenWait(call, {
            hwnd: optionalString(args.hwnd),
            kind,
            x: optionalNumber(args.x),
            y: optionalNumber(args.y),
            scale: optionalNumber(args.scale),
            color: optionalString(args.color),
            not: args.not === true,
            tolerance: optionalNumber(args.tolerance),
            region: regionOf(args.region),
            threshold: optionalNumber(args.threshold),
            stableMs: optionalNumber(args.stableMs),
            timeoutMs,
          })
          return { ...reply, seconds: Math.round(reply.ms) / 1000 }
        }
        const started = Date.now()
        const reply = await call<Record<string, unknown>>({
          cmd: 'ui-wait',
          kind: requireString(args, 'kind'),
          hwnd: typeof args.hwnd === 'string' && args.hwnd ? args.hwnd : undefined,
          ...uiTargetOf(args),
          title: typeof args.title === 'string' ? args.title : undefined,
          text: typeof args.text === 'string' ? args.text : undefined,
          gone: args.gone === true ? true : undefined,
          timeoutSec: Math.max(1, Math.ceil(timeoutMs / 1000)),
        })
        return { ...reply, ms: Date.now() - started }
      }
      case 'wlink_reverse': {
        const action = args.action ?? 'start'
        if (action === 'list')
          return { reverses: this.host.reverses(node) }
        const nodePort = Number(args.nodePort)
        if (!Number.isInteger(nodePort))
          throw new Error('"nodePort" is required.')
        if (action === 'stop') {
          await this.host.stopReverse(nodePort, node)
          return { stopped: nodePort }
        }
        const localPort = optionalNumber(args.localPort) ?? nodePort
        await this.host.startReverse(nodePort, localPort, node)
        return { nodePort, localPort, note: `Programs on the node reach 127.0.0.1:${nodePort} there, which is this PC's 127.0.0.1:${localPort}.` }
      }
      case 'wlink_android_apps':
        return call({ cmd: 'android-apps', query: typeof args.query === 'string' ? args.query : undefined, system: args.system === true })
      case 'wlink_android_install': {
        let project = typeof args.project === 'string' ? args.project : ''
        let path = typeof args.path === 'string' ? args.path : ''
        if (typeof args.localPath === 'string' && args.localPath) {
          // A local APK goes to the node's "apks" project first.
          project ||= 'apks'
          path = basename(args.localPath)
          await call({ cmd: 'project-create', project })
          await this.upload(link, args.localPath, project, path)
        }
        if (!project || !path)
          throw new Error('Give localPath (an APK on this PC), or project and path (an APK on the node).')
        return call({ cmd: 'android-install', project, path, waitSeconds: optionalNumber(args.waitSeconds) })
      }
      case 'wlink_android_uninstall':
        return call({ cmd: 'android-uninstall', package: requireString(args, 'package'), waitSeconds: optionalNumber(args.waitSeconds) })
      case 'wlink_android_launch':
        return call({ cmd: 'android-launch', package: requireString(args, 'package'), activity: typeof args.activity === 'string' && args.activity ? args.activity : undefined })
      case 'wlink_android_logcat':
        return call({ cmd: 'android-logcat', package: typeof args.package === 'string' && args.package ? args.package : undefined, lines: optionalNumber(args.lines), filter: typeof args.filter === 'string' && args.filter ? args.filter : undefined })
      case 'wlink_adb':
        return this.adb(link, typeof args.action === 'string' ? args.action : 'connect', typeof args.code === 'string' ? args.code : undefined)
      case 'wlink_ocr': {
        const read = await call<{ lines: Array<{ text: string, x: number, y: number, w: number, h: number }>, originX: number, originY: number }>({ cmd: 'ocr', hwnd: typeof args.hwnd === 'string' && args.hwnd ? args.hwnd : undefined })
        return { origin: { x: read.originX, y: read.originY }, lines: read.lines.map(l => `${l.text}  @${l.x},${l.y} ${l.w}x${l.h}`).join('\n') }
      }
      default:
        throw new Error(`Unknown W-Link tool "${tool}".`)
    }
  }

  /** One Ollama call through the link, collected into its JSON reply. */
  private async ai(link: NodeLink, method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
    const chunks: Buffer[] = []
    let status = 0
    await link.ai({ method, path, contentType: body ? 'application/json' : undefined, body: body ? JSON.stringify(body) : undefined }, {
      head: (code) => {
        status = code
      },
      chunk: data => chunks.push(Buffer.from(data)),
    })
    const textBody = Buffer.concat(chunks).toString('utf8')
    if (status >= 400)
      throw new Error(`Ollama on the node answered ${status}: ${textBody.slice(0, 300)}`)
    return JSON.parse(textBody)
  }

  /**
   * The ADB bridge to an Android node: forwards the device's own adbd through W-Link's pinned TLS, then runs adb here.
   * `connect` (Wireless debugging's port; turned on first when the node may), `pair` (the code from Wireless debugging >
   * Pair device with pairing code, while that screen is open), `disconnect`, `status`.
   */
  private async adb(link: NodeLink, action: string, code?: string): Promise<unknown> {
    const status = async () => (await link.call<Telemetry>({ cmd: 'status', via: 'claude' })).android
    let android = await status()
    if (!android)
      throw new Error(`${link.node.name} is not an Android node. Name one with "node".`)
    const adb = adbPath()
    const runAdb = async (...args: string[]) => {
      try {
        const { stdout, stderr } = await run(adb, args, { timeout: 30_000, windowsHide: true })
        return `${stdout}${stderr}`.trim()
      }
      catch (error) {
        const e = error as { stdout?: string, stderr?: string, code?: string }
        if (e.code === 'ENOENT')
          throw new Error('adb is not on this PC: install the Android SDK platform-tools, or set ANDROID_HOME.')
        return `${e.stdout ?? ''}${e.stderr ?? errorMessage(error)}`.trim()
      }
    }
    const forwardTo = async (port: number) => {
      const existing = this.host.forwards().find(f => f.node === link.node.fingerprint && f.remotePort === port)
      return existing ?? this.host.startForward(port, 0, 'claude', link.node.fingerprint)
    }
    if (action === 'status')
      return { adb: android.adb, forwarding: android.forwarding, devices: await runAdb('devices', '-l') }
    if (!android.forwarding)
      throw new Error('Port forwarding (the ADB bridge) is off on the Android node. Turn it on in W-Link Node there.')
    if (action === 'pair') {
      if (!code || !/^\d{6}$/.test(code))
        throw new Error('Give the 6-digit code from Wireless debugging > Pair device with pairing code, on the device.')
      if (!android.adb.pairingPort)
        throw new Error('No pairing port: on the device, open Settings > Developer options > Wireless debugging > Pair device with pairing code, and keep it open.')
      const forward = await forwardTo(android.adb.pairingPort)
      const out = await runAdb('pair', `127.0.0.1:${forward.localPort}`, code)
      await this.host.stopForward(forward.localPort)
      return { output: out, next: 'Now wlink_adb connect.' }
    }
    if (action === 'disconnect') {
      const port = android.adb.connectPort ?? android.adb.tcpPort
      const forward = port ? this.host.forwards().find(f => f.node === link.node.fingerprint && f.remotePort === port) : undefined
      if (!forward)
        return { output: 'Not connected through W-Link.' }
      const out = await runAdb('disconnect', `127.0.0.1:${forward.localPort}`)
      await this.host.stopForward(forward.localPort)
      return { output: out }
    }
    let asked = false
    if (!android.adb.connectPort && !android.adb.tcpPort && android.adb.canToggle) {
      await link.call({ cmd: 'android-wireless', on: true, via: 'claude' })
      asked = true
      android = (await status())!
    }
    const port = android.adb.connectPort ?? android.adb.tcpPort
    if (!port) {
      throw new Error(asked || android.adb.wirelessDebugging
        ? 'Wireless debugging is starting: Android asks the person at the device, once per Wi-Fi network, to allow it ("Always allow on this network"). Try again when they did.'
        : 'Wireless debugging is off on the device: turn it on in Developer options (or let W-Link Node keep it on).')
    }
    const forward = await forwardTo(port)
    const serial = `127.0.0.1:${forward.localPort}`
    const out = await runAdb('connect', serial)
    const offline = /offline|failed|refused/i.test(out) || /offline/.test(await runAdb('-s', serial, 'get-state'))
    return {
      serial,
      output: out,
      note: offline
        ? 'adb reached the device but is not trusted for Wireless debugging yet: open Wireless debugging > Pair device with pairing code on the device, then wlink_adb pair with its code, then connect again.'
        : `Use adb -s ${serial} (install, shell, logcat), or Gradle and Android Studio: the device is listed as ${serial}.`,
    }
  }

  /** Waits for a job (up to `seconds`) and returns its state and the end of its log. */
  private async waitForJob(link: NodeLink, id: string, seconds: number): Promise<unknown> {
    const end = Date.now() + seconds * 1000
    let offset = 0
    let output = ''
    for (;;) {
      const part = await link.call<{ text: string, offset: number, state: string, exitCode?: number | null, done: boolean }>({ cmd: 'job-logs', id, offset, via: 'claude' })
      output += part.text
      if (output.length > 60_000)
        output = `[…]\n${output.slice(-50_000)}`
      offset = part.offset
      if (part.done || Date.now() > end) {
        return {
          id,
          state: part.state,
          exitCode: part.exitCode,
          finished: part.done,
          output,
          note: part.done ? undefined : `Still running after ${seconds} s. Read more with wlink_job_logs (offset ${offset}).`,
        }
      }
      await new Promise(resolveWait => setTimeout(resolveWait, 500))
    }
  }

  /**
   * Copies a read-only system file of the node (a DLL, say) into a local folder, checking its SHA-256 as it arrives.
   * The node decides what may be read (system-files.ts).
   */
  private async fetchSystemFile(link: NodeLink, call: <T>(request: Record<string, unknown>) => Promise<T>, path: string, localDir: string): Promise<unknown> {
    const name = path.split(/[\\/]/).pop()!
    await mkdir(localDir, { recursive: true })
    const target = join(localDir, name)
    const partial = `${target}.wlink-part`
    const hash = createHash('sha256')
    const handle = await openFile(partial, 'w')
    let first: { path: string, size: number, modified: number, pe?: unknown } | undefined
    let offset = 0
    try {
      for (;;) {
        const chunk = await call<{ path: string, size: number, modified: number, data: string, eof: boolean, pe?: unknown }>({ cmd: 'sys-file-get', path, offset })
        if (!first)
          checkFileLimit(path, chunk.size, link.maxFileBytes?.(), 'this PC')
        first ??= chunk
        if (chunk.size !== first.size || chunk.modified !== first.modified)
          throw new Error(`${path} changed on the node while it was copied. Try again.`)
        const data = Buffer.from(chunk.data, 'base64')
        await handle.write(data, 0, data.length, offset)
        hash.update(data)
        offset += data.length
        if (chunk.eof || !data.length)
          break
      }
    }
    catch (error) {
      await handle.close()
      await rm(partial, { force: true })
      throw error
    }
    await handle.close()
    if (offset !== first!.size) {
      await rm(partial, { force: true })
      throw new Error(`Got ${offset} of ${first!.size} bytes of ${path}.`)
    }
    await rm(target, { force: true })
    await rename(partial, target)
    return { nodePath: first!.path, localPath: target, size: offset, sha256: hash.digest('hex'), modified: new Date(first!.modified).toISOString(), pe: first!.pe }
  }

  /** Copies a local file, or every file of a local folder, into a node project (no deletions). */
  private async upload(link: NodeLink, localPath: string, project: string, remotePath: string): Promise<unknown> {
    const files = await localFiles(localPath, remotePath)
    // All or none: a limit is known before the first file goes.
    files.forEach(file => checkFileLimit(file.remote, file.size, link.maxFileBytes?.(), 'this PC'))
    let bytes = 0
    for (const file of files) {
      // Marked as an upload: a later wlink_sync leaves these files alone, even where an earlier sync once sent one.
      await uploadFile(link, project, file.remote, file.local, { path: file.remote, size: file.size, hash: await hashFile(file.local) }, 'claude', undefined, { upload: true })
      bytes += file.size
    }
    return { project, files: files.map(f => f.remote).slice(0, 200), count: files.length, bytes }
  }
}

/** The arguments of `claude` that add W-Link. The name goes before -e: -e takes several values and would swallow it. */
const claudeAdd = (server: AiServer) => ['mcp', 'add', '--scope', 'user', mcpName, ...Object.entries(server.env ?? {}).flatMap(([name, value]) => ['-e', `${name}=${value}`]), '--', server.command, ...server.args]

/** Windows' short form of a path (C:\PROGRA~1\…), when it has spaces and the drive keeps short names. */
async function shortPath(path: string): Promise<string> {
  if (!/\s/.test(path) || /[%"]/.test(path) || process.platform !== 'win32')
    return path
  const { stdout } = await run(system32('cmd.exe'), ['/d', '/s', '/c', `"for %I in ("${path}") do @echo %~sI"`], { windowsHide: true, timeout: 10_000, windowsVerbatimArguments: true }).catch(() => ({ stdout: '' }))
  const short = stdout.trim()
  return short && existsSync(short) ? short : path
}

/** Runs the Claude Code CLI. An npm install puts a .cmd shim on PATH, which only cmd.exe can start. */
function runClaude(claude: string, args: string[]) {
  return /\.(?:cmd|bat)$/i.test(claude)
    ? run(system32('cmd.exe'), ['/d', '/s', '/c', `"${[claude, ...args].map(arg => `"${arg}"`).join(' ')}"`], { windowsHide: true, timeout: 30_000, windowsVerbatimArguments: true })
    : run(claude, args, { windowsHide: true, timeout: 30_000 })
}
