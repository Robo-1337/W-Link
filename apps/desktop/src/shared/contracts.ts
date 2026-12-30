import type { JobInfo, JobProfile, LiveEvent, SpeedResult, Telemetry, Tool, TransferView } from '@wlink/core'

/** Which app this build is: the node shares its PC, the client uses it. Fixed at build time. */
export type Role = 'node' | 'client'

export interface DeviceView {
  name: string
  fingerprint: string
  /** Short form for the screen, such as `3F2A 91C0 7B44 E1D9`. */
  id: string
  pairedAt: number
  lastSeen?: number
  lastAction?: string
}

export interface NodeSettings {
  port: number
  /** AI sharing: paired clients may use this PC's Ollama. */
  shareAi: boolean
  /** CPU/GPU Boost: paired clients may sync projects and run jobs here. */
  boost: boolean
  /** AI Access: Claude Code and other AI apps on a paired client may use the Boost tools. */
  claudeAccess: boolean
  /** Ask before each job runs. */
  askBeforeJobs: boolean
  /** Allow `git push` from clients. */
  allowPush: boolean
  /** The folder that holds the projects, such as F:\W-Link\Projects. */
  workspaceDir: string
  /** Accept only this client address. Empty: any private network address. */
  allowIp: string
  /**
   * VPN networks to accept as well, as CIDR ranges ("10.6.0.0/24"): devices connecting through a WireGuard server
   * from outside the home. Empty: only the private networks.
   */
  vpnNetworks?: string
  /** Once WLinkDev is set up: run jobs as WLinkDev through the agent. */
  useWLinkDev: boolean
  /** Desktop access: paired devices (and AI apps) may list windows, take screenshots, and send input on this PC. */
  desktopAccess: boolean
  /** Live views may also use windows that run as administrator, through a program that Windows' prompt allowed once. */
  adminWindows: boolean
  /** Paired devices may send a new W-Link Node exe, which replaces this one and restarts. */
  allowUpdates: boolean
  /** Paired devices may hand this PC to the WLinkDev account (sign the owner out, sign in to WLinkDev). */
  remoteSessionSwitch: boolean
  /** No limits: any number of jobs at once, no time limit on jobs, and no per-minute limits on paired devices' requests. */
  noLimits: boolean
  /** W-Link Remote GPU: while Boost is on, paired clients' Vulkan apps may use this PC's GPU (native/remote-gpu). */
  shareGpu: boolean
  /** Start (hidden, in the tray) when this Windows user signs in. */
  startWithWindows: boolean
  /** Closing the window keeps the app running in the notification area. */
  keepInTray: boolean
  /** The largest file that may come in or go out, in MB. 0: no limit. Missing: the owner was not asked yet (no limit). */
  maxFileMB?: number
}

/** The app's own start and close behaviour (client; the node keeps them in its settings). */
export interface AppPrefs {
  startWithWindows: boolean
  keepInTray: boolean
  /** The largest file this PC sends or takes, in MB. 0: no limit. Missing: the user was not asked yet (no limit). */
  maxFileMB?: number
}

/** The Files page: files that a person sends, gets and deletes by hand. */
export interface ManualFilesView {
  busy?: 'look' | 'send' | 'get' | 'delete' | 'folder'
  progress?: { label: string, bytes: number, totalBytes: number, files: number, totalFiles: number, rate: number }
  result?: { text: string, failed: Array<{ path: string, error: string }>, /** Something was saved here, to show in Explorer. */ canShow: boolean }
  error?: string
  /** Goes up when a folder on a node may look different now. */
  changes: number
  /** These names are already there: replace them, or keep both? */
  ask?: { taken: string[], count: number }
}

export interface UpdateView {
  version: string
  build: string
  /** Runs from the W-Link Node exe, so it can replace itself. */
  canUpdate: boolean
  /** The exe from before the last update is kept. */
  hasPrevious: boolean
  /** The outcome of the last update or rollback, reported by the update script. */
  last?: { ok: boolean, mode: 'update' | 'rollback', message: string, at: number }
  /** An update arrived and the node is about to restart. */
  restarting?: string
}

