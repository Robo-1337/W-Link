import type { ApprovalRequest, Identity, Invite, KnownDevice, NodeServer, PairedDevice, Telemetry, Tool, WLinkDevResult } from '@wlink/core'

import type { NodeSettings, NodeState, UpdateView, WLinkDevView } from '../shared/contracts'

import process from 'node:process'

import { Buffer } from 'node:buffer'

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statfsSync } from 'node:fs'
import { availableParallelism, homedir, hostname, userInfo } from 'node:os'
import { join } from 'node:path'

import {
  AdminInput,
  blockedNetworks,
  openFirewall,
  readFirewall,
  AgentClient,
  agentExe,
  allowProgramInFirewall,
  closeWindowsRemoteDesktop,
  dropInviteFile,
  helperProgram,
  helpersDir,
  helperSources,
  refreshAgentPrograms,
  system32,
  systemHelperProtocol,
  AuditLog,
  BoostHost,
  installSystemHelper,
  currentUserSid,
  DesktopHost,
  LiveHost,
  createNodeServer,
  defaultNodePort,
  DeviceRegistry,
  errorMessage,
  JsonStore,
  lanAddresses,
  listenNetwork,
  loadOrCreateIdentity,
  jobLauncher,
  JobRunner,
  keepOnTop,
  PairingWindow,
  openWindowsRemoteDesktop,
  prepareWLinkDevSession,
  readSystemHelper,
  removeSystemHelper,
  removeWLinkDevViaHelper,
  returnPcToOwner,
  settleAutoLogon,
  setUpWLinkDevViaHelper,
  SystemHelperClient,
  systemHelperExe,
  scriptHash,
  wlinkdevHelperScripts,
  wlinkdevUser,
  readWLinkDev,
  removeWLinkDev,
  setUpWLinkDev,
  readTelemetry,
  readToolchain,
  shortFingerprint,
  startAdvertising,
  readInvite,
  Transfers,
  UpdateHost,
  Workspace,
  cleanFileLimit,
  limitBytes,
} from '@wlink/core'
import { mkdir, open as openFile, rm, stat as statFile, writeFile } from 'node:fs/promises'

import { startCapture, startInput } from './live-node'
import { RemoteGpuServer } from './remote-gpu'
import { appVersion, buildId, cleanUpUpdate, previousExe, reportHealthy, runningExe, startSwap, takeUpdateResult, updateKey, updatePending } from './updater'

/**
 * Where projects live by default: in the user's own folder, which is there and writable on every PC (another drive can be
 * a DVD, or a stick that goes away). The owner can choose another folder in Settings. Versions before 2026-12-30 took F:
 * or D: when there was one: a folder they made stays in use. A test node (WLINK_DATA_DIR) keeps them in its own folder.
 */
function defaultWorkspaceDir(): string {
  if (process.env.WLINK_DATA_DIR)
    return join(process.env.WLINK_DATA_DIR, 'Projects')
  const earlier = ['F:\\', 'D:\\'].map(drive => join(drive, 'W-Link', 'Projects')).find(dir => existsSync(dir))
  return earlier ?? join(homedir(), 'W-Link', 'Projects')
}

const defaults: NodeSettings = { port: defaultNodePort, shareAi: true, boost: false, claudeAccess: false, askBeforeJobs: true, allowPush: false, workspaceDir: '', allowIp: '', useWLinkDev: true, desktopAccess: false, adminWindows: false, allowUpdates: false, remoteSessionSwitch: false, noLimits: false, shareGpu: false, startWithWindows: false, keepInTray: false }
/** This PC's Ollama. WLINK_OLLAMA_URL points a test node at another one. */
const ollamaUrl = process.env.WLINK_OLLAMA_URL || 'http://127.0.0.1:11434'
/** A paired client's status request reuses telemetry this fresh, so many clients never slow the node down. */
const telemetryMaxAgeMs = 2500

function isIPv4(text: string): boolean {
  return /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(text)
}

/**
 * The node: runs the mTLS server, owns pairing and the paired-device list, and reads this PC's telemetry.
 * Everything lives in `%APPDATA%\W-Link`: node-identity.json, devices.json, node-settings.json, audit.log.
 */
/** The node's VPN networks setting ("10.6.0.0/24, 10.7.0.2") as a list of CIDR ranges; anything else is left out. */
export function vpnNetworks(text: string | undefined): string[] {
  return (text ?? '').split(/[\s,;]+/).map(part => part.trim()).filter(part => /^\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?$/.test(part))
}

export class NodeService {
  private readonly store = new JsonStore()
  private readonly audit = new AuditLog(this.store)
  private identity!: Identity
  private devices!: DeviceRegistry
  private pairing!: PairingWindow
  private settings: NodeSettings = { ...defaults }
  private node?: NodeServer
  private listening = false
  private error?: string
  private telemetry?: Telemetry
  private telemetryAt = 0
  private telemetryRead?: Promise<Telemetry>
  private readonly activity = new Map<string, string>()
  private workspace!: Workspace
  private jobs!: JobRunner
  private boost!: BoostHost
  private toolchain?: Tool[]
  private jobObjects?: boolean
  private workspaceError?: string
  private advertising?: { stop: () => void }
  private readonly discovery: { advertising: boolean, error?: string, queries: number, lastQuery?: string, interfaces?: string[] } = { advertising: false, queries: 0 }
  private wlinkdev?: WLinkDevResult
  private agent?: AgentClient
  private agentState: WLinkDevView['agent']
  private wlinkdevBusy?: string
  private wlinkdevLast?: WLinkDevView['last']
  private desktop!: DesktopHost
  /** The live views open now: video of this screen, and input from a paired PC. */
  private live!: LiveHost
  private desktopUse?: { device: string, what: string, at: number }
  private update!: UpdateHost
  private lastUpdate?: UpdateView['last']
  private restarting?: string
  private readonly startedAt = Date.now()
  private readonly transfers = new Transfers()
  /** A pre-paired node's invite, while it waits for the client that made it. */
  private invite?: Invite
  private busySince: Record<string, number> = {}
  /** W-Link Remote GPU: the GPU server, while Boost and "Share this GPU" are on. */
  private readonly gpuServer = new RemoteGpuServer()
  /**
   * This node runs in the WLinkDev session: started by its scheduled task (--wlinkdev-session), or, as after a node
   * update (the update script restarts the exe without arguments), simply running as WLinkDev on the shared folder.
   */
  private readonly inSession = process.argv.includes('--wlinkdev-session') || (userInfo().username.toLowerCase() === wlinkdevUser.toLowerCase() && !!process.env.WLINK_SHARED_DIR)
  /** The node in the WLinkDev account serves this PC: this one does not listen (see sessionElsewhere). */
  private sessionElsewhere = false
  /** In the WLinkDev session: returned to the owner, effective at the next restart (returned.json in the folder). */
  private returning = false
  /** Windows Remote Desktop is on for a person at a paired PC (rdp.json in the folder): who, and since when. */
  private rdp?: { device: string, at: number, previous: number }
  private rdpExpiry?: ReturnType<typeof setTimeout>
  private switching?: string
  private switchError?: string
  /** The W-Link account toggle: WLinkDev exists while it is on. */
  private system?: SystemHelperClient
  private systemInstalled = false
  private accountBusy?: string
  /** The live view's input for administrator windows (admin-input.ts). Not in the WLinkDev session, which has those rights. */
  private adminInput?: AdminInput
  private adminInstalled = false
  private adminBusy?: string
  private adminError?: string
  /** Networks where Windows' firewall keeps other PCs away from this node; only while it does. */
  private firewall?: { networks: Array<{ name: string, public: boolean }>, busy?: boolean, error?: string }
  private firewallTimer?: NodeJS.Timeout
  private accountError?: string
  private accountNote?: string

  /**
   * `approve` shows the owner a question before a job runs, when approvals are on. `quit` ends the app; an update
   * calls it once the update script is running.
   */
  constructor(private readonly approve: (request: ApprovalRequest) => Promise<boolean>, private readonly quit: () => void = () => {}) {}

