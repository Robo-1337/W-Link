import type { ApprovalRequest, InputRequest, LiveMessage } from '@wlink/core'
import type { IpcMainInvokeEvent } from 'electron'

import type { LivePacket, LivePacketBody, NodeSettings, Role } from '../shared/contracts'

import process from 'node:process'

import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { basename, dirname, join } from 'node:path'

import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, Notification, session, shell, Tray } from 'electron'

import { defaultConfigDir, errorMessage, parseLiveRequest, readInvite, sharedNodeDir, wlinkdevUser } from '@wlink/core'

import { channels } from '../shared/contracts'
import { ClientService } from './client-service'
import { NodeService } from './node-service'

declare const __WLINK_ROLE__: Role
const role: Role = __WLINK_ROLE__
const title = role === 'node' ? 'W-Link Node' : 'W-Link Client'
const size = { width: 1040, height: 700 }
/**
 * Windows' ID for this app (electron-builder's appId): notifications, taskbar groups, and the Start menu go by it.
 * Runs from source get their own, so they can never give the real app their name and icon.
 */
const appId = `${role === 'node' ? 'local.wlink.node' : 'local.wlink.client'}${app.isPackaged ? '' : '.dev'}`
/** The compact view: the essentials in a small window. */
const compactSize = { width: 400, height: 640 }
const fullMin = { width: 720, height: 520 }
const compactMin = { width: 360, height: 480 }
const refreshMs = 3000

// Each role has its own name and data lock, so the node and the client can run on the same PC, each once.
app.setName(title)
// The node's folder shared with the WLinkDev account (the WLinkDev session, @wlink/core wlinkdev.ts): given by the
// session's scheduled task (--shared-dir), or, in the owner's account, by the marker the switch left. Set before the
// node service is made, so its settings, identity, and pairings come from there.
if (role === 'node' && !process.env.WLINK_DATA_DIR) {
  const at = process.argv.indexOf('--shared-dir')
  const marker = join(process.env.APPDATA ?? '', 'W-Link', 'shared-node-dir.txt')
  // In the WLinkDev account the node always serves from the shared folder, however it was started (the session's
  // task passes --shared-dir; a node update restarts the exe without arguments).
  const asWLinkDev = userInfo().username.toLowerCase() === wlinkdevUser.toLowerCase() && existsSync(join(sharedNodeDir(), 'node-identity.json'))
  const shared = at >= 0 ? process.argv[at + 1] : existsSync(marker) ? readFileSync(marker, 'utf8').trim() : asWLinkDev ? sharedNodeDir() : process.env.WLINK_SHARED_DIR
  if (shared)
    process.env.WLINK_SHARED_DIR = shared
}
// With WLINK_DATA_DIR (tests, trials), Electron's own files go there too, and the single-instance lock is per folder,
// so a test can run several nodes side by side without touching the real profile.
if (process.env.WLINK_DATA_DIR)
  app.setPath('userData', join(process.env.WLINK_DATA_DIR, `electron-${role}`))
if (!app.requestSingleInstanceLock())
  app.exit(0)
// Keep drawing when covered by other windows: screenshots, text recognition, and UI Automation of W-Link's own
// windows (desktop access, tests) would otherwise see the last frame painted before it was covered.
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')

/**
 * Something no one handled: written down, and the app goes on. Without this, Electron stops everything behind an error
 * box, and a connection that broke at the wrong moment would do that on a PC with nobody at it.
 */