export interface WLinkDevView {
  setUp: boolean
  /** Jobs run as WLinkDev right now (set up, switched on, and the agent answers). */
  active: boolean
  agent?: { running: boolean, user?: string, elevated?: boolean, error?: string }
  busy?: string
  /** The last setup, removal, or preview: its steps and outcome. */
  last?: { kind: 'setup' | 'remove' | 'preview', ok: boolean, error?: string, steps: string[], at: string }
  /**
   * The WLinkDev session. `in`: this node runs in the WLinkDev account. `elsewhere`: the node in the WLinkDev
   * account serves this PC, so this one stays idle. `canSwitch`: this node can hand the PC to WLinkDev.
   */
  session?: 'in' | 'elsewhere' | 'returning'
  canSwitch: boolean
  /** The switch under way, or why the last one failed. */
  switching?: string
  switchError?: string
  /** The W-Link account toggle: WLinkDev exists (`account`), and the SYSTEM helper is installed. */
  account: boolean
  helperInstalled: boolean
  accountBusy?: string
  accountError?: string
  /** What a removal could not finish, such as the account's folder that Windows keeps until a restart. */
  accountNote?: string
}

/** The node's GPU server (W-Link Remote GPU). */
export interface RemoteGpuNodeView {
  on: boolean
  running: boolean
  gpus: string[]
  /** Apps using it now. */
  clients: number
  error?: string
}

/** This PC's side of W-Link Remote GPU: the forward, the node's server, and the installed driver. */
export interface RemoteGpuView {
  on: boolean
  /** The local end of the forward, written to remote-gpu.json for the driver. */
  port?: number
  server?: { ok: boolean, version?: number, error?: string }
  /** Registered with the Vulkan loader (HKLM\SOFTWARE\Khronos\Vulkan\Drivers). */
  installed: boolean
  manifest: string
  busy?: string
  error?: string
}

/** The client's development helpers (main/dev-tools.ts). */
export interface DevToolsView {
  notify: boolean
  autoForward: boolean
  /** Ports forwarded on their own, for running jobs. */
  autoForwards: Array<{ jobId: string, remotePort: number, localPort: number }>
  reverses: Array<{ nodePort: number, localPort: number, state: 'open' | 'retrying' | 'closed', connections: number, error?: string }>
  /** Live sync by project, for the selected node. */
  live: Record<string, { state: string, dir: string, files: number, sent: number, received: number, deleted: number, conflicts: number, lastSync?: number, last?: string, tooLarge?: string[], error?: string, confirm?: { files: number, of: number, where: 'node' | 'here' } }>
  error?: string
}

export interface NodeState {
  name: string
  id: string
  listening: boolean
  error?: string
  settings: NodeSettings
  remoteGpu: RemoteGpuNodeView
  /** This PC's network addresses, for the client to connect to. */
  addresses: string[]
  /** Pairing open: a code to type, or (`invite`) a pre-paired node waiting for the client that made it. */
  pairing?: { code: string, expiresAt: number, attemptsLeft: number, invite?: boolean, inviteFor?: string }
  devices: DeviceView[]
  telemetry?: Telemetry
  workspace: { dir: string, freeGB?: number, projects: number, error?: string }
  jobs: JobInfo[]
  toolchain?: Tool[]
  /** Whether jobs run inside a Windows Job Object (the launcher compiled). */
  jobObjects?: boolean
  wlinkdev: WLinkDevView
  /** Only while Windows' firewall keeps other PCs away: on which networks. */
  firewall?: { networks: Array<{ name: string, public: boolean }>, busy?: boolean, error?: string }
  desktop: { enabled: boolean, /** Missing where it does not apply. */ admin?: { installed: boolean, busy?: string, error?: string }, /** Live views open now. */ live: Array<{ id: number, device: string, since: number }>, lastUse?: { device: string, what: string, at: number }, rdp?: { device: string, at: number } }
  update: UpdateView
  /** Files coming in or going out right now, and node updates being received: shown with progress bars. */
  transfers: TransferView[]
  /** Work without a known end (jobs, WLinkDev setup, a restart): shown with a moving bar and the time so far. */
  tasks: Array<{ id: string, label: string, detail?: string, startedAt: number }>
}

/** A model on the selected node, with how it fits the node's GPU memory. */
export interface ModelView {
  name: string
  sizeMB: number
  parameters?: string
  quantization?: string
  /** fits: room for the context too. tight: the weights fit, a long context may not. spills: part runs from system RAM. */
  fit: 'fits' | 'tight' | 'spills' | 'unknown'
}

