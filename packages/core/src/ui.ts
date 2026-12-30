import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'

import { helperProgram } from './helper-programs'

/**
 * Seeing and using windows without screenshots, on the node's desktop (part of desktop access):
 *
 * - **Controls** (`uiTree`): a window's buttons, fields, check boxes, lists, and text as a list, through Windows' UI
 *   Automation (what screen readers use). Win32, WinForms, WPF, Tk, Electron, and browsers all answer it.
 * - **Acting on a control** (`uiAct`): press, toggle, type into, focus, expand, select, or read a control found by its
 *   ID (from the tree), name, type, or automation ID, through UI Automation patterns, so no coordinates and no real
 *   mouse. A control without such a pattern gets a posted click at its middle. Returns the control afterwards.
 * - **Text on screen** (`ocr`): Windows' own text recognition (Windows.Media.Ocr) for apps that draw everything
 *   themselves, like games: lines and words with their positions.
 * - **Waiting** (`uiWait`): on the node, until a window, a control, or a text on screen appears (or goes away).
 *
 * One C# helper (native/helpers/wlink-ui.cs). Positions are screen pixels (the helper is DPI aware).
 */

export interface UiElement {
  id: string
  depth?: number
  type: string
  name?: string
  automationId?: string
  class?: string
  x?: number
  y?: number
  w?: number
  h?: number
  enabled?: boolean
  offscreen?: boolean
  focused?: boolean
  value?: string
  readOnly?: boolean
  toggled?: string
  selected?: boolean
  expanded?: string
  range?: [number, number, number]
  /** What `uiAct` can do with it: invoke, toggle, set, expand, collapse, select, scrollinto. */
  actions?: string[]
}

export interface UiTarget {
  hwnd: string
  /** A control's `id` from `uiTree`. */
  id?: string
  /** Its name (exact, else contained; any case). */
  name?: string
  /** Its type, such as Button, Edit, CheckBox, ListItem, TabItem, MenuItem. */
  type?: string
  automationId?: string
  /** Which match, from 0, when several match. */
  index?: number
}

export type UiAction = 'invoke' | 'click' | 'toggle' | 'set' | 'focus' | 'expand' | 'collapse' | 'select' | 'scrollinto' | 'read'

export interface OcrLine {
  text: string
  x: number
  y: number
  w: number
  h: number
  words: Array<{ text: string, x: number, y: number, w: number, h: number }>
}

export function uiHelper(binDir: string): string | undefined {
  return helperProgram(binDir, 'wlink-ui')
}

const encode = (text: string) => Buffer.from(text, 'utf8').toString('base64')

async function runUi<T>(binDir: string, args: string[], timeoutMs = 60_000): Promise<T> {
  const exe = uiHelper(binDir)
  if (!exe)
    throw new Error('Desktop access needs the W-Link helper programs on Windows (wlink-ui.exe is missing).')
  return new Promise((resolve, reject) => {
    execFile(exe, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 64 * 2 ** 20 }, (error, stdout) => {
      let reply: { ok?: boolean, error?: string }
      try {
        reply = JSON.parse(stdout)
      }
      catch {
        return reject(new Error(error ? `The UI helper failed: ${error.message}` : 'The UI helper gave no answer.'))
      }
      if (!reply.ok)
        return reject(new Error(reply.error ?? 'The UI helper failed.'))
      resolve(reply as T)
    })
  })
}

function targetArgs(target: Partial<UiTarget>): string[] {
  const args: string[] = []
  if (target.hwnd)
    args.push(`hwnd=${target.hwnd}`)
  if (target.id)
    args.push(`id=${target.id.replace(/[^\d.-]/g, '')}`)
  if (target.name !== undefined)
    args.push(`name64=${encode(target.name)}`)
  if (target.type)
    args.push(`type=${target.type.replace(/\W/g, '')}`)
  if (target.automationId !== undefined)
    args.push(`automationId64=${encode(target.automationId)}`)
  if (target.index !== undefined)
    args.push(`index=${Math.max(0, Math.floor(target.index))}`)
  return args
}

/** A window's controls, in tree order with their depth. `filter: 'all'` also lists layout-only elements. */
export function uiTree(binDir: string, options: { hwnd: string, depth?: number, max?: number, filter?: 'interactive' | 'all', view?: 'control' | 'raw' }): Promise<{ elements: UiElement[], visited: number, truncated: boolean, minimized?: boolean }> {
  const args = ['tree', `hwnd=${options.hwnd}`]
  if (options.depth)
    args.push(`depth=${Math.floor(options.depth)}`)
  if (options.max)
    args.push(`max=${Math.floor(options.max)}`)
  if (options.filter)
    args.push(`filter=${options.filter}`)
  if (options.view)
    args.push(`view=${options.view}`)
  return runUi(binDir, args)
}

/** Acts on one control and returns it afterwards. `value` is the text for `set`; `state` (on, off) for `toggle`. */
export function uiAct(binDir: string, target: UiTarget, action: UiAction, options: { value?: string, state?: 'on' | 'off' } = {}): Promise<{ action: string, how: string, element: UiElement & { gone?: boolean } }> {
  const args = ['act', ...targetArgs(target), `action=${action}`]
  if (options.value !== undefined)
    args.push(`value64=${encode(options.value)}`)
  if (options.state)
    args.push(`state=${options.state}`)
  return runUi(binDir, args)
}

/** The text in a window (or on the whole screen), with positions in screen pixels. */
export function ocr(binDir: string, options: { hwnd?: string } = {}): Promise<{ text: string, lines: OcrLine[], originX: number, originY: number }> {
  return runUi(binDir, ['ocr', ...(options.hwnd ? [`hwnd=${options.hwnd}`] : [])])
}

export interface UiWait {
  kind: 'window' | 'element' | 'text'
  /** window: part of its title. */
  title?: string
  /** element: the control, as for `uiAct`. text: the window to read (else the whole screen). */
  target?: Partial<UiTarget>
  /** text: what to find on screen (any case, part of a line). */
  text?: string
  /** Wait until it is gone instead. */
  gone?: boolean
  timeoutSec?: number
}

/** Waits on the node until the window, control, or text is there (or gone). `met` is false when time ran out. */
export function uiWait(binDir: string, wait: UiWait): Promise<{ met: boolean, seconds: number, found?: unknown }> {
  const timeoutSec = Math.min(Math.max(Math.floor(wait.timeoutSec ?? 30), 1), 3600)
  const args = ['wait', `kind=${wait.kind}`, `timeout=${timeoutSec}`, ...targetArgs(wait.target ?? {})]
  if (wait.title !== undefined)
    args.push(`title64=${encode(wait.title)}`)
  if (wait.text !== undefined)
    args.push(`text64=${encode(wait.text)}`)
  if (wait.gone)
    args.push('gone=1')
  return runUi(binDir, args, (timeoutSec + 30) * 1000)
}
