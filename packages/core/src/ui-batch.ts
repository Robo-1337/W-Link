/**
 * Batches of desktop steps for AI apps (`wlink_ui_batch`), and the coordinate rules of the single tools.
 *
 * A batch runs on the client, one link request per step, so it works with any node that has the steps' commands;
 * what has to be timed (waiting for a pixel, a change, a still screen) runs on the node itself, so its `ms` is the
 * node's own measure. One tool call replaces dozens of round trips through the model.
 *
 * Coordinates: `x`, `y` (and `x2`, `y2`, `region`, `points`) are pixels of a screenshot whose `scale` is given, from the
 * window's visible top-left corner (or the desktop's); without a scale they are real screen pixels (scale 1).
 */

import type { Region } from './kvm'

export type { Region }

export type LinkCall = <T>(request: Record<string, unknown>) => Promise<T>

export const inputActions = ['click', 'doubleclick', 'rightclick', 'type', 'key', 'scroll', 'restore', 'drag'] as const
export const stepActions = [...inputActions, 'sleep', 'wait', 'pixel', 'screenshot', 'act', 'topmost'] as const
export type StepAction = typeof stepActions[number]

export interface UiStep {
  action: StepAction
  /** A name for the step in the result. */
  label?: string
  hwnd?: string
  mode?: 'post' | 'send'
  scale?: number
  x?: number
  y?: number
  x2?: number
  y2?: number
  text?: string
  key?: string
  delta?: number
  durationMs?: number
  holdMs?: number
  button?: 'left' | 'right' | 'middle'
  /** sleep: how long. */
  ms?: number
  /** wait: what for. pixel, change, stable run on the node's screen; text, window, element as wlink_wait. */
  kind?: 'pixel' | 'change' | 'stable' | 'text' | 'window' | 'element'
  color?: string
  not?: boolean
  tolerance?: number
  region?: Region
  threshold?: number
  stableMs?: number
  timeoutMs?: number
  intervalMs?: number
  title?: string
  gone?: boolean
  /** pixel: several points at once, as [x, y] pairs. */
  points?: Array<[number, number]>
  /** pixel: the colour it must have (#rrggbb), else the step fails. */
  expect?: string
  maxWidth?: number
  zoom?: number
  /** act: what to do with the control (as wlink_ui_act's action). */
  do?: string
  id?: string
  name?: string
  type?: string
  automationId?: string
  index?: number
  value?: string
  state?: 'on' | 'off'
  /** topmost: on (default) or off. */
  on?: boolean
  front?: boolean
  /** Go on with the next step even if this one fails (or a wait runs out). */
  continueOnFail?: boolean
}

export interface StepResult {
  step: number
  action: StepAction
  label?: string
  ok: boolean
  /** How long the step took, seen from the client. A wait's own time on the node is in `waitedMs`. */
  ms: number
  error?: string
  [key: string]: unknown
}

export interface BatchResult {
  completed: number
  total: number
  ok: boolean
  ms: number
  failedAt?: number
  steps: StepResult[]
  images: Array<{ data: string, mimeType: string }>
}

const maxSteps = 200
const maxSleepMs = 600_000


/** A region given in screenshot pixels (with that scale) as real screen pixels. */
export function realRegion(region: Region | undefined, scale = 1): Region | undefined {
  if (!region)
    return undefined
  const s = scale > 0 ? scale : 1
  return { x: Math.max(0, Math.round(region.x / s)), y: Math.max(0, Math.round(region.y / s)), width: Math.max(1, Math.round(region.width / s)), height: Math.max(1, Math.round(region.height / s)) }
}

