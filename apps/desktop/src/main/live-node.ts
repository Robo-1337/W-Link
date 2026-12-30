/**
 * The Windows node's side of the live view (core's live.ts): a hidden capture window per session (src/capture), and
 * the input helper that moves the mouse and presses the keys.
 */
import type { DesktopState, LiveCapture, LiveInputTarget, LiveRequest, LiveScreen, LiveSink, LiveView } from '@wlink/core'

import type { Duplex } from 'node:stream'

import { Buffer } from 'node:buffer'
import { join } from 'node:path'

import type { WebContents } from 'electron'

import { BrowserWindow, desktopCapturer, screen, session } from 'electron'

import { InputHelper } from '@wlink/core'

/** Chromium's capture source for each monitor, with the monitor's place on the desktop in screen pixels. */
interface Monitor extends LiveScreen {
  source: string
  area: { x: number, y: number, width: number, height: number }
}

async function monitors(): Promise<Monitor[]> {
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } })
  const displays = screen.getAllDisplays()
  const primary = screen.getPrimaryDisplay().id
  return sources.flatMap((source, index) => {
    const display = displays.find(d => String(d.id) === source.display_id) ?? displays[index]
    if (!display)
      return []
    const area = screen.dipToScreenRect(null, display.bounds)
    return [{ id: String(display.id), name: display.label || `Screen ${index + 1}`, width: area.width, height: area.height, primary: display.id === primary, source: source.id, area }]
  }).sort((a, b) => Number(b.primary) - Number(a.primary))
}

const pick = (list: Monitor[], id?: string) => list.find(m => m.id === id) ?? list[0]

/** The capture source for a window: its handle, in decimal. */
const windowSource = (hwnd: string) => `window:${Number(hwnd)}:0`

/** The capture windows that are open: one per live view, and several can run at once. */
const capturing = new Set<WebContents>()

