import type { Server } from 'node:http'

import type { Forward, Identity, InputRequest, Invite, JobInfo, KnownDevice, LiveHandlers, LiveMessage, LiveRequest, ReverseForward, RouteNode, Screenshot, SyncProgress, Telemetry, WindowInfo } from '@wlink/core'

import type { AppPrefs, ClientState, ModelView } from '../shared/contracts'

import process from 'node:process'

import { Buffer } from 'node:buffer'
import { execFile, spawn } from 'node:child_process'

import { basename } from 'node:path'

import {
  createAiBridge,
  DeviceRegistry,
  errorMessage,
  JsonStore,
  listenLocal,
  LiveConnection,
  loadOrCreateIdentity,
  NodeLink,
  jobProfiles,
  pairWithNode,
  pullPath,
  pushFolder,
  renderProfile,
  discoverNodes,
  routeCandidates,
  findDevice,
  shortFingerprint,
  createInvite,
  pairInvitedNodes,
  pendingInvites,
  saveInvite,
  sendUpdate,
  startForward,
  startReverse,
  system32,
  writeInvite,
  waitForRestart,
  wakeOnLan,
  cleanFileLimit,
  limitBytes,
  NetworkPaths,
  testSpeed,
} from '@wlink/core'

import type { DevSettings, Notice } from './dev-tools'

import { claudeCode, ClaudeSwitch } from './claude-switch'
import { ManualFiles } from './manual-files'
import { cleanTools, Offload } from './offload'
import { DevTools } from './dev-tools'
import { RemoteGpuClient } from './remote-gpu'

interface ClientSettings {
  /** The fingerprint of the node in use. */
  selected?: string
  bridge: { enabled: boolean, port: number, autoRoute: boolean, fallbackLocal: boolean, localUrl: string }
  /** Local folder linked to a node project: key `<node fingerprint>:<project>`. */
  links: Record<string, string>
  /** The AI Switch. Off until the user turns it on. */
  claudeOn: boolean
  /** The AI apps the switch connects (their IDs). */
  aiApps: string[]
  /** Offloaded tools (see offload.ts). */
  offload?: { on: boolean, tools: string[] }
  /** Start with Windows (hidden, in the tray), and keep running in the tray when the window closes. */
  startWithWindows?: boolean
  /** Large files over every connection to a node at once. On unless turned off: it is only used where it is faster. */
  allConnections?: boolean
  /** The largest file this PC sends or takes, in MB (see AppPrefs). */
  maxFileMB?: number
  keepInTray?: boolean
  /** Each node's network adapters (MAC addresses) and last address, learned while it was on: for Wake-on-LAN. */
  wake?: Record<string, { macs: string[], address?: string }>
  /** Notifications, automatic and reverse forwards, live sync (see dev-tools.ts). */
  dev?: DevSettings
}

const defaults: ClientSettings = { bridge: { enabled: true, port: 11435, autoRoute: true, fallbackLocal: true, localUrl: 'http://127.0.0.1:11434' }, links: {}, claudeOn: false, aiApps: [claudeCode] }

/** Another paired node (not the selected one): kept reachable for AI routing. */
interface Peer {
  link: NodeLink
  reachable: boolean
  telemetry?: Telemetry
  checkedAt: number
  /** A status check has finished (answered or failed) since this link was made: until then `reachable` means nothing. */
  checked?: boolean
}

/** A forward belongs to the node it was made for, whichever node is selected later. */
type NodeForward = Forward & { node: string, nodeName: string }

const peerRefreshMs = 10_000
/** How often to look for nodes that stopped answering at a new address. */
const findAgainMs = Number(process.env.WLINK_FIND_AGAIN_MS) || 60_000
const modelsRefreshMs = 30_000

/** How a model of `sizeMB` fits a GPU with `vramMB`: Ollama also needs room for the context (KV cache). */
export function vramFit(sizeMB: number, vramMB: number | undefined): ModelView['fit'] {
  if (!vramMB)
    return 'unknown'
  if (sizeMB <= vramMB * 0.8)
    return 'fits'
  if (sizeMB <= vramMB)
    return 'tight'
  return 'spills'
}

/**
 * The client: pairs with nodes, keeps a pinned link to the selected one, and runs the local AI bridge.
 * Everything lives in `%APPDATA%\W-Link`: client-identity.json, nodes.json, client-settings.json.
 */
export class ClientService {
  private readonly store = new JsonStore()
  private identity!: Identity
  private nodes!: DeviceRegistry
  private settings: ClientSettings = structuredClone(defaults)
  private link?: NodeLink
  private reachable = false
  private linkError?: string
  private telemetry?: Telemetry
  private actionError?: string
  private bridge?: Server
  private bridgeListening = false
  private bridgeError?: string
  private readonly calls = { ok: 0, failed: 0, last: undefined as string | undefined, lastTarget: undefined as string | undefined }
  private readonly peers = new Map<string, Peer>()
  private models: ModelView[] = []
  private modelsAt = 0
  private modelsFor?: string
  private refreshing = false
  private projects: string[] = []
  private jobs: JobInfo[] = []
  private busy?: string
  private lastResult?: string
  private boostError?: string
  private lastJobId?: string
  private readonly forwards = new Map<number, NodeForward>()
  /** Reverse forwards an AI app opened on a node that is not the selected one: key `<fingerprint>:<node port>`. */
  private readonly otherReverses = new Map<string, ReverseForward>()
  /** Live views open in this app's windows: key, the window's ID. */
  private readonly liveViews = new Map<number, { connection: LiveConnection, node: string }>()
  private lookedAt = 0
  /** Set by main while the live view has its own window. */
  liveWindow = false
  private claude!: ClaudeSwitch
  private offload!: Offload
  private remoteGpu!: RemoteGpuClient
  private dev!: DevTools
  readonly files = new ManualFiles({
    link: node => this.linkOf(node),
    newLink: (node) => {
      const known = this.nodes.get(node)
      if (!known?.url)
        throw new Error('That node is not paired any more.')
      // At the address where it answers now.
      return this.linkTo({ ...known, url: this.linkOf(node)?.node.url ?? known.url })
    },
    name: node => this.nodes.get(node)?.name ?? 'the node',
  })

  private nodeUpdate: ClientState['nodeUpdate'] = {}
  private invites: Invite[] = []
  private inviteTimer?: ReturnType<typeof setInterval>
  private checkingInvites = false
  private inviteNote?: string
  private progress?: NonNullable<ClientState['boost']['progress']> & { startedAt: number }

  /** Turns sync progress into the progress bar's numbers (speed: since the transfer phase began). */
  private trackProgress(verb: string, project: string) {
    return (p: SyncProgress) => {
      const label = p.phase === 'check' ? `Checking files of ${project}` : `${verb} ${project}`
      if (!this.progress || this.progress.label !== label)
        this.progress = { label, bytes: 0, totalBytes: 0, files: 0, totalFiles: 0, rate: 0, startedAt: Date.now() }
      const seconds = (Date.now() - this.progress.startedAt) / 1000
      Object.assign(this.progress, { bytes: p.bytes, totalBytes: p.totalBytes, files: p.done, totalFiles: p.total, rate: seconds > 0.5 ? p.bytes / seconds : 0 })
      this.busy = `${label}…`
    }
  }