  async init(): Promise<void> {
    this.identity = await loadOrCreateIdentity(this.store, undefined, 'node-identity.json')
    this.devices = await new DeviceRegistry(this.store, 'devices.json').load()
    this.pairing = new PairingWindow(this.identity)
    this.settings = { ...defaults, ...await this.store.read<Partial<NodeSettings>>('node-settings.json') }
    this.settings.workspaceDir ||= defaultWorkspaceDir()
    this.wlinkdev = await readWLinkDev(this.store.dir)
    this.useAgent()
    await this.useSystemHelper()
    await this.useSession()
    await this.useRemoteDesktop()
    this.desktop = new DesktopHost({
      binDir: helpersDir(),
      enabled: () => this.settings.desktopAccess,
      audit: this.audit,
      onUse: (device, what) => {
        this.desktopUse = { device: device.name, what, at: Date.now() }
      },
      remoteDesktop: (device, open) => (open ? this.openRemoteDesktop(device.name) : this.closeRemoteDesktop(device.name)),
    })
    this.live = new LiveHost({
      enabled: () => this.settings.desktopAccess,
      audit: this.audit,
      onUse: (device, what) => {
        this.desktopUse = { device: device.name, what, at: Date.now() }
      },
      capture: startCapture,
      input: (request, sink) => startInput(helpersDir(), request, sink, this.settings.adminWindows && this.adminInput ? () => this.adminInput!.connect() : undefined),
    })
    await this.useAdminInput()
    this.useWorkspace()
    this.update = new UpdateHost({
      dir: this.store.path('updates'),
      enabled: () => this.settings.allowUpdates,
      unavailable: () => (!runningExe()
        ? 'This node runs from source, not from the W-Link Node exe, so it cannot replace itself.'
        : updateKey ? undefined : 'This W-Link Node was built without an update key, so it cannot tell whose updates to take. Install the new version at that PC.'),
      key: updateKey,
      build: buildId,
      apply: info => this.restartWith('update', { file: info.file, hash: info.hash }, `${info.device.name} sent ${info.label ?? 'a new version'}`),
      returnSession: (device, signOut) => {
        if (!this.settings.remoteSessionSwitch)
          throw new Error('This node does not let paired devices switch it. Turn on "Let paired devices manage the account and switch this PC to WLinkDev" in W-Link Node.')
        return this.returnToOwner(`${device.name} asked`, signOut)
      },
      rearmSession: (device) => {
        if (!this.settings.remoteSessionSwitch)
          throw new Error('This node does not let paired devices switch it. Turn on "Let paired devices manage the account and switch this PC to WLinkDev" in W-Link Node.')
        return this.rearmSession(`${device.name} asked`)
      },
      switchSession: (device) => {
        if (!this.settings.remoteSessionSwitch)
          throw new Error('This node does not let paired devices switch it to WLinkDev. Turn on "Let paired devices switch this PC to WLinkDev" in W-Link Node.')
        return this.enterWLinkDevSession(`${device.name} asked`)
      },
      setAccount: (on, device) => {
        if (!this.settings.remoteSessionSwitch)
          throw new Error('This node does not let paired devices manage the W-Link account. Turn on "Let paired devices switch this PC to WLinkDev" in W-Link Node.')
        if (this.accountBusy)
          throw new Error('The W-Link account is already being changed on the node.')
        if (this.inSession)
          throw new Error('The node runs in the WLinkDev account itself: return the PC to its owner before changing the account.')
        // Start the work and reply at once: the first-time install waits for the approval on the node, far longer
        // than one request may take. The client follows `account` in the node's telemetry (freshTelemetry) instead.
        void this.setWLinkAccount(on, `${device.name} asked`).catch(() => {})
        return Promise.resolve(on ? 'Creating the W-Link account on the node…' : 'Removing the W-Link account on the node…')
      },
      openPairing: () => {
        // The same window as "Pair a device" here, with its code: the device that asked shows it to its person.
        const { code, expiresAt } = this.pairing.open()
        return { code, expiresAt }
      },
      rollback: () => {
        const exe = runningExe()
        if (!exe || !previousExe(exe))
          throw new Error('There is no previous version on the node to go back to.')
        return this.restartWith('rollback', undefined, 'going back to the previous version')
      },
      audit: this.audit,
      transfers: this.transfers,
    })
    // Uploads that never finished (or were applied already) are not needed any more.
    await rm(this.update.options.dir, { recursive: true, force: true }).catch(() => {})
    // Versions before 2026-12-29 compiled their helper programs here; they come with the app now.
    await rm(this.store.path('bin'), { recursive: true, force: true }).catch(() => {})
    await this.checkUpdateResult()
    // LAN discovery: clients can find this node by name. Failing to start it only costs the convenience.
    this.advertising = await startAdvertising(() => (this.listening
      ? {
          name: this.identity.name,
          port: this.settings.port,
          fingerprint: this.identity.fingerprint,
          addresses: process.env.WLINK_NODE_HOST && process.env.WLINK_NODE_HOST !== '0.0.0.0' ? [process.env.WLINK_NODE_HOST] : lanAddresses(),
          invite: this.pairing.forInvite ? this.invite?.id : undefined,
        }
      : undefined), (from) => {
      this.discovery.queries++
      this.discovery.lastQuery = from
    }).then((advertising) => {
      this.discovery.advertising = true
      this.discovery.interfaces = advertising.interfaces
      return advertising
    }, (error) => {
      // Discovery is a convenience: the node works without it, but says why it is missing.
      this.discovery.error = `mDNS on UDP 5353 is not available: ${errorMessage(error)}`
      return undefined
    })
    this.audit.record({ action: 'start', detail: `node ${this.identity.name} (${shortFingerprint(this.identity.fingerprint)}), version ${appVersion}, build ${buildId}` })
    await this.useInvite()
    await this.start()
    this.gpuServer.sync(this.settings.boost && this.settings.shareGpu)
    // A test node that listens on this PC only has nothing to open.
    if (!process.env.WLINK_NODE_HOST)
      void this.watchFirewall()
    // An update script waits for this: the new version started and listens.
    if (this.listening)
      await reportHealthy(this.store.dir).catch(() => {})
    // The script writes its outcome only after it saw this node report back, so look for it for a while.
    if (updatePending(this.store.dir)) {
      const watch = setInterval(() => void this.checkUpdateResult().then((found) => {
        if (found || Date.now() - this.startedAt > 180_000) {
          clearInterval(watch)
          void cleanUpUpdate(this.store.dir)
        }
      }), 1000)
    }
  }

  /** This program, as Windows' firewall names it: by its long path, never a short 8.3 one. */
  private firewallProgram(): string {
    try {
      return realpathSync.native(process.execPath)
    }
    catch {
      return process.execPath
    }
  }

  /** Looks whether other PCs get through Windows' firewall: often while they do not, else now and then (another Wi-Fi). */
  private async watchFirewall(): Promise<void> {
    clearTimeout(this.firewallTimer)
    if (this.listening && !this.firewall?.busy) {
      const facts = await readFirewall(this.firewallProgram())
      const networks = facts ? blockedNetworks(facts, this.settings.port, lanAddresses()) : []
      this.firewall = networks.length ? { networks, error: this.firewall?.error } : undefined
    }
    this.firewallTimer = setTimeout(() => void this.watchFirewall(), this.firewall ? 20_000 : 10 * 60_000)
    this.firewallTimer.unref?.()
  }

  /** Lets devices on the same network through Windows' firewall (one Windows prompt). */
  async letNetworkIn(): Promise<NodeState> {
    if (!this.firewall || this.firewall.busy)
      return this.state()
    this.firewall = { networks: this.firewall.networks, busy: true }
    let error: string | undefined
    try {
      // A test run (WLINK_DATA_DIR) must not change the real PC, except where the test is about this.
      if (process.env.WLINK_DATA_DIR && !process.env.WLINK_TEST_FIREWALL)
        throw new Error('Not during test runs (WLINK_DATA_DIR).')
      await openFirewall(this.store.dir, this.firewallProgram(), vpnNetworks(this.settings.vpnNetworks))
      this.audit.record({ action: 'settings', detail: 'Windows\' firewall lets devices on the same network reach this node' })
    }
    catch (caught) {
      error = errorMessage(caught)
    }
    this.firewall = { networks: this.firewall.networks, error }
    await this.watchFirewall()
    return this.state()
  }

