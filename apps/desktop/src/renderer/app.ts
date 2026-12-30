import type { DirEntry, JobInfo, JobProfile, Telemetry, TransferView } from '@wlink/core'

import type { WLinkApi } from '../preload/index'
import type { ClientState, NodeState } from '../shared/contracts'
import type { Child } from './dom'

import { h } from './dom'
import { createLiveView } from './live-view'

declare global {
  interface Window { wlink: WLinkApi }
}

const role = new URLSearchParams(location.search).get('role') === 'client' ? 'client' : 'node'
const pollMs = 1000

const row = (label: string, value: Child) => h('div', { class: 'row' }, h('span', {}, label), h('span', {}, value))
/** Cards that need the page's full width: progress, job lists with their output, and the log. */
const wideCards = /^(?:What is there|Transfers|Working|Jobs|Audit log|Toolchain|Live view|Windows Remote Desktop|AI apps on this PC|Jobs from AI)\b/
const card = (title: string, ...children: Child[]) => h('section', { class: wideCards.test(title) ? 'card wide' : 'card' }, h('h2', {}, title), ...children)

/** Sidebar icons (16 px line icons), one per page. */
const iconPaths: Record<string, string> = {
  Overview: 'M2.5 2.5h4.5v4.5h-4.5zM9 2.5h4.5v4.5h-4.5zM2.5 9h4.5v4.5h-4.5zM9 9h4.5v4.5h-4.5z',
  Jobs: 'M2.5 3.5h11v9h-11zM4.5 6.5l2 1.5-2 1.5M8 10h3',
  Settings: 'M8 5.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5zM8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M3.4 12.6l1.4-1.4M11.2 4.8l1.4-1.4',
  Log: 'M3 3.5h10M3 6.5h10M3 9.5h10M3 12.5h6',
  Boost: 'M9 1.5 3.5 9h4l-1 5.5L12.5 7h-4z',
  'AI apps': 'M8 1.5v4M8 10.5v4M1.5 8h4M10.5 8h4M3.5 3.5l2.5 2.5M10 10l2.5 2.5M3.5 12.5 6 10M10 6l2.5-2.5',
  'AI access': 'M8 1.5v4M8 10.5v4M1.5 8h4M10.5 8h4M3.5 3.5l2.5 2.5M10 10l2.5 2.5M3.5 12.5 6 10M10 6l2.5-2.5',
  'AI models': 'M5.5 2.5h5v3h-5zM2.5 10.5h4v3h-4zM9.5 10.5h4v3h-4zM8 5.5v2.5M4.5 10.5V8h7v2.5',
  'Remote desktop': 'M2 2.5h12v8.5H2zM6 13.5h4M8 11v2.5M7 5.5l2.5 2-1.2.3.8 1.6-.8.4-.8-1.6-.9.8z',
  'Desktop': 'M2 2.5h12v8.5H2zM6 13.5h4M8 11v2.5',
  'Files': 'M2 4.5v8h12v-6.5H8L6.5 4.5zM8 11V8M6.5 9.3 8 7.8l1.5 1.5',
  'Projects & jobs': 'M9 1.5 3.5 9h4l-1 5.5L12.5 7h-4z',
  'Network & GPU': 'M3 8h3M10 8h3M6 5.5h4v5H6zM1.5 6.5v3M14.5 6.5v3',
  /** The title bar's size switch: arrows in (to compact) and out (to full). */
  Compact: 'M6.5 2.5v4h-4M9.5 13.5v-4h4M2.5 2.5l4 4M13.5 13.5l-4-4',
  Full: 'M2.5 6.5v-4h4M13.5 9.5v4h-4M2.5 2.5l4 4M13.5 13.5l-4-4',
}

function icon(name: string): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('width', '16')
  svg.setAttribute('height', '16')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', iconPaths[name] ?? iconPaths.Overview!)
  path.setAttribute('fill', 'none')
  path.setAttribute('stroke', 'currentColor')
  path.setAttribute('stroke-width', '1.4')
  path.setAttribute('stroke-linecap', 'round')
  path.setAttribute('stroke-linejoin', 'round')
  svg.append(path)
  return svg
}
const note = (text: string) => h('div', { class: 'small muted' }, text)

function bar(percent: number, hot = false): HTMLElement {
  const fill = h('div')
  // A style property, not a style attribute: the page's content policy blocks inline style attributes.
  fill.style.width = `${Math.max(0, Math.min(100, percent))}%`
  return h('div', { class: hot ? 'bar hot' : 'bar' }, fill)
}

/** A bar that moves back and forth: work without a known end. */
function busyBar(): HTMLElement {
  return h('div', { class: 'bar busy' }, h('div'))
}

function size(bytes: number): string {
  if (bytes < 1024)
    return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}

function duration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds))
  if (s < 60)
    return `${s} s`
  if (s < 3600)
    return `${Math.floor(s / 60)} min ${s % 60} s`
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`
}

/** Time since `startedAt`, kept up to date every second by `tickElapsed` without rebuilding its section. */
function elapsed(startedAt: number): HTMLElement {
  const span = h('span', { class: 'elapsed', textContent: duration((Date.now() - startedAt) / 1000) })
  span.dataset.since = String(startedAt)
  return span
}

function tickElapsed(): void {
  for (const span of document.querySelectorAll<HTMLElement>('.elapsed'))
    span.textContent = duration((Date.now() - Number(span.dataset.since)) / 1000)
}

/** One transfer: what, a bar, and how far, how fast, how long. */
function transferBlock(t: { label: string, bytes: number, totalBytes?: number, files?: number, totalFiles?: number, rate?: number, done?: boolean }): HTMLElement {
  const percent = t.totalBytes ? t.bytes / t.totalBytes * 100 : t.totalFiles ? (t.files ?? 0) / t.totalFiles * 100 : undefined
  const parts = [
    t.totalBytes ? `${size(t.bytes)} of ${size(t.totalBytes)}` : size(t.bytes),
    t.totalFiles !== undefined && t.totalFiles > 1 ? `${(t.files ?? 0).toLocaleString()} of ${t.totalFiles.toLocaleString()} files` : '',
    t.done ? 'done' : t.rate ? `${size(t.rate)}/s` : '',
    !t.done && t.rate && t.totalBytes && t.totalBytes > t.bytes ? `${duration((t.totalBytes - t.bytes) / t.rate)} left` : '',
  ].filter(Boolean)
  return h(
    'div',
    { class: 'progress' },
    h('div', { class: 'row' }, h('span', {}, t.label), h('span', { class: 'mono' }, percent === undefined ? '' : `${Math.floor(Math.min(100, percent))}%`)),
    percent === undefined ? busyBar() : bar(percent),
    h('div', { class: 'small muted' }, parts.join(' · ')),
  )
}

function setPill(text: string, tone: 'good' | 'warn' | 'bad' | '') {
  const pill = document.getElementById('pill')!
  pill.textContent = text
  pill.title = text
  pill.className = `pill ${tone}`
}

function ago(at?: number): string {
  if (!at)
    return 'never'
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000))
  if (seconds < 60)
    return `${seconds}s ago`
  if (seconds < 3600)
    return `${Math.round(seconds / 60)} min ago`
  return new Date(at).toLocaleString()
}

const gb = (mb: number) => (mb / 1024).toFixed(1)

/**
 * A part of the page that is rebuilt only when its content changes.
 * Buttons and fields keep working while the rest of the window refreshes every second.
 */
class Section {
  readonly element = h('div', { class: 'contents' })
  private key?: string

  show(key: unknown, build: () => Child[]): void {
    const next = JSON.stringify(key)
    if (next === this.key)
      return
    this.key = next
    this.element.replaceChildren(...build().filter((child): child is Node | string => !!child))
  }

  reset(): void {
    this.key = undefined
  }
}

/** "No limit", or the largest file as the user would write it. */
const fileLimitText = (megabytes?: number) => (!megabytes ? 'No limit' : megabytes >= 1024 ? `${Number((megabytes / 1024).toFixed(2))} GB` : `${Number(megabytes.toFixed(2))} MB`)

/** Choosing the largest file: none, or a number the user gives. `save` gets MB, 0 for no limit. */
function fileLimitForm(current: number | undefined, save: (megabytes: number) => Promise<void>): HTMLElement {
  const inGB = !current || current >= 1024
  const choice = h('select', {}, h('option', { value: 'none', textContent: 'No limit', selected: !current }), h('option', { value: 'limit', textContent: 'Only files up to…', selected: !!current }))
  choice.dataset.setting = 'fileLimit'
  const amount = h('input', { type: 'number', min: '0.001', step: 'any', value: current ? String(Number((inGB ? current / 1024 : current).toFixed(3))) : '10' })
  amount.dataset.setting = 'fileLimitAmount'
  const unit = h('select', {}, h('option', { value: '1024', textContent: 'GB', selected: inGB }), h('option', { value: '1', textContent: 'MB', selected: !inGB }))
  unit.dataset.setting = 'fileLimitUnit'
  const size = h('div', { class: 'file-limit' }, amount, unit)
  const problem = h('div', { class: 'error', hidden: true }, 'Give a number above 0.')
  const button = h('button', { class: 'primary', textContent: 'Save' })
  const show = () => {
    size.hidden = choice.value === 'none'
    problem.hidden = true
  }
  choice.onchange = show
  show()
  button.onclick = async () => {
    const megabytes = choice.value === 'none' ? 0 : Number(amount.value) * Number(unit.value)
    problem.hidden = choice.value === 'none' || megabytes > 0
    if (!problem.hidden)
      return
    button.disabled = true
    await save(megabytes).finally(() => (button.disabled = false))
  }
  return h('div', {}, choice, size, problem, h('div', { class: 'buttons' }, button))
}

/** Asked once, when W-Link starts: until then there is no limit. In the full and in the compact view. */
const fileLimitAsk = new Section()
const compactFileLimitAsk = new Section()
function askFileLimit(current: number | undefined, save: (megabytes: number) => Promise<void>): void {
  const words = 'How large may files be that go over the network? W-Link has no limit of its own. You can change this later in Settings.'
  fileLimitAsk.show([current === undefined], () => (current === undefined ? [card('Largest file', note(words), fileLimitForm(undefined, save))] : []))
  compactFileLimitAsk.show([current === undefined], () => (current === undefined ? [h('div', { class: 'c-group' }, h('h2', {}, 'Largest file'), h('div', { class: 'c-line' }, note(words), fileLimitForm(undefined, save)))] : []))
}

/** The node: other PCs cannot reach it, because of Windows' firewall. */
const firewallAsk = new Section()
const compactFirewallAsk = new Section()
function askFirewall(firewall: NodeState['firewall']): void {
  const content = (): Child[] => {
    const isPublic = firewall!.networks.some(n => n.public)
    const allow = h('button', { class: 'primary', textContent: 'Let my network in', disabled: !!firewall!.busy })
    allow.onclick = async () => {
      allow.disabled = true
      renderNode(await window.wlink.node.letNetworkIn())
    }
    return [
      note(`Windows' firewall keeps other PCs away from this one.${isPublic ? ' Windows treats this network as public, where a permission for private networks does not count.' : ' If Windows is asking about W-Link Node right now, allow private networks.'}`),
      note('This button lets devices on the same network reach W-Link Node. Windows asks once. Only paired devices can do anything here.'),
      firewall!.error && h('div', { class: 'error' }, firewall!.error),
      h('div', { class: 'buttons' }, allow),
    ]
  }
  firewallAsk.show([firewall], () => (firewall ? [card('Other PCs cannot connect', ...content())] : []))
  compactFirewallAsk.show([firewall], () => (firewall ? [h('div', { class: 'c-group' }, h('h2', {}, 'Other PCs cannot connect'), h('div', { class: 'c-line' }, ...content()))] : []))
}

/** Tabs under the header. Each tab is a page of sections; only the chosen page shows. */
class Tabs {
  readonly bar = h('nav', { class: 'tabs' })
  private readonly pages = new Map<string, { button: HTMLButtonElement, page: HTMLElement }>()
  current = ''

  add(name: string, ...sections: Section[]): void {
    // The icon has no text, so the button's name (and textContent) stays the page's name.
    const button = h('button', {}, icon(name), name)
    const page = h('div', { class: 'page' }, ...sections.map(section => section.element))
    button.onclick = () => this.select(name)
    this.pages.set(name, { button, page })
    this.bar.append(button)
    // Only the current page shows: a page added after the first starts hidden.
    if (!this.current)
      this.select(name)
    else
      page.hidden = true
  }

  /** A group heading in the sidebar ("AI agent", "Manual"); an empty one is a thin divider. */
  heading(text: string): void {
    this.bar.append(text ? h('div', { class: 'nav-heading' }, text) : h('div', { class: 'nav-divider' }))
  }

  onSelect?: (name: string) => void

  select(name: string): void {
    this.current = name
    document.getElementById('page-title')!.textContent = name
    this.onSelect?.(name)
    for (const [key, { button, page }] of this.pages) {
      button.className = key === name ? 'active' : ''
      page.hidden = key !== name
    }
  }

  get elements(): HTMLElement[] {
    return [this.bar, ...[...this.pages.values()].map(p => p.page)]
  }

  /** Shows the tab bar only when there is more than one thing to choose. */
  setVisible(visible: boolean): void {
    this.bar.hidden = !visible
    if (!visible)
      this.select([...this.pages.keys()][0]!)
  }
}

const stateLabel: Record<string, string> = { queued: 'queued', running: 'running', done: 'done', failed: 'failed', canceled: 'canceled', timeout: 'timed out' }
const stateTone: Record<string, string> = { queued: 'warn', running: 'good', done: '', failed: 'bad', canceled: '', timeout: 'bad' }

function jobRow(job: JobInfo, actions: Child[] = [], onSelect?: () => void, selected = false): HTMLElement {
  const title = job.label || job.command
  const who = job.via === 'claude' ? `${job.requestedBy ?? ''} via AI` : (job.requestedBy ?? '')
  const element = h(
    'div',
    { class: `job${selected ? ' selected' : ''}` },
    h('div', { class: 'who' }, h('div', { class: 'mono small job-title' }, title), h('div', { class: 'small muted' }, `${job.project}${job.profile ? ` · ${job.profile}` : ''}${who ? ` · ${who}` : ''}${job.runAs ? ` · as ${job.runAs}` : ''} · ${ago(job.startedAt ?? job.queuedAt)}${job.exitCode !== undefined && job.exitCode !== null ? ` · exit ${job.exitCode}` : ''}`)),
    h('span', { class: `pill ${stateTone[job.state] ?? ''}` }, stateLabel[job.state] ?? job.state),
    ...actions,
  )
  element.title = job.command
  if (onSelect) {
    element.classList.add('clickable')
    element.onclick = onSelect
  }
  return element
}

/** "Intel Core i9-12900HX" from "12th Gen Intel(R) Core(TM) i9-12900HX": without marks, the generation, and the clock. */
const cpuName = (model?: string) => (model ?? '').replace(/\((?:R|TM|C)\)/gi, '').replace(/^\d+th Gen /i, '').replace(/ (?:CPU|Processor)\b/gi, '').replace(/ @.*$/, '').replace(/ \d+-Core\s*$/i, '').replace(/\s+/g, ' ').trim()