export interface ClientState {
  name: string
  id: string
  nodes: Array<DeviceView & { url: string, selected: boolean, reachable: boolean, loaded: string[], canWake: boolean, platform?: 'windows' | 'android', /** The node serves live video (older ones only single pictures). */ live: boolean }>
  models: ModelView[]
  selected?: { name: string, url: string, id: string, reachable: boolean, error?: string, telemetry?: Telemetry }
  bridge: { enabled: boolean, port: number, autoRoute: boolean, fallbackLocal: boolean, localUrl: string, listening: boolean, error?: string, ok: number, failed: number, last?: string, lastTarget?: string }
  /** The error of the last action the user took, such as pairing. */
  error?: string
  boost: {
    projects: string[]
    /** Local folder linked to each node project, per node fingerprint. */
    links: Record<string, string>
    jobs: JobInfo[]
    busy?: string
    lastResult?: string
    error?: string
    /** The job the user started last, to show its output. */
    lastJobId?: string
    /** Send files / Get files under way: for the progress bar. */
    progress?: { label: string, bytes: number, totalBytes: number, files: number, totalFiles: number, rate: number }
    /** Every port forward; `selected`: it goes to the selected node. */
    forwards: Array<{ remotePort: number, localPort: number, via: 'app' | 'claude', connections: number, node: string, selected: boolean }>
  }
  files: ManualFilesView
  claude: {
    on: boolean
    /** The AI apps on the list: whether each is on this PC, chosen, and connected. */
    apps: Array<{ id: string, name: string, found: boolean, chosen: boolean, registered: boolean, error?: string }>
    /** The settings to paste into another MCP app. */
    setup?: string
    /** The command to register Claude Code by hand, when its CLI is not found. */
    manualCommand?: string
    calls: number
    lastCall?: string
    lastError?: string
  }
  /** Whether large files go over every connection to the node at once, when that is faster. */
  allConnections: boolean
  /** The last speed test of the selected node's connection. */
  speed?: { running: boolean, at?: number, result?: SpeedResult, error?: string }
  profiles: JobProfile[]
  app: AppPrefs
  /** Offloaded tools: chosen tools run on the node when started on this PC. */
  remoteGpu: RemoteGpuView
  dev: DevToolsView
  offload: { on: boolean, tools: string[], folder: string, installed: boolean, error?: string, lastRun?: { tool: string, node: string, exitCode: number, seconds: number, back: number, at: number, fallback?: string } }
  /** Pre-paired Node exes this PC made that have not paired yet, and what happened last. */
  invites: { waiting: Array<{ id: string, expiresAt: number, testing: boolean }>, note?: string }
  /** Sending a new W-Link Node exe to the selected node. */
  nodeUpdate: { busy?: string, sent?: number, total?: number, result?: string, error?: string }
  /** Windows Remote Desktop to the selected node (mstsc), while it is open; or how the last one ended. */
  /** The live view is open in its own window. */
  liveWindow: boolean
  rdp: { state?: 'opening' | 'open' | 'closing', node?: string, result?: string, error?: string }
}

/** What reaches a page showing a live view. */
export type LivePacketBody
  = | { k: 'event', event: LiveEvent }
    | { k: 'video', key: boolean, seq: number, ageMs: number, data: Uint8Array }
    | { k: 'audio', data: Uint8Array }
    | { k: 'close', reason?: string }
/** `id` is the page's own number for the connection: a late packet of an old one is told apart. */
export type LivePacket = LivePacketBody & { id: number }