  /** Picks up the outcome of the last update or rollback, once, and records it. */
  private async checkUpdateResult(): Promise<boolean> {
    const result = await takeUpdateResult(this.store.dir)
    if (!result)
      return false
    this.lastUpdate = result
    this.audit.record({ action: result.ok ? (result.mode === 'rollback' ? 'rolled-back' : 'updated') : 'update-failed', detail: `${result.message} Now running build ${buildId}.` })
    return true
  }

  /**
   * A pre-paired node (an invite at the end of its exe, see invite.ts): on the first start, apply the invite's
   * first settings, and open pairing for the client that made it, with the invite's secret, until it expires.
   * A used invite (or one whose client is already paired) does nothing. WLINK_INVITE_EXE names another file (tests).
   */
  private async useInvite(): Promise<void> {
    const exe = process.env.WLINK_INVITE_EXE || runningExe()
    const invite = exe ? await readInvite(exe).catch(() => undefined) : undefined
    if (!invite)
      return
    const used = (await this.store.read<string[]>('invites-used.json')) ?? []
    if (used.includes(invite.id) || invite.expiresAt <= Date.now() || this.devices.get(invite.client.fingerprint))
      return
    this.invite = invite
    if (invite.settings && !existsSync(this.store.path('node-settings.json'))) {
      // Only the switches: never the port, the allowed address, or the workspace folder.
      const switches = ['shareAi', 'boost', 'claudeAccess', 'askBeforeJobs', 'allowPush', 'useWLinkDev', 'desktopAccess', 'allowUpdates', 'remoteSessionSwitch', 'noLimits', 'shareGpu', 'startWithWindows', 'keepInTray'] as const
      const change: Partial<NodeSettings> = {}
      for (const key of switches) {
        if (typeof invite.settings[key] === 'boolean')
          change[key] = invite.settings[key] as boolean
      }
      await this.updateSettings(change)
      this.audit.record({ action: 'invite-settings', detail: JSON.stringify(change) })
    }
    this.pairing.open(invite.secret, { durationMs: invite.expiresAt - Date.now(), attempts: 50, onlyFingerprint: invite.client.fingerprint })
    this.audit.record({ action: 'invite-waiting', detail: `pre-paired for ${invite.client.name} (${shortFingerprint(invite.client.fingerprint)}), invite ${invite.id}` })
  }

  private async onPaired(device: PairedDevice): Promise<void> {
    if (this.invite && device.fingerprint === this.invite.client.fingerprint) {
      const used = (await this.store.read<string[]>('invites-used.json')) ?? []
      await this.store.write('invites-used.json', [...used, this.invite.id])
      const exe = process.env.WLINK_INVITE_EXE || runningExe()
      if (exe)
        await dropInviteFile(exe, this.invite.id)
      this.audit.record({ action: 'pre-paired', device: `${device.name} (${shortFingerprint(device.fingerprint)})`, detail: `invite ${this.invite.id}` })
      this.invite = undefined
    }
  }

  /** Starts the updater and quits, so it can replace the exe and start it again. */
  private async restartWith(mode: 'update' | 'rollback', incoming: { file: string, hash: string } | undefined, reason: string): Promise<string> {
    const target = runningExe()
    if (!target)
      throw new Error('This node runs from source, not from the W-Link Node exe, so it cannot replace itself.')
    await startSwap({ mode, target, incoming, dataDir: this.store.dir })
    this.restarting = reason
    this.audit.record({ action: mode === 'update' ? 'update-restart' : 'rollback-restart', detail: reason })
    // Give the reply time to reach the client, then quit. The updater waits for this process to end.
    setTimeout(this.quit, 1500)
    return mode === 'update'
      ? 'The node is restarting with the new version. It should answer again within a minute.'
      : 'The node is restarting with the previous version. It should answer again within a minute.'
  }

  /** Sets up the workspace and the job runner for the current workspace folder. */
  private useWorkspace(): void {
    this.workspace = new Workspace(this.settings.workspaceDir)
    this.workspaceError = undefined
    this.workspace.ensureRoot().catch((error) => {
      this.workspaceError = `The workspace folder cannot be used: ${errorMessage(error)}`
    })
    this.jobs = new JobRunner({
      workspace: this.workspace,
      binDir: helpersDir(),
      // One job per CPU thread (at least 4): a long-running app (a game, a dev server) must not block the next job.
      maxConcurrent: Math.max(4, availableParallelism()),
      unlimited: () => this.settings.noLimits,
      // WLinkDev set up and chosen: jobs run as WLinkDev through the agent, or fail if it does not answer.
      runAs: () => (this.agent && this.settings.useWLinkDev ? { agent: this.agent, user: this.wlinkdev?.user ?? 'WLinkDev', verify: () => this.verifyAgent() } : undefined),
      // A job's keepOnTop is a desktop action: only while Desktop access is on.
      keepOnTop: async (title) => {
        if (!this.settings.desktopAccess)
          throw new Error('Desktop access is off on the node, so windows cannot be kept on top.')
        return keepOnTop(helpersDir(), title)
      },
    })
    this.jobObjects = !!this.jobs.launcher()
    this.boost = new BoostHost({
      workspace: this.workspace,
      jobs: this.jobs,
      enabled: () => this.settings.boost,
      claudeAccess: () => this.settings.claudeAccess,
      allowPush: () => this.settings.allowPush,
      approve: request => (this.settings.askBeforeJobs ? this.approve(request) : Promise.resolve(true)),
      asksFirst: () => this.settings.askBeforeJobs,
      audit: this.audit,
      transfers: this.transfers,
      binDir: helpersDir(),
      maxFileBytes: () => limitBytes(this.settings.maxFileMB),
    })
  }

  private async start(): Promise<void> {
    await this.stopServer()
    this.error = undefined
    this.sessionElsewhere = false
    const node = createNodeServer({
      identity: this.identity,
      devices: this.devices,
      pairing: this.pairing,
      audit: this.audit,
      telemetry: () => this.freshTelemetry(),
      ollamaUrl,
      boost: this.boost,
      desktop: this.desktop,
      live: this.live,
      update: this.update,
      unlimited: () => this.settings.noLimits,
      claudeAccess: () => this.settings.claudeAccess,
      shareAi: () => this.settings.shareAi,
      allowIps: this.settings.allowIp ? [this.settings.allowIp] : undefined,
      extraNetworks: () => vpnNetworks(this.settings.vpnNetworks),
      onActivity: (device, what) => this.activity.set(device.fingerprint, what),
      onPaired: device => void this.onPaired(device),
    })
    this.node = node
    try {
      // WLINK_NODE_HOST=127.0.0.1 keeps a test node off the network (and away from the firewall prompt).
      await listenNetwork(node.server, this.settings.port, process.env.WLINK_NODE_HOST || '0.0.0.0')
      this.listening = true
      // Listening here means no node in the WLinkDev account holds the port: a marker it left is stale.
      if (!this.inSession) {
        await rm(this.store.path('session.json'), { force: true }).catch(() => {})
        await rm(this.store.path('returned.json'), { force: true }).catch(() => {})
      }
    }
    catch (error) {
      this.listening = false
      this.error = errorMessage(error)
      // The port is taken and the WLinkDev node marked the shared folder: that node serves this PC, so stay idle.
      if (!this.inSession && /is in use/.test(this.error) && existsSync(this.store.path('session.json'))) {
        this.sessionElsewhere = true
        this.error = 'This PC\'s node runs in the WLinkDev account, and the client uses that one. Sign out of WLinkDev (or restart the PC) to run it here.'
      }
    }
  }

