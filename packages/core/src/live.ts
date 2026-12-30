import type { Duplex } from 'node:stream'

import type { AuditLog } from './audit'
import type { KnownDevice } from './devices'

import { Buffer } from 'node:buffer'

import * as v from 'valibot'

import { errorMessage } from './errors'
import { shortFingerprint } from './identity'

/**
 * Live view: one upgraded connection (`/v1/live`) that carries the node's screen as video (and sound) to a paired PC,
 * and that PC's mouse and keyboard back, inside the pinned TLS link.
 *
 * Both directions send frames: 1 byte kind, 4 bytes length (big endian), then the payload.
 *
 *   node → client   json   LiveEvent: what the picture is, the node's state, answers to pings
 *                   video  1 byte flags (1: key frame), u32 sequence, u16 age (ms since capture), then the picture
 *                   audio  1 byte flags, then one Opus packet (48 kHz stereo)
 *   client → node   json   LiveMessage: input, acknowledged pictures, a new target or quality
 *
 * Pictures are numbered, and the client acknowledges them. The node skips pictures (before encoding them) while too
 * many are on their way, so a slow network lowers the frame rate instead of adding delay.
 */

export const liveFrame = { json: 1, video: 2, audio: 3 } as const
const headerBytes = 5
/** The largest frame either side accepts from the other. */
const maxToNode = 256 * 1024
const maxToClient = 32 * 1024 * 1024
/** Pictures on their way (sent, not acknowledged) before the node skips new ones. */
export const maxPicturesInFlight = 4

const screenId = v.pipe(v.string(), v.regex(/^[\w:-]{1,60}$/))
const windowId = v.pipe(v.string(), v.regex(/^(?:0x[0-9a-f]{1,16}|\d{1,20})$/i))
const view = {
  /** A monitor's ID from the node's list, or a window's handle; neither: the main monitor. */
  screen: v.optional(screenId),
  hwnd: v.optional(windowId),
  maxWidth: v.optional(v.pipe(v.number(), v.integer(), v.minValue(200), v.maxValue(7680))),
  fps: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(60))),
  kbps: v.optional(v.pipe(v.number(), v.integer(), v.minValue(200), v.maxValue(100_000))),
  audio: v.optional(v.boolean()),
}

/** What a client asks for, sealed in the upgrade request. */
export const liveRequestSchema = v.object({
  via: v.optional(v.picklist(['app', 'claude'])),
  ...view,
  /** The picture formats the client can show, best first. */
  codecs: v.optional(v.pipe(v.array(v.picklist(['h264', 'vp8', 'jpeg'])), v.maxLength(3))),
})
export type LiveRequest = v.InferOutput<typeof liveRequestSchema>
/** Checks a request that comes from a page. Throws when it is not one. */
export const parseLiveRequest = (value: unknown): LiveRequest => v.parse(liveRequestSchema, value)
export type LiveCodec = 'h264' | 'vp8' | 'jpeg'

/** Where the mouse is: 0 to 1 across and down the picture, whatever its size. */
const at = { x: v.pipe(v.number(), v.minValue(0), v.maxValue(1)), y: v.pipe(v.number(), v.minValue(0), v.maxValue(1)) }

const liveInputSchema = v.variant('k', [
  v.object({ t: v.literal('input'), k: v.literal('move'), ...at }),
  v.object({ t: v.literal('input'), k: v.literal('button'), button: v.picklist(['left', 'right', 'middle', 'back', 'forward']), down: v.boolean(), ...at }),
  /** Wheel steps (1 is one notch; fractions from a touchpad): positive dy scrolls up, positive dx right. */
  v.object({ t: v.literal('input'), k: v.literal('wheel'), dx: v.pipe(v.number(), v.minValue(-100), v.maxValue(100)), dy: v.pipe(v.number(), v.minValue(-100), v.maxValue(100)), ...at }),
  /** One physical key (`KeyboardEvent.code`), with the character it types here, so another layout still types it. */
  v.object({ t: v.literal('input'), k: v.literal('key'), code: v.pipe(v.string(), v.regex(/^\w{1,30}$/)), key: v.pipe(v.string(), v.maxLength(30)), down: v.boolean(), text: v.optional(v.boolean()) }),
  v.object({ t: v.literal('input'), k: v.literal('text'), text: v.pipe(v.string(), v.maxLength(10_000)) }),
  /** A named key or combination as in kvm-input (`ctrl+shift+esc`; on Android `back`, `home`, `wake`, …). */
  v.object({ t: v.literal('input'), k: v.literal('press'), key: v.pipe(v.string(), v.maxLength(40)) }),
  /** Lets go of every key and button still held (the window lost the focus). */
  v.object({ t: v.literal('input'), k: v.literal('release') }),
  /** Takes a window that blocks input (it runs as administrator) away from the front. Only for nodes that say `canFree`. */
  v.object({ t: v.literal('input'), k: v.literal('free') }),
])
export type LiveInput = v.InferOutput<typeof liveInputSchema>

