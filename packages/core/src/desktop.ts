import type { AuditLog } from './audit'
import type { DesktopRequest } from './commands'
import type { KnownDevice } from './devices'

import { shortFingerprint } from './identity'
import { listWindows, readPixels, sendInput, setTopmost, takeScreenshot, waitScreen } from './kvm'
import { ocr, uiAct, uiTree, uiWait } from './ui'

export interface DesktopHostOptions {
  /** Where W-Link's helper programs are. */
  binDir: string
  /** The node's **Desktop access** switch. Off by default; read on every request. */
  enabled: () => boolean
  audit?: AuditLog
  /** Called for each request, so the node window can show that its desktop is being used. */
  onUse?: (device: KnownDevice, what: string) => void
  /** Windows Remote Desktop as WLinkDev (node-service.ts): on, with a one-session password, or off. */
  remoteDesktop?: (device: KnownDevice, open: boolean) => Promise<{ user?: string, password?: string, message: string }>
}

/**
 * Desktop access (the KVM tools): window list, screenshots, and input on the desktop of the session the node app
 * runs in. It needs the node's Desktop access switch, which starts off, and every use is in the audit log.
 */
export class DesktopHost {
  constructor(readonly options: DesktopHostOptions) {}

  /** A person's live view of an older kind asks for a picture every second: one log line a minute is enough. */
  private readonly shots = new Map<string, number>()
  private quietShot(request: { via?: 'app' | 'claude', hwnd?: string }, device: KnownDevice): boolean {
    if (request.via !== 'app')
      return false
    const key = `${device.fingerprint} ${request.hwnd ?? ''}`
    const quiet = Date.now() - (this.shots.get(key) ?? 0) < 60_000
    if (!quiet)
      this.shots.set(key, Date.now())
    return quiet
  }

  refusal(): string | undefined {
    return this.options.enabled() ? undefined : 'Desktop access is off on the node. The node owner can turn it on in W-Link Node > Manual > Desktop.'
  }

  private record(device: KnownDevice, request: DesktopRequest, detail: string) {
    this.options.audit?.record({ action: request.cmd, device: `${device.name} (${shortFingerprint(device.fingerprint)})${request.via === 'claude' ? ' via AI' : ''}`, detail })
    this.options.onUse?.(device, request.cmd)
  }

  async handle(request: DesktopRequest, device: KnownDevice): Promise<unknown> {
    switch (request.cmd) {
      case 'kvm-windows': {
        const windows = await listWindows(this.options.binDir)
        this.record(device, request, `${windows.length} windows`)
        return { windows }
      }
      case 'kvm-screenshot': {
        const shot = await takeScreenshot(this.options.binDir, { hwnd: request.hwnd, maxWidth: request.maxWidth ?? 1280, region: request.region, zoom: request.zoom })
        if (!this.quietShot(request, device))
          this.record(device, request, `${request.hwnd ? `window ${request.hwnd}` : 'whole desktop'}${request.region ? ` region ${request.region.x},${request.region.y} ${request.region.width}x${request.region.height}` : ''}`)
        return shot
      }
      case 'kvm-pixel': {
        const read = await readPixels(this.options.binDir, { hwnd: request.hwnd, points: request.points })
        this.record(device, request, `${request.points.length} pixel${request.points.length === 1 ? '' : 's'} in ${request.hwnd ? `window ${request.hwnd}` : 'the desktop'}`)
        return read
      }
      case 'kvm-wait': {
        const { cmd: _cmd, via: _via, ...wait } = request
        this.record(device, request, `until ${wait.kind}${wait.color ? ` ${wait.not ? 'is not' : 'is'} ${wait.color}` : ''} in ${wait.hwnd ? `window ${wait.hwnd}` : 'the desktop'}`)
        return waitScreen(this.options.binDir, wait)
      }
      case 'kvm-topmost': {
        this.record(device, request, `${request.on ? 'always on top' : 'ordinary'}: window ${request.hwnd}`)
        return setTopmost(this.options.binDir, request.hwnd, request.on, request.front === true)
      }
      case 'ui-tree': {
        const tree = await uiTree(this.options.binDir, { hwnd: request.hwnd, depth: request.depth, max: request.max, filter: request.filter, view: request.view })
        this.record(device, request, `window ${request.hwnd}: ${tree.elements.length} controls`)
        return tree
      }
      case 'ui-act': {
        const { cmd: _cmd, via: _via, action, value, state, ...target } = request
        this.record(device, request, `${action} ${target.id ?? [target.type, target.name ?? target.automationId].filter(Boolean).join(' ')} in ${target.hwnd}${action === 'set' && value !== undefined ? ` (${value.length} chars)` : ''}`)
        return uiAct(this.options.binDir, target, action, { value, state })
      }
      case 'ui-wait': {
        const { cmd: _cmd, via: _via, kind, title, text, gone, timeoutSec, ...target } = request
        this.record(device, request, `${gone ? 'until gone' : 'for'} ${kind} ${title ?? text ?? target.name ?? target.id ?? ''}`)
        return uiWait(this.options.binDir, { kind, title, text, gone, timeoutSec, target })
      }
      case 'ocr': {
        const read = await ocr(this.options.binDir, { hwnd: request.hwnd })
        this.record(device, request, `${request.hwnd ? `window ${request.hwnd}` : 'whole desktop'}: ${read.lines.length} lines`)
        return read
      }
      case 'rdp-open':
      case 'rdp-close': {
        // For a person only: an AI app cannot use Windows' Remote Desktop app, and never gets WLinkDev's password.
        if (request.via === 'claude')
          throw new Error('Windows Remote Desktop is for people at a paired PC, not for AI apps. They use the desktop tools (screenshots, clicks, keys).')
        if (!this.options.remoteDesktop)
          throw new Error('This node cannot open Windows Remote Desktop.')
        const open = request.cmd === 'rdp-open'
        const reply = await this.options.remoteDesktop(device, open)
        this.record(device, request, open ? 'Windows Remote Desktop on, as WLinkDev (one-session password sent over the paired link)' : 'Windows Remote Desktop off')
        return reply
      }
      case 'kvm-input': {
        const { cmd: _cmd, via: _via, ...input } = request
        this.record(device, request, `${input.action}${input.mode ? ` (${input.mode})` : ''}${input.hwnd ? ` in ${input.hwnd}` : ''}${input.action === 'drag' ? ` from ${input.x},${input.y} to ${input.x2},${input.y2} in ${input.durationMs ?? 300} ms` : ''}${input.key ? ` key ${input.key}` : ''}${input.text !== undefined ? ` ${input.text.length} chars` : ''}`)
        return sendInput(this.options.binDir, input)
      }
    }
  }
}
