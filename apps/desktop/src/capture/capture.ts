/**
 * The node's capture page: a hidden window that records one screen or window with Chromium's own capturer, encodes it
 * (H.264 on the GPU when it can, else VP8, else single JPEG pictures), and hands the result to the main process.
 */

interface CaptureCommand {
  t: 'start' | 'keyframe' | 'room' | 'busy' | 'stop'
  /** Chromium's capture source, such as `screen:0:0` or `window:<handle>:0`. */
  source?: string
  maxWidth?: number
  fps?: number
  kbps?: number
  audio?: boolean
  codecs?: Array<'h264' | 'vp8' | 'jpeg'>
}

declare global {
  interface Window {
    capture: {
      onCommand: (run: (command: CaptureCommand) => void) => void
      ready: () => void
      picture: (key: boolean, ageMs: number, data: Uint8Array) => void
      sound: (data: Uint8Array) => void
      format: (codec: string, width: number, height: number) => void
      failed: (message: string) => void
      note: (message: string) => void
    }
  }
  // Chromium has these; TypeScript's DOM library does not yet.
  class MediaStreamTrackProcessor<T> {
    constructor(options: { track: MediaStreamTrack, maxBufferSize?: number })
    readonly readable: ReadableStream<T>
  }
}

type Settings = Required<Omit<CaptureCommand, 't'>>
type Format = { codec: string, hardwareAcceleration?: 'prefer-hardware' | 'prefer-software', avc?: { format: 'annexb' } }

const formats: Record<'h264' | 'vp8', Format[]> = {
  h264: [
    { codec: 'avc1.64002a', hardwareAcceleration: 'prefer-hardware', avc: { format: 'annexb' } },
    { codec: 'avc1.4d002a', hardwareAcceleration: 'prefer-hardware', avc: { format: 'annexb' } },
    { codec: 'avc1.42e02a', hardwareAcceleration: 'prefer-software', avc: { format: 'annexb' } },
  ],
  vp8: [{ codec: 'vp8' }],
}

const text = (error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error))
/** Constraints for Chromium's desktop capturer, which the standard types do not know. */
const desktop = (mandatory: Record<string, unknown>) => ({ mandatory: { chromeMediaSource: 'desktop', ...mandatory } }) as unknown as MediaTrackConstraints

/** One capture, from start to stop. A change of what is shown starts a new one. */
class Capture {
  private track?: MediaStreamTrack
  private sound?: MediaStreamTrack
  private encoder?: VideoEncoder
  private canvas?: OffscreenCanvas
  private size = ''
  private stopped = false
  private wantKey = true
  private configuring = false
  /** The newest picture: sent again when the client asks for a key frame, or once more, sharper, when motion stops. */
  private last?: VideoFrame
  private refine?: ReturnType<typeof setTimeout>
  /** Formats that failed on this PC while capturing. */
  private readonly failed = new Set<string>()

  constructor(private readonly settings: Settings, private readonly busy: () => boolean) {}