export async function startCapture(request: LiveRequest, sink: LiveSink): Promise<LiveCapture> {
  // Only the capture windows may record the screen, and only the screen.
  session.fromPartition('wlink-capture').setPermissionRequestHandler((contents, permission, allow) => allow(permission === 'media' && capturing.has(contents)))
  const window = new BrowserWindow({
    show: false,
    width: 320,
    height: 200,
    skipTaskbar: true,
    webPreferences: { preload: join(__dirname, 'capture-preload.cjs'), partition: 'wlink-capture', sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  })
  const contents = window.webContents
  capturing.add(contents)
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  let view: LiveView = { ...request }
  let stopped = false
  let busy = false
  let failures = 0

  const command = (value: unknown) => {
    if (!stopped && !window.isDestroyed())
      contents.send('capture:command', value)
  }
  const show = async () => {
    const list = await monitors()
    const monitor = pick(list, view.screen)
    if (!monitor)
      throw new Error('This PC has no screen to show.')
    sink.event({ t: 'info', platform: 'windows', audio: true, screens: list.map(({ id, name, width, height, primary }) => ({ id, name, width, height, primary })) })
    command({ t: 'start', source: view.hwnd ? windowSource(view.hwnd) : monitor.source, maxWidth: view.maxWidth ?? 1920, fps: view.fps ?? 30, kbps: view.kbps ?? 10_000, audio: !!view.audio, codecs: request.codecs })
  }
  const checkRoom = () => {
    const now = sink.busy()
    if (now !== busy) {
      busy = now
      command({ t: now ? 'busy' : 'room' })
    }
  }
  const stop = () => {
    if (stopped)
      return
    stopped = true
    clearTimeout(displayTimer)
    capturing.delete(contents)
    screen.off('display-added', displaysChanged)
    screen.off('display-removed', displaysChanged)
    screen.off('display-metrics-changed', displaysChanged)
    if (!window.isDestroyed())
      window.destroy()
  }
  /** A monitor came, went, or changed its size: capture again, with the new list. */
  let displayTimer: ReturnType<typeof setTimeout> | undefined
  function displaysChanged() {
    clearTimeout(displayTimer)
    displayTimer = setTimeout(() => {
      if (!stopped)
        void show().catch(error => sink.end(String((error as Error).message), true))
    }, 500)
  }
  screen.on('display-added', displaysChanged)
  screen.on('display-removed', displaysChanged)
  screen.on('display-metrics-changed', displaysChanged)

  const ipc = contents.ipc
  ipc.on('capture:format', (_event, codec: string, width: number, height: number) => sink.event({ t: 'picture', codec, width, height }))
  ipc.on('capture:picture', (_event, key: boolean, ageMs: number, data: Uint8Array) => {
    failures = 0
    sink.video({ key, ageMs, data: Buffer.from(data.buffer, data.byteOffset, data.byteLength) })
    checkRoom()
  })
  ipc.on('capture:sound', (_event, data: Uint8Array) => sink.audio(data))
  ipc.on('capture:note', (_event, message: string) => sink.event({ t: 'note', message }))
  const captureFailed = (message: string) => {
    // A lock screen or an administrator prompt interrupts the capture for a moment: try again before giving up.
    if (stopped)
      return
    // A window that is gone stays gone; a display that is just waking up answers a moment later.
    if (++failures > (view.hwnd && !/Timeout/.test(message) ? 2 : 20))
      return sink.end(message, !view.hwnd)
    setTimeout(() => {
      if (!stopped)
        void show().catch(error => captureFailed(String((error as Error).message)))
    }, 1000)
  }
  ipc.on('capture:failed', (_event, message: string) => captureFailed(message))
  const gone = new Promise<never>((_resolve, reject) => contents.on('render-process-gone', () => {
    sink.end('The capture stopped unexpectedly.', true)
    reject(new Error('The capture stopped unexpectedly.'))
  }))
  gone.catch(() => {})

  try {
    const ready = new Promise<void>(resolve => ipc.once('capture:ready', () => resolve()))
    await Promise.race([window.loadFile(join(__dirname, 'capture.html')).then(() => ready), gone])
    await show()
  }
  catch (error) {
    stop()
    throw error
  }
  return {
    view: (change) => {
      // A window or a monitor replaces the other; everything else is kept as it was.
      const target = 'hwnd' in change || 'screen' in change ? { hwnd: change.hwnd, screen: change.screen } : {}
      view = { ...view, ...change, ...target }
      failures = 0
      void show().catch(error => sink.end(String((error as Error).message), true))
    },
    keyframe: () => command({ t: 'keyframe' }),
    room: checkRoom,
    stop,
  }
}

export async function startInput(binDir: string, request: LiveRequest, sink: LiveSink, connectAdmin?: () => Promise<Duplex>): Promise<LiveInputTarget> {
  let stopped = false
  // Without the program for administrator windows, everything else still works.
  const admin = await connectAdmin?.().catch((error) => {
    sink.event({ t: 'note', message: `Administrator windows cannot be used in this view. ${(error as Error).message}` })
    return undefined
  })
  const helper = await InputHelper.start(binDir, (state: DesktopState) => {
    if (state.error)
      sink.event({ t: 'note', message: state.error })
    else
      sink.event({ t: 'state', locked: state.locked || undefined, elevated: state.elevated || undefined, canFree: true, admin: !!admin || undefined })
  }, () => {
    if (!stopped)
      sink.end('The input helper stopped.', true)
  }, admin)
  let target: { hwnd?: string, screen?: string } = { hwnd: request.hwnd, screen: request.screen }
  const aim = async () => {
    if (target.hwnd)
      return helper.area({ hwnd: target.hwnd })
    const monitor = pick(await monitors(), target.screen)
    if (monitor)
      helper.area(monitor.area)
  }
  try {
    await aim()
  }
  catch (error) {
    stopped = true
    helper.stop()
    throw error
  }
  const again = () => void aim().catch(() => {})
  screen.on('display-metrics-changed', again)
  screen.on('display-removed', again)
  return {
    send: input => helper.send(input),
    view: (change) => {
      if (!('hwnd' in change || 'screen' in change))
        return
      target = { hwnd: change.hwnd, screen: change.screen }
      // Nothing held on the old target may stay down on the new one.
      helper.send({ t: 'input', k: 'release' })
      again()
    },
    stop: () => {
      stopped = true
      screen.off('display-metrics-changed', again)
      screen.off('display-removed', again)
      helper.stop()
    },
  }
}
