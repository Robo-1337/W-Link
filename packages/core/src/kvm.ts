import { Buffer } from 'node:buffer'
import { execFile, spawn } from 'node:child_process'
import type { EventEmitter } from 'node:events'
import type { Duplex, Readable, Writable } from 'node:stream'

import type { LiveInput } from './live'

import { helperProgram } from './helper-programs'
import { scanCodeOf } from './live-keys'

/**
 * The KVM helper (`wlink-kvm.exe`): lists windows, takes screenshots, and sends mouse and keyboard input on the
 * desktop of the session it runs in. One short process per request; it prints one JSON object.
 *
 * Input has two modes:
 *  - `post` (default): messages go straight to the target window. The real mouse and keyboard are not touched, the
 *    window does not need to be in front, and the user's work is not disturbed. Classic Win32 and WinForms controls
 *    understand it; some apps (games, some browsers) ignore posted input.
 *  - `send`: real input through SendInput, for apps that need it. Typed keys go to the focused control, as from a
 *    keyboard; name a control (such as a text box) as `hwnd` to focus it first. The helper first brings the window to the front
 *    and refuses if it did not get there, so keystrokes never land in another window. The cursor is put back after.
 */
export interface WindowInfo {
  hwnd: string
  title: string
  class: string
  process: string
  pid: number
  x: number
  y: number
  width: number
  height: number
  minimized: boolean
  foreground: boolean
}

export interface Screenshot {
  width: number
  height: number
  originalWidth: number
  originalHeight: number
  /** Image pixels per screen pixel. Pass it back with input coordinates. */
  scale: number
  originX: number
  originY: number
  /** base64 PNG */
  png: string
}

export interface InputRequest {
  hwnd?: string
  action: 'click' | 'doubleclick' | 'rightclick' | 'type' | 'key' | 'scroll' | 'restore' | 'drag'
  mode?: 'post' | 'send'
  /** Pixels in the screenshot image, from the window's (or the screen's) top-left. */
  x?: number
  y?: number
  /** The `scale` of that screenshot. */
  scale?: number
  text?: string
  /** A key name, or a combination for send mode, such as `ctrl+s`. */
  key?: string
  /** Scroll steps; negative scrolls down. */
  delta?: number
  /** drag: where it ends (same pixels and scale as x, y). */
  x2?: number
  y2?: number
  /** drag: how long the move takes, ms (default 300). */
  durationMs?: number
  /** drag: how long the button is held at the start before moving, ms (a long press). */
  holdMs?: number
  /** drag: which button (default left). */
  button?: 'left' | 'right' | 'middle'
}

/** A part of a window (or of the desktop), in screen pixels from its visible top-left corner. */
export interface Region {
  x: number
  y: number
  width: number
  height: number
}

function regionArgs(region?: Region): string[] {
  if (!region)
    return []
  return [`rx=${Math.round(region.x)}`, `ry=${Math.round(region.y)}`, `rw=${Math.max(1, Math.round(region.width))}`, `rh=${Math.max(1, Math.round(region.height))}`]
}

export function kvmHelper(binDir: string): string | undefined {
  return helperProgram(binDir, 'wlink-kvm')
}

async function runKvm<T>(binDir: string, args: string[], timeoutMs = 30_000): Promise<T> {
  const exe = kvmHelper(binDir)
  if (!exe)
    throw new Error('Desktop access needs the W-Link helper programs on Windows (wlink-kvm.exe is missing).')
  return new Promise((resolve, reject) => {
    execFile(exe, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 64 * 2 ** 20 }, (error, stdout) => {
      let reply: { ok?: boolean, error?: string }
      try {
        reply = JSON.parse(stdout)
      }
      catch {
        return reject(new Error(error ? `The desktop helper failed: ${error.message}` : 'The desktop helper gave no answer.'))
      }
      if (!reply.ok)
        return reject(new Error(reply.error ?? 'The desktop helper failed.'))
      resolve(reply as T)
    })
  })
}

export async function listWindows(binDir: string): Promise<WindowInfo[]> {
  return (await runKvm<{ windows: WindowInfo[] }>(binDir, ['windows'])).windows
}

/**
 * A window (it may be covered) or the whole desktop as PNG. `region` cuts a part (screen pixels from the window's
 * top-left), `zoom` enlarges it with sharp pixels (up to 8), and `maxWidth` then caps the width.
 */
export function takeScreenshot(binDir: string, options: { hwnd?: string, maxWidth?: number, region?: Region, zoom?: number } = {}): Promise<Screenshot & { region?: boolean }> {
  const args = ['screenshot', ...regionArgs(options.region)]
  if (options.hwnd)
    args.push(`hwnd=${options.hwnd}`)
  if (options.maxWidth)
    args.push(`maxWidth=${Math.round(options.maxWidth)}`)
  if (options.zoom && options.zoom > 1)
    args.push(`zoom=${Math.min(8, options.zoom)}`)
  return runKvm<Screenshot & { region?: boolean }>(binDir, args)
}