  /** `mcpSource` is the bundled MCP server file, copied out when the AI Switch registers it. */
  constructor(private readonly mcpSource: string) {}

  async init(): Promise<void> {
    this.identity = await loadOrCreateIdentity(this.store, undefined, 'client-identity.json')
    this.nodes = await new DeviceRegistry(this.store, 'nodes.json').load()
    const saved = await this.store.read<Partial<ClientSettings>>('client-settings.json')
    this.settings = { ...structuredClone(defaults), ...saved, bridge: { ...defaults.bridge, ...saved?.bridge }, links: { ...saved?.links } }
    this.useNode(this.settings.selected)
    this.offload = new Offload(this.store, {
      link: () => (this.reachable ? this.link : undefined),
      nodeName: () => this.link?.node.name ?? 'the node',
      settings: () => ({ on: !!this.settings.offload?.on, tools: this.settings.offload?.tools ?? [] }),
    })
    if (this.settings.offload?.on)
      await this.offload.apply()
    this.remoteGpu = new RemoteGpuClient(this.store, {
      startForward: (remote, local, node) => this.forward(remote, local, 'app', node),
      stopForward: local => this.unforward(local),
      node: () => this.link && { fingerprint: this.link.node.fingerprint, name: this.link.node.name },
      known: fingerprint => !!this.nodes.get(fingerprint),
    })
    await this.remoteGpu.init()
    this.dev = new DevTools(this.store, {
      link: () => this.link,
      node: () => (this.link ? { fingerprint: this.link.node.fingerprint, name: this.link.node.name } : undefined),
      me: () => this.identity.name,
      settings: () => this.settings.dev ?? {},
      save: async (change) => {
        this.settings.dev = { ...this.settings.dev, ...change }
        await this.saveSettings()
      },
      folder: project => this.settings.links[`${this.settings.selected}:${project}`],
      forwards: () => [...this.forwards.values()].filter(f => f.node === this.settings.selected),
      forward: (remote, local) => this.forward(remote, local),
      unforward: local => this.unforward(local),
    })
    await this.dev.useNode()
    // Pre-paired nodes this PC made: look for them every few seconds while any is waiting.
    this.inviteTimer = setInterval(() => void this.checkInvites(), 5000)
    void this.checkInvites()
    await this.applyBridge()
    this.claude = new ClaudeSwitch(this.store, {
      link: name => (name === undefined ? this.link : this.linkOf(this.findNode(name).fingerprint)),
      nodes: () => this.nodes.list().map(node => ({ name: node.name, id: shortFingerprint(node.fingerprint), url: node.url ?? '', selected: node.fingerprint === this.settings.selected, reachable: this.reachableNode(node.fingerprint) })),
      forwards: () => [...this.forwards.values()],
      startForward: (remote, local, via, node) => this.forward(remote, local, via, node),
      stopForward: local => this.unforward(local),
      wake: async (name) => {
        const node = name ? this.findNode(name) : this.nodes.get(this.settings.selected ?? '')
        if (!node)
          throw new Error('No node is selected.')
        const state = await this.wakeNode(node.fingerprint)
        if (state.error)
          throw new Error(state.error)
        return `${state.invites.note ?? 'Sent.'} Check with wlink_status in a minute.`
      },
      reverses: node => (node === this.settings.selected
        ? this.dev.reverseList()
        : [...this.otherReverses].filter(([key]) => key.startsWith(`${node}:`)).map(([, r]) => ({ nodePort: r.nodePort, localPort: r.localPort }))),
      startReverse: async (nodePort, localPort, node) => {
        if (node === this.settings.selected)
          return this.dev.addReverse(nodePort, localPort)
        await this.otherReverses.get(`${node}:${nodePort}`)?.close()
        this.otherReverses.set(`${node}:${nodePort}`, await startReverse(() => this.linkOf(node), nodePort, localPort, 'claude'))
      },
      stopReverse: async (nodePort, node) => {
        if (node === this.settings.selected)
          return this.dev.removeReverse(nodePort)
        await this.otherReverses.get(`${node}:${nodePort}`)?.close()
        this.otherReverses.delete(`${node}:${nodePort}`)
      },
    }, this.mcpSource, () => this.settings.aiApps)
    this.claude.init()
    if (this.settings.claudeOn)
      await this.claude.setOn(true).catch(() => {})
  }

  /** A link that keeps to this PC's own file size limit, whatever it is at the time. */
  private linkTo(node: KnownDevice & { url: string }): NodeLink {
    const link = new NodeLink(node, this.identity)
    link.maxFileBytes = () => limitBytes(this.settings.maxFileMB)
    link.paths = new NetworkPaths(link, () => this.settings.allConnections !== false)
    return link
  }

  private async saveSettings(): Promise<void> {
    await this.store.write('client-settings.json', this.settings)
  }

  /** The link to a paired node, selected or not. */
  private linkOf(fingerprint: string): NodeLink | undefined {
    return this.link?.node.fingerprint === fingerprint ? this.link : this.peers.get(fingerprint)?.link
  }

  private reachableNode(fingerprint: string): boolean {
    return fingerprint === this.settings.selected ? this.reachable : this.peers.get(fingerprint)?.reachable ?? false
  }

  /** A paired node by its name or (the start of) its ID. */
  private findNode(name: string): KnownDevice {
    const list = this.nodes.list()
    const node = findDevice(list, name)
    if (!node)
      throw new Error(`No paired node is called "${name}". Paired: ${list.map(n => `${n.name} (${shortFingerprint(n.fingerprint)})`).join(', ') || 'none'}.`)
    return node
  }

  /**
   * Looks for nodes that stopped answering at another address (a new one from the router), by their key. A new address
   * is only kept once the node behind it answered on the pinned link: discovery itself proves nothing.
   */
  private async findMovedNodes(): Promise<void> {
    // Lost means a check finished and failed. Right after the start, the other nodes' first checks are still running:
    // counting those as lost replaced a working address with another one the node also announces (a Galaxy S22's
    // USB tethering address, which stops working when the cable is out).
    const lost = this.nodes.list().filter(node => node.url && (node.fingerprint === this.settings.selected
      ? !this.reachable && this.linkError !== undefined
      : this.peers.get(node.fingerprint)?.checked === true && !this.peers.get(node.fingerprint)!.reachable))
    if (!lost.length || Date.now() - this.lookedAt < findAgainMs)
      return
    this.lookedAt = Date.now()
    const found = await discoverNodes(1500).catch(() => [])
    for (const node of lost) {
      const seen = found.find(f => f.fingerprint === node.fingerprint)
      for (const address of seen?.addresses ?? []) {
        const url = `https://${address}:${seen!.port}`
        if (url === node.url)
          continue
        const link = this.linkTo({ ...node, url })
        const answers = await link.call({ cmd: 'ping' }).then(() => true, () => false)
        link.close()
        const current = this.nodes.get(node.fingerprint)
        if (!answers || !current)
          continue
        await this.nodes.add({ ...current, url })
        this.inviteNote = `${node.name} has a new address: ${address}.`
        if (this.settings.selected === node.fingerprint) {
          this.useNode(node.fingerprint)
        }
        else {
          this.peers.get(node.fingerprint)?.link.close()
          this.peers.delete(node.fingerprint)
          this.syncPeers()
        }
        break
      }
    }
  }