  async start(): Promise<void> {
    const { source, maxWidth, fps, audio } = this.settings
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: desktop({ chromeMediaSourceId: source, minFrameRate: Math.min(fps, 30), maxFrameRate: fps, maxWidth, maxHeight: Math.round(maxWidth * 2.5) }),
    })
    this.track = stream.getVideoTracks()[0]!
    if (this.stopped)
      return this.stop()
    this.track.onended = () => {
      if (!this.stopped)
        window.capture.failed('Windows stopped the capture (the window or screen is gone).')
    }
    void this.pump(this.track)
    if (audio)
      void this.startSound().catch(error => window.capture.note(`No sound: ${text(error)}`))
  }

  private async pump(track: MediaStreamTrack): Promise<void> {
    const reader = new MediaStreamTrackProcessor<VideoFrame>({ track, maxBufferSize: 1 }).readable.getReader()
    try {
      for (;;) {
        const { value: frame, done } = await reader.read()
        if (done || !frame)
          return
        if (this.stopped) {
          frame.close()
          return
        }
        this.last?.close()
        this.last = frame
        await this.show()
      }
    }
    catch (error) {
      if (!this.stopped)
        window.capture.failed(text(error))
    }
  }

  /** There is room again, and the newest picture was skipped meanwhile. */
  private skipped = false
  room(): void {
    if (this.skipped)
      void this.show()
  }

  keyframe(): void {
    this.wantKey = true
    void this.show()
  }

  private async show(again = false): Promise<void> {
    const frame = this.last
    if (!frame || this.stopped)
      return
    if (this.configuring || this.busy() || (this.encoder && this.encoder.encodeQueueSize > 2)) {
      this.skipped = true
      return
    }
    this.skipped = false
    try {
      const width = frame.displayWidth & ~1
      const height = frame.displayHeight & ~1
      const size = `${width}x${height}`
      if (size !== this.size) {
        this.size = size
        this.configuring = true
        try {
          await this.useFormat(width, height)
        }
        finally {
          this.configuring = false
        }
      }
      // A newer picture may have come (and closed the old one) while the encoder was set up.
      const newest = this.last
      if (!newest || this.stopped)
        return
      if (this.canvas)
        return void await this.jpeg(width, height)
      const key = this.wantKey
      this.wantKey = false
      // Its own time stamp: the same picture can go out twice, and an encoder wants them to rise.
      const copy = new VideoFrame(newest, { timestamp: Math.round(performance.now() * 1000) })
      this.encoder!.encode(copy, { keyFrame: key })
      copy.close()
    }
    catch (error) {
      this.nextFormat(error)
    }
    clearTimeout(this.refine)
    if (!again && !this.canvas)
      this.refine = setTimeout(() => void this.show(true), 400)
  }

  /** Picks the first format the client shows and this PC encodes. */
  private async useFormat(width: number, height: number): Promise<void> {
    this.encoder?.close()
    this.encoder = undefined
    this.canvas = undefined
    this.wantKey = true
    const { codecs, fps, kbps } = this.settings
    for (const name of codecs) {
      if (name === 'jpeg')
        break
      for (const format of formats[name]) {
        if (this.failed.has(`${format.codec} ${format.hardwareAcceleration ?? ''}`))
          continue
        const config: VideoEncoderConfig = { ...format, width, height, framerate: fps, bitrate: kbps * 1000, latencyMode: 'realtime' }
        const supported = await VideoEncoder.isConfigSupported(config).then(r => r.supported, () => false)
        if (!supported)
          continue
        const encoder = new VideoEncoder({
          output: (chunk) => {
            if (this.encoder !== encoder || this.stopped)
              return
            const data = new Uint8Array(chunk.byteLength)
            chunk.copyTo(data)
            window.capture.picture(chunk.type === 'key', Math.max(0, performance.now() - chunk.timestamp / 1000), data)
          },
          error: (error) => {
            if (this.encoder === encoder)
              this.nextFormat(error)
          },
        })
        encoder.configure(config)
        this.encoder = encoder
        this.format = format
        window.capture.format(format.codec, width, height)
        return
      }
    }
    this.canvas = new OffscreenCanvas(width, height)
    window.capture.format('jpeg', width, height)
  }

  private format?: Format

  /** The encoder gave up (a busy GPU, a driver's limit): go on with the next format. */
  private nextFormat(error: unknown): void {
    if (this.stopped)
      return
    if (!this.format || this.canvas)
      return window.capture.failed(text(error))
    this.failed.add(`${this.format.codec} ${this.format.hardwareAcceleration ?? ''}`)
    this.format = undefined
    this.encoder = undefined
    this.size = ''
    setTimeout(() => void this.show(), 0)
  }

  private drawing = false
  private async jpeg(width: number, height: number): Promise<void> {
    if (this.drawing)
      return void (this.skipped = true)
    this.drawing = true
    try {
      const at = performance.now()
      this.canvas!.getContext('2d')!.drawImage(this.last!, 0, 0, width, height)
      const blob = await this.canvas!.convertToBlob({ type: 'image/jpeg', quality: 0.75 })
      if (!this.stopped)
        window.capture.picture(true, performance.now() - at, new Uint8Array(await blob.arrayBuffer()))
    }
    finally {
      this.drawing = false
    }
  }

  /** What this PC plays (Chromium's loopback), as Opus. */
  private async startSound(): Promise<void> {
    // Desktop sound only comes together with a picture: a tiny one, dropped at once.
    const stream = await navigator.mediaDevices.getUserMedia({ audio: desktop({}), video: desktop({ maxWidth: 64, maxHeight: 64 }) })
    stream.getVideoTracks().forEach(track => track.stop())
    const track = stream.getAudioTracks()[0]
    if (!track)
      throw new Error('Windows gave no sound.')
    this.sound = track
    if (this.stopped)
      return track.stop()
    const encoder = new AudioEncoder({
      output: (chunk) => {
        const data = new Uint8Array(chunk.byteLength)
        chunk.copyTo(data)
        if (!this.stopped)
          window.capture.sound(data)
      },
      error: error => window.capture.note(`No sound: ${text(error)}`),
    })
    encoder.configure({ codec: 'opus', sampleRate: 48_000, numberOfChannels: 2, bitrate: 128_000 })
    const reader = new MediaStreamTrackProcessor<AudioData>({ track }).readable.getReader()
    for (;;) {
      const { value, done } = await reader.read()
      if (done || !value)
        break
      if (encoder.state === 'configured')
        encoder.encode(value)
      value.close()
    }
    if (encoder.state === 'configured')
      encoder.close()
  }

  stop(): void {
    this.stopped = true
    clearTimeout(this.refine)
    this.track?.stop()
    this.sound?.stop()
    this.last?.close()
    this.last = undefined
    if (this.encoder && this.encoder.state !== 'closed')
      this.encoder.close()
    this.encoder = undefined
  }
}

let current: Capture | undefined
/** Told by the main process, which counts the pictures on their way. */
let busy = false

window.capture.onCommand((command) => {
  if (command.t === 'start') {
    current?.stop()
    busy = false
    const capture = new Capture({ source: command.source ?? '', maxWidth: command.maxWidth ?? 1920, fps: command.fps ?? 30, kbps: command.kbps ?? 10_000, audio: !!command.audio, codecs: command.codecs ?? ['h264', 'vp8', 'jpeg'] }, () => busy)
    current = capture
    capture.start().catch((error) => {
      if (current === capture)
        window.capture.failed(`Windows did not allow the capture (${text(error)}).`)
    })
  }
  else if (command.t === 'keyframe') {
    current?.keyframe()
  }
  else if (command.t === 'busy') {
    busy = true
  }
  else if (command.t === 'room') {
    busy = false
    current?.room()
  }
  else if (command.t === 'stop') {
    current?.stop()
    current = undefined
  }
})
window.capture.ready()

export {}