/** Colours (#rrggbb, null outside) at points in screen pixels from the window's (or the desktop's) top-left. */
export async function readPixels(binDir: string, options: { hwnd?: string, points: Array<{ x: number, y: number }> }): Promise<{ pixels: Array<{ x: number, y: number, color: string | null }>, ms: number }> {
  if (!options.points.length)
    throw new Error('Give at least one point.')
  const args = ['pixel', `pts=${options.points.map(p => `${Math.round(p.x)},${Math.round(p.y)}`).join(';')}`]
  if (options.hwnd)
    args.push(`hwnd=${options.hwnd}`)
  return runKvm(binDir, args)
}

/** What a screen wait looks for (see the helper's WaitScreen). Positions are screen pixels from the window's top-left. */
export interface ScreenWait {
  hwnd?: string
  kind: 'pixel' | 'change' | 'stable'
  x?: number
  y?: number
  /** pixel: the colour to wait for (#rrggbb); without one, until the pixel changes. */
  color?: string
  /** pixel: until it is no longer `color`. */
  not?: boolean
  /** Largest channel difference that still counts as the same colour (pixel: 16, change/stable: 24). */
  tolerance?: number
  /** change/stable: the part to watch (default: all of it). */
  region?: Region
  /** change/stable: share of pixels (0 to 1) that must differ to count as a change (default 0.01). */
  threshold?: number
  /** stable: how long nothing may change (default 500 ms). */
  stableMs?: number
  timeoutMs?: number
  /** Pause between looks, ms (default 30). */
  intervalMs?: number
}

export interface ScreenWaitResult {
  met: boolean
  /** From the start of the wait on the node. */
  ms: number
  polls: number
  color?: string
  first?: string
  changed?: number
  stableSinceMs?: number
}

/** Waits on the node, in one helper process, until the screen condition holds or time runs out. */
export function waitScreen(binDir: string, wait: ScreenWait): Promise<ScreenWaitResult> {
  const timeoutMs = Math.min(Math.max(Math.round(wait.timeoutMs ?? 30_000), 0), 3_600_000)
  const args = ['wait', `kind=${wait.kind}`, `timeout=${timeoutMs}`, ...regionArgs(wait.region)]
  if (wait.hwnd)
    args.push(`hwnd=${wait.hwnd}`)
  if (wait.x !== undefined && wait.y !== undefined)
    args.push(`x=${Math.round(wait.x)}`, `y=${Math.round(wait.y)}`)
  if (wait.color)
    args.push(`color=${normalizeColor(wait.color)}`)
  if (wait.not)
    args.push('not=1')
  for (const [name, value] of [['tolerance', wait.tolerance], ['threshold', wait.threshold], ['stableMs', wait.stableMs], ['interval', wait.intervalMs]] as const) {
    if (typeof value === 'number' && Number.isFinite(value))
      args.push(`${name}=${value}`)
  }
  return runKvm(binDir, args, timeoutMs + 30_000)
}

/** `#RGB`, `RRGGBB`, or `#RRGGBB` as `RRGGBB`; throws for anything else. */
export function normalizeColor(color: string): string {
  let text = color.trim().replace(/^#/, '')
  if (/^[\da-f]{3}$/i.test(text))
    text = text.split('').map(c => c + c).join('')
  if (!/^[\da-f]{6}$/i.test(text))
    throw new Error(`"${color}" is not a colour: use #RRGGBB.`)
  return text.toLowerCase()
}

/** Makes a window always on top, or ordinary again. `front` also brings it to the front. */
export function setTopmost(binDir: string, hwnd: string, on: boolean, front = false): Promise<{ hwnd: string, topmost: boolean }> {
  return runKvm(binDir, ['topmost', `hwnd=${hwnd}`, `on=${on ? 1 : 0}`, ...(front ? ['front=1'] : [])])
}

/**
 * Keeps windows whose title contains `title` on top until `release` is called (a job's end): they are ordinary
 * windows again afterwards. If the node app goes away, the helper sees its input close and does the same.
 */
export async function keepOnTop(binDir: string, title: string, onWindow?: (window: { hwnd: string, title: string }) => void): Promise<{ release: () => void }> {
  const exe = kvmHelper(binDir)
  if (!exe)
    throw new Error('Desktop access needs the W-Link helper programs on Windows (wlink-kvm.exe is missing).')
  const child = spawn(exe, ['keeptop', `title64=${Buffer.from(title, 'utf8').toString('base64')}`], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  let text = ''
  child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
    text += chunk
    const lines = text.split('\n')
    text = lines.pop()!
    for (const line of lines) {
      try {
        const message = JSON.parse(line) as { topmost?: string, title?: string }
        if (message.topmost)
          onWindow?.({ hwnd: message.topmost, title: message.title ?? '' })
      }
      catch {}
    }
  })
  child.stdin!.on('error', () => {})
  child.on('error', () => {})
  return {
    release: () => {
      child.stdin!.end()
      const timer = setTimeout(() => child.kill(), 5000)
      child.once('exit', () => clearTimeout(timer))
    },
  }
}

