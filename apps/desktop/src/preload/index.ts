import type { DirEntry, InputRequest, LiveMessage, LiveRequest, Screenshot, WindowInfo } from '@wlink/core'

import type { ClientState, LivePacket, NodeSettings, NodeState } from '../shared/contracts'

import { contextBridge, ipcRenderer, webUtils } from 'electron'

import { channels } from '../shared/contracts'

const call = <T>(channel: string, ...args: unknown[]) => ipcRenderer.invoke(channel, ...args) as Promise<T>

/** The only API the page gets: fixed calls with plain data. The page has no Node.js and no raw IPC. */
const api = {
  quit: () => call<void>(channels.quit),
  /** The compact view: whether it is on, and switching it (the window resizes). */
  compact: () => call<boolean>(channels.windowCompact),
  setCompact: (on: boolean) => call<boolean>(channels.windowSetCompact, on),
  /** This window in full screen, for the live view. */
  setFullScreen: (on: boolean) => call<void>(channels.windowFullScreen, on),
  onFullScreen: (changed: (on: boolean) => void) => {
    ipcRenderer.on(channels.windowFullScreenChanged, (_event, on: unknown) => changed(on === true))
  },
  node: {
    state: () => call<NodeState>(channels.nodeState),
    openPairing: () => call<NodeState>(channels.nodePairOpen),
    cancelPairing: () => call<NodeState>(channels.nodePairCancel),
    forget: (fingerprint: string) => call<NodeState>(channels.nodeForget, fingerprint),
    updateSettings: (change: Partial<NodeSettings>) => call<NodeState>(channels.nodeSettings, change),
    copyAddress: () => call<void>(channels.nodeCopyAddress),
    stopAll: () => call<NodeState>(channels.nodeStopAll),
    /** Disconnects one live view of this PC, or all of them. */
    endLive: (id?: number) => call<NodeState>(channels.nodeEndLive, id),
    cancelJob: (id: string) => call<NodeState>(channels.nodeCancelJob, id),
    openWorkspace: () => call<void>(channels.nodeOpenWorkspace),
    pickWorkspace: () => call<NodeState>(channels.nodePickWorkspace),
    refreshTools: () => call<NodeState>(channels.nodeRefreshTools),
    audit: () => call<Array<Record<string, string>>>(channels.nodeAudit),
    openAudit: () => call<void>(channels.nodeOpenAudit),
    wlinkdev: (kind: 'setup' | 'remove' | 'preview') => call<NodeState>(channels.nodeWLinkDev, kind),
    /** Hands this PC to the WLinkDev account: signs this account out. */
    switchSession: () => call<NodeState>(channels.nodeSession),
    /** The W-Link account toggle: create (on) or remove (off) WLinkDev. Installs the helper once. */
    setAccount: (on: boolean) => call<NodeState>(channels.nodeAccount, on),
    /** Uninstalls the W-Link system helper (one Windows prompt); only with the account off. */
    removeHelper: () => call<NodeState>(channels.nodeRemoveHelper),
    letNetworkIn: () => call<NodeState>(channels.nodeFirewall),
    /** From the WLinkDev session: gives the PC back to its owner and signs WLinkDev out. */
    returnToOwner: (signOut = true) => call<NodeState>(channels.nodeReturn, signOut),
    /** Undoes a return that waits for the next restart. */
    rearm: () => call<NodeState>(channels.nodeRearm),
  },
  client: {
    state: () => call<ClientState>(channels.clientState),
    pair: (address: string, code: string) => call<ClientState>(channels.clientPair, address, code),
    forget: (fingerprint: string) => call<ClientState>(channels.clientForget, fingerprint),
    select: (fingerprint: string) => call<ClientState>(channels.clientSelect, fingerprint),
    setBridge: (change: { enabled?: boolean, port?: number, autoRoute?: boolean, fallbackLocal?: boolean }) => call<ClientState>(channels.clientBridge, change),
    copyBridgeUrl: () => call<void>(channels.clientCopyBridge),
    createProject: (name: string) => call<ClientState>(channels.clientCreateProject, name),
    pickFolder: (project: string) => call<ClientState>(channels.clientPickFolder, project),
    linkFolder: (project: string, dir: string) => call<ClientState>(channels.clientLinkFolder, project, dir),
    send: (project: string) => call<ClientState>(channels.clientSend, project),
    get: (project: string, path: string) => call<ClientState>(channels.clientGet, project, path),
    /** The Files page: files that a person sends, gets and deletes by hand, in a folder of a project on a node. */
    files: {
      list: (node: string, project: string, folder: string) => call<DirEntry[]>(channels.clientFilesList, node, project, folder),
      pick: (node: string, project: string, folder: string, folders: boolean) => call<ClientState>(channels.clientFilesPick, node, project, folder, folders),
      /** Files and folders that were dropped on the page. */
      drop: (node: string, project: string, folder: string, dropped: File[]) => call<ClientState>(channels.clientFilesSend, node, project, folder, dropped.map(file => webUtils.getPathForFile(file))),
      send: (node: string, project: string, folder: string, paths: string[]) => call<ClientState>(channels.clientFilesSend, node, project, folder, paths),
      answer: (how: 'replace' | 'both' | 'cancel') => call<ClientState>(channels.clientFilesAnswer, how),
      get: (node: string, project: string, folder: string, names: string[], into?: string) => call<ClientState>(channels.clientFilesGet, node, project, folder, names, into),
      remove: (node: string, project: string, folder: string, names: string[]) => call<ClientState>(channels.clientFilesRemove, node, project, folder, names),
      makeFolder: (node: string, project: string, path: string) => call<ClientState>(channels.clientFilesFolder, node, project, path),
      cancel: () => call<ClientState>(channels.clientFilesCancel),
      show: () => call<void>(channels.clientFilesShow),
    },
    runJob: (project: string, profile: string, values: Record<string, string>, onDesktop = false) => call<ClientState>(channels.clientRunJob, project, profile, values, onDesktop),
    jobLog: (id: string, offset: number) => call<{ text: string, offset: number, state: string, done: boolean, exitCode?: number | null }>(channels.clientJobLog, id, offset),
    cancelJob: (id: string) => call<ClientState>(channels.clientCancelJob, id),
    forward: (remotePort: number, localPort: number) => call<ClientState>(channels.clientForward, remotePort, localPort),
    unforward: (localPort: number) => call<ClientState>(channels.clientUnforward, localPort),
    setClaude: (on: boolean) => call<ClientState>(channels.clientClaude, on),
    setAiApp: (id: string, on: boolean) => call<ClientState>(channels.clientAiApp, id, on),
    setAllConnections: (on: boolean) => call<ClientState>(channels.clientAllConnections, on),
    testSpeed: () => call<ClientState>(channels.clientSpeedTest),
    copyAiSetup: () => call<void>(channels.clientCopyAiSetup),
    discover: () => call<Array<{ name: string, id: string, address: string, paired: boolean }>>(channels.clientDiscover),
    updateNode: () => call<ClientState>(channels.clientNodeUpdate),
    rollbackNode: () => call<ClientState>(channels.clientNodeRollback),
    /** Asks the selected node to hand its PC to the WLinkDev account. */
    switchNodeSession: () => call<ClientState>(channels.clientNodeSession),
    /** Asks the selected node to create (on) or remove (off) its W-Link account. */
    switchNodeAccount: (on: boolean) => call<ClientState>(channels.clientNodeAccount, on),
    /** Asks the selected node, in its WLinkDev session, to give the PC back to its owner. */
    returnNodeToOwner: (signOut = false) => call<ClientState>(channels.clientNodeReturn, signOut),
    /** Undoes the selected node's return that waits for its next restart. */
    rearmNode: () => call<ClientState>(channels.clientNodeRearm),
    /** Opens pairing on the selected node and shows its code, for W-Link on a phone. */
    pairPhone: () => call<ClientState>(channels.clientPairPhone),
    makeNode: (testing: boolean) => call<ClientState>(channels.clientMakeNode, testing),
    /** Manual remote desktop on the selected node. */
    desktop: {
      windows: (node?: string) => call<WindowInfo[]>(channels.clientDesktopWindows, node),
      /** Opens Windows Remote Desktop (mstsc) to the node, signed in as WLinkDev; returns at once. */
      openWindowsRemoteDesktop: () => call<ClientState>(channels.clientDesktopRdp),
      shot: (hwnd?: string, maxWidth?: number, node?: string) => call<Screenshot>(channels.clientDesktopShot, hwnd, maxWidth, node),
      input: (input: InputRequest, node?: string) => call<{ mode: string, action: string }>(channels.clientDesktopInput, input, node),
    },
    /** The live view of a node in this window: one at a time. */
    live: {
      open: (node: string, request: LiveRequest, id: number) => call<void>(channels.clientLiveOpen, node, request, id),
      send: (message: LiveMessage) => ipcRenderer.send(channels.clientLiveSend, message),
      close: () => call<void>(channels.clientLiveClose),
      onPacket: (take: (packet: LivePacket) => void) => {
        ipcRenderer.on(channels.clientLiveData, (_event, packet: LivePacket) => take(packet))
      },
      popOut: (node: string) => call<ClientState>(channels.clientLivePopOut, node),
      popIn: () => call<ClientState>(channels.clientLivePopIn),
      /** Saves a PNG where the person chooses. Resolves with the file, or undefined when they canceled. */
      savePicture: (name: string, png: Uint8Array) => call<string | undefined>(channels.clientLiveSave, name, png),
    },
    wake: (fingerprint?: string) => call<ClientState>(channels.clientWake, fingerprint),
    dev: (action: { kind: 'prefs', notify?: boolean, autoForward?: boolean } | { kind: 'live', project: string, on: boolean } | { kind: 'live-confirm', project: string } | { kind: 'reverse-add', nodePort: number, localPort: number } | { kind: 'reverse-remove', nodePort: number }) => call<ClientState>(channels.clientDev, action),
    /** A notification about a job was clicked: show its output. */
    onShowJob: (show: (id: string) => void) => {
      ipcRenderer.on(channels.clientShowJob, (_event, id: unknown) => {
        if (typeof id === 'string')
          show(id)
      })
    },
    remoteGpu: (action: 'on' | 'off' | 'check' | 'install' | 'uninstall') => call<ClientState>(channels.clientRemoteGpu, action),
    setOffload: (change: { on?: boolean, tools?: string }) => call<ClientState>(channels.clientOffload, change),
    setAppPrefs: (change: { startWithWindows?: boolean, keepInTray?: boolean, maxFileMB?: number }) => call<ClientState>(channels.clientAppPrefs, change),
  },
}

export type WLinkApi = typeof api

contextBridge.exposeInMainWorld('wlink', api)