/** `#RGB`, `RRGGBB`, or `#RRGGBB` as `#rrggbb`; throws for anything else. */
export function colorOf(text: string): string {
  let hex = text.trim().replace(/^#/, '')
  if (/^[\da-f]{3}$/i.test(hex))
    hex = hex.split('').map(c => c + c).join('')
  if (!/^[\da-f]{6}$/i.test(hex))
    throw new Error(`"${text}" is not a colour: use #RRGGBB.`)
  return `#${hex.toLowerCase()}`
}

/** The largest difference of one channel between two colours. */
export function colorDistance(a: string, b: string): number {
  const x = Number.parseInt(colorOf(a).slice(1), 16)
  const y = Number.parseInt(colorOf(b).slice(1), 16)
  return Math.max(Math.abs((x >> 16 & 255) - (y >> 16 & 255)), Math.abs((x >> 8 & 255) - (y >> 8 & 255)), Math.abs((x & 255) - (y & 255)))
}

export interface ScreenshotReply { png: string, width: number, height: number, scale: number, originalWidth: number, originalHeight: number, originX: number, originY: number, region?: boolean }

/** A screenshot, of a region and zoomed when asked; refuses a node too old to cut regions (it would send everything). */
export async function uiScreenshot(call: LinkCall, options: { hwnd?: string, region?: Region, scale?: number, zoom?: number, maxWidth?: number }): Promise<ScreenshotReply & { regionAsked?: Region }> {
  const region = realRegion(options.region, options.scale ?? 1)
  const shot = await call<ScreenshotReply>({ cmd: 'kvm-screenshot', hwnd: options.hwnd, maxWidth: options.maxWidth, region, zoom: options.zoom && options.zoom > 1 ? options.zoom : undefined })
  if (region && !shot.region)
    throw new Error('This node\'s W-Link Node is too old to cut a region from a screenshot: update it (wlink_screenshot without region works).')
  return { ...shot, regionAsked: region }
}

/** Where an image pixel of that screenshot is in the window, for the next tools (which take window pixels with scale 1). */
export function screenshotNote(shot: ScreenshotReply & { regionAsked?: Region }, whole: 'window' | 'desktop'): string {
  if (shot.regionAsked) {
    const r = shot.regionAsked
    return `Region ${r.x},${r.y} ${shot.originalWidth}x${shot.originalHeight} of the ${whole}, shown at ${shot.scale}x (${shot.width}x${shot.height}). Image pixel (ix, iy) is ${whole} pixel (${r.x} + ix/${shot.scale}, ${r.y} + iy/${shot.scale}): give those to the other tools with scale 1.`
  }
  return `Image is ${shot.width}x${shot.height} (the ${whole} is ${shot.originalWidth}x${shot.originalHeight}). For wlink_ui_input, give x and y in this image's pixels and pass scale ${shot.scale}.`
}

export interface PixelReply { pixels: Array<{ x: number, y: number, color: string | null }>, ms: number }

/** Colours at points, given in screenshot pixels with `scale`. Answers with the points as given. */
export async function uiPixels(call: LinkCall, options: { hwnd?: string, points: Array<[number, number]>, scale?: number }): Promise<PixelReply> {
  const scale = options.scale && options.scale > 0 ? options.scale : 1
  if (!options.points.length)
    throw new Error('Give x and y, or points.')
  if (options.points.length > 64)
    throw new Error('64 points at most.')
  const reply = await call<PixelReply>({ cmd: 'kvm-pixel', hwnd: options.hwnd, points: options.points.map(([x, y]) => ({ x: Math.round(x / scale), y: Math.round(y / scale) })) })
  return { ...reply, pixels: reply.pixels.map((p, i) => ({ x: options.points[i]![0], y: options.points[i]![1], color: p.color })) }
}

export interface ScreenWaitReply { met: boolean, ms: number, polls: number, color?: string, first?: string, changed?: number, stableSinceMs?: number }

/** A wait on the node's screen: a pixel's colour, a region changing, or a region still. Coordinates as for readPixels. */
export async function uiScreenWait(call: LinkCall, options: { hwnd?: string, kind: 'pixel' | 'change' | 'stable', x?: number, y?: number, scale?: number, color?: string, not?: boolean, tolerance?: number, region?: Region, threshold?: number, stableMs?: number, timeoutMs?: number, intervalMs?: number }): Promise<ScreenWaitReply> {
  const scale = options.scale && options.scale > 0 ? options.scale : 1
  if (options.kind === 'pixel' && (options.x === undefined || options.y === undefined))
    throw new Error('A pixel wait needs x and y.')
  return call<ScreenWaitReply>({
    cmd: 'kvm-wait',
    hwnd: options.hwnd,
    kind: options.kind,
    x: options.x === undefined ? undefined : Math.round(options.x / scale),
    y: options.y === undefined ? undefined : Math.round(options.y / scale),
    color: options.color ? colorOf(options.color) : undefined,
    not: options.not || undefined,
    tolerance: options.tolerance,
    region: realRegion(options.region, scale),
    threshold: options.threshold,
    stableMs: options.stableMs,
    timeoutMs: Math.round(Math.min(Math.max(options.timeoutMs ?? 30_000, 0), 3_600_000)),
    intervalMs: options.intervalMs,
  })
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** Runs one step; throws when it fails. Returns what the result should show (without images). */
async function runStep(call: LinkCall, step: UiStep, images: BatchResult['images']): Promise<Record<string, unknown> & { failed?: string }> {
  const scale = step.scale && step.scale > 0 ? step.scale : 1
  switch (step.action) {
    case 'sleep': {
      const ms = Math.min(Math.max(step.ms ?? 0, 0), maxSleepMs)
      await sleep(ms)
      return { slept: ms }
    }
    case 'wait': {
      const kind = step.kind ?? 'pixel'
      const timeoutMs = Math.min(Math.max(step.timeoutMs ?? 10_000, 0), 3_600_000)
      if (kind === 'pixel' || kind === 'change' || kind === 'stable') {
        const reply = await uiScreenWait(call, { ...step, kind, timeoutMs })
        return { met: reply.met, waitedMs: reply.ms, polls: reply.polls, color: reply.color, changed: reply.changed, failed: reply.met ? undefined : `not met within ${timeoutMs} ms` }
      }
      const started = Date.now()
      const reply = await call<{ met: boolean, seconds: number, found?: unknown }>({
        cmd: 'ui-wait',
        kind,
        hwnd: step.hwnd,
        id: step.id,
        name: step.name,
        type: step.type,
        automationId: step.automationId,
        index: step.index,
        title: step.title,
        text: step.text,
        gone: step.gone || undefined,
        timeoutSec: Math.max(1, Math.ceil(timeoutMs / 1000)),
      })
      return { met: reply.met, waitedMs: Math.round(reply.seconds * 1000), elapsedMs: Date.now() - started, found: reply.found, failed: reply.met ? undefined : `not met within ${Math.max(1, Math.ceil(timeoutMs / 1000))} s` }
    }
    case 'pixel': {
      const points = step.points?.length ? step.points : step.x !== undefined && step.y !== undefined ? [[step.x, step.y] as [number, number]] : []
      const reply = await uiPixels(call, { hwnd: step.hwnd, points, scale })
      const colors = reply.pixels.map(p => p.color)
      let failed: string | undefined
      if (step.expect) {
        const tolerance = step.tolerance ?? 16
        const bad = reply.pixels.find(p => !p.color || colorDistance(p.color, step.expect!) > tolerance)
        if (bad)
          failed = `pixel ${bad.x},${bad.y} is ${bad.color ?? 'outside'}, not ${colorOf(step.expect)}`
      }
      return { colors: colors.length === 1 ? undefined : colors, color: colors.length === 1 ? colors[0] : undefined, failed }
    }
    case 'screenshot': {
      const shot = await uiScreenshot(call, { hwnd: step.hwnd, region: step.region, scale, zoom: step.zoom, maxWidth: step.maxWidth ?? (step.region ? 1600 : 1280) })
      images.push({ data: shot.png, mimeType: 'image/png' })
      return { image: images.length, width: shot.width, height: shot.height, scale: shot.scale, note: screenshotNote(shot, step.hwnd ? 'window' : 'desktop') }
    }
    case 'act': {
      if (!step.hwnd)
        throw new Error('act needs hwnd.')
      if (!step.do)
        throw new Error('act needs do: invoke, click, toggle, set, focus, expand, collapse, select, scrollinto, or read.')
      const reply = await call<{ how?: string, element?: unknown }>({ cmd: 'ui-act', hwnd: step.hwnd, id: step.id, name: step.name, type: step.type, automationId: step.automationId, index: step.index, action: step.do, value: step.value, state: step.state })
      return { how: reply.how, element: reply.element }
    }
    case 'topmost': {
      if (!step.hwnd)
        throw new Error('topmost needs hwnd.')
      return call({ cmd: 'kvm-topmost', hwnd: step.hwnd, on: step.on !== false, front: step.front || undefined })
    }
    default: {
      if (!(inputActions as readonly string[]).includes(step.action))
        throw new Error(`Unknown step action "${step.action}".`)
      const reply = await call<Record<string, unknown>>({
        cmd: 'kvm-input',
        hwnd: step.hwnd,
        action: step.action,
        mode: step.mode,
        x: step.x,
        y: step.y,
        scale: step.x !== undefined ? scale : undefined,
        text: step.text,
        key: step.key,
        delta: step.delta,
        x2: step.x2,
        y2: step.y2,
        durationMs: step.durationMs,
        holdMs: step.holdMs,
        button: step.button,
      })
      return { mode: reply.mode, target: reply.target }
    }
  }
}

/**
 * Runs the steps in order. `defaults` (hwnd, scale, mode) apply to every step that does not give its own. It stops at
 * the first failed step (an error, a wait that ran out, a pixel that is not the expected colour) unless that step has
 * `continueOnFail`, or `stopOnFail` is false.
 */
export async function runUiBatch(call: LinkCall, steps: UiStep[], options: { defaults?: Pick<UiStep, 'hwnd' | 'scale' | 'mode'>, stopOnFail?: boolean } = {}): Promise<BatchResult> {
  if (!Array.isArray(steps) || !steps.length)
    throw new Error('Give at least one step.')
  if (steps.length > maxSteps)
    throw new Error(`${steps.length} steps: ${maxSteps} at most in one batch.`)
  for (const [i, step] of steps.entries()) {
    if (!step || !(stepActions as readonly string[]).includes(step.action))
      throw new Error(`Step ${i + 1}: action must be one of ${stepActions.join(', ')}.`)
  }
  const started = Date.now()
  const images: BatchResult['images'] = []
  const results: StepResult[] = []
  let failedAt: number | undefined
  for (const [i, given] of steps.entries()) {
    const step: UiStep = { ...given, hwnd: given.hwnd ?? options.defaults?.hwnd, scale: given.scale ?? options.defaults?.scale, mode: given.mode ?? ((inputActions as readonly string[]).includes(given.action) ? options.defaults?.mode : undefined) }
    const begun = Date.now()
    let result: StepResult
    try {
      const { failed, ...data } = await runStep(call, step, images)
      result = { step: i + 1, action: step.action, label: step.label, ok: !failed, ms: Date.now() - begun, ...withoutEmpty(data), ...(failed ? { error: failed } : {}) }
    }
    catch (error) {
      result = { step: i + 1, action: step.action, label: step.label, ok: false, ms: Date.now() - begun, error: error instanceof Error ? error.message : String(error) }
    }
    results.push(result)
    if (!result.ok && failedAt === undefined)
      failedAt = i + 1
    if (!result.ok && !step.continueOnFail && options.stopOnFail !== false)
      break
  }
  return { completed: results.length, total: steps.length, ok: results.every(r => r.ok) && results.length === steps.length, ms: Date.now() - started, failedAt, steps: results, images }
}

function withoutEmpty(data: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined))
}