  /** Points the link at a paired node, or at the first one when that one is gone. */
  private useNode(fingerprint?: string): void {
    const node: KnownDevice | undefined = (fingerprint ? this.nodes.get(fingerprint) : undefined) ?? this.nodes.list()[0]
    // A link still good for its node: paired, at the same address, with the same key.
    const good = (link: NodeLink) => {
      const known = this.nodes.get(link.node.fingerprint)
      return known?.url === link.node.url && known.linkKey === link.node.linkKey
    }
    // The node that was selected stays connected as one of the others: what runs on its link (a job an AI app waits for)
    // must not break because another node was picked.
    const before = this.link
    if (before && good(before) && before.node.fingerprint !== node?.fingerprint)
      this.peers.set(before.node.fingerprint, { link: before, reachable: this.reachable, telemetry: this.telemetry, checkedAt: Date.now() })
    else if (before && !(good(before) && before.node.fingerprint === node?.fingerprint))
      before.close()
    this.link = undefined
    this.telemetry = undefined
    this.reachable = false
    this.linkError = undefined
    this.settings.selected = node?.fingerprint
    if (node?.url) {
      const peer = this.peers.get(node.fingerprint)
      this.peers.delete(node.fingerprint)
      if (before && good(before) && before.node.fingerprint === node.fingerprint) {
        this.link = before
      }
      else if (peer && good(peer.link)) {
        this.link = peer.link
        this.telemetry = peer.telemetry
        this.reachable = peer.reachable
      }
      else {
        peer?.link.close()
        this.link = this.linkTo({ ...node, url: node.url })
      }
    }
    // Nothing of the other node may stay on screen: its job could be canceled here by mistake.
    this.projects = []
    this.jobs = []
    this.lastJobId = undefined
    this.models = []
    this.modelsAt = 0
    this.syncPeers()
    // Live syncs, reverse forwards, and job watching follow the selected node.
    void this.dev?.useNode()
  }

  /** Keeps one link to every paired node other than the selected one. */
  private syncPeers(): void {
    const wanted = new Set(this.nodes.list().filter(n => n.fingerprint !== this.settings.selected && n.url).map(n => n.fingerprint))
    for (const [fingerprint, peer] of this.peers) {
      if (!wanted.has(fingerprint)) {
        peer.link.close()
        this.peers.delete(fingerprint)
      }
    }
    for (const fingerprint of wanted) {
      if (!this.peers.has(fingerprint)) {
        const node = this.nodes.get(fingerprint)!
        this.peers.set(fingerprint, { link: this.linkTo({ ...node, url: node.url! }), reachable: false, checkedAt: 0 })
      }
    }
  }

  /** Status of the other nodes, every 10 s, so AI calls can go where a model is loaded. */
  private async refreshPeers(): Promise<void> {
    await Promise.all([...this.peers.values()].filter(p => Date.now() - p.checkedAt > peerRefreshMs).map(async (peer) => {
      peer.checkedAt = Date.now()
      try {
        peer.telemetry = await peer.link.call<Telemetry>({ cmd: 'status' })
        peer.reachable = true
        this.learnWake(peer.link.node.fingerprint, peer.telemetry)
      }
      catch {
        peer.reachable = false
      }
      peer.checked = true
    }))
  }

  /** The selected node's installed models with size and quantization, every 30 s, for the VRAM-fit check. */
  private async refreshModels(link: NodeLink): Promise<void> {
    if (this.modelsFor === link.node.fingerprint && Date.now() - this.modelsAt < modelsRefreshMs)
      return
    this.modelsAt = Date.now()
    this.modelsFor = link.node.fingerprint
    const chunks: Buffer[] = []
    let status = 0
    try {
      await link.ai({ method: 'GET', path: '/api/tags' }, { head: (code) => {
        status = code
      }, chunk: data => chunks.push(Buffer.from(data)) })
      if (status !== 200)
        return
      const tags = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { models?: Array<{ name: string, size: number, details?: { parameter_size?: string, quantization_level?: string } }> }
      const vram = this.telemetry?.gpus[0]?.memoryTotalMB
      this.models = (tags.models ?? []).map(m => ({
        name: m.name,
        sizeMB: Math.round(m.size / 2 ** 20),
        parameters: m.details?.parameter_size,
        quantization: m.details?.quantization_level,
        fit: vramFit(m.size / 2 ** 20, vram),
      })).sort((a, b) => a.sizeMB - b.sizeMB)
    }
    catch {
      // AI sharing off or Ollama down: the list stays as it was.
    }
  }

  /** The nodes as the AI router sees them. */
  private routeNodes(): RouteNode[] {
    const names = (t?: Telemetry) => ({ loaded: t?.ollama.loaded?.map(m => m.name) ?? [], installed: t?.ollama.installed ?? [] })
    const out: RouteNode[] = []
    if (this.link)
      out.push({ id: this.link.node.fingerprint, name: this.link.node.name, link: this.link, selected: true, reachable: this.reachable, ...names(this.telemetry) })
    for (const [fingerprint, peer] of this.peers)
      out.push({ id: fingerprint, name: peer.link.node.name, link: peer.link, selected: false, reachable: peer.reachable, ...names(peer.telemetry) })
    return out
  }

  async refresh(): Promise<void> {
    const link = this.link
    if (!link || this.refreshing)
      return
    this.refreshing = true
    try {
      const telemetry = await link.call<Telemetry>({ cmd: 'status' })
      if (link === this.link) {
        this.telemetry = telemetry
        this.reachable = true
        this.linkError = undefined
        this.nodes.touch(link.node.fingerprint)
        this.learnWake(link.node.fingerprint, telemetry)
      }
      void this.refreshPeers()
      if (telemetry.node?.shareAi)
        void this.refreshModels(link)
      if (telemetry.node?.boost) {
        const [projects, jobs] = await Promise.all([
          link.call<{ projects: Array<{ name: string }> }>({ cmd: 'projects' }),
          link.call<{ jobs: JobInfo[] }>({ cmd: 'jobs' }),
        ])
        if (link === this.link) {
          this.projects = projects.projects.map(p => p.name)
          this.jobs = jobs.jobs.slice(0, 20)
          await this.dev.onJobs(jobs.jobs)
          await this.dev.tick()
        }
      }
      else if (link === this.link) {
        this.projects = []
        this.jobs = []
      }
    }
    catch (error) {
      if (link === this.link) {
        this.reachable = false
        this.linkError = errorMessage(error)
      }
      void this.refreshPeers()
    }
    finally {
      this.refreshing = false
    }
    void this.findMovedNodes().catch(() => {})
  }