  private async stopServer(): Promise<void> {
    const node = this.node
    this.node = undefined
    this.listening = false
    if (node)
      await node.close()
  }

  /** Stops the server, closes every connection, and writes the last audit lines. */
  async stop(): Promise<void> {
    // Halves of files whose connection broke, kept for a while in case it comes back.
    await this.boost?.dropIncoming().catch(() => {})
    if (this.inSession)
      await rm(this.store.path('session.json'), { force: true }).catch(() => {})
    this.system?.close()
    this.advertising?.stop()
    this.agent?.close()
    this.pairing?.close()
    await this.stopServer()
    this.gpuServer.stop()
    await this.jobs?.stopAll()
    this.audit.record({ action: 'exit' })
    await this.audit.flush()
  }

  /** Telemetry for clients: reuses a recent reading, and never runs two readings at once. */
  private async freshTelemetry(): Promise<Telemetry> {
    const telemetry = this.telemetry && Date.now() - this.telemetryAt < telemetryMaxAgeMs ? this.telemetry : await this.refreshTelemetry()
    return {
      ...telemetry,
      node: {
        shareAi: this.settings.shareAi,
        boost: this.settings.boost,
        claudeAccess: this.settings.claudeAccess,
        askBeforeJobs: this.settings.askBeforeJobs,
        activeJobs: this.jobs.active,
        workspace: this.settings.workspaceDir,
        version: appVersion,
        build: buildId,
        allowUpdates: this.settings.allowUpdates,
        maxFileBytes: limitBytes(this.settings.maxFileMB),
        canUpdate: !!runningExe(),
        startedAt: this.startedAt,
        live: { video: true, audio: true },
        discovery: { ...this.discovery },
        lastUpdate: this.lastUpdate,
        account: { on: !!this.wlinkdev, busy: this.accountBusy, error: this.accountError },
        session: this.inSession ? (this.returning ? 'returning' : 'in') : undefined,
      },
    }
  }

  async refreshTelemetry(): Promise<Telemetry> {
    this.telemetryRead ??= readTelemetry(ollamaUrl).then((telemetry) => {
      this.telemetry = telemetry
      this.telemetryAt = Date.now()
      return telemetry
    }).finally(() => {
      this.telemetryRead = undefined
    })
    return this.telemetryRead
  }

  private freeGB(): number | undefined {
    try {
      const stats = statfsSync(this.settings.workspaceDir)
      return Math.round((stats.bavail * stats.bsize) / 2 ** 30 * 10) / 10
    }
    catch {
      return undefined
    }
  }

  private projectCount = 0
  private projectCountAt = 0

  state(): NodeState {
    if (Date.now() - this.projectCountAt > 5000) {
      this.projectCountAt = Date.now()
      void this.workspace.projects().then((list) => {
        this.projectCount = list.length
      }, () => {})
    }
    const view = (device: KnownDevice) => ({
      name: device.name,
      fingerprint: device.fingerprint,
      id: shortFingerprint(device.fingerprint),
      pairedAt: device.pairedAt,
      lastSeen: device.lastSeen,
      lastAction: this.activity.get(device.fingerprint),
    })
    return {
      name: this.identity.name,
      id: shortFingerprint(this.identity.fingerprint),
      listening: this.listening,
      error: this.error,
      settings: { ...this.settings },
      remoteGpu: this.gpuServer.view(this.settings.boost && this.settings.shareGpu),
      addresses: lanAddresses(),
      pairing: this.pairing.status && { ...this.pairing.status, inviteFor: this.pairing.forInvite ? this.invite?.client.name : undefined },
      devices: this.devices.list().map(view),
      telemetry: this.telemetry,
      workspace: { dir: this.settings.workspaceDir, freeGB: this.freeGB(), projects: this.projectCount, error: this.workspaceError },
      jobs: this.jobs.list().slice(0, 20),
      toolchain: this.toolchain,
      jobObjects: this.jobObjects,
      wlinkdev: {
        setUp: !!this.wlinkdev,
        active: !!this.wlinkdev && this.settings.useWLinkDev && !!this.agentState?.running,
        agent: this.agentState,
        busy: this.wlinkdevBusy,
        last: this.wlinkdevLast,
        session: this.inSession ? (this.returning ? 'returning' : 'in') : this.sessionElsewhere ? 'elsewhere' : undefined,
        canSwitch: !!this.wlinkdev && !this.inSession && !this.sessionElsewhere && !!runningExe(),
        switching: this.switching,
        switchError: this.switchError,
        account: !!this.wlinkdev,
        helperInstalled: this.systemInstalled,
        accountBusy: this.accountBusy,
        accountError: this.accountError,
        accountNote: this.accountNote,
      },
      firewall: this.firewall,
      desktop: { enabled: this.settings.desktopAccess, admin: this.adminInput && { installed: this.adminInstalled, busy: this.adminBusy, error: this.adminError }, live: this.live.list(), lastUse: this.desktopUse, rdp: this.rdp ? { device: this.rdp.device, at: this.rdp.at } : undefined },
      transfers: this.transfers.list(),
      tasks: this.tasks(),
      update: (() => {
        const exe = runningExe()
        return { version: appVersion, build: buildId, canUpdate: !!exe, hasPrevious: !!exe && !!previousExe(exe), last: this.lastUpdate, restarting: this.restarting }
      })(),
    }
  }

  // ---------------- WLinkDev ----------------

  /**
   * The WLinkDev session (see wlinkdev.ts in @wlink/core). In it: undo the one-time automatic sign-in and mark the
   * shared folder as served from here. In the owner's account: stay idle while the WLinkDev node serves this PC.
   */
  private async useSession(): Promise<void> {
    const marker = this.store.path('session.json')
    if (this.inSession) {
      // The sign-in after the switch happened: stop forcing it (a deliberate sign-out of WLinkDev then sticks).
      await settleAutoLogon().catch(error => this.audit.record({ action: 'wlinkdev-session', detail: errorMessage(error) }))
      // Before listening: nobody is here to answer Windows' firewall question for this exe, which blocks it meanwhile.
      await this.allowThroughFirewall()
      await writeFile(marker, JSON.stringify({ pid: process.pid, user: userInfo().username, at: Date.now() })).catch(() => {})
      this.returning = existsSync(this.store.path('returned.json'))
      this.audit.record({ action: 'wlinkdev-session', detail: `node started in the ${userInfo().username} account` })
    }
    // In the owner's account, whether the WLinkDev node serves this PC is decided when listening (start): a
    // process id in the marker could belong to another program by now.
  }

  /** Remote Desktop is closed again 8 hours after it opened, whatever happens to the client that opened it. */
  private static readonly rdpMaxMs = 8 * 60 * 60_000

  /** A Remote Desktop session from before this start (an update or a restart of the node): keep its time limit. */
  private async useRemoteDesktop(): Promise<void> {
    const saved = await this.store.read<{ device: string, at: number, previous: number }>('rdp.json')
    if (!saved)
      return
    this.rdp = saved
    const left = saved.at + NodeService.rdpMaxMs - Date.now()
    this.rdpExpiry = setTimeout(() => void this.closeRemoteDesktop('time limit').catch(() => {}), Math.max(5000, left))
  }

  /**
   * Windows Remote Desktop as WLinkDev, for a person at a paired PC (W-Link Client launches mstsc). Only in the
   * WLinkDev session: then the connection takes over WLinkDev's own desktop, and nobody's session is pushed aside.
   * The reply carries a password made for this one session; closing changes it again.
   */
  async openRemoteDesktop(by: string): Promise<{ user: string, password: string, message: string }> {
    if (!this.wlinkdev || !this.agent)
      throw new Error('The W-Link account is off on the node: Windows Remote Desktop signs in as WLinkDev.')
    if (!this.inSession)
      throw new Error('The node\'s owner is signed in at that PC, and Windows Remote Desktop would push them out. Switch the node to WLinkDev first, or use W-Link\'s own Remote desktop view.')
    const user = this.wlinkdev.user ?? wlinkdevUser
    const { password, previous } = await openWindowsRemoteDesktop({ dataDir: this.store.dir, user, runAsAgent: (command, cwd, env) => this.runAgentCommand(command, cwd, env) })
    // Opened before (a second window, or a client that lost track): keep the first "previous", the PC's own setting.
    this.rdp = { device: by, at: Date.now(), previous: this.rdp?.previous ?? previous }
    await this.store.write('rdp.json', this.rdp)
    clearTimeout(this.rdpExpiry)
    this.rdpExpiry = setTimeout(() => void this.closeRemoteDesktop('time limit').catch(() => {}), NodeService.rdpMaxMs)
    return { user: `${hostname()}\\${user}`, password, message: 'Windows Remote Desktop is on for this session, as WLinkDev.' }
  }