const liveMessageSchema = v.union([
  liveInputSchema,
  v.object({ t: v.literal('ack'), seq: v.pipe(v.number(), v.integer(), v.minValue(0)) }),
  v.object({ t: v.literal('keyframe') }),
  v.object({ t: v.literal('ping'), at: v.number() }),
  v.object({ t: v.literal('view'), ...view }),
])
export type LiveMessage = v.InferOutput<typeof liveMessageSchema>
export type LiveView = Omit<Extract<LiveMessage, { t: 'view' }>, 't'>

export interface LiveScreen {
  id: string
  name: string
  width: number
  height: number
  primary?: boolean
}

/** What the node tells the client besides pictures. */
export type LiveEvent =
  /** The picture's format from here on; `codec` as WebCodecs names it, or `jpeg`. */
  | { t: 'picture', codec: string, width: number, height: number }
  /** What can be seen here, and which kind of device it is. */
  | { t: 'info', platform: 'windows' | 'android', screens: LiveScreen[], audio: boolean, note?: string }
  /** Something the person should know now; an absent field means it is over. */
  | { t: 'state', locked?: boolean, asleep?: boolean, /** The window in front runs as administrator: Windows blocks input to it. */ elevated?: string, /** The node understands `free`. */ canFree?: boolean, /** Input also reaches administrator windows, so `elevated` is Windows' own prompt. */ admin?: boolean }
  /** A few words for the person, such as why a key did nothing; what the node's state is stays as it was. */
  | { t: 'note', message: string }
  | { t: 'pong', at: number }
  /** The session is over, and why. */
  | { t: 'end', reason: string, retry: boolean }

export function encodeFrame(kind: number, payload: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(headerBytes + payload.length)
  out.writeUInt8(kind, 0)
  out.writeUInt32BE(payload.length, 1)
  out.set(payload, headerBytes)
  return out
}

export const encodeJson = (value: LiveEvent | LiveMessage): Buffer => encodeFrame(liveFrame.json, Buffer.from(JSON.stringify(value), 'utf8'))

const videoHeaderBytes = 7

export function encodeVideo(picture: { key: boolean, seq: number, ageMs: number, data: Uint8Array }): Buffer {
  const payload = Buffer.allocUnsafe(videoHeaderBytes + picture.data.length)
  payload.writeUInt8(picture.key ? 1 : 0, 0)
  payload.writeUInt32BE(picture.seq >>> 0, 1)
  payload.writeUInt16BE(Math.max(0, Math.min(65_535, Math.round(picture.ageMs))), 5)
  payload.set(picture.data, videoHeaderBytes)
  return encodeFrame(liveFrame.video, payload)
}

export function decodeVideo(payload: Buffer): { key: boolean, seq: number, ageMs: number, data: Buffer } {
  if (payload.length < videoHeaderBytes)
    throw new Error('A picture arrived cut short.')
  return { key: (payload.readUInt8(0) & 1) === 1, seq: payload.readUInt32BE(1), ageMs: payload.readUInt16BE(5), data: payload.subarray(videoHeaderBytes) }
}

/** Cuts a byte stream back into frames. Throws on a frame larger than `max`, so a broken peer cannot fill memory. */
export class FrameReader {
  private chunks: Buffer[] = []
  private size = 0

  constructor(private readonly max: number, private readonly onFrame: (kind: number, payload: Buffer) => void) {}

  push(chunk: Buffer): void {
    this.chunks.push(chunk)
    this.size += chunk.length
    while (this.size >= headerBytes) {
      const head = this.peek(headerBytes)
      const length = head.readUInt32BE(1)
      if (length > this.max)
        throw new Error('The live view sent a frame that is too large.')
      if (this.size < headerBytes + length)
        return
      const frame = this.take(headerBytes + length)
      this.onFrame(frame.readUInt8(0), frame.subarray(headerBytes))
    }
  }

  private peek(bytes: number): Buffer {
    if (this.chunks[0]!.length < bytes)
      this.chunks = [Buffer.concat(this.chunks)]
    return this.chunks[0]!
  }

  private take(bytes: number): Buffer {
    // Joined once per frame, not once per network packet.
    if (this.chunks[0]!.length < bytes)
      this.chunks = [Buffer.concat(this.chunks)]
    const first = this.chunks[0]!
    const out = first.subarray(0, bytes)
    if (first.length === bytes)
      this.chunks.shift()
    else
      this.chunks[0] = first.subarray(bytes)
    this.size -= bytes
    return out
  }
}