  state(): ClientState {
    const selected = this.settings.selected ? this.nodes.get(this.settings.selected) : undefined
    return {
      name: this.identity.name,
      id: shortFingerprint(this.identity.fingerprint),
      nodes: this.nodes.list().map(node => ({
        name: node.name,
        fingerprint: node.fingerprint,
        id: shortFingerprint(node.fingerprint),
        pairedAt: node.pairedAt,
        lastSeen: node.lastSeen,
        url: node.url ?? '',
        selected: node.fingerprint === selected?.fingerprint,
        reachable: node.fingerprint === selected?.fingerprint ? this.reachable : this.peers.get(node.fingerprint)?.reachable ?? false,
        loaded: (node.fingerprint === selected?.fingerprint ? this.telemetry : this.peers.get(node.fingerprint)?.telemetry)?.ollama.loaded?.map(m => m.name) ?? [],
        canWake: this.canWake(node.fingerprint),
        ...(() => {
          const t = node.fingerprint === selected?.fingerprint ? this.telemetry : this.peers.get(node.fingerprint)?.telemetry
          return { platform: t ? (t.android ? 'android' as const : 'windows' as const) : undefined, live: !!t?.node?.live?.video }
        })(),
      })),
      models: this.models,
      selected: selected && {
        name: selected.name,
        url: selected.url ?? '',
        id: shortFingerprint(selected.fingerprint),
        reachable: this.reachable,
        error: this.linkError,
        telemetry: this.telemetry,
      },
      bridge: { ...this.settings.bridge, listening: this.bridgeListening, error: this.bridgeError, ...this.calls },
      error: this.actionError,
      boost: {
        projects: this.projects,
        links: Object.fromEntries(Object.entries(this.settings.links)
          .filter(([key]) => key.startsWith(`${this.settings.selected}:`))
          .map(([key, dir]) => [key.slice(key.indexOf(':') + 1), dir])),
        jobs: this.jobs,
        busy: this.busy,
        lastResult: this.lastResult,
        error: this.boostError,
        lastJobId: this.lastJobId,
        progress: this.progress && { label: this.progress.label, bytes: this.progress.bytes, totalBytes: this.progress.totalBytes, files: this.progress.files, totalFiles: this.progress.totalFiles, rate: this.progress.rate },
        forwards: [...this.forwards.values()].map(f => ({ remotePort: f.remotePort, localPort: f.localPort, via: f.via, connections: f.connections, node: f.nodeName, selected: f.node === this.settings.selected })),
      },
      files: this.files.view(),
      claude: {
        on: this.claude?.on ?? false,
        apps: this.claude?.view() ?? [],
        setup: this.claude?.setup,
        manualCommand: this.claude?.manualCommand,
        calls: this.claude?.calls ?? 0,
        lastCall: this.claude?.lastCall,
        lastError: this.claude?.lastError,
      },
      allConnections: this.settings.allConnections !== false,
      speed: this.speeds.get(this.settings.selected ?? ''),
      profiles: jobProfiles,
      nodeUpdate: { ...this.nodeUpdate },
      liveWindow: this.liveWindow,
      rdp: { ...this.rdp },
      app: this.appPrefs(),
      offload: this.offload.view(),
      remoteGpu: this.remoteGpu.view(),
      dev: this.dev.view(),
      invites: { waiting: this.invites.map(i => ({ id: i.id, expiresAt: i.expiresAt, testing: !!i.settings })), note: this.inviteNote },
    }
  }

  // ---------------- Wake-on-LAN ----------------

  /** Keeps a node's MAC addresses and address (saved only when they change). */
  private learnWake(fingerprint: string, telemetry: Telemetry): void {
    const macs = [...new Set((telemetry.network ?? []).map(n => n.mac))].sort()
    if (!macs.length)
      return
    const address = telemetry.network?.[0]?.address
    const known = this.settings.wake?.[fingerprint]
    if (known && known.macs.join() === macs.join() && known.address === address)
      return
    this.settings.wake = { ...this.settings.wake, [fingerprint]: { macs, address } }
    void this.saveSettings()
  }

  /** Wakes a paired node (Wake-on-LAN): the selected one when no fingerprint is given. */
  async wakeNode(fingerprint = this.settings.selected ?? ''): Promise<ClientState> {
    const node = this.nodes.get(fingerprint)
    const known = this.settings.wake?.[fingerprint]
    try {
      if (!node)
        throw new Error('That node is not paired.')
      const host = known?.address ?? (node.url ? new URL(node.url).hostname : undefined)
      await wakeOnLan(known?.macs ?? [], { nodeAddress: host })
      this.inviteNote = `Sent a wake-up to ${node.name}. A PC that was asleep or off (with Wake-on-LAN on) answers in about a minute.`
      this.actionError = undefined
    }
    catch (error) {
      this.actionError = `Could not wake ${node?.name ?? 'the node'}: ${errorMessage(error)}`
    }
    return this.state()
  }

  canWake(fingerprint: string): boolean {
    return !!this.settings.wake?.[fingerprint]?.macs.length
  }

  // ---------------- Pre-paired nodes ----------------

  /**
   * Makes a copy of the W-Link Node exe that pairs with this PC by itself (see invite.ts). `testing` also gives it
   * first settings for a test PC: Boost, AI Access, desktop access, updates, and No limits on; approvals off.
   */
  async makePairedNode(nodeExe: string, outFile: string, testing: boolean): Promise<ClientState> {
    try {
      const invite = createInvite(this.identity, { settings: testing ? { boost: true, claudeAccess: true, askBeforeJobs: false, desktopAccess: true, allowUpdates: true, noLimits: true } : undefined })
      const file = await writeInvite(nodeExe, invite, outFile)
      await saveInvite(this.store, invite)
      this.invites = await pendingInvites(this.store)
      this.inviteNote = `Made ${outFile} and, next to it, ${basename(file)}. Copy both into one folder on the other PC and run the exe; it pairs with this PC by itself while W-Link Client is open here.`
      this.actionError = undefined
    }
    catch (error) {
      this.actionError = `The pre-paired Node could not be made: ${errorMessage(error)}`
    }
    return this.state()
  }

  /** Pairs with any pre-paired node of ours that is on the network now. */
  private async checkInvites(): Promise<void> {
    if (this.checkingInvites)
      return
    this.checkingInvites = true
    try {
      this.invites = await pendingInvites(this.store)
      if (!this.invites.length)
        return
      const paired = await pairInvitedNodes(this.store, this.identity, this.nodes)
      if (paired.length) {
        this.invites = await pendingInvites(this.store)
        this.inviteNote = `Paired with ${paired.map(p => p.name).join(', ')} by itself (pre-paired Node).`
        if (!this.settings.selected || !this.link) {
          this.useNode(paired[0]!.fingerprint)
          await this.saveSettings()
        }
        void this.refresh()
      }
    }
    catch {}
    finally {
      this.checkingInvites = false
    }
  }

  // ---------------- Node updates ----------------