  /** Turns Windows Remote Desktop off again (as the PC had it), and gives WLinkDev another new password. */
  async closeRemoteDesktop(by: string): Promise<{ message: string }> {
    clearTimeout(this.rdpExpiry)
    this.rdpExpiry = undefined
    if (!this.wlinkdev || !this.agent)
      return { message: 'Windows Remote Desktop was not on.' }
    const previous = this.rdp?.previous ?? 1
    await closeWindowsRemoteDesktop({ dataDir: this.store.dir, user: this.wlinkdev.user ?? wlinkdevUser, previous, runAsAgent: (command, cwd, env) => this.runAgentCommand(command, cwd, env) })
    this.rdp = undefined
    await rm(this.store.path('rdp.json'), { force: true }).catch(() => {})
    this.audit.record({ action: 'rdp-close', detail: `Windows Remote Desktop off (${by}); WLinkDev has a new password` })
    return { message: 'Windows Remote Desktop is off again.' }
  }

  /**
   * In the WLinkDev session: lets the local network, and the VPN networks the node accepts, reach this exe. Nobody is
   * at the PC to answer Windows' firewall question for it. The long path: Windows' firewall refuses a short 8.3 one.
   */
  private async allowThroughFirewall(): Promise<void> {
    await allowProgramInFirewall(this.firewallProgram(), vpnNetworks(this.settings.vpnNetworks)).catch(error => this.audit.record({ action: 'wlinkdev-session', detail: `firewall: ${errorMessage(error)}` }))
  }