/** IPC channel names. The page reaches them only through the preload's fixed API. */
export const channels = {
  quit: 'wlink:app:quit',
  windowCompact: 'wlink:app:compact',
  windowSetCompact: 'wlink:app:set-compact',
  nodeState: 'wlink:node:state',
  nodePairOpen: 'wlink:node:pair-open',
  nodePairCancel: 'wlink:node:pair-cancel',
  nodeForget: 'wlink:node:forget',
  nodeSettings: 'wlink:node:settings',
  nodeCopyAddress: 'wlink:node:copy-address',
  clientState: 'wlink:client:state',
  clientPair: 'wlink:client:pair',
  clientForget: 'wlink:client:forget',
  clientSelect: 'wlink:client:select',
  clientFilesList: 'wlink:client:files-list',
  clientFilesPick: 'wlink:client:files-pick',
  clientFilesSend: 'wlink:client:files-send',
  clientFilesAnswer: 'wlink:client:files-answer',
  clientFilesGet: 'wlink:client:files-get',
  clientFilesRemove: 'wlink:client:files-remove',
  clientFilesFolder: 'wlink:client:files-folder',
  clientFilesCancel: 'wlink:client:files-cancel',
  clientFilesShow: 'wlink:client:files-show',
  clientBridge: 'wlink:client:bridge',
  clientCopyBridge: 'wlink:client:copy-bridge',
  nodeStopAll: 'wlink:node:stop-all',
  nodeEndLive: 'wlink:node:end-live',
  nodeCancelJob: 'wlink:node:cancel-job',
  nodeOpenWorkspace: 'wlink:node:open-workspace',
  nodePickWorkspace: 'wlink:node:pick-workspace',
  nodeRefreshTools: 'wlink:node:refresh-tools',
  clientProjects: 'wlink:client:projects',
  clientCreateProject: 'wlink:client:create-project',
  clientPickFolder: 'wlink:client:pick-folder',
  clientLinkFolder: 'wlink:client:link-folder',
  clientSend: 'wlink:client:send',
  clientGet: 'wlink:client:get',
  clientRunJob: 'wlink:client:run-job',
  clientJobLog: 'wlink:client:job-log',
  clientCancelJob: 'wlink:client:cancel-job',
  clientForward: 'wlink:client:forward',
  clientUnforward: 'wlink:client:unforward',
  clientClaude: 'wlink:client:claude',
  clientAiApp: 'wlink:client:ai-app',
  clientSpeedTest: 'wlink:client:speed-test',
  clientAllConnections: 'wlink:client:all-connections',
  clientCopyAiSetup: 'wlink:client:copy-ai-setup',
  clientDiscover: 'wlink:client:discover',
  nodeAudit: 'wlink:node:audit',
  nodeWLinkDev: 'wlink:node:wlinkdev',
  nodeOpenAudit: 'wlink:node:open-audit',
  clientNodeUpdate: 'wlink:client:node-update',
  clientNodeRollback: 'wlink:client:node-rollback',
  clientMakeNode: 'wlink:client:make-node',
  clientWake: 'wlink:client:wake',
  clientDesktopWindows: 'wlink:client:desktop-windows',
  clientDesktopRdp: 'wlink:client:desktop-rdp',
  clientDesktopShot: 'wlink:client:desktop-shot',
  clientDesktopInput: 'wlink:client:desktop-input',
  clientLiveOpen: 'wlink:client:live-open',
  clientLiveSend: 'wlink:client:live-send',
  clientLiveClose: 'wlink:client:live-close',
  /** Main to window: pictures, sound, and events of its live view. */
  clientLiveData: 'wlink:client:live-data',
  clientLivePopOut: 'wlink:client:live-pop-out',
  clientLivePopIn: 'wlink:client:live-pop-in',
  clientLiveSave: 'wlink:client:live-save',
  windowFullScreen: 'wlink:app:full-screen',
  /** Main to window: it is in full screen now, or not any more. */
  windowFullScreenChanged: 'wlink:app:full-screen-changed',
  clientAppPrefs: 'wlink:client:app-prefs',
  clientOffload: 'wlink:client:offload',
  clientRemoteGpu: 'wlink:client:remote-gpu',
  clientDev: 'wlink:client:dev',
  /** Main to window: show this job's output (a notification was clicked). */
  clientShowJob: 'wlink:client:show-job',
  nodeSession: 'wlink:node:session',
  clientNodeSession: 'wlink:client:node-session',
  nodeAccount: 'wlink:node:account',
  nodeRemoveHelper: 'wlink:node:remove-helper',
  nodeFirewall: 'wlink:node:firewall',
  nodeReturn: 'wlink:node:return',
  nodeRearm: 'wlink:node:rearm',
  clientNodeRearm: 'wlink:client:node-rearm',
  clientPairPhone: 'wlink:client:pair-phone',
  clientNodeReturn: 'wlink:client:node-return',
  clientNodeAccount: 'wlink:client:node-account',
} as const