  /**
   * Sends a W-Link Node exe to the selected node, which replaces its own exe and restarts; then waits for it to
   * answer again. Runs in the background: the window follows it in `state().nodeUpdate`.
   */
  updateNode(file: string): ClientState {
    if (!this.nodeUpdate.busy)
      void this.runNodeUpdate('update', file)
    return this.state()
  }

  rollbackNode(): ClientState {
    if (!this.nodeUpdate.busy)
      void this.runNodeUpdate('rollback')
    return this.state()
  }

  /**
   * Asks the selected node to hand its PC to WLinkDev (see the node's WLinkDev session), then waits until it answers
   * again from that account. Shown with the node updates: the node is away for a minute or two either way.
   */
  async switchNodeSession(): Promise<ClientState> {
    if (this.nodeUpdate.busy)
      return this.state()
    this.nodeUpdate = { busy: 'Asking the node to switch to WLinkDev…' }
    void (async () => {
      try {
        const link = this.requireLink()
        const before = (await link.call<Telemetry>({ cmd: 'status' })).node
        const reply = await link.call<{ message: string }>({ cmd: 'session-switch' })
        this.nodeUpdate = { busy: reply.message }
        const after = await waitForRestart(link, before?.startedAt, 5 * 60_000)
        this.nodeUpdate = { result: `The node answers again from the WLinkDev account (build ${after.build ?? '?'}).` }
      }
      catch (error) {
        this.nodeUpdate = { error: errorMessage(error) }
      }
    })()
    return this.state()
  }

  /**
   * Asks the selected node, in its WLinkDev session, to give the PC back to its owner. From here, by default, at the
   * PC's next restart (`signOut` false): WLinkDev stays signed in, so the node keeps answering. With `signOut`, WLinkDev
   * is signed out now and the node stays away until the owner signs in at that PC.
   */
  async returnNodeToOwner(signOut = false): Promise<ClientState> {
    if (this.nodeUpdate.busy)
      return this.state()
    try {
      const reply = await this.requireLink().call<{ message: string }>({ cmd: 'session-return', signOut })
      this.nodeUpdate = { result: reply.message }
    }
    catch (error) {
      this.nodeUpdate = { error: errorMessage(error) }
    }
    return this.state()
  }

  /**
   * Opens pairing on the selected node for a new device (W-Link on a phone) and shows its code here, so nobody has to
   * be at the node. The node allows it only with remote updates on, and never for AI apps.
   */
  async pairPhone(): Promise<ClientState> {
    if (this.nodeUpdate.busy)
      return this.state()
    try {
      const link = this.requireLink()
      const opened = await link.call<{ code: string, expiresAt: number }>({ cmd: 'pair-open', via: 'app' })
      const address = new URL(link.node.url).host
      const minutes = Math.max(1, Math.round((opened.expiresAt - Date.now()) / 60_000))
      this.nodeUpdate = { result: `Pair the phone: in W-Link on the phone, add node ${address} with code ${opened.code.replace(/^(\d{3})(\d{3})$/, '$1 $2')}. The code works for ${minutes} minute${minutes === 1 ? '' : 's'}.` }
    }
    catch (error) {
      this.nodeUpdate = { error: errorMessage(error) }
    }
    return this.state()
  }

  /** Undoes the selected node's return that waits for its next restart: it stays in WLinkDev's hands. */
  async rearmNode(): Promise<ClientState> {
    if (this.nodeUpdate.busy)
      return this.state()
    try {
      const reply = await this.requireLink().call<{ message: string }>({ cmd: 'session-rearm' })
      this.nodeUpdate = { result: reply.message }
    }
    catch (error) {
      this.nodeUpdate = { error: errorMessage(error) }
    }
    return this.state()
  }