export function sendInput(binDir: string, request: InputRequest): Promise<{ mode: string, action: string, target?: string, ms?: number }> {
  const args = ['input', `action=${request.action}`]
  if (request.hwnd)
    args.push(`hwnd=${request.hwnd}`)
  if (request.mode)
    args.push(`mode=${request.mode}`)
  for (const name of ['x', 'y', 'scale', 'delta', 'x2', 'y2'] as const) {
    if (typeof request[name] === 'number' && Number.isFinite(request[name]))
      args.push(`${name}=${request[name]}`)
  }
  if (typeof request.durationMs === 'number')
    args.push(`duration=${Math.round(request.durationMs)}`)
  if (typeof request.holdMs === 'number')
    args.push(`hold=${Math.round(request.holdMs)}`)
  if (request.button)
    args.push(`button=${request.button}`)
  if (request.key)
    args.push(`key=${request.key.replace(/[^\w+\-=,.;'/\\[\]`]/g, '')}`)
  if (request.text !== undefined)
    args.push(`text64=${Buffer.from(request.text, 'utf8').toString('base64')}`)
  // A long drag takes its time.
  return runKvm(binDir, args, 30_000 + (request.durationMs ?? 0) + (request.holdMs ?? 0))
}

/** What the desktop looks like to the input helper: locked (or an administrator prompt), or a window in front that blocks input. */
export interface DesktopState {
  locked?: boolean
  elevated?: string | null
  error?: string
}

/** Mouse and keyboard for a live view: one helper process for as long as it is open, instead of one per click. */
export class InputHelper {
  private constructor(private readonly input: Writable, private readonly kill: () => void) {}

  /** `admin`: a connection to the input program that runs as administrator (AdminInput.connect), instead of an own process. */
  static async start(binDir: string, onState: (state: DesktopState) => void, onExit: () => void, admin?: Duplex): Promise<InputHelper> {
    if (admin) {
      const ready = InputHelper.listen(admin, admin, onState)
      admin.once('close', onExit)
      admin.resume()
      await ready
      return new InputHelper(admin, () => admin.destroy())
    }
    const exe = kvmHelper(binDir)
    if (!exe)
      throw new Error('Desktop access needs the W-Link helper programs on Windows (wlink-kvm.exe is missing).')
    const child = spawn(exe, ['serve'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
    child.stdin!.on('error', () => {})
    const ready = InputHelper.listen(child.stdout!, child, onState)
    child.once('error', onExit)
    child.once('exit', onExit)
    await ready
    return new InputHelper(child.stdin!, () => child.kill())
  }

  private static listen(output: Readable, over: EventEmitter, onState: (state: DesktopState) => void): Promise<void> {
    let text = ''
    // Its first word means that the display is awake: only then is there something to capture.
    const ready = new Promise<void>((resolve) => {
      output.once('data', () => resolve())
      for (const event of ['exit', 'close', 'error'])
        over.once(event, () => resolve())
      setTimeout(resolve, 5000).unref?.()
    })
    output.setEncoding('utf8').on('data', (chunk: string) => {
      text += chunk
      const lines = text.split('\n')
      text = lines.pop()!
      for (const line of lines) {
        try {
          onState(JSON.parse(line) as DesktopState)
        }
        catch {}
      }
    })
    return ready
  }

  private line(...parts: Array<string | number>): void {
    if (this.input.writable)
      this.input.write(`${parts.join('\t')}\n`)
  }

  /** What positions refer to: a part of the desktop in screen pixels, or a window wherever it is. */
  area(area: { x: number, y: number, width: number, height: number } | { hwnd: string }): void {
    if ('hwnd' in area)
      this.line('window', area.hwnd)
    else
      this.line('area', Math.round(area.x), Math.round(area.y), Math.round(area.width), Math.round(area.height))
  }

  send(input: LiveInput): void {
    const encode = (value: string) => Buffer.from(value, 'utf8').toString('base64')
    switch (input.k) {
      case 'move': return this.line('m', input.x, input.y)
      case 'button': return this.line('b', input.button, input.down ? 1 : 0, input.x, input.y)
      case 'wheel': return this.line('w', input.dx, input.dy, input.x, input.y)
      case 'key': {
        const code = scanCodeOf(input.code)
        if (code)
          return this.line('k', code.scan, code.extended ? 1 : 0, input.down ? 1 : 0, input.text && input.key ? encode(input.key) : '-')
        // A key without a code here (some international ones): its character, at least.
        if (input.down && input.text && input.key)
          this.line('t', encode(input.key))
        return
      }
      case 'text': return input.text ? this.line('t', encode(input.text)) : undefined
      case 'press': return this.line('p', input.key.replace(/[\t\r\n]/g, ''))
      case 'release': return this.line('r')
      case 'free': return this.line('f')
    }
  }

  /** The helper lets go of everything held when its input ends. */
  stop(): void {
    this.input.end()
    setTimeout(this.kill, 3000).unref?.()
  }
}