// ---------------- the client's end ----------------

export interface LiveHandlers {
  event: (event: LiveEvent) => void
  video: (picture: { key: boolean, seq: number, ageMs: number, data: Buffer }) => void
  audio: (packet: Buffer) => void
  /** Once, however it ended. */
  close: (reason?: string) => void
}

/** The client's end of a live view: hands out what arrives, and sends messages. */
export class LiveConnection {
  private closed = false

  constructor(private readonly socket: Duplex, handlers: LiveHandlers) {
    let reason: string | undefined
    const reader = new FrameReader(maxToClient, (kind, payload) => {
      if (kind === liveFrame.video)
        handlers.video(decodeVideo(payload))
      else if (kind === liveFrame.audio)
        handlers.audio(payload.subarray(1))
      else if (kind === liveFrame.json)
        handlers.event(JSON.parse(payload.toString('utf8')) as LiveEvent)
    })
    const end = () => {
      if (this.closed)
        return
      this.closed = true
      handlers.close(reason)
    }
    socket.on('data', (chunk: Buffer) => {
      try {
        reader.push(chunk)
      }
      catch (error) {
        reason = errorMessage(error)
        socket.destroy()
      }
    })
    socket.once('error', (error: Error) => {
      reason ??= errorMessage(error)
    })
    socket.once('end', () => socket.destroy())
    socket.once('close', end)
  }

  send(message: LiveMessage): void {
    if (!this.closed && !this.socket.destroyed)
      this.socket.write(encodeJson(message))
  }

  close(): void {
    this.socket.destroy()
  }
}

// ---------------- the node's end ----------------

/** Where a capture puts what it makes. */
export interface LiveSink {
  event: (event: LiveEvent) => void
  /** Returns the picture's number. */
  video: (picture: { key: boolean, ageMs: number, data: Uint8Array }) => number
  audio: (packet: Uint8Array) => void
  /** Whether a new picture should be skipped: too many are still on their way. */
  busy: () => boolean
  /** The capture cannot go on. */
  end: (reason: string, retry?: boolean) => void
}

/** A running capture of the screen or of one window. */
export interface LiveCapture {
  view: (view: LiveView) => void
  keyframe: () => void
  /** Pictures were acknowledged: there is room for new ones. */
  room?: () => void
  stop: () => void
}

/** Mouse and keyboard for one session. */
export interface LiveInputTarget {
  send: (input: LiveInput) => void
  view: (view: LiveView) => void
  /** Lets go of everything held, and ends. */
  stop: () => void
}

export interface LiveHostOptions {
  /** The node's **Desktop access** switch, read when a session opens. Turning it off ends open ones (see endAll). */
  enabled: () => boolean
  audit?: AuditLog
  onUse?: (device: KnownDevice, what: string) => void
  capture: (request: LiveRequest, sink: LiveSink) => Promise<LiveCapture>
  input: (request: LiveRequest, sink: LiveSink) => Promise<LiveInputTarget>
  /** Most sessions at once: each one encodes video. */
  maxSessions?: number
}

export interface LiveSessionView {
  id: number
  device: string
  since: number
}

interface Session extends LiveSessionView {
  fingerprint: string
  end: (reason: string, retry?: boolean) => void
}

/** Runs the node's side of live views: checks, limits, the audit log, and closing them. */
export class LiveHost {
  private readonly sessions = new Map<number, Session>()
  private nextId = 1

  constructor(readonly options: LiveHostOptions) {}

  refusal(via: 'app' | 'claude' | undefined): string | undefined {
    if (via === 'claude')
      return 'The live view is for a person at a paired PC. AI apps use the desktop tools (screenshots, clicks, keys).'
    return this.options.enabled() ? undefined : 'Desktop access is off on the node. The node owner can turn it on in W-Link Node > Manual > Desktop.'
  }

  list(): LiveSessionView[] {
    return [...this.sessions.values()].map(({ id, device, since }) => ({ id, device, since }))
  }

  /** Ends every session (the switch went off, Stop all), or one (Disconnect). */
  endAll(reason: string, id?: number): number {
    const chosen = [...this.sessions.values()].filter(s => id === undefined || s.id === id)
    for (const session of chosen)
      session.end(reason, false)
    return chosen.length
  }