  /**
   * Asks the selected node to create (on) or remove (off) its W-Link (WLinkDev) account, then follows the node's
   * `account` telemetry until it finishes. The node replies at once; a first-time setup waits for the approval on
   * the node PC, so the client watches rather than blocks.
   */
  async switchNodeAccount(on: boolean): Promise<ClientState> {
    if (this.nodeUpdate.busy)
      return this.state()
    this.nodeUpdate = { busy: on ? 'Asking the node to create the W-Link account…' : 'Asking the node to remove the W-Link account…' }
    void (async () => {
      try {
        const link = this.requireLink()
        const reply = await link.call<{ message: string }>({ cmd: 'account-set', on })
        this.nodeUpdate = { busy: reply.message }
        const deadline = Date.now() + 10 * 60_000
        while (Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 1500))
          const account = (await link.call<Telemetry>({ cmd: 'status' }).catch(() => undefined))?.node?.account
          if (!account)
            continue
          if (account.error) {
            this.nodeUpdate = { error: account.error }
            return
          }
          if (account.busy) {
            this.nodeUpdate = { busy: account.busy }
            continue
          }
          if (account.on === on) {
            this.nodeUpdate = { result: on ? 'The W-Link account is set up on the node (jobs run as WLinkDev).' : 'The W-Link account was removed on the node.' }
            return
          }
        }
        this.nodeUpdate = { error: 'The node did not finish changing the W-Link account in time.' }
      }
      catch (error) {
        this.nodeUpdate = { error: errorMessage(error) }
      }
    })()
    return this.state()
  }

  private async runNodeUpdate(mode: 'update' | 'rollback', file?: string): Promise<void> {
    this.nodeUpdate = { busy: mode === 'update' ? 'Sending the update…' : 'Asking the node to go back…' }
    try {
      const link = this.requireLink()
      const before = (await link.call<Telemetry>({ cmd: 'status' })).node
      if (mode === 'update') {
        await sendUpdate(link, file!, {
          label: basename(file!),
          onProgress: (progress) => {
            this.nodeUpdate = { busy: 'Sending the update…', sent: progress.sent, total: progress.total }
          },
        })
      }
      else {
        await link.call({ cmd: 'update-rollback' })
      }
      this.nodeUpdate = { busy: 'The node is restarting…' }
      const after = await waitForRestart(link, before?.startedAt, undefined, before)
      const outcome = after.lastUpdate?.message ?? 'The node restarted.'
      this.nodeUpdate = after.lastUpdate?.ok === false
        ? { error: `${outcome} It runs build ${after.build ?? '?'}.` }
        : { result: `${outcome} Build ${before?.build ?? '?'} → ${after.build ?? '?'}.` }
    }
    catch (error) {
      this.nodeUpdate = { error: errorMessage(error) }
    }
    void this.refresh()
  }

  // ---------------- CPU/GPU Boost ----------------

  /** Runs one Boost action, with a busy note for the window and its error kept for display. */
  private async boostAction<T>(busy: string, run: () => Promise<T>, done: (result: T) => string): Promise<ClientState> {
    if (this.busy)
      return this.state()
    this.busy = busy
    this.boostError = undefined
    try {
      this.lastResult = done(await run())
    }
    catch (error) {
      this.boostError = errorMessage(error)
    }
    finally {
      this.busy = undefined
    }
    await this.refresh()
    return this.state()
  }

  // ---- Manual remote desktop: the person at this PC sees the node's screen and clicks and types there ----

  private rdp: ClientState['rdp'] = {}

  /**
   * Windows Remote Desktop to the selected node, as its WLinkDev account. The node
   * turns Remote Desktop on and sends a password made for this one session over the paired link; it goes into
   * Windows' credential store just long enough for mstsc to sign in with no prompt. When the mstsc window closes, the
   * node turns Remote Desktop off again and changes the password.
   */
  openWindowsRemoteDesktop(): ClientState {
    if (this.rdp.state)
      return this.state()
    const link = this.requireLink()
    const node = this.settings.selected ? this.nodes.get(this.settings.selected) : undefined
    const address = node?.url ? new URL(node.url).hostname : ''
    if (!node || !address)
      throw new Error('Pick a node first.')
    const host = address.includes(':') && !address.startsWith('[') ? `[${address}]` : address
    const target = `TERMSRV/${address}`
    const run = (file: string, args: string[]) => new Promise<void>((resolve, reject) => execFile(file, args, { windowsHide: true }, error => (error ? reject(error) : resolve())))
    this.rdp = { state: 'opening', node: node.name }
    void (async () => {
      let staged = false
      let opened = false
      try {
        const reply = await link.call<{ user: string, password: string }>({ cmd: 'rdp-open', via: 'app' })
        opened = true
        // The password goes to cmdkey as an argument, never through a shell, and is removed again below.
        await run(system32('cmdkey.exe'), [`/generic:${target}`, `/user:${reply.user}`, `/pass:${reply.password}`])
        staged = true
        this.rdp = { state: 'open', node: node.name }
        const mstsc = spawn(system32('mstsc.exe'), [`/v:${host}`], { detached: false, stdio: 'ignore' })
        // mstsc reads the credential as it connects: remove it soon after, not only when the window closes.
        const unstage = setTimeout(() => {
          if (staged)
            void run(system32('cmdkey.exe'), [`/delete:${target}`]).then(() => { staged = false }, () => {})
        }, 60_000)
        await new Promise<void>((resolve) => {
          mstsc.on('exit', () => resolve())
          mstsc.on('error', () => resolve())
        })
        clearTimeout(unstage)
        this.rdp = { state: 'closing', node: node.name }
      }
      catch (error) {
        this.rdp = { error: errorMessage(error), node: node.name }
      }
      finally {
        if (staged)
          await run(system32('cmdkey.exe'), [`/delete:${target}`]).catch(() => {})
        if (opened) {
          try {
            await link.call({ cmd: 'rdp-close', via: 'app' })
            this.rdp = this.rdp.error ? this.rdp : { result: `Windows Remote Desktop to ${node.name} closed; the node turned it off again.`, node: node.name }
          }
          catch (error) {
            this.rdp = { error: `The session ended, but the node could not turn Remote Desktop off: ${errorMessage(error)}. It turns it off by itself within 8 hours.`, node: node.name }
          }
        }
      }
    })()
    return this.state()
  }

  /** The link for a live view: the node it names, else the selected one. */
  private viewLink(node?: string): NodeLink {
    const link = node ? this.linkOf(node) : this.link
    if (!link)
      throw new Error(node ? 'That node is not paired any more.' : 'Pair with a node first.')
    return link
  }

  /**
   * Opens a live view (video, sound, input) of a node for one of this app's windows. One at a time per window: a new
   * one replaces it. Whatever node is selected later, this view stays with its node.
   */
  async liveOpen(owner: number, node: string, request: LiveRequest, handlers: LiveHandlers): Promise<void> {
    this.liveClose(owner)
    const socket = await this.viewLink(node).openLive({ ...request, via: 'app' })
    const connection = new LiveConnection(socket, {
      ...handlers,
      close: (reason) => {
        if (this.liveViews.get(owner)?.connection === connection)
          this.liveViews.delete(owner)
        handlers.close(reason)
      },
    })
    // The window asked again meanwhile: only the newest view stays.
    this.liveViews.get(owner)?.connection.close()
    this.liveViews.set(owner, { connection, node })
  }

  liveSend(owner: number, message: LiveMessage): void {
    this.liveViews.get(owner)?.connection.send(message)
  }

  liveClose(owner: number): void {
    const view = this.liveViews.get(owner)
    this.liveViews.delete(owner)
    view?.connection.close()
  }

  /** The node's top-level windows, to look at one of them instead of the whole desktop. */
  async desktopWindows(node?: string): Promise<WindowInfo[]> {
    const reply = await this.viewLink(node).call<{ windows: WindowInfo[] }>({ cmd: 'kvm-windows', via: 'app' })
    return reply.windows.filter(w => w.title.trim() && !w.minimized)
  }

  /** A screenshot of the node's desktop (or of one window), at most `maxWidth` pixels wide. */
  desktopShot(hwnd?: string, maxWidth = 1600, node?: string): Promise<Screenshot> {
    return this.viewLink(node).call<Screenshot>({ cmd: 'kvm-screenshot', via: 'app', hwnd, maxWidth })
  }

  /** Real mouse and keyboard input on the node, as from a person at it (send mode). */
  desktopInput(input: InputRequest, node?: string): Promise<{ mode: string, action: string }> {
    // Only the input's own fields: the page cannot turn this into another command.
    const { hwnd, action, x, y, scale, text, key, delta } = input
    return this.viewLink(node).call({ cmd: 'kvm-input', via: 'app', hwnd, action, x, y, scale, text, key, delta, mode: 'send' })
  }

  private requireLink() {
    if (!this.link)
      throw new Error('Pair with a node first.')
    return this.link
  }

  createProject(name: string): Promise<ClientState> {
    return this.boostAction('Creating project…', () => this.requireLink().call<{ created: boolean }>({ cmd: 'project-create', project: name.trim() }), r => (r.created ? `Created ${name}.` : `${name} already exists.`))
  }

  async linkFolder(project: string, dir: string): Promise<ClientState> {
    const key = `${this.settings.selected}:${project}`
    if (dir.trim())
      this.settings.links[key] = dir.trim()
    else
      delete this.settings.links[key]
    await this.saveSettings()
    await this.dev.folderChanged(project)
    return this.state()
  }

  send(project: string): Promise<ClientState> {
    const dir = this.settings.links[`${this.settings.selected}:${project}`]
    return this.boostAction(`Sending ${project}…`, async () => {
      if (!dir)
        throw new Error('Link a local folder to this project first.')
      try {
        return await pushFolder(this.requireLink(), dir, project, { onProgress: this.trackProgress('Sending', project), cacheDir: this.store.path('sync-cache') })
      }
      finally {
        this.progress = undefined
      }
    }, r => `Sent ${r.sent.length} of ${r.files} files (${(r.bytes / 2 ** 20).toFixed(1)} MB) in ${r.seconds.toFixed(1)} s${r.removed.length ? `, removed ${r.removed.length}` : ''}${r.kept?.length ? `, kept ${r.kept.length} changed on the node` : ''}.${r.unreadable?.length ? ` Not readable here, so left out, and nothing was removed on the node: ${r.unreadable.slice(0, 3).join(', ')}${r.unreadable.length > 3 ? ` and ${r.unreadable.length - 3} more` : ''}.` : ''}${leftOut(r.tooLarge)}`)
  }

  get(project: string, remotePath: string): Promise<ClientState> {
    const dir = this.settings.links[`${this.settings.selected}:${project}`]
    return this.boostAction(`Getting ${remotePath || project}…`, async () => {
      if (!dir)
        throw new Error('Link a local folder to this project first.')
      const path = remotePath.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
      try {
        return await pullPath(this.requireLink(), project, path, dir, { asInProject: true, onProgress: this.trackProgress('Getting', project) })
      }
      finally {
        this.progress = undefined
      }
    }, r => `Got ${r.received.length} files (${(r.bytes / 2 ** 20).toFixed(1)} MB) into ${r.localDir}${r.unchanged ? `; ${r.unchanged} unchanged` : ''}.${leftOut(r.tooLarge)}`)
  }

  runJob(project: string, profile: string, values: Record<string, string>, onDesktop = false): Promise<ClientState> {
    this.lastJobId = undefined
    return this.boostAction('Starting job…', async () => {
      const { command } = renderProfile(profile, values)
      const job = await this.requireLink().call<JobInfo>({ cmd: 'job-run', project, command, profile, onDesktop: onDesktop || undefined })
      // Shown at once, before the next refresh brings the node's list.
      this.lastJobId = job.id
      this.jobs = [job, ...this.jobs.filter(j => j.id !== job.id)]
      return job
    }, job => `Job ${job.id} ${job.state}.`)
  }

  async jobLog(id: string, offset: number): Promise<{ text: string, offset: number, state: string, done: boolean, exitCode?: number | null }> {
    return this.requireLink().call({ cmd: 'job-logs', id, offset, max: 256 * 1024 })
  }

  cancelJob(id: string): Promise<ClientState> {
    return this.boostAction('Canceling…', () => this.requireLink().call<JobInfo>({ cmd: 'job-cancel', id }), job => `Job ${job.id} ${job.state}.`)
  }

  /** Starts a port forward: node 127.0.0.1:<remotePort> on this PC's 127.0.0.1:<localPort>. */
  async forward(remotePort: number, localPort: number | undefined, via: 'app' | 'claude' = 'app', node = this.settings.selected): Promise<Forward> {
    const known = node ? this.nodes.get(node) : undefined
    if (!known)
      throw new Error('Pair with a node first.')
    const existing = [...this.forwards.values()].find(f => f.node === known.fingerprint && f.remotePort === remotePort && (localPort === undefined || f.localPort === localPort))
    if (existing)
      return existing
    let forward: Forward
    try {
      // The same port number on this PC is the natural choice: the dev server's URL stays the same.
      forward = await startForward(() => this.linkOf(known.fingerprint), remotePort, localPort ?? remotePort, via)
    }
    catch (error) {
      // That port is taken here: when no port was asked for, any free one will do.
      if (localPort !== undefined || !/in use/.test(errorMessage(error)))
        throw error
      forward = await startForward(() => this.linkOf(known.fingerprint), remotePort, 0, via)
    }
    // The same object, so its connection count stays live.
    this.forwards.set(forward.localPort, Object.assign(forward, { node: known.fingerprint, nodeName: known.name }))
    return forward
  }

  async unforward(localPort: number): Promise<boolean> {
    const forward = this.forwards.get(localPort) ?? [...this.forwards.values()].find(f => f.remotePort === localPort && f.node === this.settings.selected)
    if (!forward)
      return false
    this.forwards.delete(forward.localPort)
    await forward.close()
    return true
  }

  async addForward(remotePort: number, localPort: number): Promise<ClientState> {
    this.boostError = undefined
    try {
      const forward = await this.forward(remotePort, localPort || undefined)
      this.lastResult = `Node :${remotePort} is on http://127.0.0.1:${forward.localPort}/`
    }
    catch (error) {
      this.boostError = errorMessage(error)
    }
    return this.state()
  }

  async removeForward(localPort: number): Promise<ClientState> {
    await this.unforward(localPort)
    return this.state()
  }

  /** Notifications go to the window's owner (Electron's Notification, set by main). */
  setNotifier(notify: (notice: Notice) => void): void {
    this.dev.setNotifier(notify)
  }

  /** A notification about a job was clicked: the window shows that job's output. */
  showJob(id: string): void {
    this.lastJobId = id
  }

  /** The development helpers: notifications and automatic forwards on or off, live sync, reverse forwards. */
  async devAction(action: { kind: 'prefs', notify?: boolean, autoForward?: boolean } | { kind: 'live', project: string, on: boolean } | { kind: 'live-confirm', project: string } | { kind: 'reverse-add', nodePort: number, localPort: number } | { kind: 'reverse-remove', nodePort: number }): Promise<ClientState> {
    this.boostError = undefined
    try {
      if (action.kind === 'prefs')
        await this.dev.setPrefs(action)
      else if (action.kind === 'live')
        await this.dev.setLive(action.project, action.on)
      else if (action.kind === 'live-confirm')
        this.dev.confirmLive(action.project)
      else if (action.kind === 'reverse-add')
        await this.dev.addReverse(action.nodePort, action.localPort)
      else
        await this.dev.removeReverse(action.nodePort)
    }
    catch (error) {
      this.boostError = errorMessage(error)
    }
    return this.state()
  }

  /** W-Link Remote GPU on this PC: use the node's GPU (forward + remote-gpu.json), check it, install the driver. */
  async remoteGpuAction(action: 'on' | 'off' | 'check' | 'install' | 'uninstall'): Promise<ClientState> {
    if (action === 'on' || action === 'off')
      await this.remoteGpu.setOn(action === 'on')
    else if (action === 'check')
      await this.remoteGpu.check()
    else if (action === 'install')
      await this.remoteGpu.install()
    else
      await this.remoteGpu.uninstall()
    return this.state()
  }

  /** Offloaded tools: on or off, and which; puts the stand-ins and the PATH entry in place (or removes them). */
  async setOffload(change: { on?: boolean, tools?: string | string[] }): Promise<ClientState> {
    const current = this.settings.offload ?? { on: false, tools: ['ffmpeg', 'blender', 'python'] }
    this.settings.offload = { on: typeof change.on === 'boolean' ? change.on : current.on, tools: change.tools !== undefined ? cleanTools(change.tools) : current.tools }
    await this.saveSettings()
    await this.offload.apply()
    return this.state()
  }

  appPrefs(): AppPrefs {
    return { startWithWindows: !!this.settings.startWithWindows, keepInTray: !!this.settings.keepInTray, maxFileMB: this.settings.maxFileMB }
  }

  async setAppPrefs(change: Partial<AppPrefs>): Promise<ClientState> {
    this.settings.maxFileMB = cleanFileLimit(change.maxFileMB) ?? this.settings.maxFileMB
    if (typeof change.startWithWindows === 'boolean')
      this.settings.startWithWindows = change.startWithWindows
    if (typeof change.keepInTray === 'boolean')
      this.settings.keepInTray = change.keepInTray
    await this.saveSettings()
    return this.state()
  }

  // ---------------- speed test ----------------

  private readonly speeds = new Map<string, NonNullable<ClientState['speed']>>()

  async setAllConnections(on: boolean): Promise<ClientState> {
    this.settings.allConnections = on
    await this.saveSettings()
    return this.state()
  }

  /** Measures the connection to the selected node. The window follows it in the state. */
  async testSpeed(): Promise<ClientState> {
    const link = this.link
    if (link && !this.speeds.get(link.node.fingerprint)?.running) {
      const before = this.speeds.get(link.node.fingerprint)
      this.speeds.set(link.node.fingerprint, { ...before, running: true, error: undefined })
      const next = await testSpeed(link).then(result => ({ running: false, at: Date.now(), result }), error => ({ running: false, error: errorMessage(error) }))
      this.speeds.set(link.node.fingerprint, next)
    }
    return this.state()
  }

  // ---------------- AI Switch ----------------

  async setClaude(on: boolean): Promise<ClientState> {
    this.settings.claudeOn = on
    // The choice is saved before the switch acts, so a restart keeps it.
    await this.saveSettings()
    await this.claude.setOn(on)
    return this.state()
  }

  /** Which AI apps the switch connects. */
  async setAiApp(id: string, on: boolean): Promise<ClientState> {
    if (this.claude.view().some(app => app.id === id)) {
      this.settings.aiApps = [...this.settings.aiApps.filter(other => other !== id), ...(on ? [id] : [])]
      await this.saveSettings()
      await this.claude.setApp(id)
    }
    return this.state()
  }

  async pair(address: string, code: string): Promise<ClientState> {
    this.actionError = undefined
    try {
      const node = await pairWithNode({ address, code, identity: this.identity })
      await this.nodes.add(node)
      this.useNode(node.fingerprint)
      await this.saveSettings()
      await this.refresh()
    }
    catch (error) {
      this.actionError = errorMessage(error)
    }
    return this.state()
  }

  /** Forgets a node here, and asks the node to forget this PC too (if it can be reached). */
  async forget(fingerprint: string): Promise<ClientState> {
    const node = this.nodes.get(fingerprint)
    if (!node)
      return this.state()
    const link = this.link?.node.fingerprint === fingerprint ? this.link : (node.url ? this.linkTo({ ...node, url: node.url }) : undefined)
    await link?.call({ cmd: 'forget-me' }).catch(() => {})
    if (link !== this.link)
      link?.close()
    await this.nodes.forget(fingerprint)
    // Whatever still runs to that node ends with the pairing.
    for (const forward of [...this.forwards.values()].filter(f => f.node === fingerprint))
      await this.unforward(forward.localPort)
    for (const [key, reverse] of [...this.otherReverses].filter(([k]) => k.startsWith(`${fingerprint}:`))) {
      await reverse.close()
      this.otherReverses.delete(key)
    }
    for (const [owner] of [...this.liveViews].filter(([, view]) => view.node === fingerprint))
      this.liveClose(owner)
    if (this.settings.selected === fingerprint)
      this.useNode()
    else
      this.syncPeers()
    await this.saveSettings()
    return this.state()
  }

  /** Nodes on the LAN that answer mDNS, with whether this PC is paired with each. */
  async discover(): Promise<Array<{ name: string, id: string, address: string, paired: boolean }>> {
    const found = await discoverNodes(1500)
    return found.map(node => ({
      name: node.name,
      id: node.id,
      address: `${node.addresses[0] ?? ''}${node.port === 47900 ? '' : `:${node.port}`}`,
      paired: !!this.nodes.get(node.fingerprint),
    })).filter(node => node.address && !node.address.startsWith(':'))
  }

  async select(fingerprint: string): Promise<ClientState> {
    this.useNode(fingerprint)
    await this.saveSettings()
    await this.refresh()
    return this.state()
  }

  async setBridge(change: Partial<ClientSettings['bridge']>): Promise<ClientState> {
    const port = Number(change.port ?? this.settings.bridge.port)
    this.settings.bridge = {
      ...this.settings.bridge,
      enabled: change.enabled ?? this.settings.bridge.enabled,
      autoRoute: change.autoRoute ?? this.settings.bridge.autoRoute,
      fallbackLocal: change.fallbackLocal ?? this.settings.bridge.fallbackLocal,
      port: Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : this.settings.bridge.port,
    }
    await this.saveSettings()
    await this.applyBridge()
    return this.state()
  }

  bridgeUrl(): string {
    return `http://127.0.0.1:${this.settings.bridge.port}/v1/`
  }

  private async applyBridge(): Promise<void> {
    await this.stopBridge()
    this.bridgeError = undefined
    if (!this.settings.bridge.enabled)
      return
    const server = createAiBridge(
      call => routeCandidates(call.model, this.routeNodes(), {
        autoRoute: this.settings.bridge.autoRoute,
        fallbackUrl: this.settings.bridge.fallbackLocal ? this.settings.bridge.localUrl : undefined,
      }),
      (path, ok, target) => {
        if (ok)
          this.calls.ok++
        else
          this.calls.failed++
        this.calls.last = `${ok ? 'ok' : 'failed'}: ${path}${target ? ` → ${target}` : ''}`
        if (ok && target)
          this.calls.lastTarget = target
      },
    )
    this.bridge = server
    try {
      // 127.0.0.1 only: other devices on the network cannot use the link through this PC.
      await listenLocal(server, this.settings.bridge.port)
      this.bridgeListening = true
    }
    catch (error) {
      this.bridge = undefined
      this.bridgeError = errorMessage(error)
    }
  }

  private async stopBridge(): Promise<void> {
    const server = this.bridge
    this.bridge = undefined
    this.bridgeListening = false
    if (server) {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
  }

  /** Stops the bridge and closes the link. */
  async stop(): Promise<void> {
    if (this.inviteTimer)
      clearInterval(this.inviteTimer)
    // The stand-ins see no endpoint file and run tools on this PC while the app is closed.
    await this.offload?.stop()
    // Exit: the MCP endpoint and every forward close. The switch setting stays as it was for the next start.
    await this.claude?.stop(false)
    await this.dev?.stop()
    for (const owner of [...this.liveViews.keys()])
      this.liveClose(owner)
    await Promise.all([...this.otherReverses.values()].map(r => r.close()))
    await Promise.all([...this.forwards.values()].map(f => f.close()))
    this.forwards.clear()
    await this.stopBridge()
    this.link?.close()
    this.link = undefined
    for (const peer of this.peers.values())
      peer.link.close()
    this.peers.clear()
  }
}

/** What a sync left out because of a file size limit, for its result line. */
function leftOut(files?: string[]): string {
  return files ? ` Left out, over the file size limit: ${files.slice(0, 3).join(', ')}${files.length > 3 ? ` and ${files.length - 3} more` : ''}.` : ''
}