function unexpected(kind: string, error: unknown) {
  try {
    const file = join(defaultConfigDir(), `${role}-errors.log`)
    if (existsSync(file) && statSync(file).size > 2 ** 20)
      renameSync(file, `${file}.1`)
    appendFileSync(file, `${new Date().toISOString()} ${kind}: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
  }
  catch {}
}
process.on('uncaughtException', error => unexpected('error', error))
process.on('unhandledRejection', error => unexpected('rejection', error))

let window: BrowserWindow | undefined
let quitting = false
/** Compact view on, and the full window's size to go back to. Kept in the role's own data folder. */
let compact = false
/**
 * The full window's content size. Taken only when the user resizes the window, never read back after a switch:
 * at display scales such as 125 % the size Windows reports is rounded, and reading it back would make the window
 * creep by a pixel or two with every switch.
 */
let fullSize = { ...size }
let refreshTimer: ReturnType<typeof setInterval> | undefined
/** While set, jobs run without asking (the owner chose "Allow all jobs for 30 minutes"). */
let allowJobsUntil = 0
let approvals: Promise<unknown> = Promise.resolve()

/** Text from another device as it is shown in a question: nothing in it can hide, or look like another line of it. */
function plain(text: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const shown = text.replace(/\r\n?|\n/g, ' ⏎ ').replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).replace(/ {4,}/g, spaces => ` [${spaces.length} spaces] `)
  return shown.length > max ? `${shown.slice(0, max)}… (${shown.length - max} more characters, not shown)` : shown
}

/** The question about a job: all of what it does and as whom, in W-Link's own words. */
function describeJob(request: ApprovalRequest): string {
  const env = Object.entries(request.env ?? {})
  return [
    plain(request.command, 1500),
    '',
    request.cwd && `Folder: ${plain(request.cwd, 200)}`,
    env.length && `Variables: ${plain(env.map(([name, value]) => `${name}=${value}`).join('  '), 800)}`,
    request.timeoutSec && `Time limit: ${request.timeoutSec} s`,
    request.asAgent
      ? 'It runs as WLinkDev, an ADMINISTRATOR of this PC, in the background.'
      : `It runs as you${request.onDesktop ? ', on your desktop, where you see its windows' : ', in the background'}.`,
  ].filter(line => typeof line === 'string').join('\n')
}

/**
 * Asks the node owner before a job runs. One question at a time; no answer within 2 minutes means no.
 * The default button is Deny, so a stray Enter never approves anything.
 */
function approveJob(request: ApprovalRequest): Promise<boolean> {
  const ask = approvals.then(async () => {
    if (Date.now() < allowJobsUntil)
      return true
    if (!window)
      return false
    if (window.isMinimized())
      window.restore()
    window.flashFrame(true)
    const signal = AbortSignal.timeout(120_000)
    const { response } = await dialog.showMessageBox(window, {
      type: 'question',
      title: 'W-Link: run a job?',
      message: `${plain(request.device, 64)}${request.via === 'claude' ? ' (an AI app)' : ''} wants to run a job in ${request.project}.`,
      detail: describeJob(request),
      buttons: ['Deny', 'Allow', 'Allow all jobs for 30 minutes'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      signal,
    }).catch(() => ({ response: 0 }))
    window.flashFrame(false)
    if (signal.aborted)
      return false
    if (response === 2)
      allowJobsUntil = Date.now() + 30 * 60_000
    return response === 1 || response === 2
  })
  approvals = ask.catch(() => {})
  return ask
}

const node = role === 'node' ? new NodeService(approveJob, () => void quitCompletely()) : undefined
const client = role === 'client' ? new ClientService(join(__dirname, 'wlink-mcp.mjs')) : undefined

async function pickFolder(title: string, start?: string): Promise<string | undefined> {
  if (!window)
    return undefined
  const result = await dialog.showOpenDialog(window, { title, defaultPath: start, properties: ['openDirectory', 'createDirectory'] })
  return result.canceled ? undefined : result.filePaths[0]
}

/** Exit: stop every server and connection, write settings and the audit log, then end the process. */
async function quitCompletely() {
  if (quitting)
    return
  quitting = true
  if (refreshTimer)
    clearInterval(refreshTimer)
  // Leave the Start menu shortcut pointing at the portable exe, not at the temporary copy that is about to go.
  registerShortcut()
  // Whatever still hangs after ten seconds does not keep the app (and its port) alive.
  await Promise.race([Promise.allSettled([node?.stop(), client?.stop()]), new Promise(resolve => setTimeout(resolve, 10_000))])
  app.exit(0)
}

/** The live view's own window (Pop out), while it is open. */
let liveWindow: BrowserWindow | undefined
/** What the pop-out window may call: the live view and the state it shows, nothing else. */
const liveWindowChannels = new Set<string>([
  channels.clientState, channels.clientDesktopWindows, channels.clientDesktopShot, channels.clientDesktopInput, channels.clientWake,
  channels.clientLiveOpen, channels.clientLiveClose, channels.clientLiveSave, channels.clientLivePopIn, channels.windowFullScreen,
])

/** Only the app's own pages may call the main process: the main window everything, the pop-out what it needs. */
function allowed(channel: string, event: { sender: Electron.WebContents, senderFrame: Electron.WebFrameMain | null }): boolean {
  if (!event.senderFrame?.url.startsWith('file://'))
    return false
  return event.sender === window?.webContents || (event.sender === liveWindow?.webContents && (liveWindowChannels.has(channel) || channel === channels.clientLiveSend))
}

function handle<A extends unknown[], R>(channel: string, run: (...args: A) => R | Promise<R>) {
  handleFrom<A, R>(channel, (_sender, ...args) => run(...args))
}

/** As `handle`, for calls that depend on which window asks. */
function handleFrom<A extends unknown[], R>(channel: string, run: (sender: Electron.WebContents, ...args: A) => R | Promise<R>) {
  ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    if (!allowed(channel, event))
      throw new Error('Refused.')
    return run(event.sender, ...(args as A))
  })
}

const optionalText = (value: unknown) => (typeof value === 'string' && value ? value : undefined)

/** The live view in its own window: it stays with one node, next to the client's window. */
function popOutLive(node: string) {
  if (liveWindow && !liveWindow.isDestroyed()) {
    liveWindow.focus()
    return
  }
  const created = new BrowserWindow({
    width: 1100,
    height: 720,
    minWidth: 360,
    minHeight: 320,
    useContentSize: true,
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#202020', symbolColor: '#e0e0e0', height: 32 },
    backgroundColor: '#202020',
    title: 'W-Link Live view',
    icon: join(__dirname, 'icon.png'),
    webPreferences: { preload: join(__dirname, 'preload.cjs'), sandbox: true, backgroundThrottling: false, contextIsolation: true, nodeIntegration: false },
  })
  liveWindow = created
  client!.liveWindow = true
  const id = created.webContents.id
  guardPage(created)
  created.on('closed', () => {
    client?.liveClose(id)
    if (liveWindow === created) {
      liveWindow = undefined
      client!.liveWindow = false
    }
  })
  void created.loadFile(join(__dirname, 'live.html'), { query: { node } })
}

/** A window shows only the app's own page: links open in the browser, and nothing else loads. */
function guardPage(target: BrowserWindow) {
  target.webContents.setWindowOpenHandler(({ url }) => {
    // Plain http only to this PC: the forwarded dev servers.
    if (/^https:\/\//.test(url) || /^http:\/\/127\.0\.0\.1:\d{1,5}\//.test(url))
      void shell.openExternal(url)
    return { action: 'deny' }
  })
  target.webContents.on('will-navigate', event => event.preventDefault())
  target.on('enter-full-screen', () => target.webContents.send(channels.windowFullScreenChanged, true))
  target.on('leave-full-screen', () => target.webContents.send(channels.windowFullScreenChanged, false))
}

function registerHandlers() {
  handle(channels.quit, () => void quitCompletely())
  handle(channels.windowCompact, () => compact)
  handle(channels.windowSetCompact, (on: unknown) => setCompact(on === true))
  handleFrom(channels.windowFullScreen, (sender, on: unknown) => BrowserWindow.fromWebContents(sender)?.setFullScreen(on === true))
  if (node) {
    handle(channels.nodeState, () => node.state())
    handle(channels.nodePairOpen, () => node.openPairing())
    handle(channels.nodePairCancel, () => node.cancelPairing())
    handle(channels.nodeForget, (fingerprint: unknown) => node.forget(String(fingerprint)))
    handle(channels.nodeSettings, async (change: unknown) => {
      const state = await node.updateSettings((change ?? {}) as Partial<NodeSettings>)
      applyAppPrefs()
      return state
    })
    handle(channels.nodeCopyAddress, () => clipboard.writeText(node.firstAddress()))
    handle(channels.nodeSession, async () => {
      await node.enterWLinkDevSession('from the node window')
      return node.state()
    })
    handle(channels.nodeAccount, (on: unknown) => node.setWLinkAccount(on === true, 'from the node window'))
    handle(channels.nodeRemoveHelper, () => node.removeHelper())
    handle(channels.nodeFirewall, () => node.letNetworkIn())
    handle(channels.nodeReturn, async (signOut: unknown) => {
      await node.returnToOwner('from the node window', signOut !== false)
      return node.state()
    })
    handle(channels.nodeRearm, async () => {
      await node.rearmSession('from the node window')
      return node.state()
    })
    handle(channels.nodeStopAll, () => node.stopAll())
    handle(channels.nodeEndLive, (id: unknown) => node.endLive(typeof id === 'number' ? id : undefined))
    handle(channels.nodeCancelJob, (id: unknown) => node.cancelJob(String(id)))
    handle(channels.nodeOpenWorkspace, async () => {
      await shell.openPath(node.workspaceDir())
    })
    handle(channels.nodePickWorkspace, async () => {
      const dir = await pickFolder('Workspace folder for W-Link projects', node.workspaceDir())
      return dir ? node.updateSettings({ workspaceDir: dir }) : node.state()
    })
    handle(channels.nodeRefreshTools, () => node.refreshToolchain())
    handle(channels.nodeAudit, () => node.auditEntries())
    handle(channels.nodeWLinkDev, (kind: unknown) => node.wlinkdevAction(kind === 'setup' || kind === 'remove' ? kind : 'preview'))
    handle(channels.nodeOpenAudit, async () => {
      shell.showItemInFolder(node.auditPath())
    })
  }
  if (client) {
    handle(channels.clientState, () => client.state())
    handle(channels.clientPair, (address: unknown, code: unknown) => client.pair(String(address ?? ''), String(code ?? '')))
    handle(channels.clientForget, (fingerprint: unknown) => client.forget(String(fingerprint)))
    handle(channels.clientSelect, (fingerprint: unknown) => client.select(String(fingerprint)))
    handle(channels.clientBridge, (change: unknown) => {
      const c = (change ?? {}) as Record<string, unknown>
      const flag = (key: string) => (typeof c[key] === 'boolean' ? c[key] as boolean : undefined)
      return client.setBridge({ enabled: flag('enabled'), autoRoute: flag('autoRoute'), fallbackLocal: flag('fallbackLocal'), port: c.port === undefined ? undefined : Number(c.port) })
    })
    handle(channels.clientCopyBridge, () => clipboard.writeText(client.bridgeUrl()))
    handle(channels.clientCreateProject, (name: unknown) => client.createProject(String(name ?? '')))
    handle(channels.clientPickFolder, async (project: unknown) => {
      const dir = await pickFolder(`Local folder for ${String(project)}`)
      return dir ? client.linkFolder(String(project), dir) : client.state()
    })
    handle(channels.clientLinkFolder, (project: unknown, dir: unknown) => client.linkFolder(String(project), String(dir ?? '')))
    handle(channels.clientSend, (project: unknown) => client.send(String(project)))
    // The Files page. Its paths are names in a project; those of this PC come from Windows' own windows, or a drop.
    const files = client.files
    const strings = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && !!item) : [])
    handle(channels.clientFilesList, (node: unknown, project: unknown, folder: unknown) => files.list(String(node), String(project), String(folder ?? '')))
    handle(channels.clientFilesPick, async (node: unknown, project: unknown, folder: unknown, folders: unknown) => {
      if (!window)
        return client.state()
      const picked = await dialog.showOpenDialog(window, folders === true
        ? { title: 'Folders to send', buttonLabel: 'Send', properties: ['openDirectory', 'multiSelections'] }
        : { title: 'Files to send', buttonLabel: 'Send', properties: ['openFile', 'multiSelections'] })
      if (!picked.canceled)
        await files.send({ node: String(node), project: String(project), folder: String(folder ?? ''), paths: picked.filePaths })
      return client.state()
    })
    handle(channels.clientFilesSend, async (node: unknown, project: unknown, folder: unknown, paths: unknown) => {
      await files.send({ node: String(node), project: String(project), folder: String(folder ?? ''), paths: strings(paths) })
      return client.state()
    })
    handle(channels.clientFilesAnswer, async (how: unknown) => {
      await files.answer(String(how))
      return client.state()
    })
    let savedIn: string | undefined
    handle(channels.clientFilesGet, async (node: unknown, project: unknown, folder: unknown, names: unknown, into: unknown) => {
      const target = typeof into === 'string' && into ? into : await pickFolder('Save here', savedIn ?? app.getPath('downloads'))
      if (target) {
        savedIn = target
        await files.get(String(node), String(project), String(folder ?? ''), strings(names), target)
      }
      return client.state()
    })
    handle(channels.clientFilesRemove, async (node: unknown, project: unknown, folder: unknown, names: unknown) => {
      await files.remove(String(node), String(project), String(folder ?? ''), strings(names))
      return client.state()
    })
    handle(channels.clientFilesFolder, async (node: unknown, project: unknown, path: unknown) => {
      await files.makeFolder(String(node), String(project), String(path ?? ''))
      return client.state()
    })
    handle(channels.clientFilesCancel, () => {
      files.cancel()
      return client.state()
    })
    handle(channels.clientFilesShow, () => {
      const saved = files.lastSaved()
      if (saved)
        shell.showItemInFolder(saved)
    })
    handle(channels.clientGet, (project: unknown, path: unknown) => client.get(String(project), String(path ?? '')))
    handle(channels.clientRunJob, (project: unknown, profile: unknown, values: unknown, onDesktop: unknown) => client.runJob(String(project), String(profile), (values ?? {}) as Record<string, string>, onDesktop === true))
    handle(channels.clientJobLog, (id: unknown, offset: unknown) => client.jobLog(String(id), Number(offset) || 0))
    handle(channels.clientCancelJob, (id: unknown) => client.cancelJob(String(id)))
    handle(channels.clientForward, (remote: unknown, local: unknown) => client.addForward(Number(remote), Number(local) || 0))
    handle(channels.clientUnforward, (local: unknown) => client.removeForward(Number(local)))
    handle(channels.clientClaude, (on: unknown) => client.setClaude(Boolean(on)))
    handle(channels.clientAiApp, (id: unknown, on: unknown) => client.setAiApp(String(id), on === true))
    handle(channels.clientAllConnections, (on: unknown) => client.setAllConnections(on === true))
    handle(channels.clientSpeedTest, () => client.testSpeed())
    handle(channels.clientCopyAiSetup, () => clipboard.writeText(client.state().claude.setup ?? ''))
    handle(channels.clientDiscover, () => client.discover())
    handle(channels.clientNodeUpdate, async () => {
      if (!window)
        return client.state()
      const extension = client.state().selected?.telemetry?.android ? 'apk' : 'exe'
      const result = await dialog.showOpenDialog(window, { title: `New W-Link Node ${extension} to send to the node`, filters: [{ name: 'W-Link Node', extensions: [extension] }], properties: ['openFile'] })
      return result.canceled || !result.filePaths[0] ? client.state() : client.updateNode(result.filePaths[0])
    })
    handle(channels.clientNodeRollback, () => client.rollbackNode())
    handle(channels.clientNodeSession, () => client.switchNodeSession())
    handle(channels.clientNodeAccount, (on: unknown) => client.switchNodeAccount(on === true))
    handle(channels.clientNodeReturn, (signOut: unknown) => client.returnNodeToOwner(signOut === true))
    handle(channels.clientNodeRearm, () => client.rearmNode())
    handle(channels.clientPairPhone, () => client.pairPhone())
    handle(channels.clientAppPrefs, async (change: unknown) => {
      const c = (change ?? {}) as Record<string, unknown>
      const state = await client.setAppPrefs({ startWithWindows: typeof c.startWithWindows === 'boolean' ? c.startWithWindows : undefined, keepInTray: typeof c.keepInTray === 'boolean' ? c.keepInTray : undefined, maxFileMB: typeof c.maxFileMB === 'number' ? c.maxFileMB : undefined })
      applyAppPrefs()
      return state
    })
    handle(channels.clientOffload, (change: unknown) => {
      const c = (change ?? {}) as Record<string, unknown>
      return client.setOffload({ on: typeof c.on === 'boolean' ? c.on : undefined, tools: typeof c.tools === 'string' || Array.isArray(c.tools) ? c.tools as string | string[] : undefined })
    })
    handle(channels.clientDev, (action: unknown) => {
      const a = (action ?? {}) as Record<string, unknown>
      const bool = (value: unknown) => (typeof value === 'boolean' ? value : undefined)
      if (a.kind === 'prefs')
        return client.devAction({ kind: 'prefs', notify: bool(a.notify), autoForward: bool(a.autoForward) })
      if (a.kind === 'live' && typeof a.project === 'string' && typeof a.on === 'boolean')
        return client.devAction({ kind: 'live', project: a.project, on: a.on })
      if (a.kind === 'live-confirm' && typeof a.project === 'string')
        return client.devAction({ kind: 'live-confirm', project: a.project })
      if (a.kind === 'reverse-add')
        return client.devAction({ kind: 'reverse-add', nodePort: Number(a.nodePort), localPort: Number(a.localPort) })
      if (a.kind === 'reverse-remove')
        return client.devAction({ kind: 'reverse-remove', nodePort: Number(a.nodePort) })
      throw new Error('Unknown action.')
    })
    handle(channels.clientRemoteGpu, (action: unknown) => {
      if (action !== 'on' && action !== 'off' && action !== 'check' && action !== 'install' && action !== 'uninstall')
        throw new Error('Unknown Remote GPU action.')
      return client.remoteGpuAction(action)
    })
    handle(channels.clientDesktopRdp, () => client.openWindowsRemoteDesktop())
    handle(channels.clientDesktopWindows, (node: unknown) => client.desktopWindows(optionalText(node)))
    handle(channels.clientDesktopShot, (hwnd: unknown, maxWidth: unknown, node: unknown) => client.desktopShot(optionalText(hwnd), typeof maxWidth === 'number' ? maxWidth : undefined, optionalText(node)))
    handle(channels.clientDesktopInput, (input: unknown, node: unknown) => client.desktopInput(input as InputRequest, optionalText(node)))
    handleFrom(channels.clientLiveOpen, async (sender, node: unknown, request: unknown, turn: unknown) => {
      const id = Number(turn)
      const send = (packet: LivePacketBody) => {
        if (!sender.isDestroyed())
          sender.send(channels.clientLiveData, { id, ...packet } satisfies LivePacket)
      }
      await client.liveOpen(sender.id, String(node ?? ''), parseLiveRequest(request), {
        event: event => send({ k: 'event', event }),
        video: picture => send({ k: 'video', ...picture, data: new Uint8Array(picture.data) }),
        audio: data => send({ k: 'audio', data: new Uint8Array(data) }),
        close: reason => send({ k: 'close', reason }),
      })
    })
    handleFrom(channels.clientLiveClose, sender => client.liveClose(sender.id))
    ipcMain.on(channels.clientLiveSend, (event, message: unknown) => {
      if (allowed(channels.clientLiveSend, event))
        client.liveSend(event.sender.id, message as LiveMessage)
    })
    handle(channels.clientLivePopOut, (node: unknown) => {
      popOutLive(String(node ?? ''))
      return client.state()
    })
    handle(channels.clientLivePopIn, () => {
      liveWindow?.close()
      client.liveWindow = false
      showWindow()
      return client.state()
    })
    handleFrom(channels.clientLiveSave, async (sender, name: unknown, png: unknown) => {
      const owner = BrowserWindow.fromWebContents(sender)
      if (!owner || !(png instanceof Uint8Array))
        return undefined
      const file = `${String(name).replace(/[^\w .-]+/g, '-').slice(0, 100)}.png`
      const picked = await dialog.showSaveDialog(owner, { title: 'Save the picture', defaultPath: join(app.getPath('pictures'), file), filters: [{ name: 'PNG picture', extensions: ['png'] }] })
      if (picked.canceled || !picked.filePath)
        return undefined
      await writeFile(picked.filePath, png)
      return picked.filePath
    })
    handle(channels.clientWake, (fingerprint: unknown) => client.wakeNode(typeof fingerprint === 'string' && fingerprint ? fingerprint : undefined))
    handle(channels.clientMakeNode, async (testing: unknown) => {
      if (!window)
        return client.state()
      // The plain W-Link Node exe: next to this Client exe (the two ship together), a sibling dist folder, the build
      // folder, Downloads, or the Desktop; else ask.
      const here = process.env.PORTABLE_EXECUTABLE_DIR
      const folders = [here, here && join(here, '..', 'dist'), join(__dirname, '..', 'dist'), app.getPath('downloads'), app.getPath('desktop')]
        .filter((dir): dir is string => !!dir && existsSync(dir))
      let source: string | undefined
      for (const dir of folders) {
        for (const name of readdirSync(dir).filter(n => /^W-Link-Node-[\d.]+\.exe$/i.test(n))) {
          if (!source && !await readInvite(join(dir, name)))
            source = join(dir, name)
        }
      }
      if (!source) {
        const picked = await dialog.showOpenDialog(window, { title: 'The W-Link Node exe to copy', filters: [{ name: 'W-Link Node', extensions: ['exe'] }], properties: ['openFile'] })
        if (picked.canceled || !picked.filePaths[0])
          return client.state()
        source = picked.filePaths[0]
      }
      const saved = await dialog.showSaveDialog(window, {
        title: 'Save the pre-paired W-Link Node',
        defaultPath: join(dirname(source), basename(source, '.exe').concat('-paired.exe')),
        filters: [{ name: 'W-Link Node', extensions: ['exe'] }],
      })
      if (saved.canceled || !saved.filePath)
        return client.state()
      return client.makePairedNode(source, saved.filePath, testing === true)
    })
  }
}

/** The app's own start and close behaviour, from the role's settings. */
function appPrefs(): { startWithWindows: boolean, keepInTray: boolean } {
  return node?.appPrefs() ?? client?.appPrefs() ?? { startWithWindows: false, keepInTray: false }
}

let tray: Tray | undefined

function showWindow() {
  if (!window)
    return
  if (window.isMinimized())
    window.restore()
  window.show()
  window.focus()
}

/**
 * Start with Windows: a Windows sign-in entry that starts the portable exe hidden (in the tray). Keep in tray: a
 * notification-area icon, and closing the window hides it instead of quitting. Applied at start and on each change.
 */
function applyAppPrefs() {
  const prefs = appPrefs()
  const exe = process.env.PORTABLE_EXECUTABLE_FILE
  if (exe)
    app.setLoginItemSettings({ openAtLogin: prefs.startWithWindows, path: exe, args: ['--hidden'], name: title })
  if (prefs.keepInTray && !tray) {
    tray = new Tray(join(__dirname, 'icon.png'))
    tray.setToolTip(title)
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: `Open ${title}`, click: showWindow },
      { type: 'separator' },
      { label: 'Exit', click: () => void quitCompletely() },
    ]))
    tray.on('click', showWindow)
  }
  else if (!prefs.keepInTray && tray) {
    tray.destroy()
    tray = undefined
  }
}

const windowPrefsPath = () => join(app.getPath('userData'), 'window.json')

function loadWindowPrefs() {
  try {
    const saved = JSON.parse(readFileSync(windowPrefsPath(), 'utf8')) as { compact?: unknown, fullWidth?: unknown, fullHeight?: unknown }
    compact = saved.compact === true
    if (typeof saved.fullWidth === 'number' && typeof saved.fullHeight === 'number' && saved.fullWidth >= fullMin.width && saved.fullHeight >= fullMin.height && saved.fullWidth <= 10_000 && saved.fullHeight <= 10_000)
      fullSize = { width: Math.round(saved.fullWidth), height: Math.round(saved.fullHeight) }
  }
  catch {}
}

function saveWindowPrefs() {
  try {
    writeFileSync(windowPrefsPath(), JSON.stringify({ compact, fullWidth: fullSize.width, fullHeight: fullSize.height }))
  }
  catch {}
}

/** Switches between the full window and the compact one. The page swaps its own view; this sizes the window. */
function setCompact(on: boolean): boolean {
  if (!window || on === compact)
    return compact
  if (window.isMaximized())
    window.unmaximize()
  if (on) {
    window.setMinimumSize(compactMin.width, compactMin.height)
    window.setMaximizable(false)
    window.setContentSize(compactSize.width, compactSize.height)
  }
  else {
    window.setMaximizable(true)
    window.setContentSize(fullSize.width, fullSize.height)
    window.setMinimumSize(fullMin.width, fullMin.height)
  }
  compact = on
  saveWindowPrefs()
  return compact
}

/**
 * Windows takes an app's name and icon (in notifications, taskbar groups, and notification settings) from the Start
 * menu shortcut that carries its ID. The portable exe has no installer, so it keeps that shortcut itself, pointing at
 * itself, and removes any other shortcut that claims its ID: a run from source once left "Electron.lnk" with it, and
 * W-Link showed as Electron. Not for runs from source or test runs (WLINK_DATA_DIR), which must not touch the real
 * Start menu.
 */
/**
 * The app icon as a file Windows can read (outside the app's archive), named after its content. Windows caches icons
 * by path: the exe keeps its path from build to build, so after a logo change the taskbar and Explorer kept showing
 * the old one. A new logo gets a new file name here, which Windows has never cached. Older copies are removed.
 */
let iconPath: string | undefined
function iconFile(): string | undefined {
  if (iconPath || process.platform !== 'win32')
    return iconPath
  try {
    const data = readFileSync(join(__dirname, 'icon.ico'))
    const dir = join(app.getPath('userData'), 'icons')
    const name = `${role}-${createHash('sha256').update(data).digest('hex').slice(0, 12)}.ico`
    mkdirSync(dir, { recursive: true })
    if (!existsSync(join(dir, name)))
      writeFileSync(join(dir, name), data)
    for (const other of readdirSync(dir).filter(file => file !== name && file.startsWith(`${role}-`) && file.endsWith('.ico'))) {
      try {
        unlinkSync(join(dir, other))
      }
      catch {}
    }
    iconPath = join(dir, name)
  }
  catch {}
  return iconPath
}

function registerShortcut() {
  const exe = process.env.PORTABLE_EXECUTABLE_FILE
  if (process.platform !== 'win32' || !app.isPackaged || !exe || process.env.WLINK_DATA_DIR)
    return
  try {
    const programs = join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs')
    const own = join(programs, `${title}.lnk`)
    for (const name of readdirSync(programs)) {
      const path = join(programs, name)
      if (!name.toLowerCase().endsWith('.lnk') || path.toLowerCase() === own.toLowerCase())
        continue
      try {
        if (shell.readShortcutLink(path).appUserModelId === appId)
          unlinkSync(path)
      }
      catch {}
    }
    let current: Electron.ShortcutDetails | undefined
    try {
      current = shell.readShortcutLink(own)
    }
    catch {}
    const icon = iconFile() ?? exe
    if (!current || current.target !== exe || current.icon !== icon || current.appUserModelId !== appId)
      shell.writeShortcutLink(own, current ? 'replace' : 'create', { target: exe, icon, iconIndex: 0, appUserModelId: appId, description: title })
  }
  catch {}
}

function createWindow(show = true) {
  loadWindowPrefs()
  const min = compact ? compactMin : fullMin
  window = new BrowserWindow({
    ...(compact ? compactSize : fullSize),
    show,
    useContentSize: true,
    resizable: true,
    minWidth: min.width,
    minHeight: min.height,
    maximizable: !compact,
    // Full screen is for the live view.
    fullscreenable: true,
    autoHideMenuBar: true,
    // The page draws the title bar; Windows draws its caption buttons over the right end.
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#202020', symbolColor: '#e0e0e0', height: 32 },
    backgroundColor: '#202020',
    title,
    icon: join(__dirname, 'icon.png'),
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      sandbox: true,
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  guardPage(window)
  // The user resized the full window: that is the size to come back to from the compact view.
  window.on('resized', () => {
    if (!window || compact || window.isMaximized() || window.isFullScreen())
      return
    const [width, height] = window.getContentSize()
    fullSize = { width: width!, height: height! }
    saveWindowPrefs()
  })
  // Closing the window ends the app, unless it keeps running in the tray: then the window only hides.
  window.on('close', (event) => {
    if (!quitting) {
      event.preventDefault()
      if (appPrefs().keepInTray && tray)
        window?.hide()
      else
        void quitCompletely()
    }
  })
  // The taskbar button: this app's ID and its icon file (see iconFile), and how to start it again when pinned.
  const icon = iconFile()
  if (icon) {
    const exe = process.env.PORTABLE_EXECUTABLE_FILE
    window.setAppDetails({ appId, appIconPath: icon, appIconIndex: 0, relaunchDisplayName: title, ...(exe ? { relaunchCommand: `"${exe}"` } : {}) })
  }
  void window.loadFile(join(__dirname, 'index.html'), { query: { role } })
}

app.whenReady().then(async () => {
  // No menu: its hidden shortcuts (Ctrl+W, Ctrl+R, …) would act on this window while typing into a live view.
  Menu.setApplicationMenu(null)
  // Windows shows notifications only for an app with an ID: the exes' own (electron-builder appId).
  app.setAppUserModelId(appId)
  registerShortcut()
  // Windows' UI Automation sees the window's controls (W-Link's own desktop-access tools use it, and screen readers).
  app.setAccessibilitySupportEnabled(true)
  // The page needs no camera, microphone, or other permission.
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false))
  registerHandlers()
  try {
    await node?.init()
    node?.loadToolchain()
    await client?.init()
    // Job ends, dev servers, and sync conflicts as Windows notifications; a click opens the URL or the job's output.
    client?.setNotifier((notice) => {
      // Tests read what was shown (WLINK_NOTIFY_LOG: a file in their own folder).
      if (process.env.WLINK_NOTIFY_LOG) {
        appendFileSync(process.env.WLINK_NOTIFY_LOG, `${JSON.stringify(notice)}\n`)
        // A test reads the log; a real Windows notification would also leave a Start menu shortcut behind.
        return
      }
      if (!Notification.isSupported())
        return
      const shown = new Notification({ title: notice.title, body: notice.body, icon: join(__dirname, 'icon.png') })
      shown.on('click', () => {
        const open = notice.open
        if (open && 'url' in open) {
          void shell.openExternal(open.url)
          return
        }
        showWindow()
        if (open && 'jobId' in open) {
          client?.showJob(open.jobId)
          window?.webContents.send(channels.clientShowJob, open.jobId)
        }
      })
      shown.show()
      // Showing a notification makes Electron point this app's Start menu shortcut at the running process, which
      // for the portable exe is a temporary copy that is gone after Exit. Put W-Link's own shortcut back.
      setTimeout(registerShortcut, 2000)
    })
  }
  catch (error) {
    const { dialog } = await import('electron')
    dialog.showErrorBox(title, `W-Link could not start: ${errorMessage(error)}`)
    app.exit(1)
    return
  }
  applyAppPrefs()
  // Started with Windows: stay in the tray until opened.
  createWindow(!(process.argv.includes('--hidden') && appPrefs().keepInTray))
  const refresh = () => {
    void node?.checkAgent()
    if (node && window?.isVisible() && !window.isMinimized())
      void node.refreshTelemetry().catch(() => {})
    void client?.refresh()
  }
  refresh()
  refreshTimer = setInterval(refresh, refreshMs)
})

app.on('window-all-closed', () => void quitCompletely())
app.on('second-instance', () => showWindow())