function telemetryCards(telemetry: Telemetry | undefined, title: string): HTMLElement[] {
  if (!telemetry)
    return [card(title, h('div', { class: 'muted' }, 'Reading…'))]
  const gpu = telemetry.gpus[0]
  const ollama = telemetry.ollama
  const loaded = ollama.loaded ?? []
  const vramPercent = gpu ? (gpu.memoryUsedMB / gpu.memoryTotalMB) * 100 : 0
  const android = telemetry.android
  if (android) {
    // An Android node (W-Link Node for Android): the device, and its ADB bridge for wireless development.
    const adb = android.adb
    return [
      card(
        title.replace('PC', 'device'),
        row('Device', `${android.manufacturer} ${android.model}`),
        row('Android', `${android.release} (API ${android.sdk})  ·  ${android.abis[0] ?? ''}`),
        row('CPU', `${telemetry.cpu.model ?? ''}  ·  ${telemetry.cpu.cores} cores`),
        row('RAM', `${gb(telemetry.memory.usedMB)} / ${gb(telemetry.memory.totalMB)} GB`),
        bar((telemetry.memory.usedMB / telemetry.memory.totalMB) * 100),
        row('Battery', `${android.battery.percent}%${android.battery.charging ? ' · charging' : ''}`),
        row('Storage', `${gb(android.storage.freeMB)} GB free of ${gb(android.storage.totalMB)}`),
      ),
      card(
        'ADB bridge',
        row('Port forwarding', android.forwarding ? 'on' : 'off (turn it on in W-Link Node on the device)'),
        row('Wireless debugging', adb.connectPort ? `on · port ${adb.connectPort}` : adb.wirelessDebugging ? 'on · port not found yet' : 'off'),
        adb.tcpPort ? row('adb tcpip', `port ${adb.tcpPort}`) : undefined,
        h('div', { class: 'muted' }, 'An AI app: wlink_adb connect. By hand: forward the Wireless debugging port in Network & GPU > Port forwarding, then adb connect 127.0.0.1:<local port>.'),
      ),
    ]
  }
  return [
    card(
      title,
      row('PC', telemetry.host),
      gpu ? row('GPU', gpu.name) : row('GPU', 'no NVIDIA GPU found'),
      gpu && row('GPU load', `${gpu.utilizationPercent}%  ·  ${gpu.temperatureC} °C`),
      gpu && bar(gpu.utilizationPercent, gpu.temperatureC >= 80),
      gpu && row('VRAM', `${gb(gpu.memoryUsedMB)} / ${gb(gpu.memoryTotalMB)} GB`),
      gpu && bar(vramPercent, vramPercent >= 90),
      row('CPU', cpuName(telemetry.cpu.model) || 'unknown'),
      row('CPU load', `${telemetry.cpu.percent}%  ·  ${telemetry.cpu.cores} threads`),
      bar(telemetry.cpu.percent),
      row('RAM', `${gb(telemetry.memory.usedMB)} / ${gb(telemetry.memory.totalMB)} GB`),
      bar((telemetry.memory.usedMB / telemetry.memory.totalMB) * 100),
    ),
    card(
      'AI models',
      row('Ollama', ollama.up ? `running ${ollama.version ?? ''}` : 'not running'),
      ollama.up && row('Installed', `${ollama.installed?.length ?? 0} model${ollama.installed?.length === 1 ? '' : 's'}`),
      ...(loaded.length
        ? loaded.map(model => row(model.name, `${gb(model.sizeMB)} GB · ${model.onGpuPercent}% on GPU`))
        : [ollama.up ? row('Loaded', 'none') : undefined]),
    ),
  ]
}

// ---------------- Node ----------------

const nodeTransfers = new Section()
const nodeTasks = new Section()
const nodePairing = new Section()
const nodeDevices = new Section()
const nodeLive = new Section()
const nodeSettings = new Section()
const nodeAudit = new Section()
const nodeWLinkDev = new Section()
const nodeWorkspace = new Section()
const nodeJobs = new Section()
const nodeTools = new Section()
const nodeAgent = new Section()
const nodeAgentJobs = new Section()
const nodeManualJobs = new Section()
const nodeDesktop = new Section()

type NodeSwitch = 'shareAi' | 'boost' | 'claudeAccess' | 'askBeforeJobs' | 'allowPush' | 'desktopAccess' | 'allowUpdates' | 'noLimits' | 'shareGpu' | 'startWithWindows' | 'keepInTray'

/** One of the node's on/off settings, saved as soon as it changes. */
function nodeToggle(state: NodeState, section: Section, label: string, key: NodeSwitch, hint?: string): Child[] {
  const box = h('input', { type: 'checkbox', checked: state.settings[key] })
  box.dataset.setting = key
  box.onchange = async () => {
    section.reset()
    renderNode(await window.wlink.node.updateSettings({ [key]: box.checked }))
  }
  return [h('label', { class: 'toggle' }, label, box), hint && note(hint)]
}

/** The live view in windows that run as administrator: needs a Windows prompt to turn on, and one to remove. */
function adminWindows(state: NodeState): Child[] {
  const admin = state.desktop.admin
  if (!admin)
    return []
  const set = async (on: boolean) => {
    const working = window.wlink.node.updateSettings({ adminWindows: on })
    renderNode(await window.wlink.node.state())
    const next = await working
    nodeDesktop.reset()
    renderNode(next)
  }
  const box = h('input', { type: 'checkbox', checked: state.settings.adminWindows, disabled: !!admin.busy })
  box.dataset.setting = 'adminWindows'
  box.onchange = () => void set(box.checked)
  const left = admin.installed && !state.settings.adminWindows && !admin.busy
  const remove = h('button', { class: 'small', textContent: 'Remove' })
  remove.onclick = () => void set(false)
  return [
    h('label', { class: 'toggle' }, 'Also windows that run as administrator', box),
    note('Without this, Windows stops the mouse of a live view while such a window is in front. With it, people at paired PCs can use those windows too, which gives them administrator control of this PC. Windows asks you once. AI apps never get this. Windows\' own permission prompts and the lock screen stay out of reach.'),
    admin.busy && note(admin.busy),
    admin.error && h('div', { class: 'error' }, admin.error),
    left && h('div', { class: 'row' }, h('span', {}, 'The program for this is still installed.'), remove),
  ]
}