  /** Serves one session on a connection that was already answered with 101. */
  serve(request: LiveRequest, device: KnownDevice, socket: Duplex, head: Buffer): void {
    const who = `${device.name} (${shortFingerprint(device.fingerprint)})`
    const id = this.nextId++
    const since = Date.now()
    const counts = { clicks: 0, keys: 0, pictures: 0 }
    let seq = 0
    let acked = 0
    let over = false
    let capture: LiveCapture | undefined
    let input: LiveInputTarget | undefined
    /** What the client changed while the capture was still starting: applied as soon as it runs. */
    let early: LiveView | undefined

    const write = (frame: Buffer) => {
      if (!over && !socket.destroyed)
        socket.write(frame)
    }
    const finish = (reason: string) => {
      if (over)
        return
      over = true
      this.sessions.delete(id)
      capture?.stop()
      input?.stop()
      const seconds = Math.round((Date.now() - since) / 1000)
      this.options.audit?.record({ action: 'live-end', device: who, detail: `${reason} after ${seconds} s: ${counts.pictures} pictures, ${counts.clicks} clicks, ${counts.keys} key presses` })
    }
    const end = (reason: string, retry = false) => {
      if (over)
        return
      write(encodeJson({ t: 'end', reason, retry }))
      finish(reason)
      socket.end()
      // A client that does not read must not keep the connection.
      setTimeout(() => socket.destroy(), 2000).unref?.()
    }
    const sink: LiveSink = {
      event: event => write(encodeJson(event)),
      video: (picture) => {
        seq++
        counts.pictures++
        write(encodeVideo({ ...picture, seq }))
        return seq
      },
      audio: packet => write(encodeFrame(liveFrame.audio, Buffer.concat([Buffer.from([0]), packet]))),
      busy: () => over || seq - acked >= maxPicturesInFlight,
      end,
    }

    const limit = this.options.maxSessions ?? 3
    if (this.sessions.size >= limit) {
      this.sessions.set(id, { id, device: device.name, fingerprint: device.fingerprint, since, end })
      return end(`${limit} live views are open on this node already. Close one first.`)
    }
    this.sessions.set(id, { id, device: device.name, fingerprint: device.fingerprint, since, end })
    this.options.audit?.record({ action: 'live-start', device: who, detail: request.hwnd ? `window ${request.hwnd}` : request.screen ? `screen ${request.screen}` : 'main screen' })
    this.options.onUse?.(device, 'live view')

    const handle = (message: LiveMessage) => {
      switch (message.t) {
        case 'ack':
          acked = Math.min(seq, Math.max(acked, message.seq))
          return capture?.room?.()
        case 'keyframe':
          return capture?.keyframe()
        case 'ping':
          return sink.event({ t: 'pong', at: message.at })
        case 'view': {
          const { t: _t, ...change } = message
          if (!capture) {
            // A window replaces a monitor and the other way round; the rest adds up.
            const target = 'hwnd' in change || 'screen' in change ? { hwnd: change.hwnd, screen: change.screen } : {}
            early = { ...early, ...change, ...target }
            return
          }
          capture.view(change)
          return input?.view(change)
        }
        case 'input':
          if (message.k === 'button' && message.down)
            counts.clicks++
          else if ((message.k === 'key' && message.down) || message.k === 'press' || message.k === 'text')
            counts.keys++
          return input?.send(message)
      }
    }
    const reader = new FrameReader(maxToNode, (kind, payload) => {
      if (over || kind !== liveFrame.json)
        return
      const parsed = v.safeParse(liveMessageSchema, JSON.parse(payload.toString('utf8')))
      // A message of a newer client is skipped, not fatal.
      if (parsed.success)
        handle(parsed.output)
    })
    const take = (chunk: Buffer) => {
      try {
        reader.push(chunk)
      }
      catch (error) {
        end(errorMessage(error))
      }
    }
    socket.on('data', take)
    socket.once('error', () => finish('the connection failed'))
    socket.once('end', () => socket.destroy())
    socket.once('close', () => finish('closed by the client'))
    if (head.length)
      take(head)

    void (async () => {
      // Input first: on Windows it also wakes a sleeping display, which a capture needs from its start.
      const [target] = await Promise.allSettled([this.options.input(request, sink)])
      const [started] = await Promise.allSettled([over ? Promise.reject(new Error('closed')) : this.options.capture(request, sink)])
      if (started.status === 'fulfilled')
        capture = started.value
      if (target.status === 'fulfilled')
        input = target.value
      // Closed while it was starting, or one part failed: nothing may stay behind.
      const failed = [started, target].find(part => part.status === 'rejected')
      if (over) {
        capture?.stop()
        input?.stop()
      }
      else if (failed) {
        end(errorMessage((failed as PromiseRejectedResult).reason), true)
      }
      else if (early) {
        capture?.view(early)
        input?.view(early)
      }
    })()
  }
}