  /** Runs one command through the agent (as WLinkDev, elevated) and waits for it. */
  private runAgentCommand(command: string, cwd: string, env: Record<string, string>): Promise<{ code: number | null, output: string }> {
    const agent = this.agent
    if (!agent)
      return Promise.reject(new Error('The W-Link agent is not set up.'))
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      let job: { kill: () => void } | undefined
      let timedOut = false
      // Out of time: stop the script too, so it cannot finish the switch after the switch was reported as failed.
      const timer = setTimeout(() => {
        timedOut = true
        job?.kill()
        reject(new Error('The W-Link agent did not finish within 2 minutes.'))
      }, 120_000)
      agent.run(`session-${randomUUID()}`, command, cwd, env, {
        data: chunk => chunks.push(chunk),
        exit: (code) => {
          clearTimeout(timer)
          resolve({ code, output: Buffer.concat(chunks).toString('utf8') })
        },
      }).then((started) => {
        job = started
        if (timedOut)
          started.kill()
      }, (error) => {
        clearTimeout(timer)
        reject(error)
      })
    })
  }

  /** Connects to the SYSTEM helper if it was installed (node-system-helper.ts). */
  private async useSystemHelper(): Promise<void> {
    const marker = await readSystemHelper(this.store.dir)
    this.systemInstalled = !!marker
    this.system = marker ? new SystemHelperClient(marker.pipe) : undefined
  }

  /**
   * The W-Link account toggle. On: make sure the SYSTEM helper is installed (one Windows prompt the first time),
   * then create WLinkDev through it with no further prompt. Off: remove WLinkDev. The helper stays installed, so
   * toggling again needs no prompt. See the WLinkDev session (node-system-helper.ts, wlinkdev.ts).
   */
  async setWLinkAccount(on: boolean, by: string): Promise<NodeState> {
    if (this.accountBusy)
      throw new Error('The W-Link account is already being changed.')
    if (this.inSession)
      throw new Error('This node runs in the WLinkDev account; manage the account from your own account.')
    this.accountError = undefined
    this.accountNote = undefined
    this.accountBusy = on ? 'Creating the W-Link account…' : 'Removing the W-Link account…'
    this.audit.record({ action: 'wlinkdev-account', detail: `${on ? 'create' : 'remove'} requested (${by})` })
    try {
      if (on) {
        await this.ensureSystemHelper()
        const result = await setUpWLinkDevViaHelper(this.system!, { dataDir: this.store.dir, workspace: this.settings.workspaceDir })
        this.wlinkdevLast = { kind: 'setup', ok: result.ok, error: result.error, steps: result.steps, at: result.at }
        if (!result.ok)
          throw new Error(result.error ?? 'Setup did not finish.')
        this.wlinkdev = await readWLinkDev(this.store.dir)
        this.useAgent()
        this.audit.record({ action: 'wlinkdev-account', detail: `created (${by})` })
      }
      else {
        // An older helper does not take this version's requests: replace it first (one prompt).
        if (this.system)
          await this.ensureSystemHelper()
        const where = { dataDir: this.store.dir, workspace: this.settings.workspaceDir }
        const result = this.system ? await removeWLinkDevViaHelper(this.system, where) : await removeWLinkDev(where)
        if (!result.ok)
          throw new Error(result.error ?? 'The account was not removed.')
        this.wlinkdev = undefined
        this.useAgent()
        // Windows keeps the account's folder loaded until a restart: no program can delete it before.
        this.accountNote = result.left ? `The account is gone. Windows still uses its folder, ${result.left}: you can delete that after a restart of this PC.` : undefined
        this.audit.record({ action: 'wlinkdev-account', detail: `removed (${by})${result.left ? `; Windows keeps ${result.left} until a restart` : ''}` })
      }
    }
    catch (error) {
      this.accountError = errorMessage(error)
      this.audit.record({ action: 'wlinkdev-account', detail: `failed: ${this.accountError}` })
      throw error
    }
    finally {
      this.accountBusy = undefined
    }
    return this.state()
  }

  /** Installs the SYSTEM helper if it is not there yet, and checks it answers as SYSTEM. One Windows prompt. */
  private async ensureSystemHelper(): Promise<void> {
    if (this.systemInstalled && this.system) {
      try {
        const info = await this.system.ping()
        // The helper runs what was locked in at install: a build whose scripts or programs changed installs them again.
        const sources = helperSources(helpersDir())
        const current = info.protocol === systemHelperProtocol
          && Object.entries(wlinkdevHelperScripts()).every(([name, content]) => info.scripts[name] === scriptHash(content))
          && (['wlink-system', 'wlink-agent', 'wlink-job'] as const).every(name => info.scripts[`${name}.exe`] === sources[name])
        if (info.elevated && current)
          return
        if (info.elevated)
          this.audit.record({ action: 'wlinkdev-account', detail: 'the W-Link helper holds older scripts: installing it again' })
      }
      catch {}
    }
    const exe = runningExe()
    if (process.platform !== 'win32' || !exe)
      throw new Error('The W-Link account needs the packaged W-Link Node on Windows.')
    // A test run (WLINK_DATA_DIR) must never change the real PC: no SYSTEM task, nothing in %ProgramData%.
    if (process.env.WLINK_DATA_DIR)
      throw new Error('The W-Link helper is not installed during test runs (WLINK_DATA_DIR).')
    this.accountBusy = 'Installing the W-Link helper (approve the Windows prompt)…'
    const bin = helpersDir()
    const [helper, agent, launcher] = [systemHelperExe(bin), agentExe(bin), jobLauncher(bin)]
    if (!helper || !agent || !launcher)
      throw new Error('W-Link\'s helper programs are missing from this W-Link Node.')
    const ownerSid = await currentUserSid()
    const marker = await installSystemHelper({ dataDir: this.store.dir, ownerSid, helperExe: helper, scripts: wlinkdevHelperScripts(), programs: { 'wlink-agent.exe': agent, 'wlink-job.exe': launcher } })
    this.systemInstalled = true
    this.system = new SystemHelperClient(marker.pipe)
    this.audit.record({ action: 'wlinkdev-account', detail: 'installed the W-Link system helper' })
    // The task starts the helper; give its pipe a moment, then confirm it answers as SYSTEM.
    let elevated = false
    for (let i = 0; i < 20 && !elevated; i++) {
      await new Promise(resolve => setTimeout(resolve, 500))
      elevated = await this.system.ping().then(info => info.elevated).catch(() => false)
    }
    if (!elevated)
      throw new Error('The W-Link helper was installed but did not start as SYSTEM. Try again, or restart the PC.')
  }

  /**
   * Gives the PC back to its owner, from the WLinkDev session: no more automatic WLinkDev sign-in, the password gone
   * from the LSA store, no node started at WLinkDev's sign-in; then WLinkDev is signed out. The PC shows the sign-in
   * screen, and the node answers again once its owner signs in there (from the owner's own W-Link Node).
   *
   * `signOut` false (from a client far away): everything but the sign-out. WLinkDev stays signed in and the node keeps
   * answering until the PC restarts; then the PC shows its owner's sign-in screen. rearmSession undoes that.
   */
  async returnToOwner(by: string, signOut = true): Promise<string> {
    if (!this.inSession)
      throw new Error('This node does not run in the WLinkDev account.')
    if (this.switching)
      throw new Error('The PC is already being returned.')
    this.switching = 'Returning the PC to its owner…'
    this.switchError = undefined
    try {
      await returnPcToOwner(this.ownerSid())
      if (!signOut) {
        await writeFile(this.store.path('returned.json'), JSON.stringify({ by, at: Date.now() }))
        this.returning = true
        this.switching = undefined
        this.audit.record({ action: 'wlinkdev-session', detail: `returned to the owner at the next restart (${by})` })
        return 'The PC goes back to its owner at its next restart. WLinkDev stays signed in until then, so the node keeps answering.'
      }
      await rm(this.store.path('session.json'), { force: true }).catch(() => {})
      this.audit.record({ action: 'wlinkdev-session', detail: `returned to the owner (${by})` })
      await this.audit.flush()
      this.switching = 'Signing WLinkDev out: the PC shows the sign-in screen for its owner.'
      this.restarting = 'returning the PC to its owner'
      setTimeout(() => execFile(system32('shutdown.exe'), ['/l', '/f'], { windowsHide: true }), 2500)
      return 'Signing WLinkDev out. The node answers again once the owner signs in at that PC.'
    }
    catch (error) {
      this.switching = undefined
      this.switchError = errorMessage(error)
      this.audit.record({ action: 'wlinkdev-session', detail: `return failed: ${this.switchError}` })
      throw error
    }
  }

  /**
   * Undoes a return that waits for the next restart: the agent redoes the switch's steps (automatic sign-in, the
   * node's task, a new password) without signing anyone out, so the PC stays in WLinkDev's hands.
   */
  async rearmSession(by: string): Promise<string> {
    if (!this.inSession || !this.returning)
      throw new Error('There is no return to undo: the PC is not being returned to its owner.')
    if (this.switching)
      throw new Error('The PC is already being switched.')
    const exe = runningExe()
    if (!exe || !this.agent)
      throw new Error('This node cannot redo the switch (no W-Link Node exe or no agent).')
    this.switching = 'Keeping the PC in WLinkDev…'
    this.switchError = undefined
    try {
      // The owner's account, saved at the switch: the folder must stay shared with it, not with WLinkDev in its place.
      const ownerFile = this.store.path('owner.json')
      if (!existsSync(ownerFile))
        throw new Error('This session does not say whose PC it is (it was started by an older W-Link Node). Switch again from the owner\'s account.')
      const { sid: ownerSid } = JSON.parse(readFileSync(ownerFile, 'utf8')) as { sid: string }
      const { steps } = await prepareWLinkDevSession({ dataDir: this.store.dir, sharedDir: this.store.dir, ownerSid, exe, port: this.settings.port, vpnNetworks: vpnNetworks(this.settings.vpnNetworks), runAsAgent: (command, cwd, env) => this.runAgentCommand(command, cwd, env) })
      // WLinkDev is signed in already: stop forcing a sign-in, as at the session's start.
      await settleAutoLogon()
      await rm(this.store.path('returned.json'), { force: true })
      this.returning = false
      this.audit.record({ action: 'wlinkdev-session', detail: `kept in WLinkDev (${by}): ${steps.join('; ')}` })
      return 'The PC stays in WLinkDev\'s hands: it signs in to WLinkDev again at every start.'
    }
    catch (error) {
      this.switchError = errorMessage(error)
      this.audit.record({ action: 'wlinkdev-session', detail: `keep in WLinkDev failed: ${this.switchError}` })
      throw error
    }
    finally {
      this.switching = undefined
    }
  }

  /** The owner's account, as the switch saved it in the shared folder (owner.json), if it did. */
  private ownerSid(): string | undefined {
    try {
      return (JSON.parse(readFileSync(this.store.path('owner.json'), 'utf8')) as { sid?: string }).sid
    }
    catch {
      return undefined
    }
  }

  /** Uninstalls the SYSTEM helper (one Windows prompt). Only with the W-Link account off. */
  async removeHelper(): Promise<NodeState> {
    if (this.wlinkdev)
      throw new Error('Turn the W-Link account off first.')
    if (this.accountBusy)
      throw new Error('The W-Link account is being changed.')
    this.accountError = undefined
    this.accountBusy = 'Removing the W-Link helper (approve the Windows prompt)…'
    try {
      this.system?.close()
      await removeSystemHelper(this.store.dir)
      this.system = undefined
      this.systemInstalled = false
      this.audit.record({ action: 'wlinkdev-account', detail: 'removed the W-Link system helper' })
    }
    catch (error) {
      this.accountError = errorMessage(error)
      await this.useSystemHelper()
      throw error
    }
    finally {
      this.accountBusy = undefined
    }
    return this.state()
  }

  /**
   * Hands this PC to WLinkDev: the agent prepares the shared folder, the node's start in WLinkDev's account, and a
   * one-time automatic sign-in; then Windows signs this account out. Open apps close, so the owner is asked first
   * (in the window) or allowed it (the remote switch).
   */
  async enterWLinkDevSession(by: string): Promise<string> {
    if (this.inSession)
      throw new Error('This node already runs in the WLinkDev account.')
    if (this.switching)
      throw new Error('The switch to WLinkDev is already under way.')
    const exe = runningExe()
    if (!exe)
      throw new Error('This node runs from source, not from the W-Link Node exe, so it cannot start in another account.')
    if (!this.wlinkdev || !this.agent)
      throw new Error('Turn on the W-Link account first (Manual > Jobs > W-Link account).')
    this.switching = 'Preparing the switch to WLinkDev…'
    this.switchError = undefined
    try {
      const info = await this.agent.ping()
      const expected = (this.wlinkdev.user ?? 'WLinkDev').toLowerCase()
      if (info.user.toLowerCase() !== expected || !info.elevated)
        throw new Error(`The W-Link agent runs as ${info.user}${info.elevated ? '' : ' without administrator rights'}, not as ${this.wlinkdev.user} with them.`)
      const ownerSid = await currentUserSid()
      const { sharedDir, steps } = await prepareWLinkDevSession({ dataDir: this.store.dir, ownerSid, exe, port: this.settings.port, vpnNetworks: vpnNetworks(this.settings.vpnNetworks), runAsAgent: (command, cwd, env) => this.runAgentCommand(command, cwd, env) })
      // From now on this account's node uses the shared folder too (index.ts reads this marker), so either account
      // runs the same node.
      const own = join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'W-Link')
      await mkdir(own, { recursive: true })
      await writeFile(join(own, 'shared-node-dir.txt'), sharedDir, 'utf8')
      // Who owns the PC: a later "keep it in WLinkDev" from inside the session shares the folder with this account.
      await writeFile(join(sharedDir, 'owner.json'), JSON.stringify({ sid: ownerSid, user: userInfo().username }), 'utf8')
      await rm(join(sharedDir, 'returned.json'), { force: true }).catch(() => {})
      this.audit.record({ action: 'wlinkdev-session', detail: `switching to WLinkDev (${by}): ${steps.join('; ')}` })
      await this.audit.flush()
      this.switching = 'Signing out: Windows signs in to WLinkDev next.'
      this.restarting = 'switching to the WLinkDev account'
      // Give the reply time to reach the client, then sign this account out. Windows signs in to WLinkDev at once.
      setTimeout(() => execFile(system32('shutdown.exe'), ['/l', '/f'], { windowsHide: true }), 2500)
      return 'Signing out of this PC\'s account. Windows signs in to WLinkDev, and the node answers again from there within a minute or two.'
    }
    catch (error) {
      this.switching = undefined
      this.switchError = errorMessage(error)
      this.audit.record({ action: 'wlinkdev-session', detail: `switch failed: ${this.switchError}` })
      throw error
    }
  }

  /** Connects to the agent when WLinkDev is set up. */
  private useAgent(): void {
    this.agent?.close()
    this.agent = this.wlinkdev ? new AgentClient(this.wlinkdev.pipe ?? 'wlink-agent') : undefined
    this.agentState = undefined
    void this.checkAgent()
  }

  /** Throws unless the agent that answers runs as WLinkDev. Asked before each job: a job must not go to anyone else. */
  private async verifyAgent(): Promise<void> {
    await this.checkAgent()
    if (!this.agentState?.running)
      throw new Error(`The W-Link agent cannot be used: ${this.agentState?.error ?? 'it does not answer.'}`)
  }

  /** The agent and launcher installed for WLinkDev follow this version of W-Link Node (once per version). */
  private refreshing = false
  private async refreshAgent(): Promise<void> {
    const sources = helperSources(helpersDir())
    const wanted = `${sources['wlink-agent']} ${sources['wlink-job']}`
    if (this.refreshing || process.env.WLINK_DATA_DIR || !runningExe() || !sources['wlink-agent'] || !this.agentState?.running || !this.agentState.elevated)
      return
    this.refreshing = true
    if (await this.store.read<{ installed?: string }>('agent-version.json').then(v => v?.installed, () => undefined) === wanted)
      return
    try {
      await refreshAgentPrograms({ dataDir: this.store.dir, helpers: helpersDir(), runAsAgent: (command, cwd, env) => this.runAgentCommand(command, cwd, env) })
      await this.store.write('agent-version.json', { installed: wanted, at: Date.now() })
      this.audit.record({ action: 'wlinkdev-agent', detail: 'the installed agent and launcher follow this version; the agent uses its new version from the next start of the PC' })
    }
    catch (error) {
      this.audit.record({ action: 'wlinkdev-agent', detail: `the installed agent could not be updated: ${errorMessage(error)}` })
    }
  }

  /** Asks the agent who it runs as. Called every few seconds while WLinkDev is set up. */
  async checkAgent(): Promise<void> {
    if (!this.agent)
      return
    try {
      const info = await this.agent.ping(2000)
      // Only an agent running as the WLinkDev account counts: a look-alike pipe from another user is ignored.
      const expected = (this.wlinkdev?.user ?? 'WLinkDev').toLowerCase()
      this.agentState = info.user.toLowerCase() === expected
        ? { running: true, user: info.user, elevated: info.elevated }
        : { running: false, user: info.user, error: `The agent runs as ${info.user}, not ${this.wlinkdev?.user}.` }
    }
    catch (error) {
      this.agentState = { running: false, error: errorMessage(error) }
    }
    void this.refreshAgent()
  }

  /** Setup, removal, or a preview of setup. Setup and removal show the Windows administrator (UAC) prompt. */
  async wlinkdevAction(kind: 'setup' | 'remove' | 'preview'): Promise<NodeState> {
    if (this.wlinkdevBusy)
      return this.state()
    this.wlinkdevBusy = kind === 'setup' ? 'Setting up WLinkDev: approve the Windows prompt…' : kind === 'remove' ? 'Removing WLinkDev: approve the Windows prompt…' : 'Checking the setup steps…'
    try {
      let result: WLinkDevResult
      if (kind === 'remove') {
        await this.jobs.stopAll()
        result = await removeWLinkDev({ dataDir: this.store.dir, workspace: this.settings.workspaceDir })
      }
      else {
        const bin = helpersDir()
        const [agent, launcher, ownerSid] = [agentExe(bin), jobLauncher(bin), await currentUserSid()]
        if (!agent || !launcher)
          throw new Error('W-Link\'s helper programs are missing from this W-Link Node.')
        result = await setUpWLinkDev({ dataDir: this.store.dir, ownerSid, workspace: this.settings.workspaceDir, agentExe: agent, launcherExe: launcher }, kind === 'preview')
      }
      this.wlinkdevLast = { kind, ok: result.ok, error: result.error, steps: result.steps, at: result.at }
      if (kind !== 'preview') {
        this.audit.record({ action: `wlinkdev-${kind}`, detail: result.ok ? 'done' : result.error })
        this.wlinkdev = await readWLinkDev(this.store.dir)
        this.useAgent()
        // The agent task was just started: give it a moment to open its pipe.
        for (let i = 0; i < 10 && kind === 'setup' && result.ok && !this.agentState?.running; i++) {
          await new Promise(resolve => setTimeout(resolve, 1000))
          await this.checkAgent()
        }
      }
    }
    catch (error) {
      this.wlinkdevLast = { kind, ok: false, error: errorMessage(error), steps: [], at: new Date().toISOString() }
    }
    finally {
      this.wlinkdevBusy = undefined
    }
    return this.state()
  }

  private toolchainBusy = false

  async refreshToolchain(): Promise<NodeState> {
    this.toolchainBusy = true
    try {
      this.toolchain = await readToolchain(true)
    }
    finally {
      this.toolchainBusy = false
    }
    return this.state()
  }

  /** Work without a known end, for the moving bars. Each keeps the time it was first seen as busy. */
  private tasks(): NodeState['tasks'] {
    const now = Date.now()
    const since = (key: string) => (this.busySince[key] ??= now)
    const list: NodeState['tasks'] = this.jobs.list()
      .filter(job => job.state === 'running' || job.state === 'queued')
      .map(job => ({ id: `job:${job.id}`, label: `${job.state === 'queued' ? 'Waiting' : 'Running'}: ${job.label ?? job.profile ?? 'job'} in ${job.project}`, detail: `${job.requestedBy ?? ''}${job.via === 'claude' ? ' (AI)' : ''} · ${job.command}`.replace(/^ · /, ''), startedAt: job.startedAt ?? job.queuedAt }))
    if (this.wlinkdevBusy)
      list.push({ id: 'wlinkdev', label: this.wlinkdevBusy, startedAt: since('wlinkdev') })
    if (this.toolchainBusy)
      list.push({ id: 'toolchain', label: 'Checking the toolchain…', startedAt: since('toolchain') })
    if (this.restarting)
      list.push({ id: 'restart', label: `Restarting: ${this.restarting}`, startedAt: since('restart') })
    for (const key of Object.keys(this.busySince)) {
      if (!list.some(task => task.id === key))
        delete this.busySince[key]
    }
    return list
  }

  /** Reads the toolchain once in the background after start. */
  loadToolchain(): void {
    void readToolchain().then((tools) => {
      this.toolchain = tools
    }, () => {})
  }

  /** Stop all: cancels every running and queued job, and closes port forwards, live views, and pairing. */
  async stopAll(): Promise<NodeState> {
    this.pairing.close()
    const views = this.live.endAll('Stopped on the node (Stop all).')
    const tunnels = this.node?.closeTunnels() ?? 0
    const count = await this.jobs.stopAll()
    this.audit.record({ action: 'stop-all', detail: `${count} jobs, ${tunnels} port forward connections, and ${views} live views stopped` })
    return this.state()
  }

  /** The owner disconnects one live view (or all of them) in the node window. */
  endLive(id?: number): NodeState {
    this.live.endAll('Disconnected on the node.', id)
    return this.state()
  }

  async cancelJob(id: string): Promise<NodeState> {
    await this.jobs.cancel(id).catch(() => {})
    this.audit.record({ action: 'job-cancel', detail: `${id} by the node owner` })
    return this.state()
  }

  /** The newest audit log entries, newest first. Reads only the end of the file. */
  async auditEntries(max = 300): Promise<Array<Record<string, string>>> {
    await this.audit.flush()
    const path = this.store.path('audit.log')
    const size = await statFile(path).then(s => s.size, () => 0)
    if (!size)
      return []
    const length = Math.min(size, 512 * 1024)
    const handle = await openFile(path, 'r')
    try {
      const buffer = Buffer.alloc(length)
      await handle.read(buffer, 0, length, size - length)
      const lines = buffer.toString('utf8').split('\n').filter(Boolean)
      if (length < size)
        lines.shift()
      return lines.slice(-max).reverse().flatMap((line) => {
        try {
          return [JSON.parse(line) as Record<string, string>]
        }
        catch {
          return []
        }
      })
    }
    finally {
      await handle.close()
    }
  }

  auditPath(): string {
    return this.store.path('audit.log')
  }

  workspaceDir(): string {
    return this.settings.workspaceDir
  }

  openPairing(): NodeState {
    this.pairing.open()
    this.audit.record({ action: 'pairing-open' })
    return this.state()
  }

  cancelPairing(): NodeState {
    this.pairing.close()
    return this.state()
  }

  async forget(fingerprint: string): Promise<NodeState> {
    const device = this.devices.get(fingerprint)
    if (device && await this.devices.forget(fingerprint)) {
      this.node?.disconnect(fingerprint)
      this.activity.delete(fingerprint)
      this.audit.record({ action: 'forget', device: `${device.name} (${shortFingerprint(fingerprint)})`, detail: 'by the node owner' })
    }
    return this.state()
  }

  private async useAdminInput(): Promise<void> {
    if (process.platform !== 'win32' || this.inSession)
      return
    try {
      this.adminInput = new AdminInput({ dataDir: this.store.dir, program: helperProgram(helpersDir(), 'wlink-input'), ownerSid: await currentUserSid() })
      this.adminInstalled = await this.adminInput.installed()
      if (this.settings.adminWindows && !this.adminInstalled)
        this.settings.adminWindows = false
    }
    catch {}
  }

  /** Lets live views use administrator windows, or stops that. Windows asks once each way. */
  private async setAdminWindows(on: boolean): Promise<void> {
    const input = this.adminInput
    if (!input || this.adminBusy)
      return
    this.adminError = undefined
    // Off counts at once, whatever becomes of the Windows prompt.
    if (!on) {
      this.settings = { ...this.settings, adminWindows: false }
      input.endAll()
      await this.store.write('node-settings.json', this.settings)
    }
    this.adminBusy = on ? 'Setting it up (approve the Windows prompt)…' : 'Removing it (approve the Windows prompt)…'
    try {
      // A test run (WLINK_DATA_DIR) must not change the real PC, except where the test is about this (live-e2e.mjs --admin).
      if (process.env.WLINK_DATA_DIR && !process.env.WLINK_TEST_ADMIN_INPUT)
        throw new Error('Not during test runs (WLINK_DATA_DIR).')
      if (!on)
        await input.remove()
      else if (!await input.installed() || !await input.current())
        await input.install()
      if (on) {
        this.settings = { ...this.settings, adminWindows: true }
        await this.store.write('node-settings.json', this.settings)
      }
    }
    catch (error) {
      this.adminError = errorMessage(error)
    }
    finally {
      this.adminInstalled = await input.installed()
      this.adminBusy = undefined
    }
    this.audit.record({ action: 'settings', detail: `administrator windows in the live view: ${this.adminError ? `failed: ${this.adminError}` : on ? 'on' : 'off'}` })
  }

  async updateSettings(change: Partial<NodeSettings>): Promise<NodeState> {
    if (typeof change.adminWindows === 'boolean') {
      await this.setAdminWindows(change.adminWindows)
      return this.state()
    }
    const port = Number(change.port ?? this.settings.port)
    const allowIp = String(change.allowIp ?? this.settings.allowIp).trim()
    const flag = (key: 'shareAi' | 'boost' | 'claudeAccess' | 'askBeforeJobs' | 'allowPush' | 'useWLinkDev' | 'desktopAccess' | 'allowUpdates' | 'remoteSessionSwitch' | 'noLimits' | 'shareGpu' | 'startWithWindows' | 'keepInTray') => (typeof change[key] === 'boolean' ? change[key] : this.settings[key])
    const workspaceDir = typeof change.workspaceDir === 'string' && change.workspaceDir.trim() ? change.workspaceDir.trim() : this.settings.workspaceDir
    const next: NodeSettings = {
      port: Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : this.settings.port,
      shareAi: flag('shareAi'),
      boost: flag('boost'),
      claudeAccess: flag('claudeAccess'),
      askBeforeJobs: flag('askBeforeJobs'),
      allowPush: flag('allowPush'),
      workspaceDir,
      allowIp: allowIp === '' || isIPv4(allowIp) ? allowIp : this.settings.allowIp,
      vpnNetworks: typeof change.vpnNetworks === 'string' ? vpnNetworks(change.vpnNetworks).join(', ') : this.settings.vpnNetworks,
      useWLinkDev: flag('useWLinkDev'),
      desktopAccess: flag('desktopAccess'),
      // Changed by setAdminWindows, once Windows agreed.
      adminWindows: this.settings.adminWindows,
      allowUpdates: flag('allowUpdates'),
      remoteSessionSwitch: flag('remoteSessionSwitch'),
      noLimits: flag('noLimits'),
      shareGpu: flag('shareGpu'),
      startWithWindows: flag('startWithWindows'),
      keepInTray: flag('keepInTray'),
      maxFileMB: cleanFileLimit(change.maxFileMB) ?? this.settings.maxFileMB,
    }
    const previousVpn = this.settings.vpnNetworks
    const moveWorkspace = next.workspaceDir !== this.settings.workspaceDir
    const restart = next.port !== this.settings.port || next.allowIp !== this.settings.allowIp || moveWorkspace
    if (moveWorkspace)
      await this.jobs.stopAll()
    // Turning Boost off stops what runs under it.
    if (this.settings.boost && !next.boost)
      await this.jobs.stopAll()
    const previous = this.settings
    this.settings = next
    // A switch that goes off also ends what it had allowed and is still open.
    if (previous.boost && !next.boost)
      this.node?.closeTunnels()
    else if (previous.claudeAccess && !next.claudeAccess)
      this.node?.closeTunnels('claude')
    if (previous.desktopAccess && !next.desktopAccess)
      this.live.endAll('Desktop access was turned off on the node.')
    if (moveWorkspace)
      this.useWorkspace()
    // Settings reach the disk before the server restarts.
    await this.store.write('node-settings.json', next)
    this.audit.record({ action: 'settings', detail: JSON.stringify(next) })
    if (restart)
      await this.start()
    // New VPN networks reach the firewall rule of the node in the WLinkDev session (the owner's node has Windows' own).
    if (this.inSession && (next.vpnNetworks ?? '') !== (previousVpn ?? ''))
      await this.allowThroughFirewall()
    this.gpuServer.sync(this.settings.boost && this.settings.shareGpu)
    return this.state()
  }

  appPrefs(): { startWithWindows: boolean, keepInTray: boolean } {
    return { startWithWindows: this.settings.startWithWindows, keepInTray: this.settings.keepInTray }
  }

  firstAddress(): string {
    return `${lanAddresses()[0] ?? '127.0.0.1'}${this.settings.port === defaultNodePort ? '' : `:${this.settings.port}`}`
  }
}