function renderNode(state: NodeState) {
  renderNodeCompact(state)
  askFirewall(state.firewall)
  askFileLimit(state.settings.maxFileMB, async maxFileMB => renderNode(await window.wlink.node.updateSettings({ maxFileMB })))
  const activeJobs = state.jobs.filter(job => job.state === 'running' || job.state === 'queued').length
  if (!state.listening)
    setPill(state.error ?? 'Error', 'bad')
  else if (state.firewall)
    setPill('Blocked by Windows\' firewall', 'bad')
  else if (state.pairing)
    setPill('Pairing', 'warn')
  else if (activeJobs)
    setPill(`Busy · ${activeJobs} job${activeJobs === 1 ? '' : 's'}`, 'warn')
  else if (state.desktop.live.length)
    setPill(`${state.desktop.live[0]!.device} is watching`, 'warn')
  else if (state.desktop.enabled)
    setPill('Ready · desktop shared', 'warn')
  else
    setPill('Ready', 'good')

  const addresses = state.addresses.length ? state.addresses : ['127.0.0.1']
  const port = state.settings.port === 47900 ? '' : `:${state.settings.port}`
  const secondsLeft = state.pairing ? Math.max(0, Math.ceil((state.pairing.expiresAt - Date.now()) / 1000)) : 0

  nodePairing.show([state.pairing?.code, state.pairing?.invite, state.pairing?.inviteFor, state.pairing?.invite ? 0 : secondsLeft, state.pairing?.attemptsLeft, addresses, port, state.error, state.listening], () => {
    if (state.pairing?.invite) {
      const cancel = h('button', { textContent: 'Cancel' })
      cancel.onclick = async () => renderNode(await window.wlink.node.cancelPairing())
      return [card(
        'Pre-paired',
        note(`This W-Link Node was made by ${state.pairing.inviteFor ?? 'a W-Link Client'} and pairs with it by itself: keep W-Link Client open on that PC, on the same network. Nothing to type here. If Windows asks about the firewall, allow private networks.`),
        busyBar(),
        row('Address', h('span', { class: 'mono' }, `${addresses[0]}${port}`)),
        row('Waits until', new Date(state.pairing.expiresAt).toLocaleString()),
        h('div', { class: 'buttons' }, cancel),
      )]
    }
    if (state.pairing) {
      const cancel = h('button', { textContent: 'Cancel' })
      cancel.onclick = async () => renderNode(await window.wlink.node.cancelPairing())
      return [card(
        'Pair a device',
        note('On the other PC, open W-Link Client, enter this PC\'s address and this code:'),
        h('div', { class: 'code' }, `${state.pairing.code.slice(0, 3)} ${state.pairing.code.slice(3)}`),
        row('Address', h('span', { class: 'mono' }, `${addresses[0]}${port}`)),
        row('Time left', `${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, '0')}`),
        row('Tries left', String(state.pairing.attemptsLeft)),
        h('div', { class: 'buttons' }, cancel),
      )]
    }
    const pair = h('button', { class: 'primary', textContent: 'Pair a device', disabled: !state.listening })
    pair.onclick = async () => renderNode(await window.wlink.node.openPairing())
    const copy = h('button', { textContent: 'Copy address' })
    copy.onclick = async () => {
      await window.wlink.node.copyAddress()
      copy.textContent = 'Copied'
    }
    return [card(
      'This node',
      row('Name', state.name),
      row('ID', h('span', { class: 'mono' }, state.id)),
      ...addresses.map((address, index) => row(index ? '' : 'Address', h('span', { class: 'mono' }, `${address}${port}`))),
      state.error && h('div', { class: 'error' }, state.error),
      h('div', { class: 'buttons' }, pair, copy),
    )]
  })

  nodeDevices.show(state.devices.map(device => [device.fingerprint, device.name, Math.round((Date.now() - (device.lastSeen ?? 0)) / 10_000), device.lastAction]), () => [card(
    'Paired devices',
    ...(state.devices.length
      ? state.devices.map((device) => {
          const online = !!device.lastSeen && Date.now() - device.lastSeen < 15_000
          const forget = h('button', { class: 'danger small', textContent: 'Forget' })
          forget.onclick = async () => {
            // eslint-disable-next-line no-alert
            if (confirm(`Forget ${device.name}? It loses access at once and must pair again with a new code.`))
              renderNode(await window.wlink.node.forget(device.fingerprint))
          }
          return h(
            'div',
            { class: 'device' },
            h('div', { class: 'who' }, h('div', {}, h('span', { class: online ? 'dot on' : 'dot' }), device.name), h('div', { class: 'small muted mono' }, `${device.id} · seen ${ago(device.lastSeen)}`)),
            forget,
          )
        })
      : [note('No device is paired yet.')]),
  )])

  nodeLive.show([state.telemetry], () => telemetryCards(state.telemetry, 'This PC'))

  // Progress, on every tab: transfers with a bar that fills, other work with a moving bar and the time so far.
  nodeTransfers.show([state.transfers], () => (state.transfers.length
    ? [card('Transfers', ...state.transfers.map((t: TransferView) => transferBlock({ ...t, label: `${t.label} ${t.direction === 'send' ? 'to' : 'from'} ${t.device}` })))]
    : []))
  nodeTasks.show([state.tasks.map(t => [t.id, t.label, t.detail, t.startedAt])], () => (state.tasks.length
    ? [card(
        state.tasks.length === 1 ? 'Working' : `Working (${state.tasks.length})`,
        ...state.tasks.map(task => h(
          'div',
          { class: 'progress' },
          h('div', { class: 'row' }, h('span', {}, task.label), elapsed(task.startedAt)),
          busyBar(),
          task.detail && h('div', { class: 'small muted mono job-title' }, task.detail),
        )),
      )]
    : []))

  // AI agent: what AI apps (through a paired PC) may use here.
  nodeAgent.show([state.settings], () => {
    const toggle = (label: string, key: NodeSwitch, hint?: string) => nodeToggle(state, nodeAgent, label, key, hint)
    return [
      card(
        'AI apps on paired PCs',
        note('Claude Code, or another AI app on a paired PC, works here through W-Link\'s tools: files, git, jobs, and (with Desktop access) this screen.'),
        ...toggle('AI Access', 'claudeAccess', 'AI apps may use the projects-and-jobs tools. It needs CPU/GPU Boost on (Manual > Jobs).'),
        ...toggle('Allow git push', 'allowPush', 'AI apps may push commits from a project here to its remote.'),
        !state.settings.boost && state.settings.claudeAccess && h('div', { class: 'error' }, 'CPU/GPU Boost is off, so AI apps have nothing to use: turn it on in Manual > Jobs.'),
      ),
      card(
        'AI sharing',
        ...toggle('Share this PC\'s AI models (Ollama)', 'shareAi', 'AI apps on paired PCs use this PC\'s Ollama models through W-Link\'s AI bridge.'),
      ),
    ]
  })
  const claudeJobs = state.jobs.filter(job => job.via === 'claude')
  nodeAgentJobs.show([claudeJobs.map(job => [job.id, job.state, job.exitCode, Math.round((Date.now() - (job.startedAt ?? job.queuedAt)) / 30_000)])], () => [card(
    'Jobs from AI',
    ...(claudeJobs.length
      ? claudeJobs.slice(0, 10).map((job) => {
          const cancel = h('button', { class: 'danger small', textContent: 'Cancel' })
          cancel.onclick = async () => renderNode(await window.wlink.node.cancelJob(job.id))
          return jobRow(job, job.state === 'running' || job.state === 'queued' ? [cancel] : [])
        })
      : [note('No AI app has run a job here yet.')]),
  )])

  // Manual: what people at paired PCs may do here by hand.
  nodeManualJobs.show([state.settings, state.remoteGpu], () => {
    const toggle = (label: string, key: NodeSwitch, hint?: string) => nodeToggle(state, nodeManualJobs, label, key, hint)
    return [card(
      'Sharing this PC',
      ...toggle('CPU/GPU Boost', 'boost', 'Paired devices may sync projects into the workspace and run jobs on this PC. The tools for AI apps use it too.'),
      ...toggle('Ask before each job', 'askBeforeJobs'),
      ...toggle('Share this GPU (Vulkan, experimental)', 'shareGpu', 'Experimental: some apps will not start or will draw wrongly. With Boost on, Vulkan apps on a paired PC may use this GPU: they run there, and their GPU work runs here (W-Link Remote GPU).'),
      state.remoteGpu.on && h('div', { class: state.remoteGpu.error ? 'error' : 'small' }, state.remoteGpu.error
        ?? (state.remoteGpu.running ? `GPU server on: ${state.remoteGpu.gpus.join(', ') || 'no GPU found'}${state.remoteGpu.clients ? ` · ${state.remoteGpu.clients} app${state.remoteGpu.clients === 1 ? '' : 's'} using it` : ''}` : 'GPU server starting…')),
      !state.settings.boost && state.settings.shareGpu && note('Turn on CPU/GPU Boost to share the GPU.'),
    )]
  })
  nodeDesktop.show([state.settings.desktopAccess, state.settings.adminWindows, state.desktop.admin, state.desktop.lastUse, state.desktop.live], () => [card(
    'Desktop access',
    ...nodeToggle(state, nodeDesktop, 'Share this desktop', 'desktopAccess', 'People at paired PCs (W-Link Client > Remote desktop) and AI apps may see this screen and click and type here. Every use is in the Log. Leave it off while you use this PC yourself.'),
    ...adminWindows(state),
    row('Last use', state.desktop.lastUse ? `${state.desktop.lastUse.device}: ${state.desktop.lastUse.what}, ${ago(state.desktop.lastUse.at)}` : 'never'),
    ...state.desktop.live.map((view) => {
      const end = h('button', { class: 'danger small', textContent: 'Disconnect' })
      end.onclick = async () => renderNode(await window.wlink.node.endLive(view.id))
      return h('div', { class: 'row' }, h('span', {}, h('span', { class: 'dot on' }), `${view.device} is watching this screen · `, elapsed(view.since)), end)
    }),
  )])

  nodeSettings.show([state.settings, state.update], () => {
    const toggle = (label: string, key: NodeSwitch, hint?: string) => nodeToggle(state, nodeSettings, label, key, hint)
    const allowIp = h('input', { type: 'text', value: state.settings.allowIp, placeholder: 'any private network address' })
    const portInput = h('input', { type: 'number', value: String(state.settings.port), min: '1024', max: '65535' })
    const vpn = h('input', { type: 'text', value: state.settings.vpnNetworks ?? '', placeholder: 'none, such as 10.6.0.0/24' })
    vpn.dataset.setting = 'vpnNetworks'
    const apply = h('button', { textContent: 'Apply' })
    apply.onclick = async () => {
      nodeSettings.reset()
      renderNode(await window.wlink.node.updateSettings({ allowIp: allowIp.value, port: Number(portInput.value), vpnNetworks: vpn.value }))
    }
    return [
      card(
        'This app',
        ...toggle('Start with Windows', 'startWithWindows', 'Starts in the notification area when you sign in, so paired PCs can reach this one.'),
        ...toggle('Keep running in the tray', 'keepInTray', 'Closing the window keeps the node running; open or exit it from its tray icon.'),
      ),
      card(
        'Limits',
        ...toggle('No limits', 'noLimits', 'Any number of jobs at once, no time limit on jobs, and no per-minute limits on paired devices: for several things at once, from AI apps, the client, and someone at this PC. Files have their own limit below; desktop actions have none.'),
      ),
      card(
        'Largest file',
        note('What paired PCs may send to this one or get from it. A sync leaves larger files out and says which.'),
        fileLimitForm(state.settings.maxFileMB, async (maxFileMB) => {
          nodeSettings.reset()
          renderNode(await window.wlink.node.updateSettings({ maxFileMB }))
        }),
      ),
      card(
        'Updates',
        h('div', { class: 'small mono' }, `W-Link Node ${state.update.version} · build ${state.update.build}`),
        ...toggle('Allow updates from paired devices', 'allowUpdates', state.update.canUpdate
          ? 'A paired device may send a new W-Link Node exe. It replaces this one and the node restarts; if the new one does not start, the old one comes back. Every update is in the Log.'
          : 'This node runs from source, so it cannot replace itself. Updates work in the W-Link Node exe.'),
        state.update.restarting && h('div', { class: 'error' }, `Restarting: ${state.update.restarting}.`),
        state.update.last && h('div', { class: state.update.last.ok ? 'small' : 'error' }, `Last ${state.update.last.mode}, ${new Date(state.update.last.at).toLocaleString()}: ${state.update.last.message}`),
        state.update.hasPrevious && note('The version from before the last update is kept next to the exe (.previous.exe).'),
      ),
      card(
        'Network',
        h('div', { class: 'small muted' }, 'Accept only this client address'),
        allowIp,
        h('div', { class: 'small muted' }, 'Port'),
        portInput,
        h('div', { class: 'small muted' }, 'VPN networks (WireGuard)'),
        vpn,
        note('Devices outside the home (W-Link on a phone, through your WireGuard server) connect from these addresses, as CIDR ranges. Leave it empty if your VPN gives them home-network addresses.'),
        h('div', { class: 'buttons' }, apply),
      ),
    ]
  })

  nodeWorkspace.show([state.workspace, state.settings.boost, state.jobObjects], () => {
    const open = h('button', { textContent: 'Open in Explorer' })
    open.onclick = () => void window.wlink.node.openWorkspace()
    const change = h('button', { textContent: 'Change…' })
    change.onclick = async () => {
      nodeWorkspace.reset()
      renderNode(await window.wlink.node.pickWorkspace())
    }
    return [card(
      'Workspace',
      !state.settings.boost && h('div', { class: 'error' }, 'CPU/GPU Boost is off. Turn it on in Settings to share this PC\'s CPU and GPU.'),
      h('div', { class: 'mono small' }, state.workspace.dir),
      row('Projects', String(state.workspace.projects)),
      state.workspace.freeGB !== undefined && row('Free space', `${state.workspace.freeGB} GB`),
      row('Job isolation', state.jobObjects ? 'Windows Job Objects' : state.jobObjects === false ? 'process tree (no Job Objects)' : 'preparing…'),
      state.workspace.error && h('div', { class: 'error' }, state.workspace.error),
      h('div', { class: 'buttons' }, open, change),
    )]
  })

  nodeJobs.show(state.jobs.map(job => [job.id, job.state, job.exitCode, Math.round((Date.now() - (job.startedAt ?? job.queuedAt)) / 30_000)]), () => [card(
    'Jobs',
    ...(state.jobs.length
      ? state.jobs.slice(0, 12).map((job) => {
          const active = job.state === 'running' || job.state === 'queued'
          const cancel = h('button', { class: 'danger small', textContent: 'Cancel' })
          cancel.onclick = async () => {
            nodeJobs.reset()
            renderNode(await window.wlink.node.cancelJob(job.id))
          }
          return jobRow(job, active ? [cancel] : [])
        })
      : [note('No jobs yet. Paired devices start them from W-Link Client or an AI app.')]),
  )])

  const wld = state.wlinkdev
  nodeWLinkDev.show([wld, state.settings.useWLinkDev, state.settings.remoteSessionSwitch], () => {
    const busy = !!wld.busy
    const runAs = h('input', { type: 'checkbox', checked: state.settings.useWLinkDev })
    runAs.onchange = async () => {
      nodeWLinkDev.reset()
      renderNode(await window.wlink.node.updateSettings({ useWLinkDev: runAs.checked }))
    }
    const last = wld.last
    // The W-Link account toggle: on creates WLinkDev (installing the SYSTEM helper the first time), off removes it.
    // In the WLinkDev session (or returning from it) the account and the remote switch are managed from the owner's account.
    const sessionHere = wld.session === 'in' || wld.session === 'returning'
    const account = h('input', { type: 'checkbox', checked: wld.account, disabled: busy || !!wld.accountBusy || sessionHere })
    account.onchange = async () => {
      if (!account.checked) {
        // eslint-disable-next-line no-alert
        if (!confirm('Remove the W-Link account? This deletes the WLinkDev account, its profile folder, the agent, and its task. Jobs go back to running as you.')) {
          account.checked = true
          return
        }
      }
      else if (!wld.helperInstalled) {
        // eslint-disable-next-line no-alert
        if (!confirm('Create the W-Link account? The first time, Windows asks for administrator approval once to install the W-Link helper. After that, W-Link manages the account in the background.')) {
          account.checked = false
          return
        }
      }
      nodeWLinkDev.reset()
      renderNode(await window.wlink.node.setAccount(account.checked).catch(() => window.wlink.node.state()))
    }
    // A dry run: lists what setting up the account does, and changes nothing.
    const preview = h('button', { textContent: 'Preview steps', disabled: busy || !!wld.accountBusy })
    preview.onclick = async () => {
      nodeWLinkDev.reset()
      renderNode(await window.wlink.node.wlinkdev('preview'))
    }
    // The SYSTEM helper stays installed while the account is off (so turning it on needs no prompt); this removes it.
    const removeHelper = h('button', { class: 'danger', textContent: 'Remove the W-Link helper…', disabled: busy || !!wld.accountBusy })
    removeHelper.onclick = async () => {
      // eslint-disable-next-line no-alert
      if (!confirm('Remove the W-Link helper? It deletes the helper\'s scheduled task and folder. Windows asks for administrator approval. Turning the W-Link account on again would ask once more.'))
        return
      nodeWLinkDev.reset()
      renderNode(await window.wlink.node.removeHelper().catch(() => window.wlink.node.state()))
    }
    // In the WLinkDev session: give the PC back to its owner (no more automatic WLinkDev sign-in; WLinkDev signs out).
    const returnButton = h('button', { class: 'danger', textContent: 'Return this PC to its owner…', disabled: busy || !!wld.switching })
    returnButton.onclick = async () => {
      // eslint-disable-next-line no-alert
      if (!confirm('Return this PC to its owner? Windows stops signing in to WLinkDev and signs it out now (its open apps close). The PC then shows the sign-in screen, and the node answers again once the owner signs in.'))
        return
      returnButton.disabled = true
      nodeWLinkDev.reset()
      renderNode(await window.wlink.node.returnToOwner().catch(() => window.wlink.node.state()))
    }
    // A return waiting for the next restart: sign WLinkDev out now, or keep the PC in WLinkDev after all.
    const signOutNow = h('button', { class: 'danger', textContent: 'Sign WLinkDev out now…', disabled: busy || !!wld.switching })
    signOutNow.onclick = async () => {
      // eslint-disable-next-line no-alert
      if (!confirm('Sign WLinkDev out now? Its open apps close, and the PC shows the sign-in screen for its owner.'))
        return
      signOutNow.disabled = true
      nodeWLinkDev.reset()
      renderNode(await window.wlink.node.returnToOwner(true).catch(() => window.wlink.node.state()))
    }
    const rearm = h('button', { textContent: 'Keep the PC in WLinkDev', disabled: busy || !!wld.switching })
    rearm.onclick = async () => {
      rearm.disabled = true
      nodeWLinkDev.reset()
      renderNode(await window.wlink.node.rearm().catch(() => window.wlink.node.state()))
    }
    // The WLinkDev session: hand this PC to WLinkDev, so the client works in that account's own desktop.
    const switchButton = h('button', { class: 'primary', textContent: 'Switch this PC to WLinkDev…', disabled: busy || !wld.canSwitch || !!wld.switching })
    switchButton.onclick = async () => {
      // eslint-disable-next-line no-alert
      if (!confirm('Switch this PC to WLinkDev? Windows signs you out now (open apps close; save your work first), then signs in to WLinkDev, and W-Link Node runs there. To get the PC back, sign in to your account here; WLinkDev stays signed in behind you.'))
        return
      switchButton.disabled = true
      nodeWLinkDev.reset()
      renderNode(await window.wlink.node.switchSession().catch(() => window.wlink.node.state()))
    }
    const remote = h('input', { type: 'checkbox', checked: state.settings.remoteSessionSwitch })
    remote.dataset.setting = 'remoteSessionSwitch'
    remote.onchange = async () => {
      nodeWLinkDev.reset()
      renderNode(await window.wlink.node.updateSettings({ remoteSessionSwitch: remote.checked }))
    }
    return [card(
      'W-Link account',
      note('A dedicated local administrator (WLinkDev) that runs W-Link jobs, so builds and installers can change the system without using your own account. Turning it on creates the account in the background.'),
      !sessionHere && h('label', { class: 'toggle' }, 'W-Link account (WLinkDev)', account),
      row('Status', wld.account ? (wld.active ? 'on · jobs run as WLinkDev' : wld.agent?.running ? 'on · jobs run as you (switch below)' : 'on · agent starting…') : 'off · jobs run as you'),
      wld.account && row('Agent', wld.agent?.running ? `running as ${wld.agent.user}${wld.agent.elevated ? ' (elevated)' : ''}` : (wld.agent?.error ?? 'checking…')),
      wld.helperInstalled && note('W-Link helper installed: the account is managed without a prompt.'),
      wld.account && h('label', { class: 'toggle' }, 'Run jobs as WLinkDev', runAs),
      wld.session === 'in' && row('Session', 'this node runs in the WLinkDev account'),
      wld.session === 'returning' && row('Session', 'goes back to its owner at the next restart'),
      wld.session === 'elsewhere' && row('Session', 'the node in the WLinkDev account serves this PC'),
      !sessionHere && h('label', { class: 'toggle' }, 'Let paired devices manage the account and switch this PC to WLinkDev', remote),
      wld.accountBusy && note(wld.accountBusy),
      wld.accountError && h('div', { class: 'error' }, wld.accountError),
      wld.accountNote && note(wld.accountNote),
      wld.switching && note(wld.switching),
      wld.switchError && h('div', { class: 'error' }, wld.switchError),
      last && h('div', { class: last.ok ? 'small muted' : 'error' }, `${last.kind === 'preview' ? 'Setup would' : last.kind === 'setup' ? 'Setup' : 'Removal'}${last.ok ? (last.kind === 'preview' ? ':' : ' finished.') : ` failed: ${last.error}`}`),
      last && last.steps.length > 0 && h('ol', { class: 'steps small' }, ...last.steps.map(step => h('li', {}, step))),
      (wld.canSwitch || (!wld.account && wld.session !== 'in' && wld.session !== 'returning') || wld.session === 'in' || wld.session === 'returning') && h(
        'div',
        { class: 'buttons' },
        ...(wld.session === 'in' ? [returnButton] : []),
        ...(wld.session === 'returning' ? [signOutNow, rearm] : []),
        ...(wld.canSwitch ? [switchButton] : []),
        ...(!wld.account && wld.session !== 'in' && wld.session !== 'returning' ? [preview] : []),
        ...(!wld.account && wld.helperInstalled ? [removeHelper] : []),
      ),
    )]
  })

  nodeTools.show([state.toolchain], () => {
    const refresh = h('button', { textContent: 'Check again' })
    refresh.onclick = async () => {
      refresh.disabled = true
      refresh.textContent = 'Checking…'
      nodeTools.reset()
      renderNode(await window.wlink.node.refreshTools())
    }
    const tools = state.toolchain ?? []
    const found = tools.filter(tool => tool.found)
    return [card(
      'Toolchain',
      !state.toolchain && note('Checking installed tools…'),
      ...found.map(tool => h('div', { class: 'row' }, h('span', {}, tool.name), h('span', { class: 'mono small' }, tool.version ?? 'found'))),
      ...found.filter(tool => tool.note).map(tool => note(`${tool.name}: ${tool.note}`)),
      tools.length > found.length && note(`Not found: ${tools.filter(tool => !tool.found).map(tool => tool.name).join(', ')}`),
      h('div', { class: 'buttons' }, refresh),
    )]
  })
}

let auditFilter = ''
let auditEntries: Array<Record<string, string>> = []

/** The audit log tab: newest first, with a filter. Reloads every few seconds while it is open. */
async function loadAudit(force = false) {
  if (!force && nodeTabs.current !== 'Log')
    return
  auditEntries = await window.wlink.node.audit().catch(() => auditEntries)
  renderAudit()
}

function renderAudit() {
  const needle = auditFilter.toLowerCase()
  const shown = auditEntries.filter(e => !needle || JSON.stringify(e).toLowerCase().includes(needle)).slice(0, 200)
  nodeAudit.show([shown, auditFilter === '' ? 0 : 1], () => {
    const filter = h('input', { type: 'text', value: auditFilter, placeholder: 'Filter: device, action, project…' })
    filter.oninput = () => {
      auditFilter = filter.value
      const focus = document.activeElement === filter
      renderAudit()
      if (focus) {
        const again = document.querySelector<HTMLInputElement>('input[placeholder^="Filter"]')
        again?.focus()
        again?.setSelectionRange(again.value.length, again.value.length)
      }
    }
    const openFile = h('button', { textContent: 'Show file' })
    openFile.onclick = () => void window.wlink.node.openAudit()
    return [card(
      'Audit log',
      filter,
      ...(shown.length
        ? shown.map(e => h(
            'div',
            { class: 'audit' },
            h('div', { class: 'row' }, h('span', { class: 'mono small' }, e.action ?? ''), h('span', { class: 'small muted' }, new Date(e.at ?? 0).toLocaleString())),
            (e.device || e.detail) && h('div', { class: 'small mono audit-detail' }, [e.device, e.detail].filter(Boolean).join(' · ')),
          ))
        : [note(auditEntries.length ? 'Nothing matches.' : 'No entries yet.')]),
      h('div', { class: 'buttons' }, openFile),
    )]
  })
}

function nodeFooter(): Child[] {
  const stop = h('button', { class: 'danger', textContent: 'Stop all' })
  stop.title = 'Cancel every job, and close port forwards, live views, and pairing at once'
  stop.onclick = async () => {
    nodeJobs.reset()
    renderNode(await window.wlink.node.stopAll())
  }
  const exit = h('button', { textContent: 'Exit' })
  exit.onclick = () => void window.wlink.quit()
  return [stop, h('span', { class: 'small muted' }, 'Paired devices only'), exit]
}

// ---------------- Client ----------------

const clientPair = new Section()
const clientNode = new Section()
const clientAi = new Section()
const clientTelemetry = new Section()
const clientUpdate = new Section()
const clientApp = new Section()
const bridgeCalls = h('span')
const bridgeTarget = h('span')
const clientModels = new Section()
const bridgeLast = h('div', { class: 'small muted mono' })
let pairingAnother = false
let pairBusy = false

function pairCard(state: ClientState): HTMLElement {
  const address = h('input', { type: 'text', placeholder: '192.168.1.20' })
  const code = h('input', { type: 'text', class: 'code-input', placeholder: '000 000', maxLength: 7, inputMode: 'numeric' })
  const error = h('div', { class: 'error' }, state.error ?? '')
  const pair = h('button', { class: 'primary', textContent: 'Pair' })
  const submit = async () => {
    if (pairBusy)
      return
    pairBusy = true
    pair.disabled = true
    pair.textContent = 'Pairing…'
    error.textContent = ''
    const next = await window.wlink.client.pair(address.value, code.value)
    pairBusy = false
    if (!next.error) {
      pairingAnother = false
      clientPair.reset()
      clientNode.reset()
      renderClient(next)
      return
    }
    error.textContent = next.error
    pair.disabled = false
    pair.textContent = 'Pair'
  }
  pair.onclick = submit
  code.onkeydown = (event) => {
    if (event.key === 'Enter')
      void submit()
  }
  const buttons: Child[] = [pair]
  if (state.nodes.length) {
    const cancel = h('button', { textContent: 'Cancel' })
    cancel.onclick = () => {
      pairingAnother = false
      clientPair.reset()
      renderClient(state)
    }
    buttons.push(cancel)
  }
  // Nodes on the LAN (mDNS): a click fills in the address. Compare the ID with the node's window.
  const found = h('div', { class: 'found' })
  const find = h('button', { class: 'small', textContent: 'Find nodes' })
  const search = async () => {
    find.disabled = true
    find.textContent = 'Searching…'
    const nodes = await window.wlink.client.discover().catch(() => [])
    find.disabled = false
    find.textContent = 'Find nodes'
    found.replaceChildren(...(nodes.length
      ? nodes.map((node) => {
          const pick = h('button', { class: 'found-node' }, h('span', {}, `${node.name}${node.paired ? ' (paired)' : ''}`), h('span', { class: 'mono small muted' }, `${node.address} · ${node.id}`))
          pick.onclick = () => {
            address.value = node.address
            code.focus()
          }
          return pick
        })
      : [note('No node answered. Enter its address instead.')]))
  }
  find.onclick = () => void search()
  void search()
  // Or no typing at all: a copy of W-Link Node that pairs with this PC by itself.
  const testing = h('input', { type: 'checkbox' })
  const make = h('button', { textContent: 'Make a pre-paired Node exe…' })
  make.onclick = async () => {
    make.disabled = true
    renderClient(await window.wlink.client.makeNode(testing.checked))
    make.disabled = false
  }
  return card(
    'Pair with a node',
    note('On the stronger PC, open W-Link Node and press "Pair a device". Pick it below (or enter its address) and type the 6-digit code it shows.'),
    h('div', { class: 'row' }, h('span', {}, 'Nodes on this network'), find),
    found,
    h('div', { class: 'small muted' }, 'Node address'),
    address,
    h('div', { class: 'small muted' }, 'Pairing code'),
    code,
    h('div', { class: 'buttons' }, ...buttons),
    error,
    h('div', { class: 'separator' }),
    note('No typing: make a copy of W-Link Node that pairs with this PC by itself. Copy it to the other PC and run it while W-Link Client is open here, on the same network.'),
    h('label', { class: 'toggle' }, 'Testing setup (Boost, AI Access, desktop access, updates and No limits on; no approvals)', testing),
    h('div', { class: 'buttons' }, make),
    ...inviteNotes(state),
    h('div', { class: 'small muted' }, `This PC: ${state.name} · ID ${state.id}`),
  )
}

/** Pre-paired nodes still to come, and what happened last. */
function inviteNotes(state: ClientState): Child[] {
  return [
    state.invites.note && note(state.invites.note),
    state.invites.waiting.length > 0 && h('div', { class: 'progress' }, h('div', { class: 'small' }, `Waiting for ${state.invites.waiting.length === 1 ? 'a pre-paired Node' : `${state.invites.waiting.length} pre-paired Nodes`} to start on the network…`), busyBar()),
  ]
}

/** A switch of the client's development helpers (notifications, automatic forwards). */
function devToggle(label: string, key: 'notify' | 'autoForward', checked: boolean, hint: string, section: Section) {
  const box = h('input', { type: 'checkbox', checked })
  box.dataset.setting = key
  box.onchange = async () => {
    section.reset()
    renderClient(await window.wlink.client.dev({ kind: 'prefs', [key]: box.checked }))
  }
  return [h('label', { class: 'toggle' }, label, box), note(hint)]
}

function renderClient(state: ClientState) {
  renderClientCompact(state)
  askFileLimit(state.app.maxFileMB, async maxFileMB => renderClient(await window.wlink.client.setAppPrefs({ maxFileMB })))
  const selected = state.selected
  if (!selected)
    setPill('Not paired', '')
  else if (selected.reachable)
    setPill(`Connected · ${selected.name}`, 'good')
  else
    setPill(selected.telemetry ? 'Node not reachable' : 'Connecting…', selected.error ? 'warn' : '')

  const showPairForm = !state.nodes.length || pairingAnother
  clientPair.show([showPairForm, state.nodes.length], () => (showPairForm ? [pairCard(state)] : []))

  // The node card comes first: which node is in use, and switching between nodes, without scrolling.
  clientNode.show([state.nodes.map(node => [node.fingerprint, node.selected, node.reachable, node.loaded, node.canWake]), selected?.reachable, selected?.error, showPairForm, state.invites, !!state.nodeUpdate.busy, selected?.telemetry?.node?.account?.on, selected?.telemetry?.node?.session, !!selected?.telemetry?.android], () => {
    if (!selected)
      return []
    // The W-Link account and the WLinkDev session exist on Windows nodes only.
    const android = !!selected.telemetry?.android
    const picker = h('select', { className: 'node-picker' })
    for (const node of state.nodes)
      picker.append(h('option', { value: node.fingerprint, selected: node.selected, textContent: `${node.reachable ? '●' : '○'} ${node.name} · ${node.url.replace(/^https:\/\//, '')}${node.loaded.length ? ` · ${node.loaded.join(', ')}` : ''}` }))
    picker.onchange = async () => {
      clientNode.reset()
      clientTelemetry.reset()
      renderClient(await window.wlink.client.select(picker.value))
    }
    // Wake-on-LAN, when the node does not answer and its network address was learned while it was on.
    const current = state.nodes.find(node => node.selected)
    const wake = !selected.reachable && current?.canWake ? h('button', { class: 'primary', textContent: 'Wake node' }) : undefined
    if (wake) {
      wake.onclick = async () => {
        wake.disabled = true
        renderClient(await window.wlink.client.wake(current!.fingerprint))
      }
    }
    const another = h('button', { textContent: 'Pair another', disabled: showPairForm })
    another.onclick = () => {
      pairingAnother = true
      renderClient(state)
    }
    const phone = h('button', { textContent: 'Pair a phone…', disabled: !selected.reachable || !!state.nodeUpdate.busy })
    phone.title = 'Opens pairing on the node and shows its code here, for W-Link on your phone'
    phone.onclick = async () => {
      phone.disabled = true
      clientNode.reset()
      renderClient(await window.wlink.client.pairPhone())
    }
    const accountOn = !!selected.telemetry?.node?.account?.on
    const accountButton = h('button', { textContent: accountOn ? 'Remove W-Link account on node…' : 'Set up W-Link account on node…', disabled: !selected.reachable || !!state.nodeUpdate.busy })
    accountButton.title = accountOn ? 'Remove the WLinkDev account from the node PC' : 'Create the WLinkDev account on the node PC in the background (it must allow it)'
    accountButton.onclick = async () => {
      // eslint-disable-next-line no-alert
      if (!confirm(accountOn
        ? `Remove the W-Link account from ${selected.name}? It deletes the WLinkDev account there; jobs go back to running as its user.`
        : `Set up the W-Link account on ${selected.name}? It creates the WLinkDev administrator account on that PC in the background. The node must allow it (W-Link account manageable by paired devices).`))
        return
      accountButton.disabled = true
      clientNode.reset()
      renderClient(await window.wlink.client.switchNodeAccount(!accountOn))
    }
    const session = selected.telemetry?.node?.session
    const inSession = session === 'in' || session === 'returning'
    const toWLinkDev = h('button', {
      textContent: session === 'returning' ? 'Keep node in WLinkDev' : session === 'in' ? 'Return node to its owner…' : 'Switch node to WLinkDev…',
      disabled: !selected.reachable || !!state.nodeUpdate.busy,
    })
    toWLinkDev.title = session === 'returning'
      ? 'Undo the return: the node PC keeps signing in to WLinkDev'
      : session === 'in'
        ? 'Stop the automatic WLinkDev sign-in; the PC goes back to its owner at its next restart'
        : 'Sign the node PC\'s user out and run the node in its WLinkDev account'
    toWLinkDev.onclick = async () => {
      if (session === 'returning') {
        toWLinkDev.disabled = true
        clientNode.reset()
        renderClient(await window.wlink.client.rearmNode())
        return
      }
      if (session === 'in') {
        // eslint-disable-next-line no-alert
        if (!confirm(`Return ${selected.name} to its owner? It stops signing in to WLinkDev. WLinkDev stays signed in and the node keeps answering until that PC restarts; then it shows its owner's sign-in screen.`))
          return
        toWLinkDev.disabled = true
        clientNode.reset()
        renderClient(await window.wlink.client.returnNodeToOwner(false))
        return
      }
      // eslint-disable-next-line no-alert
      if (!confirm(`Switch ${selected.name} to WLinkDev? Whoever uses that PC is signed out (open apps close), then it signs in to WLinkDev and the node runs there. The node must allow it (WLinkDev set up, updates and remote switching on).`))
        return
      toWLinkDev.disabled = true
      clientNode.reset()
      renderClient(await window.wlink.client.switchNodeSession())
    }
    const forget = h('button', { class: 'danger', textContent: 'Forget this node' })
    forget.onclick = async () => {
      // eslint-disable-next-line no-alert
      if (confirm(`Forget ${selected.name}? This PC and the node both drop the pairing. You need a new code to pair again.`)) {
        clientNode.reset()
        clientTelemetry.reset()
        renderClient(await window.wlink.client.forget(picker.value))
      }
    }
    return [card(
      state.nodes.length > 1 ? `Node (${state.nodes.length} paired)` : 'Node',
      state.nodes.length > 1 ? picker : row('Name', selected.name),
      row('Address', h('span', { class: 'mono' }, selected.url.replace(/^https:\/\//, ''))),
      row('ID', h('span', { class: 'mono' }, selected.id)),
      row('Link', selected.reachable ? 'connected (mTLS 1.3, pinned)' : (selected.error ?? 'connecting…')),
      h('div', { class: 'buttons' }, ...(wake ? [wake] : []), another, phone, ...(inSession || android ? [] : [accountButton]), ...(android ? [] : [toWLinkDev]), forget),
      ...inviteNotes(state),
    )]
  })

  // Call counts change often; they update in place so the port field keeps what the user is typing.
  const bridge = state.bridge
  clientAi.show([!!selected, bridge.enabled, bridge.port, bridge.listening, bridge.error, bridge.autoRoute, bridge.fallbackLocal, state.nodes.length], () => {
    if (!selected)
      return []
    const enabled = h('input', { type: 'checkbox', checked: bridge.enabled })
    const autoRoute = h('input', { type: 'checkbox', checked: bridge.autoRoute })
    const fallback = h('input', { type: 'checkbox', checked: bridge.fallbackLocal })
    autoRoute.dataset.setting = 'autoRoute'
    fallback.dataset.setting = 'fallbackLocal'
    const port = h('input', { type: 'number', value: String(bridge.port), min: '1024', max: '65535' })
    const apply = h('button', { textContent: 'Apply' })
    const applyBridge = async () => {
      clientAi.reset()
      renderClient(await window.wlink.client.setBridge({ enabled: enabled.checked, autoRoute: autoRoute.checked, fallbackLocal: fallback.checked, port: Number(port.value) }))
    }
    apply.onclick = applyBridge
    enabled.onchange = applyBridge
    autoRoute.onchange = applyBridge
    fallback.onchange = applyBridge
    const copy = h('button', { textContent: 'Copy address' })
    copy.onclick = async () => {
      await window.wlink.client.copyBridgeUrl()
      copy.textContent = 'Copied'
    }
    return [card(
      'AI',
      h('label', { class: 'toggle' }, 'Use the node\'s models on this PC', enabled),
      state.nodes.length > 1 && h('label', { class: 'toggle' }, 'Send each model to the node that has it loaded', autoRoute),
      h('label', { class: 'toggle' }, 'Fall back to this PC\'s Ollama when no node answers', fallback),
      note('Ollama and OpenAI-compatible address for apps on this PC:'),
      h('div', { class: 'mono' }, `http://127.0.0.1:${bridge.port}/v1/`),
      row('Status', bridge.enabled ? (bridge.listening ? 'on' : (bridge.error ?? 'stopped')) : 'off'),
      row('Calls', bridgeCalls),
      row('Last answered by', bridgeTarget),
      bridgeLast,
      h('div', { class: 'small muted' }, 'Port'),
      port,
      h('div', { class: 'buttons' }, apply, copy),
    )]
  })
  bridgeCalls.textContent = `${bridge.ok} ok · ${bridge.failed} failed`
  bridgeTarget.textContent = bridge.lastTarget ?? '—'

  // The node's models and how each fits its GPU memory (VRAM-fit warning).
  const vram = selected?.telemetry?.gpus[0]?.memoryTotalMB
  clientModels.show([state.models, vram], () => {
    if (!selected || !state.models.length)
      return []
    const label: Record<string, string> = { fits: 'fits VRAM', tight: 'tight', spills: 'spills to RAM', unknown: '?' }
    const tone: Record<string, string> = { fits: 'good', tight: 'warn', spills: 'bad', unknown: '' }
    const spilling = state.models.filter(m => m.fit === 'spills')
    return [card(
      `Models on ${selected.name}`,
      vram !== undefined && note(`GPU memory: ${gb(vram)} GB. A model larger than that runs partly from system RAM, much slower.`),
      ...state.models.map(m => h(
        'div',
        { class: 'job' },
        h('div', { class: 'who' }, h('div', { class: 'mono small job-title' }, m.name), h('div', { class: 'small muted' }, `${gb(m.sizeMB)} GB${m.parameters ? ` · ${m.parameters}` : ''}${m.quantization ? ` · ${m.quantization}` : ''}`)),
        h('span', { class: `pill ${tone[m.fit]}` }, label[m.fit]),
      )),
      spilling.length > 0 && h('div', { class: 'error' }, `${spilling.map(m => m.name).join(', ')} will not fit in ${gb(vram ?? 0)} GB of VRAM.`),
    )]
  })
  bridgeLast.textContent = bridge.last ?? ''

  clientTelemetry.show([selected?.telemetry], () => (selected ? telemetryCards(selected.telemetry, 'Node PC') : []))

  // Node updates: send a new W-Link Node exe, or go back to the previous one.
  const nodeInfo = selected?.telemetry?.node
  const upd = state.nodeUpdate
  clientUpdate.show([!!selected, nodeInfo?.version, nodeInfo?.build, nodeInfo?.allowUpdates, nodeInfo?.canUpdate, upd.busy, upd.result, upd.error, upd.sent, !!selected?.telemetry?.android], () => {
    if (!selected || !nodeInfo)
      return []
    const allowed = !!nodeInfo.allowUpdates && !!nodeInfo.canUpdate
    const android = !!selected.telemetry?.android
    const send = h('button', { textContent: 'Send Node update…', disabled: !allowed || !!upd.busy })
    send.title = android ? 'The W-Link Node APK to install on the device' : 'The W-Link Node exe to run on that PC'
    send.dataset.action = 'node-update'
    send.onclick = async () => {
      clientUpdate.reset()
      renderClient(await window.wlink.client.updateNode())
    }
    const back = h('button', { textContent: 'Go back to previous', disabled: !allowed || !!upd.busy })
    back.onclick = async () => {
      // eslint-disable-next-line no-alert
      if (confirm(`Restart ${selected.name} with the version it ran before its last update?`)) {
        clientUpdate.reset()
        renderClient(await window.wlink.client.rollbackNode())
      }
    }
    return [card(
      'Node version',
      row('Running', h('span', { class: 'mono' }, `${nodeInfo.version ?? '?'} · build ${nodeInfo.build ?? '?'}`)),
      !allowed && note(nodeInfo.canUpdate === false
        ? android ? 'This W-Link Node cannot be updated from here yet: install the new APK once with adb (or on the device).' : 'This node runs from source and cannot be updated over the link.'
        : android ? 'To send updates, turn on "Allow updates" in W-Link Node on the device.'
        : 'To send updates, turn on "Allow updates from paired devices" in W-Link Node > Settings on that PC.'),
      upd.busy && (upd.total
        ? transferBlock({ label: upd.busy, bytes: upd.sent ?? 0, totalBytes: upd.total })
        : h('div', { class: 'progress' }, h('div', { class: 'small' }, upd.busy), busyBar())),
      upd.result && h('div', { class: 'small' }, upd.result),
      upd.error && h('div', { class: 'error' }, upd.error),
      h('div', { class: 'buttons' }, send, !android && back),
    )]
  })

  const nodeBytes = selected?.telemetry?.node?.maxFileBytes
  const nodeLimit = nodeBytes && nodeBytes / 2 ** 20
  clientApp.show([state.app, state.offload, state.selected?.name, state.dev.notify, nodeLimit], () => {
    const off = state.offload
    const onBox = h('input', { type: 'checkbox', checked: off.on })
    onBox.dataset.setting = 'offload'
    const tools = h('input', { type: 'text', value: off.tools.join(', '), placeholder: 'ffmpeg, blender, python' })
    const apply = h('button', { textContent: 'Apply' })
    const save = async () => {
      clientApp.reset()
      renderClient(await window.wlink.client.setOffload({ on: onBox.checked, tools: tools.value }))
    }
    onBox.onchange = () => void save()
    apply.onclick = () => void save()
    const last = off.lastRun
    const offloadCard = card(
      'Offload to the node',
      note('Run tools on the node\'s CPU and GPU when you start them on this PC: in a terminal, a script, or another app. The current folder goes to the node, the tool runs there, its output shows here, and new or changed files come back. If the node cannot run it, the tool runs on this PC as usual. No DLLs: small stand-ins named after the tools come first on your PATH (new terminals see them).'),
      h('label', { class: 'toggle' }, `Offload to ${state.selected?.name ?? 'the node'}`, onBox),
      h('div', { class: 'small muted' }, 'Tools (program names)'),
      h('div', { class: 'inline' }, tools, apply),
      off.on && row('Stand-ins', off.installed ? h('span', { class: 'mono small' }, off.folder) : 'not in place'),
      last && row('Last', last.fallback ? `${last.tool}: ran here (${last.fallback})` : `${last.tool} on ${last.node}: exit ${last.exitCode}, ${last.seconds.toFixed(1)} s, ${last.back} file(s) back`),
      off.error && h('div', { class: 'error' }, off.error),
      note('Any command, any folder: node out/wlink-run.cjs -- <command> (W-Link\'s command line).'),
    )
    const toggle = (label: string, key: 'startWithWindows' | 'keepInTray', hint: string) => {
      const box = h('input', { type: 'checkbox', checked: state.app[key] })
      box.dataset.setting = key
      box.onchange = async () => {
        clientApp.reset()
        renderClient(await window.wlink.client.setAppPrefs({ [key]: box.checked }))
      }
      return [h('label', { class: 'toggle' }, label, box), note(hint)]
    }
    const fileLimitCard = card(
      'Largest file',
      note(`What this PC sends to nodes or takes from them. A sync leaves larger files out and says which.${nodeLimit ? ` ${selected!.name} takes files up to ${fileLimitText(nodeLimit)}, set there.` : ''}`),
      fileLimitForm(state.app.maxFileMB, async (maxFileMB) => {
        clientApp.reset()
        renderClient(await window.wlink.client.setAppPrefs({ maxFileMB }))
      }),
    )
    return [offloadCard, fileLimitCard, card(
      'This app',
      ...toggle('Start with Windows', 'startWithWindows', 'Starts in the notification area when you sign in: the AI bridge, the AI Switch, and pre-paired nodes keep working.'),
      ...toggle('Keep running in the tray', 'keepInTray', 'Closing the window keeps W-Link Client running; open or exit it from its tray icon.'),
      ...devToggle('Notify me', 'notify', state.dev.notify, 'A Windows notification when a job you (or an AI app, through this PC) started on the node ends, when a dev server it starts is forwarded here, and when live sync finds a conflict. Click it to open the job\'s output or the server.', clientApp),
    )]
  })

  clientTabs.setVisible(!!selected)
  if (selected) {
    renderBoost(state)
    renderFiles(state)
    renderClaude(state)
    renderAgentJobs(state)
    renderSpeed(state)
    clientDesktop.show(['built once'], () => [card('Live view', liveView!.element)])
    liveView!.update(state)
    showLiveView()
    renderRdp(state)
  }
}

const clientBoost = new Section()
const clientRun = new Section()
const clientJobs = new Section()
const clientForwards = new Section()
const clientRemoteGpu = new Section()
const clientSpeed = new Section()
const clientClaude = new Section()
const clientAgentJobs = new Section()
const clientDesktop = new Section()
const clientRdp = new Section()
const boostStatus = h('div', { class: 'small' })
const boostProgress = h('div')
const logView = h('pre', { class: 'log' })
let currentProject = ''
let runOnDesktop = false
let currentProfile = 'custom'
let selectedJob = ''
let logOffset = 0
let logBusy = false

/** Polls the selected job's log and appends new output. */
async function pollLog(): Promise<void> {
  if (!selectedJob || logBusy || clientTabs.current !== 'Projects & jobs')
    return
  logBusy = true
  try {
    const part = await window.wlink.client.jobLog(selectedJob, logOffset)
    if (part.text) {
      logView.textContent = (logView.textContent + part.text).slice(-200_000)
      logView.scrollTop = logView.scrollHeight
    }
    logOffset = part.offset
  }
  catch {}
  finally {
    logBusy = false
  }
}

function selectJob(id: string) {
  selectedJob = id
  logOffset = 0
  logView.textContent = ''
  clientJobs.reset()
  void pollLog()
}

// ---------------- Files: sending, getting and deleting by hand ----------------

const clientFiles = new Section()
const clientFilesProgress = new Section()
const clientFilesList = new Section()
/** Where the page is, and what is there. */
const filesAt = { node: '', project: '', folder: '', chosen: new Set<string>(), entries: undefined as DirEntry[] | undefined, error: '', seen: -1, load: 0 }

async function loadFiles(state: ClientState): Promise<void> {
  const load = ++filesAt.load
  const { node, project, folder } = filesAt
  let entries: DirEntry[] = []
  let error = ''
  try {
    entries = await window.wlink.client.files.list(node, project, folder)
  }
  catch (caught) {
    // The first thing sent makes the project "Files"; until then it is simply empty.
    if (state.boost.projects.includes(project))
      error = String((caught as Error).message).replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, '')
  }
  // Another folder was opened meanwhile.
  if (load !== filesAt.load)
    return
  // A folder of an older node, or one just named: it is there as soon as something is in it.
  filesAt.error = /is not a folder/.test(error) ? '' : error
  filesAt.entries = entries
  for (const name of filesAt.chosen) {
    if (!entries.some(entry => entry.name === name))
      filesAt.chosen.delete(name)
  }
  renderFiles(await window.wlink.client.state())
}

function openFiles(state: ClientState, change: { project?: string, folder?: string }): void {
  Object.assign(filesAt, change)
  filesAt.chosen.clear()
  filesAt.entries = undefined
  filesAt.error = ''
  renderFiles(state)
  void loadFiles(state)
}

function renderFiles(state: ClientState): void {
  const node = state.nodes.find(n => n.selected)
  const files = state.files
  const boost = state.selected?.telemetry?.node?.boost
  const usable = !!node && !!state.selected?.reachable && !!boost
  if (node && node.fingerprint !== filesAt.node) {
    Object.assign(filesAt, { node: node.fingerprint, project: 'Files', folder: '', entries: undefined, error: '', seen: -1 })
    filesAt.chosen.clear()
  }
  if (usable && filesAt.seen !== files.changes && clientTabs.current === 'Files') {
    filesAt.seen = files.changes
    void loadFiles(state)
  }
  const { project, folder } = filesAt
  const chosen = [...filesAt.chosen]
  const act = (work: () => Promise<ClientState>) => async () => {
    const working = work()
    renderClient(await window.wlink.client.state())
    renderClient(await working)
  }
  const api = window.wlink.client.files

  clientFiles.show([node?.fingerprint, usable, boost, state.boost.projects, project, folder, !!files.busy, files.ask], () => {
    if (!node)
      return [card('Files', note('Pair with a node first.'))]
    if (!usable)
      return [card('Files', state.selected?.reachable
        ? h('div', { class: 'error' }, state.selected.telemetry?.android ? 'Files & jobs are off on that device: turn them on in W-Link Node there.' : 'CPU/GPU Boost is off on that PC. Turn it on in W-Link Node > Manual > Jobs: it covers files, too.')
        : note(`${node.name} does not answer right now.`))]
    if (files.ask) {
      const { taken } = files.ask
      const choice = (label: string, how: 'replace' | 'both' | 'cancel', cls = '') => {
        const button = h('button', { class: cls, textContent: label })
        button.onclick = act(() => api.answer(how))
        return button
      }
      return [card(
        'Already there',
        h('div', {}, `${taken.slice(0, 5).join(', ')}${taken.length > 5 ? ` and ${taken.length - 5} more` : ''} ${taken.length === 1 ? 'is' : 'are'} already in this folder on ${node.name}.`),
        note('Replace: files with the same name are overwritten there. Keep both: yours arrive under a new name, such as "photo (2).jpg".'),
        h('div', { class: 'buttons' }, choice('Keep both', 'both', 'primary'), choice('Replace', 'replace'), choice('Cancel', 'cancel')),
      )]
    }
    const button = (label: string, run: () => void, options: { cls?: string, off?: boolean } = {}) => {
      const made = h('button', { class: options.cls ?? '', textContent: label, disabled: !!files.busy || !!options.off })
      made.onclick = run
      return made
    }
    const picker = h('select')
    picker.dataset.field = 'files-project'
    for (const name of [...new Set(['Files', ...state.boost.projects])])
      picker.append(h('option', { value: name, selected: name === project, textContent: name }))
    picker.onchange = () => openFiles(state, { project: picker.value, folder: '' })
    const folderName = h('input', { type: 'text', placeholder: 'name of a new folder' })
    folderName.dataset.field = 'files-folder'
    const make = button('New folder', () => {
      const name = folderName.value.trim().replace(/[\\/]+/g, '/').replace(/^\/+|\/+$/g, '')
      if (!name)
        return folderName.focus()
      const path = folder ? `${folder}/${name}` : name
      void act(() => api.makeFolder(node.fingerprint, project, path))().then(async () => {
        const now = await window.wlink.client.state()
        if (!now.files.error)
          openFiles(now, { folder: path })
      })
    })
    folderName.onkeydown = (event) => {
      if (event.key === 'Enter')
        make.click()
    }
    const drop = h('div', { class: 'drop' }, `Drop files or folders here to send them to ${node.name}`, h('div', { class: 'buttons' },
      button('Send files…', act(() => api.pick(node.fingerprint, project, folder, false)), { cls: 'primary' }),
      button('Send a folder…', act(() => api.pick(node.fingerprint, project, folder, true)))))
    return [card(
      `Files on ${node.name}`,
      h('div', { class: 'inline' }, h('span', { class: 'small muted' }, 'Project'), picker),
      drop,
      note(`They go to the project ${[project, ...folder.split('/').filter(Boolean)].join(' > ')}. Everything you pick is sent; nothing else there changes.`),
      h('div', { class: 'inline' }, folderName, make),
    )]
  })

  const result = files.result
  clientFilesProgress.show([files.progress, files.busy, result, files.error], () => {
    if (files.progress) {
      const cancel = h('button', { textContent: 'Cancel' })
      cancel.onclick = async () => {
        cancel.disabled = true
        renderClient(await api.cancel())
      }
      return [card('Under way', transferBlock({ ...files.progress, done: false }), h('div', { class: 'buttons' }, cancel))]
    }
    if (files.busy)
      return [card('Under way', busyBar())]
    if (!result && !files.error)
      return []
    const show = h('button', { textContent: 'Show in folder' })
    show.onclick = () => void api.show()
    return [card(
      files.error ? 'It did not work' : 'Done',
      files.error ? h('div', { class: 'error' }, files.error) : h('div', {}, result!.text),
      ...(result?.failed ?? []).map(f => h('div', { class: 'small error' }, `${f.path}: ${f.error}`)),
      result?.canShow && h('div', { class: 'buttons' }, show),
    )]
  })

  clientFilesList.show([usable, node?.name, project, folder, filesAt.entries, filesAt.error, chosen, !!files.busy], () => {
    if (!usable)
      return []
    const entries = filesAt.entries
    const crumb = (label: string, path: string) => {
      const link = h('button', { class: 'crumb', textContent: label, disabled: path === folder })
      link.onclick = () => openFiles(state, { folder: path })
      return link
    }
    const parts = folder.split('/').filter(Boolean)
    const all = h('input', { type: 'checkbox', checked: !!entries?.length && chosen.length === entries.length })
    all.title = 'All'
    all.onchange = () => {
      filesAt.chosen = new Set(all.checked ? entries!.map(entry => entry.name) : [])
      renderFiles(state)
    }
    const rows = (entries ?? []).slice(0, 1000).map((entry) => {
      const tick = h('input', { type: 'checkbox', checked: filesAt.chosen.has(entry.name) })
      tick.dataset.name = entry.name
      tick.onchange = () => {
        filesAt.chosen[tick.checked ? 'add' : 'delete'](entry.name)
        renderFiles(state)
      }
      const name = h('button', { class: entry.type === 'dir' ? 'crumb folder' : 'crumb', textContent: entry.type === 'dir' ? `${entry.name}/` : entry.name })
      name.onclick = () => (entry.type === 'dir' ? openFiles(state, { folder: folder ? `${folder}/${entry.name}` : entry.name }) : tick.click())
      return h('div', { class: 'file-row' }, tick, name, h('span', { class: 'small muted' }, entry.type === 'file' && entry.size !== undefined ? size(entry.size) : ''), h('span', { class: 'small muted' }, entry.modified ? new Date(entry.modified).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : ''))
    })
    const none = !chosen.length || !!files.busy
    const get = h('button', { class: 'primary', textContent: chosen.length ? `Get ${chosen.length} selected…` : 'Get…', disabled: none })
    get.onclick = act(() => api.get(node!.fingerprint, project, folder, chosen))
    const remove = h('button', { class: 'danger', textContent: 'Delete…', disabled: none })
    remove.onclick = () => {
      if (confirm(`Move ${chosen.length === 1 ? `"${chosen[0]}"` : `${chosen.length} items`} on ${node!.name} to W-Link's trash there?`))
        void act(() => api.remove(node!.fingerprint, project, folder, chosen))()
    }
    const again = h('button', { textContent: 'Refresh' })
    again.onclick = () => openFiles(state, {})
    return [card(
      'What is there',
      h('div', { class: 'crumbs' }, crumb(project, ''), ...parts.flatMap((part, i) => [h('span', { class: 'muted' }, '›'), crumb(part, parts.slice(0, i + 1).join('/'))])),
      filesAt.error && h('div', { class: 'error' }, filesAt.error),
      !entries ? busyBar() : rows.length ? h('div', { class: 'files' }, h('div', { class: 'file-row head' }, all, h('span', { class: 'small muted' }, 'Name'), h('span', { class: 'small muted' }, 'Size'), h('span', { class: 'small muted' }, 'Changed')), ...rows) : !filesAt.error && note('Nothing here yet.'),
      entries && entries.length > 1000 && note(`The first 1,000 of ${entries.length.toLocaleString()} are shown.`),
      h('div', { class: 'buttons' }, get, remove, again),
      note('Get saves them where you choose. It never overwrites a file on this PC.'),
    )]
  })
}

/** A drop anywhere on the Files page counts; anywhere else it does nothing. */
function takeDrops(): void {
  const over = (on: boolean) => document.body.classList.toggle('dropping', on)
  const ready = () => clientTabs.current === 'Files' && !!document.querySelector('.drop') && !document.querySelector('.drop button:disabled')
  window.addEventListener('dragover', (event) => {
    event.preventDefault()
    const yes = ready() && !!event.dataTransfer?.types.includes('Files')
    if (event.dataTransfer)
      event.dataTransfer.dropEffect = yes ? 'copy' : 'none'
    over(yes)
  })
  window.addEventListener('dragleave', event => !event.relatedTarget && over(false))
  window.addEventListener('drop', async (event) => {
    event.preventDefault()
    over(false)
    const dropped = [...event.dataTransfer?.files ?? []]
    if (!ready() || !dropped.length)
      return
    const working = window.wlink.client.files.drop(filesAt.node, filesAt.project, filesAt.folder, dropped)
    renderClient(await window.wlink.client.state())
    renderClient(await working)
  })
}

function profileFields(profile: JobProfile): { element: HTMLElement[], values: () => Record<string, string> } {
  const inputs = profile.fields.map(field => [field.name, h('input', { type: 'text', value: field.default ?? '', placeholder: field.placeholder ?? '' })] as const)
  inputs.forEach(([name, input]) => (input.dataset.field = name))
  return {
    element: inputs.flatMap(([name, input]) => [h('div', { class: 'small muted' }, profile.fields.find(f => f.name === name)!.label), input]),
    values: () => Object.fromEntries(inputs.map(([name, input]) => [name, input.value])),
  }
}

let jobsOf = ''

function renderBoost(state: ClientState) {
  const boost = state.boost
  // The output on screen belongs to a job of the node that was selected.
  const of = state.nodes.find(node => node.selected)?.fingerprint ?? ''
  if (of !== jobsOf) {
    jobsOf = of
    selectedJob = ''
    logOffset = 0
    logView.textContent = ''
  }
  const nodeSwitches = state.selected?.telemetry?.node
  if (!currentProject || !boost.projects.includes(currentProject))
    currentProject = boost.projects[0] ?? ''
  boostStatus.className = boost.error ? 'error' : 'small muted'
  boostStatus.textContent = boost.progress ? '' : boost.busy ?? boost.error ?? boost.lastResult ?? ''
  boostProgress.replaceChildren(...(boost.progress ? [transferBlock({ ...boost.progress, done: false })] : []))

  clientBoost.show([boost.projects, currentProject, boost.links[currentProject], nodeSwitches?.boost, !!boost.busy, state.dev.live[currentProject]], () => {
    if (!nodeSwitches?.boost)
      return [card('CPU/GPU Boost', h('div', { class: 'error' }, 'CPU/GPU Boost is off on the node.'), note('Turn it on in W-Link Node > Manual > Jobs to sync projects and run jobs there.'))]
    const picker = h('select')
    for (const project of boost.projects)
      picker.append(h('option', { value: project, selected: project === currentProject, textContent: project }))
    picker.onchange = () => {
      currentProject = picker.value
      clientBoost.reset()
      renderClient(state)
    }
    const newName = h('input', { type: 'text', placeholder: 'new-project' })
    const create = h('button', { textContent: 'Create' })
    create.onclick = async () => {
      if (!newName.value.trim())
        return
      currentProject = newName.value.trim()
      clientBoost.reset()
      renderClient(await window.wlink.client.createProject(newName.value))
    }
    const linked = boost.links[currentProject]
    const choose = h('button', { textContent: linked ? 'Change folder…' : 'Link a folder…', disabled: !currentProject })
    choose.onclick = async () => {
      clientBoost.reset()
      renderClient(await window.wlink.client.pickFolder(currentProject))
    }
    const send = h('button', { class: 'primary', textContent: 'Send files', disabled: !linked || !!boost.busy })
    send.title = 'Send new and changed files of the linked folder to the node'
    send.onclick = async () => {
      clientBoost.reset()
      renderClient(await window.wlink.client.send(currentProject))
    }
    const remote = h('input', { type: 'text', value: 'out', placeholder: 'folder or file in the project' })
    remote.dataset.field = 'get-path'
    const get = h('button', { textContent: 'Get files', disabled: !linked || !!boost.busy })
    get.title = 'Download that folder or file into the linked folder'
    get.onclick = async () => {
      clientBoost.reset()
      renderClient(await window.wlink.client.get(currentProject, remote.value))
    }
    const sync = state.dev.live[currentProject]
    const liveBox = h('input', { type: 'checkbox', checked: !!sync, disabled: !linked })
    liveBox.dataset.setting = 'live-sync'
    liveBox.onchange = async () => {
      clientBoost.reset()
      renderClient(await window.wlink.client.dev({ kind: 'live', project: currentProject, on: liveBox.checked }))
    }
    const liveLine = sync && h('div', { class: sync.error ? 'error' : 'small muted' }, sync.error
      ? `Live sync: ${sync.error}`
      : `Live sync ${sync.state === 'syncing' ? 'syncing…' : sync.state === 'starting' ? 'starting…' : 'on'} · ${sync.files} files · ${sync.sent} sent, ${sync.received} received, ${sync.deleted} deleted${sync.conflicts ? `, ${sync.conflicts} conflicts` : ''}${sync.last ? ` · ${sync.last}` : ''}${sync.tooLarge ? ` · left out, over the file size limit: ${sync.tooLarge.slice(0, 3).join(', ')}${sync.tooLarge.length > 3 ? ` and ${sync.tooLarge.length - 3} more` : ''}` : ''}`)
    const confirmDeletes = sync?.confirm && h('button', { textContent: `Delete ${sync.confirm.files} files ${sync.confirm.where === 'node' ? 'on the node' : 'here'} too` })
    if (confirmDeletes) {
      confirmDeletes.title = 'They go to .wlink\\trash there'
      confirmDeletes.onclick = async () => {
        clientBoost.reset()
        renderClient(await window.wlink.client.dev({ kind: 'live-confirm', project: currentProject }))
      }
    }
    return [card(
      'Project',
      boost.projects.length ? picker : note('No projects on the node yet. Create one:'),
      h('div', { class: 'inline' }, newName, create),
      currentProject && row('Local folder', linked ? h('span', { class: 'mono small' }, linked) : 'not linked'),
      h('div', { class: 'buttons' }, choose, send),
      currentProject && h('label', { class: 'toggle' }, 'Live sync (both ways, as you save)', liveBox),
      currentProject && !sync && note('Keeps the linked folder and the node project the same while either changes: edits here go to the node, and files the node makes or changes come here. Deleted files go to .wlink\\trash; when a file changed on both sides, the node\'s version is kept next to yours.'),
      liveLine,
      confirmDeletes && h('div', { class: 'buttons' }, confirmDeletes),
      currentProject && h('div', { class: 'small muted' }, 'Get from the node (into the linked folder)'),
      currentProject && h('div', { class: 'inline' }, remote, get),
      boostStatus,
      boostProgress,
    )]
  })

  clientRun.show([currentProject, currentProfile, nodeSwitches?.boost, nodeSwitches?.askBeforeJobs], () => {
    if (!nodeSwitches?.boost || !currentProject)
      return []
    const profiles = h('select')
    for (const profile of state.profiles)
      profiles.append(h('option', { value: profile.id, selected: profile.id === currentProfile, textContent: `${profile.kind === 'gpu' ? 'GPU' : 'CPU'} · ${profile.title}` }))
    profiles.onchange = () => {
      currentProfile = profiles.value
      clientRun.reset()
      renderClient(state)
    }
    const profile = state.profiles.find(p => p.id === currentProfile) ?? state.profiles[0]!
    const fields = profileFields(profile)
    const onDesktop = h('input', { type: 'checkbox', checked: runOnDesktop })
    onDesktop.onchange = () => {
      runOnDesktop = onDesktop.checked
    }
    const run = h('button', { class: 'primary', textContent: 'Run on the node' })
    run.onclick = async () => {
      run.disabled = true
      const next = await window.wlink.client.runJob(currentProject, profile.id, fields.values(), runOnDesktop)
      run.disabled = false
      if (!next.boost.error && next.boost.lastJobId)
        selectJob(next.boost.lastJobId)
      renderClient(next)
    }
    return [card(
      'Run a job',
      profiles,
      note(profile.description),
      ...fields.element,
      h('label', { class: 'toggle' }, 'On the desktop (an app with windows, such as a game)', onDesktop),
      note('Otherwise it runs in the background (as WLinkDev, when set up).'),
      h('div', { class: 'buttons' }, run),
      nodeSwitches.askBeforeJobs && note('The node owner is asked to approve each job.'),
    )]
  })

  clientJobs.show([boost.jobs.map(job => [job.id, job.state, job.exitCode]), selectedJob], () => {
    if (!nodeSwitches?.boost)
      return []
    const selected = boost.jobs.find(job => job.id === selectedJob)
    const cancel = h('button', { class: 'danger small', textContent: 'Cancel job' })
    cancel.onclick = async () => renderClient(await window.wlink.client.cancelJob(selectedJob))
    return [card(
      'Jobs',
      ...(boost.jobs.length ? boost.jobs.slice(0, 8).map(job => jobRow(job, [], () => selectJob(job.id), job.id === selectedJob)) : [note('No jobs yet.')]),
      selected && h('div', { class: 'small muted' }, `Output of ${selected.id}`),
      selected && logView,
      selected && (selected.state === 'running' || selected.state === 'queued') && h('div', { class: 'buttons' }, cancel),
    )]
  })

  clientRemoteGpu.show([state.remoteGpu, nodeSwitches?.boost, !!state.selected?.telemetry?.android], () => {
    const gpu = state.remoteGpu
    if ((!nodeSwitches?.boost || state.selected?.telemetry?.android) && !gpu.on)
      return []
    const action = (label: string, what: 'on' | 'off' | 'check' | 'install' | 'uninstall', cls?: string) => {
      const button = h('button', { textContent: label, class: cls ?? '' })
      button.disabled = !!gpu.busy
      button.onclick = async () => {
        clientRemoteGpu.reset()
        button.disabled = true
        renderClient(await window.wlink.client.remoteGpu(what))
      }
      return button
    }
    return [card(
      'Remote GPU (experimental)',
      note('Experimental: Vulkan only, and some apps will not start or will draw wrongly. Vulkan apps keep running on this PC while the node\'s GPU does their GPU work. The node needs "Share this GPU" on. In an app, pick the GPU named "W-Link Remote GPU: …".'),
      gpu.installed
        ? h('div', { class: 'small' }, 'Driver installed.')
        : note('First install the W-Link Vulkan driver (Windows asks for admin once). Until then, an app can use it with VK_ADD_DRIVER_FILES.'),
      gpu.on && h('div', { class: gpu.server?.ok ? 'small' : 'error' }, gpu.server?.ok
        ? `Connected: apps reach the node's GPU through 127.0.0.1:${gpu.port}.`
        : gpu.server?.error ?? 'Not checked yet.'),
      gpu.busy && h('div', { class: 'small muted' }, gpu.busy),
      gpu.error && h('div', { class: 'error' }, gpu.error),
      h('div', { class: 'buttons' },
        gpu.on ? action('Stop', 'off') : action('Use the node\'s GPU', 'on'),
        gpu.on && action('Check', 'check', 'small'),
        gpu.installed ? action('Remove driver', 'uninstall', 'small') : action('Install driver', 'install')),
    )]
  })

  // An Android node has a switch of its own for port forwarding (the ADB bridge); on Windows it comes with Boost.
  const mayForward = state.selected?.telemetry?.android ? state.selected.telemetry.android.forwarding : nodeSwitches?.boost
  clientForwards.show([boost.forwards, mayForward, state.selected?.name, state.dev.autoForward, state.dev.autoForwards, state.dev.reverses], () => {
    // Forwards to other nodes stay listed, so they can be stopped, whatever this node allows.
    if (!mayForward && !boost.forwards.length)
      return [card('Port forwarding', note(state.selected?.telemetry?.android ? 'Turn on "Allow port forwarding (ADB bridge)" in W-Link Node on the device.' : 'Turn on CPU/GPU Boost on the node (Manual > Jobs) to forward ports.'))]
    const auto = new Map(state.dev.autoForwards.map(a => [a.localPort, a]))
    const nodePort = h('input', { type: 'number', placeholder: 'node port, e.g. 5432', min: '1024', max: '65535' })
    const localPort = h('input', { type: 'number', placeholder: 'this PC\'s port', min: '1', max: '65535' })
    const share = h('button', { textContent: 'Share' })
    share.onclick = async () => {
      clientForwards.reset()
      renderClient(await window.wlink.client.dev({ kind: 'reverse-add', nodePort: Number(nodePort.value), localPort: Number(localPort.value || nodePort.value) }))
    }
    const reverseCard = card(
      'This PC\'s ports on the node',
      note('Programs on the node reach a service running here (a database, an API) at their own 127.0.0.1:<node port>. It comes back by itself when the link does.'),
      ...state.dev.reverses.map((r) => {
        const stop = h('button', { class: 'small', textContent: 'Stop' })
        stop.onclick = async () => {
          clientForwards.reset()
          renderClient(await window.wlink.client.dev({ kind: 'reverse-remove', nodePort: r.nodePort }))
        }
        const how = r.state === 'open' ? `${r.connections} connection${r.connections === 1 ? '' : 's'}` : r.state === 'retrying' ? 'reconnecting…' : r.error ?? 'waiting for the node'
        return h('div', { class: 'row' }, h('span', { class: 'mono small' }, `node 127.0.0.1:${r.nodePort} → this PC :${r.localPort} · ${how}`), stop)
      }),
      h('div', { class: 'inline' }, nodePort, localPort, share),
    )
    const remotePort = h('input', { type: 'number', placeholder: 'node port, e.g. 5173', min: '1', max: '65535' })
    const add = h('button', { textContent: 'Forward' })
    add.onclick = async () => {
      clientForwards.reset()
      renderClient(await window.wlink.client.forward(Number(remotePort.value), 0))
    }
    return [card(
      'Port forwarding',
      note('Open a dev server running on the node (its 127.0.0.1) in a browser here.'),
      ...boost.forwards.map((forward) => {
        const stop = h('button', { class: 'small', textContent: 'Stop' })
        stop.onclick = async () => {
          clientForwards.reset()
          renderClient(await window.wlink.client.unforward(forward.localPort))
        }
        const job = auto.get(forward.localPort)
        const link = h('a', { href: `http://127.0.0.1:${forward.localPort}/`, target: '_blank', textContent: `http://127.0.0.1:${forward.localPort}/` })
        return h('div', { class: 'row' }, h('span', { class: 'mono small' }, `${forward.selected ? 'node' : forward.node} :${forward.remotePort} → `, link, `${forward.via === 'claude' ? ' (AI)' : ''}${job ? ` (auto, job ${job.jobId})` : ''}`), stop)
      }),
      h('div', { class: 'inline' }, remotePort, add),
      ...devToggle('Forward dev servers automatically', 'autoForward', state.dev.autoForward, 'When a job you started prints an address such as http://localhost:5173, that port is forwarded here at once (the same port when it is free), and closed when the job ends.', clientForwards),
    ), reverseCard]
  })
}

function renderClaude(state: ClientState) {
  const claude = state.claude
  const access = state.selected?.telemetry?.node?.claudeAccess
  clientClaude.show([claude, access, state.selected?.reachable], () => {
    const toggle = h('button', { class: claude.on ? 'switch on' : 'switch', textContent: claude.on ? 'AI Switch: ON' : 'AI Switch: OFF' })
    toggle.onclick = async () => {
      toggle.disabled = true
      toggle.textContent = claude.on ? 'Turning off…' : 'Turning on…'
      clientClaude.reset()
      renderClient(await window.wlink.client.setClaude(!claude.on))
    }
    const copy = h('button', { class: 'small', textContent: 'Copy setup' })
    copy.onclick = async () => {
      await window.wlink.client.copyAiSetup()
      copy.textContent = 'Copied'
      setTimeout(() => (copy.textContent = 'Copy setup'), 2000)
    }
    // Apps that are on this PC, or were chosen when they were.
    const shown = claude.apps.filter(app => app.found || app.chosen)
    const others = claude.apps.filter(app => !shown.includes(app))
    return [
      card(
        'AI Switch',
        toggle,
        note(claude.on
          ? 'The AI apps chosen below can use the node: its files, git, jobs, screen, and port forwards, as far as the node allows. Restart an AI app, or start a new session in it, to see the tools.'
          : 'OFF: no AI app has access to the node. Every W-Link tool call is refused.'),
        row('AI Access on the node', access === undefined ? 'unknown' : access ? 'on' : 'OFF'),
        access === false && h('div', { class: 'error' }, 'Turn on AI Access in W-Link Node > AI agent > AI access, too (called Claude Access in older versions).'),
        row('Tool calls', String(claude.calls)),
        claude.lastCall && row('Last call', claude.lastCall),
        claude.lastError && h('div', { class: 'error' }, claude.lastError),
      ),
      card(
        'AI apps on this PC',
        note('With the switch on, W-Link adds itself to the settings of the apps you choose, and takes itself out again when you turn it off.'),
        ...shown.flatMap((app) => {
          const box = h('input', { type: 'checkbox', checked: app.chosen })
          box.dataset.aiApp = app.id
          box.onchange = async () => {
            box.disabled = true
            clientClaude.reset()
            renderClient(await window.wlink.client.setAiApp(app.id, box.checked))
          }
          return [
            h('label', { class: 'toggle' }, `${app.name}${app.registered && claude.on ? ' · connected' : ''}`, box),
            app.error && h('div', { class: 'error' }, app.error),
            app.id === 'claude-code' && claude.on && app.chosen && !app.registered && claude.manualCommand && h('div', { class: 'mono small' }, claude.manualCommand),
          ]
        }),
        others.length > 0 && note(`Not found on this PC: ${others.map(app => app.name).join(', ')}.`),
        claude.on && claude.setup && h('div', { class: 'row' }, h('span', {}, 'Another AI app that can use MCP servers'), copy),
        claude.on && claude.setup && note('Paste it into that app\'s MCP settings. It works while the switch is on.'),
      ),
    ]
  })
}

/** Windows Remote Desktop to the node (mstsc), signed in as WLinkDev: the full-quality way to work there by hand. */
function renderRdp(state: ClientState) {
  const node = state.selected?.telemetry?.node
  const session = node?.session
  const inSession = session === 'in' || session === 'returning'
  const rdp = state.rdp
  const android = !!state.selected?.telemetry?.android
  clientRdp.show([rdp, inSession, node?.account?.on, state.selected?.reachable, android], () => {
    // Windows Remote Desktop is for Windows nodes.
    if (android && !rdp.state)
      return []
    const open = h('button', { class: 'primary', textContent: rdp.state === 'opening' ? 'Opening…' : rdp.state === 'open' ? 'Remote Desktop is open' : rdp.state === 'closing' ? 'Closing…' : 'Open in Windows Remote Desktop', disabled: !!rdp.state || !inSession || !state.selected?.reachable })
    open.onclick = async () => {
      open.disabled = true
      clientRdp.reset()
      renderClient(await window.wlink.client.desktop.openWindowsRemoteDesktop().catch(() => window.wlink.client.state()))
    }
    return [card(
      'Windows Remote Desktop',
      note('Windows\' own Remote Desktop: full screen, smooth video, your keyboard and clipboard. It signs in as the node\'s WLinkDev account with a password made for this one session, with no prompt.'),
      h('div', { class: 'buttons' }, open),
      !inSession && (node?.account?.on
        ? note('Available while the node runs in its WLinkDev session (Overview > Switch node to WLinkDev): otherwise it would push the node\'s owner out of their own session. The live view above works either way.')
        : note('Needs the W-Link account on the node (Overview > Set up W-Link account on node…) and the node in its WLinkDev session.')),
      rdp.state === 'open' && note('Close the Remote Desktop window when you are done (do not sign out of WLinkDev): the node then turns Remote Desktop off and puts WLinkDev\'s desktop back on its own screen.'),
      rdp.result && h('div', { class: 'small' }, rdp.result),
      rdp.error && h('div', { class: 'error' }, rdp.error),
      note('Windows Home cannot accept Remote Desktop: use the live view above on such a node.'),
    )]
  })
}

/** How fast the connection to the node is: this PC's own network, not the internet connection. */
function renderSpeed(state: ClientState) {
  const speed = state.speed
  const name = state.selected?.name ?? 'the node'
  clientSpeed.show([speed, name, state.selected?.reachable, state.allConnections], () => {
    const all = h('input', { type: 'checkbox', checked: state.allConnections })
    all.dataset.setting = 'all-connections'
    all.onchange = async () => {
      clientSpeed.reset()
      renderClient(await window.wlink.client.setAllConnections(all.checked))
    }
    const result = speed?.result
    const shown = (mbps: number) => `${mbps >= 1000 ? `${(mbps / 1000).toFixed(2)} Gbit/s` : `${mbps} Mbit/s`} (${Math.round(mbps / 8)} MB/s)`
    const adapter = (a: NonNullable<typeof result>['here']) => a && `${a.description}${a.linkMbps ? `, reports ${a.linkMbps >= 1000 ? `${Number((a.linkMbps / 1000).toFixed(1))} Gbit/s` : `${a.linkMbps} Mbit/s`}` : ''}`
    const test = h('button', { textContent: speed?.running ? 'Testing…' : result ? 'Test again' : 'Test speed', disabled: !!speed?.running || !state.selected?.reachable })
    test.onclick = async () => {
      test.disabled = true
      test.textContent = 'Testing…'
      renderClient(await window.wlink.client.testSpeed())
    }
    return [card(
      'Connection speed',
      note(`Files go straight between this PC and ${name} over your own network, not over the internet: your internet plan does not matter. The test takes about 7 seconds, longer with several connections, and uses no files.`),
      h('label', { class: 'toggle' }, 'Use all connections at once', all),
      note('With a cable and Wi-Fi, say, large files go over both, where that is faster: W-Link measures it for each node while files go. When one connection fails, the other goes on. Both devices must be connected to the same networks.'),
      result && row(`From ${name}`, shown(result.downMbps)),
      result && row(`To ${name}`, shown(result.upMbps)),
      result && row('Round trip', `${result.pingMs} ms`),
      ...(result?.connections ?? []).flatMap(one => [row(`${one.name}: from ${name}`, shown(one.downMbps)), row(`${one.name}: to ${name}`, shown(one.upMbps))]),
      result?.together && row(`All at once: from ${name}`, shown(result.together.downMbps)),
      result?.together && row(`All at once: to ${name}`, shown(result.together.upMbps)),
      result?.here && row('This PC', adapter(result.here)),
      result?.node && row(name, adapter(result.node)),
      result?.hint && h('div', { class: 'warn-text' }, result.hint),
      speed?.error && h('div', { class: 'error' }, speed.error),
      h('div', { class: 'buttons' }, test),
    )]
  })
}

/** The jobs AI apps started on the selected node, on the AI agent page; their output opens in Projects & jobs. */
function renderAgentJobs(state: ClientState) {
  const jobs = state.boost.jobs.filter(job => job.via === 'claude')
  clientAgentJobs.show([jobs.map(job => [job.id, job.state, job.exitCode, Math.round((Date.now() - (job.startedAt ?? job.queuedAt)) / 30_000)])], () => [card(
    'Jobs from AI',
    ...(jobs.length
      ? jobs.slice(0, 8).map(job => jobRow(job, [], () => {
          clientTabs.select('Projects & jobs')
          selectJob(job.id)
        }))
      : [note('No AI app has run a job on this node yet. With the AI Switch on, ask Claude Code (or another AI app) to build or test something "on the node".')]),
  )])
}

// ---------------- Manual remote desktop ----------------

/** The live view (live-view.ts), once: it keeps its connection while the rest of the page is rebuilt around it. */
const liveView = role === 'client' ? createLiveView() : undefined

/** It plays only while its page is open in the full window. */
function showLiveView(): void {
  liveView?.setVisible(clientTabs.current === 'Remote desktop' && !isCompact)
}

function clientFooter(): Child[] {
  const exit = h('button', { textContent: 'Exit' })
  exit.onclick = () => void window.wlink.quit()
  return [h('span', { class: 'small muted' }, 'Pinned mTLS · home network only'), exit]
}

// ---------------- Compact view ----------------

const shell = document.querySelector<HTMLElement>('.shell')!
const compactView = document.getElementById('compact')!
const sizeToggle = document.getElementById('size-toggle') as HTMLButtonElement
let isCompact = false

const compactHero = new Section()
const compactMetersSection = new Section()
const compactMain = new Section()
const compactActivity = new Section()
const compactFoot = new Section()
compactView.append(compactFirewallAsk.element, compactFileLimitAsk.element, compactHero.element, compactMetersSection.element, compactMain.element, compactActivity.element, compactFoot.element)

function showCompact(on: boolean): void {
  isCompact = on
  shell.hidden = on
  compactView.hidden = !on
  sizeToggle.replaceChildren(icon(on ? 'Full' : 'Compact'), on ? 'Full view' : 'Compact view')
  sizeToggle.setAttribute('aria-pressed', String(on))
  sizeToggle.title = on ? 'Back to the full window' : 'A small window with the essentials'
  if (role === 'client')
    showLiveView()
}

async function setCompact(on: boolean): Promise<void> {
  sizeToggle.disabled = true
  try {
    showCompact(await window.wlink.setCompact(on))
  }
  finally {
    sizeToggle.disabled = false
  }
}

/** The full window, open on one of its pages. */
function openFull(tabs: Tabs, page: string): void {
  tabs.select(page)
  void setCompact(false)
}

sizeToggle.onclick = () => void setCompact(!isCompact)

function meter(label: string, value: string, unit: string, percent?: number, hot = false): HTMLElement {
  return h(
    'div',
    { class: 'c-meter' },
    h('div', { class: 'small muted' }, label),
    h('div', { class: 'c-value' }, value, unit && h('span', {}, ` ${unit}`)),
    percent !== undefined && bar(percent, hot),
  )
}

function compactMeters(t: Telemetry | undefined): Child[] {
  if (!t)
    return [h('div', { class: 'c-meter small muted' }, 'Reading…')]
  const gpu = t.gpus[0]
  const vram = gpu ? gpu.memoryUsedMB / gpu.memoryTotalMB * 100 : 0
  return [h(
    'div',
    { class: 'c-meters' },
    gpu ? meter('GPU', `${gpu.utilizationPercent}%`, `${gpu.temperatureC} °C`, gpu.utilizationPercent, gpu.temperatureC >= 80) : meter('GPU', 'none', ''),
    gpu ? meter('VRAM', gb(gpu.memoryUsedMB), `/ ${gb(gpu.memoryTotalMB)} GB`, vram, vram >= 90) : meter('VRAM', '—', ''),
    meter('CPU', `${t.cpu.percent}%`, `${t.cpu.cores} threads`, t.cpu.percent),
    meter('RAM', gb(t.memory.usedMB), `/ ${gb(t.memory.totalMB)} GB`, t.memory.usedMB / t.memory.totalMB * 100),
  )]
}

function hero(name: string, sub: string, on: boolean): HTMLElement {
  return h('div', { class: on ? 'c-hero' : 'c-hero off' }, h('span', { class: 'c-dot' }), h('div', {}, h('div', { class: 'c-name' }, name), h('div', { class: 'c-sub' }, sub)))
}

/** A switch in the compact view. Not a `label.toggle`, so the full view's switches stay the first of their kind. */
function compactSwitch(label: string, checked: boolean, change: (on: boolean) => Promise<void>, disabled = false): HTMLElement {
  const box = h('input', { type: 'checkbox', checked, disabled })
  box.onchange = async () => {
    box.disabled = true
    try {
      await change(box.checked)
    }
    catch {
      box.checked = !box.checked
      box.disabled = disabled
    }
  }
  return h('label', { class: 'c-switch' }, h('span', {}, label), box)
}

function compactJobs(jobs: JobInfo[]): Child[] {
  return jobs
    .filter(job => job.state === 'running' || job.state === 'queued')
    .slice(0, 3)
    .map(job => h(
      'div',
      { class: 'c-line' },
      h('div', { class: 'row' }, h('span', { class: 'job-title' }, job.label || job.command), job.state === 'queued' ? h('span', {}, 'queued') : elapsed(job.startedAt ?? job.queuedAt)),
      busyBar(),
    ))
}

function renderClientCompact(state: ClientState): void {
  const selected = state.selected
  const t = selected?.telemetry
  compactHero.show([selected?.name, selected?.reachable, selected?.error, t?.gpus[0]?.name, state.nodes.length], () => {
    if (!selected)
      return [hero('No node paired', 'Open the full view to pair with a node', false)]
    const sub = [
      t?.gpus[0]?.name.replace(/^NVIDIA (?:GeForce )?/, ''),
      selected.reachable ? 'connected' : (selected.error ?? 'connecting…'),
      state.nodes.length > 1 ? `${state.nodes.length} paired` : '',
    ].filter(Boolean).join(' · ')
    return [hero(selected.name, sub, selected.reachable)]
  })
  compactMetersSection.show([!!selected, t], () => (selected ? compactMeters(t) : []))
  compactMain.show([!!selected, state.claude.on, state.bridge.enabled, state.offload.on], () => (selected
    ? [h(
        'div',
        { class: 'c-group' },
        h('h2', {}, 'Quick settings'),
        compactSwitch('AI Switch', state.claude.on, async on => renderClient(await window.wlink.client.setClaude(on))),
        compactSwitch('Use the node\'s AI models', state.bridge.enabled, async on => renderClient(await window.wlink.client.setBridge({ enabled: on }))),
        compactSwitch('Offload tools to the node', state.offload.on, async on => renderClient(await window.wlink.client.setOffload({ on }))),
      )]
    : []))
  const progress = state.boost.progress
  const running = state.boost.jobs.filter(job => job.state === 'running' || job.state === 'queued')
  compactActivity.show([progress, running.map(job => [job.id, job.state, job.label, job.command])], () => (progress || running.length
    ? [h(
        'div',
        { class: 'c-group' },
        h('h2', {}, 'Activity'),
        progress && h('div', { class: 'c-line' }, transferBlock(progress)),
        ...compactJobs(running),
      )]
    : []))
  const current = state.nodes.find(node => node.selected)
  compactFoot.show([!!selected, selected?.reachable, current?.canWake, running.length, !!progress], () => {
    const jobs = h('button', { textContent: 'Jobs and files' })
    jobs.onclick = () => openFull(clientTabs, 'Projects & jobs')
    const actions: Child[] = [jobs]
    if (!selected) {
      const pair = h('button', { class: 'primary', textContent: 'Pair with a node' })
      pair.onclick = () => openFull(clientTabs, 'Overview')
      actions.splice(0, 1, pair)
    }
    else if (!selected.reachable && current?.canWake) {
      const wake = h('button', { class: 'primary', textContent: 'Wake the node' })
      wake.onclick = async () => {
        wake.disabled = true
        renderClient(await window.wlink.client.wake(current.fingerprint))
      }
      actions.unshift(wake)
    }
    else {
      const claude = h('button', { textContent: 'AI apps' })
      claude.onclick = () => openFull(clientTabs, 'AI apps')
      actions.push(claude)
    }
    const status = [running.length ? `${running.length} job${running.length === 1 ? '' : 's'} running` : '', progress ? '1 transfer' : ''].filter(Boolean).join(' · ')
    return [
      h('div', { class: 'c-actions' }, ...actions),
      h('div', { class: 'c-foot' }, h('span', {}, status || 'Pinned mTLS · home network only')),
    ]
  })
}

function renderNodeCompact(state: NodeState): void {
  const activeJobs = state.jobs.filter(job => job.state === 'running' || job.state === 'queued')
  const address = `${state.addresses[0] ?? '127.0.0.1'}${state.settings.port === 47900 ? '' : `:${state.settings.port}`}`
  compactHero.show([state.name, state.listening, state.error, activeJobs.length, address, state.desktop.enabled, state.desktop.live.map(v => v.device)], () => {
    const status = !state.listening ? (state.error ?? 'Not listening') : activeJobs.length ? `Busy · ${activeJobs.length} job${activeJobs.length === 1 ? '' : 's'}` : 'Ready'
    return [hero(state.name, `${status} · ${address}${state.desktop.live.length ? ` · ${state.desktop.live[0]!.device} is watching` : state.desktop.enabled ? ' · desktop shared' : ''}`, state.listening)]
  })
  compactMetersSection.show([state.telemetry], () => compactMeters(state.telemetry))
  const secondsLeft = state.pairing ? Math.max(0, Math.ceil((state.pairing.expiresAt - Date.now()) / 1000)) : 0
  const online = state.devices.filter(device => !!device.lastSeen && Date.now() - device.lastSeen < 15_000).length
  compactMain.show([state.settings.boost, state.settings.claudeAccess, state.settings.desktopAccess, state.settings.shareAi, state.pairing?.code, state.pairing?.invite, secondsLeft, state.listening, state.devices.length, online], () => {
    const set = (key: 'boost' | 'claudeAccess' | 'desktopAccess' | 'shareAi') => async (on: boolean) => renderNode(await window.wlink.node.updateSettings({ [key]: on }))
    let pairing: HTMLElement
    if (state.pairing && !state.pairing.invite) {
      const stop = h('button', { textContent: 'Stop pairing' })
      stop.onclick = async () => renderNode(await window.wlink.node.cancelPairing())
      pairing = h(
        'div',
        { class: 'c-group' },
        h('h2', {}, 'Pairing code'),
        h('div', { class: 'c-line' }, h('div', { class: 'c-pin' }, `${state.pairing.code.slice(0, 3)} ${state.pairing.code.slice(3)}`), h('div', { class: 'row small' }, h('span', {}, `${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, '0')} left · ${state.pairing.attemptsLeft} tries`), stop)),
      )
    }
    else {
      const pair = h('button', { class: 'small', textContent: 'Pair a new device', disabled: !state.listening || !!state.pairing })
      pair.onclick = async () => renderNode(await window.wlink.node.openPairing())
      pairing = h('div', { class: 'c-group' }, h('div', { class: 'c-line row' }, h('span', {}, `${state.devices.length} paired · ${online} online`), pair))
    }
    return [
      h(
        'div',
        { class: 'c-group' },
        h('h2', {}, 'Sharing'),
        compactSwitch('CPU/GPU Boost', state.settings.boost, set('boost')),
        compactSwitch('AI Access', state.settings.claudeAccess, set('claudeAccess')),
        compactSwitch('AI sharing', state.settings.shareAi, set('shareAi')),
        compactSwitch('Desktop access', state.settings.desktopAccess, set('desktopAccess')),
      ),
      pairing,
    ]
  })
  compactActivity.show([state.transfers, activeJobs.map(job => [job.id, job.state, job.label, job.command])], () => (state.transfers.length || activeJobs.length
    ? [h(
        'div',
        { class: 'c-group' },
        h('h2', {}, 'Activity'),
        ...state.transfers.map(t => h('div', { class: 'c-line' }, transferBlock({ ...t, label: `${t.label} ${t.direction === 'send' ? 'to' : 'from'} ${t.device}` }))),
        ...compactJobs(activeJobs),
      )]
    : []))
  compactFoot.show([activeJobs.length > 0], () => {
    const jobs = h('button', { textContent: 'Jobs' })
    jobs.onclick = () => openFull(nodeTabs, 'Jobs')
    const log = h('button', { textContent: 'Log' })
    log.onclick = () => openFull(nodeTabs, 'Log')
    const stop = h('button', { class: 'danger', textContent: 'Stop all', disabled: !activeJobs.length })
    stop.title = 'Cancel every job, and close port forwards, live views, and pairing at once'
    stop.onclick = async () => renderNode(await window.wlink.node.stopAll())
    return [h('div', { class: 'c-actions' }, jobs, log, stop)]
  })
}

// ---------------- Start ----------------

document.getElementById('title')!.textContent = 'W-Link'
document.getElementById('role')!.textContent = role === 'node' ? 'Node · shares this PC' : 'Client · uses a node'
// The window title too (the page title would otherwise make both windows "W-Link" in the taskbar).
document.title = role === 'node' ? 'W-Link Node' : 'W-Link Client'
document.getElementById('window-title')!.textContent = document.title
void window.wlink.compact().then(showCompact)
const view = document.getElementById('view')!
const footer = document.getElementById('footer')!

const nodeTabs = new Tabs()
const clientTabs = new Tabs()

if (role === 'node') {
  nodeTabs.add('Overview', nodePairing, nodeDevices, nodeLive)
  nodeTabs.heading('AI agent')
  nodeTabs.add('AI access', nodeAgent, nodeAgentJobs)
  nodeTabs.heading('Manual')
  nodeTabs.add('Jobs', nodeManualJobs, nodeWorkspace, nodeJobs, nodeWLinkDev, nodeTools)
  nodeTabs.add('Desktop', nodeDesktop)
  nodeTabs.heading('')
  nodeTabs.add('Settings', nodeSettings)
  nodeTabs.add('Log', nodeAudit)
  nodeTabs.onSelect = name => name === 'Log' && void loadAudit(true)
  setInterval(() => void loadAudit(), 3000)
  // The progress sections sit under the tabs, so they show whichever tab is open.
  const [tabBar, ...pages] = nodeTabs.elements
  document.getElementById('nav')!.append(tabBar!)
  view.append(firewallAsk.element, fileLimitAsk.element, nodeTransfers.element, nodeTasks.element, ...pages)
  footer.replaceChildren(...nodeFooter().filter((child): child is Node => !!child))
}
else {
  clientTabs.add('Overview', clientPair, clientNode, clientTelemetry, clientUpdate)
  clientTabs.heading('AI agent')
  clientTabs.add('AI apps', clientClaude, clientAgentJobs)
  clientTabs.add('AI models', clientAi, clientModels)
  clientTabs.heading('Manual')
  clientTabs.add('Remote desktop', clientDesktop, clientRdp)
  clientTabs.add('Files', clientFiles, clientFilesProgress, clientFilesList)
  clientTabs.add('Projects & jobs', clientBoost, clientRun, clientJobs)
  clientTabs.add('Network & GPU', clientSpeed, clientForwards, clientRemoteGpu)
  clientTabs.heading('')
  clientTabs.add('Settings', clientApp)
  clientTabs.onSelect = (name) => {
    showLiveView()
    if (name === 'Files') {
      filesAt.seen = -1
      void window.wlink.client.state().then(renderFiles)
    }
  }
  takeDrops()
  window.wlink.client.onShowJob((id) => {
    clientTabs.select('Projects & jobs')
    selectJob(id)
  })
  const [tabBar, ...pages] = clientTabs.elements
  document.getElementById('nav')!.append(tabBar!)
  view.append(fileLimitAsk.element, ...pages)
  footer.replaceChildren(...clientFooter().filter((child): child is Node => !!child))
  setInterval(() => void pollLog(), 1000)
}

async function poll() {
  try {
    if (role === 'node')
      renderNode(await window.wlink.node.state())
    else if (!pairBusy)
      renderClient(await window.wlink.client.state())
  }
  catch {}
}

void poll()
setInterval(poll, pollMs)
setInterval(tickElapsed, 1000)
