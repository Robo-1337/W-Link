/**
 * The live view: a node's screen as video, and this PC's mouse and keyboard on it, for the person sitting here.
 * Used on the client's Remote desktop page and in its own window (Pop out).
 *
 * Nodes with live video are shown through WebCodecs. An older node only gives single pictures: those are fetched one
 * after the other, and clicks and keys go as before.
 */
import type { LiveEvent, LiveInput, LiveMessage, LiveRequest, LiveScreen, Screenshot } from '@wlink/core'

import type { ClientState, LivePacket } from '../shared/contracts'

import { errorText, h } from './dom'

type NodeView = ClientState['nodes'][number]

const qualities: Record<string, { label: string, maxWidth: number, fps: number, kbps: number }> = {
  fast: { label: 'Fast (720p)', maxWidth: 1280, fps: 30, kbps: 4000 },
  normal: { label: 'Normal (1080p)', maxWidth: 1920, fps: 30, kbps: 10_000 },
  smooth: { label: 'Smooth (60 a second)', maxWidth: 1920, fps: 60, kbps: 16_000 },
  sharp: { label: 'Sharp (full size)', maxWidth: 3840, fps: 30, kbps: 30_000 },
}

/** Browser key names to kvm-input's key names, for older nodes. */
const keyNames: Record<string, string> = {
  'Enter': 'enter', 'Tab': 'tab', 'Escape': 'esc', 'Backspace': 'backspace', 'Delete': 'delete', 'Insert': 'insert', ' ': 'space',
  'ArrowLeft': 'left', 'ArrowRight': 'right', 'ArrowUp': 'up', 'ArrowDown': 'down', 'Home': 'home', 'End': 'end', 'PageUp': 'pageup', 'PageDown': 'pagedown',
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, `f${i + 1}`])),
}

export interface LiveViewOptions {
  /** The node to show; undefined follows the client's selected node. */
  node?: string
  /** This view is its own window: "Back to W-Link" instead of "Pop out". */
  popped?: boolean
}

export interface LiveView {
  element: HTMLElement
  /** New state from the main process, about once a second. */
  update: (state: ClientState) => void
  /** Whether the view is on screen: it connects and disconnects with it. */
  setVisible: (visible: boolean) => void
}

export function createLiveView(options: LiveViewOptions = {}): LiveView {
  const canvas = h('canvas', { className: 'rd-screen', tabIndex: 0 })
  canvas.setAttribute('aria-label', 'The node\'s screen')
  canvas.setAttribute('role', 'application')
  const context = canvas.getContext('2d', { alpha: false, desynchronized: true })!
  const notice = h('div', { class: 'rd-notice' })
  const warning = h('div', { class: 'rd-warning small', hidden: true })
  const nodePicker = h('select', { title: 'Which node to show' })
  nodePicker.dataset.rd = 'node'
  const target = h('select', { title: 'A monitor, or one window' })
  target.dataset.rd = 'target'
  const quality = h('select', { title: 'Picture quality' }, ...Object.entries(qualities).map(([value, q]) => h('option', { value, textContent: q.label, selected: value === 'normal' })))
  quality.dataset.rd = 'quality'
  const fit = h('button', { textContent: 'Actual size', title: 'Every pixel as it is, with scroll bars, or fitted to the window' })
  const full = h('button', { textContent: 'Full screen', title: 'F11 goes back' })
  const sound = h('input', { type: 'checkbox' })
  sound.dataset.rd = 'sound'
  const soundLabel = h('label', { class: 'toggle inline' }, 'Sound', sound)
  const save = h('button', { textContent: 'Save picture', disabled: true })
  const pop = h('button', { textContent: options.popped ? 'Back to W-Link' : 'Pop out' })
  const connect = h('button', { textContent: 'Disconnect' })
  const status = h('div', { class: 'small muted rd-status' })
  const text = h('input', { type: 'text', placeholder: 'Text to type on the node' })
  const typeButton = h('button', { textContent: 'Type' })
  const keys = h('span', { class: 'rd-keys' })
  const frame = h('div', { class: 'rd-frame' }, canvas, warning, notice)
  const element = h(
    'div',
    { class: 'rd' },
    h('div', { class: 'rd-bar' }, nodePicker, target, quality, soundLabel, fit, full, save, pop, connect),
    frame,
    h('div', { class: 'rd-bar' }, keys, text, typeButton),
    status,
  )

  // ---------------- state ----------------

  let state: ClientState | undefined
  let node: NodeView | undefined
  let chosen = options.node
  let visible = false
  /** The person pressed Disconnect, or the node said no for good. */
  let paused = false
  /** Numbers the connections, so nothing of an old one reaches a new one. */
  let turn = 0
  let phase: 'off' | 'connecting' | 'live' | 'pictures' = 'off'
  let retry: ReturnType<typeof setTimeout> | undefined
  let attempts = 0
  let platform: 'windows' | 'android' | undefined
  let codec = ''
  let decoder: VideoDecoder | undefined
  let needKey = true
  let shown = 0
  let soundPackets = 0
  let bytes = 0
  let delay = 0
  let roundTrip = 0
  let hasPicture = false
  let shot: Screenshot | undefined
  let screens: LiveScreen[] = []
  let nodeState: Extract<LiveEvent, { t: 'state' }> = { t: 'state' }
  /** The node's last words about something that did not work, shown for a few seconds. */
  let note = ''
  let noteTimer: ReturnType<typeof setTimeout> | undefined
  const showNote = (words: string) => {
    note = words
    clearTimeout(noteTimer)
    noteTimer = setTimeout(() => {
      note = ''
      showState()
    }, 6000)
    showState()
  }
  /** Why the last connection ended. */
  let reason = ''
  const held = new Set<string>()

  const send = (value: LiveMessage) => {
    if (phase === 'live')
      window.wlink.client.live.send(value)
  }
  const input = (value: LiveInput) => (phase === 'pictures' ? oldInput(value) : send(value))

  let said = ''
  let warned = ''
  function say(what: string, action?: { label: string, run: () => void }, busy = false) {
    const key = `${what}|${action?.label ?? ''}|${busy}`
    if (key === said)
      return
    said = key
    notice.hidden = !what
    const button = action && h('button', { class: 'primary', textContent: action.label })
    if (button)
      button.onclick = action!.run
    notice.replaceChildren(h('div', { class: busy ? 'rd-busy' : '' }, what), ...(button ? [button] : []))
  }

  /** The words over the picture: what is going on, and what to do about it. */
  function showState() {
    connect.textContent = paused ? 'Connect' : 'Disconnect'
    const warn = (what?: string, free = false) => {
      warning.hidden = !what
      const key = `${what ?? ''}|${free}`
      // The same words again keep the button: a click on it must not lose it halfway.
      if (!what || key === warned)
        return
      warned = key
      const button = free && h('button', { class: 'small', textContent: 'Free the mouse' })
      if (button) {
        button.onclick = () => {
          input({ t: 'input', k: 'free' })
          canvas.focus()
        }
      }
      warning.replaceChildren(what ?? '', ...(button ? [button] : []))
    }
    warn()
    if (!options.popped && state?.liveWindow)
      return say('The live view is open in its own window.', { label: 'Bring it back here', run: () => void window.wlink.client.live.popIn().then(update) })
    if (!node)
      return say('Pair with a node first.')
    if (paused)
      return say(reason || 'Disconnected.', { label: 'Connect', run: resume })
    if (phase === 'connecting' || phase === 'off') {
      const wake = !node.reachable && node.canWake ? { label: `Wake ${node.name}`, run: () => void window.wlink.client.wake(node!.fingerprint) } : undefined
      return say(reason ? `${reason} Trying again…` : `Connecting to ${node.name}…`, wake, true)
    }
    if (nodeState.asleep)
      return say(`${node.name}'s screen is asleep.`, { label: 'Wake it', run: () => press('wake') })
    if (nodeState.locked) {
      return platform === 'android'
        ? say(`${node.name} is locked.`, { label: 'Unlock', run: () => press('unlock') })
        : say(`${node.name} is locked, or shows an administrator prompt. Windows does not let W-Link see or use that screen: someone has to do it at that PC.`)
    }
    if (!hasPicture)
      return say('Waiting for the first picture…', undefined, true)
    say('')
    if (nodeState.elevated && nodeState.admin)
      return warn('Windows asks for permission on that PC. Someone has to answer it there: no input from here reaches it.')
    if (nodeState.elevated) {
      return warn(`Windows ignores the mouse and keys from here while “${nodeState.elevated}” is in front: it runs as administrator.${nodeState.canFree ? ' To use such windows from here, turn on “Also windows that run as administrator” in W-Link Node on that PC (Manual > Desktop).' : ' Someone has to close it at that PC.'}`, !!nodeState.canFree)
    }
    warn(note)
  }

  const codecName = () => (codec.startsWith('avc1') ? 'H.264' : codec === 'vp8' ? 'VP8' : 'JPEG')

  function showStatus() {
    status.textContent = phase === 'live' && hasPicture
      ? `${canvas.width}×${canvas.height} · ${shown ? `${shown} pictures/s` : 'still picture'} · ${delay ? `${Math.round(delay)} ms delay · ` : ''}${(bytes * 8 / 1e6).toFixed(1)} Mbit/s · ${codecName()} · click the picture to control it`
      : phase === 'pictures'
        ? `${node?.name} runs an older W-Link Node: single pictures instead of video. Update it for the full live view.`
        : 'Needs "Share this desktop" on a PC (W-Link Node > Manual > Desktop), or "Screen access" on an Android node.'
    Object.assign(status.dataset, { fps: String(shown), delay: String(Math.round(delay)), phase, codec, sound: String(soundPackets) })
    shown = 0
    soundPackets = 0
    bytes = 0
  }

  // ---------------- connecting ----------------

  const wanted = () => visible && !paused && !!node && (options.popped || !state?.liveWindow)

  function resume() {
    paused = false
    reason = ''
    attempts = 0
    reconnect()
  }

  function disconnect() {
    turn++
    clearTimeout(retry)
    if (phase === 'live' || phase === 'connecting')
      void window.wlink.client.live.close().catch(() => {})
    phase = 'off'
    if (decoder && decoder.state !== 'closed')
      decoder.close()
    decoder = undefined
    codec = ''
    needKey = true
    delay = 0
    arrived.clear()
    nodeState = { t: 'state' }
    held.clear()
    audio.stop()
  }

  /** Nothing of the last node may stay on screen: a click would seem to go there. */
  function clearPicture() {
    hasPicture = false
    save.disabled = true
    shot = undefined
    context.fillStyle = '#000'
    context.fillRect(0, 0, canvas.width, canvas.height)
  }

  function reconnect() {
    disconnect()
    clearPicture()
    if (wanted())
      void open()
    showState()
    showStatus()
  }

  function later(why: string) {
    reason = why
    phase = 'off'
    clearTimeout(retry)
    if (wanted())
      retry = setTimeout(reconnect, Math.min(1000 * 2 ** attempts++, 8000))
    showState()
  }

  /** The monitor or window picked: "screen:<id>", "window:<handle>", or empty for the main monitor. */
  function picked(): { screen?: string, hwnd?: string } {
    const id = target.value.slice(target.value.indexOf(':') + 1)
    return target.value.startsWith('window:') ? { hwnd: id } : target.value.startsWith('screen:') ? { screen: id } : {}
  }

  async function request(): Promise<LiveRequest> {
    const q = qualities[quality.value]!
    const can = async (config: VideoDecoderConfig) => VideoDecoder.isConfigSupported(config).then(r => !!r.supported, () => false)
    const codecs: NonNullable<LiveRequest['codecs']> = []
    if (await can({ codec: 'avc1.64002a' }))
      codecs.push('h264')
    if (await can({ codec: 'vp8' }))
      codecs.push('vp8')
    return { ...picked(), maxWidth: q.maxWidth, fps: q.fps, kbps: q.kbps, audio: sound.checked && platform !== 'android', codecs: [...codecs, 'jpeg'] }
  }

  async function open() {
    const mine = turn
    const to = node!
    phase = 'connecting'
    if (to.platform && !to.live)
      return void pictures(mine)
    try {
      const ask = await request()
      if (mine !== turn)
        return
      await window.wlink.client.live.open(to.fingerprint, ask, mine)
      if (mine !== turn)
        return
      phase = 'live'
      showState()
    }
    catch (error) {
      if (mine !== turn)
        return
      const why = errorText(error)
      // Nothing was known about the node yet, and it turns out to have no live video.
      if (/HTTP 40[14]/.test(why) && !to.platform)
        return void pictures(mine)
      if (/is off on the node|not available on|not paired/.test(why)) {
        paused = true
        reason = why
        phase = 'off'
        return showState()
      }
      later(why)
    }
  }

  window.wlink.client.live.onPacket((packet: LivePacket) => {
    if (packet.id !== turn)
      return
    if (packet.k === 'close') {
      // An `end` event before it already said why.
      const why = reason || packet.reason || 'The connection was lost.'
      disconnect()
      return paused ? showState() : later(why)
    }
    phase = 'live'
    if (packet.k === 'video') {
      attempts = 0
      bytes += packet.data.byteLength
      showPicture(packet)
    }
    else if (packet.k === 'audio') {
      soundPackets++
      audio.play(packet.data)
    }
    else {
      onEvent(packet.event)
    }
  })

  function onEvent(event: LiveEvent) {
    switch (event.t) {
      case 'info':
        platform = event.platform
        screens = event.screens
        soundLabel.hidden = !event.audio
        showTargets()
        showKeys()
        return showState()
      case 'picture':
        reason = ''
        useCodec(event.codec, event.width, event.height)
        return showState()
      case 'state':
        nodeState = event
        return showState()
      case 'note':
        return showNote(event.message)
      case 'pong':
        roundTrip = performance.now() - event.at
        return
      case 'end':
        reason = event.reason
        paused = !event.retry
    }
  }

  // ---------------- pictures ----------------

  /** When each picture arrived, and how old it was then. */
  const arrived = new Map<number, { at: number, ageMs: number }>()

  function resize(width: number, height: number) {
    if (canvas.width === width && canvas.height === height)
      return
    canvas.width = width
    canvas.height = height
    layout()
  }

  function useCodec(name: string, width: number, height: number) {
    codec = name
    resize(width, height)
    if (decoder && decoder.state !== 'closed')
      decoder.close()
    decoder = undefined
    needKey = true
    if (name === 'jpeg')
      return
    const mine = new VideoDecoder({
      output: (picture) => {
        const seq = picture.timestamp
        if (decoder === mine)
          draw(picture, picture.displayWidth, picture.displayHeight)
        picture.close()
        done(seq)
      },
      error: () => {
        if (decoder !== mine)
          return
        useCodec(codec, canvas.width, canvas.height)
        send({ t: 'keyframe' })
      },
    })
    decoder = mine
    mine.configure({ codec: name, optimizeForLatency: true })
  }

  function showPicture(packet: Extract<LivePacket, { k: 'video' }>) {
    arrived.set(packet.seq, { at: performance.now(), ageMs: packet.ageMs })
    const data = packet.data as Uint8Array<ArrayBuffer>
    if (codec === 'jpeg') {
      const mine = turn
      createImageBitmap(new Blob([data], { type: 'image/jpeg' })).then((bitmap) => {
        if (mine === turn)
          draw(bitmap, bitmap.width, bitmap.height)
        bitmap.close()
      }).catch(() => {}).finally(() => done(packet.seq))
      return
    }
    if (!decoder || (needKey && !packet.key)) {
      send({ t: 'keyframe' })
      return done(packet.seq)
    }
    needKey = false
    decoder.decode(new EncodedVideoChunk({ type: packet.key ? 'key' : 'delta', timestamp: packet.seq, data }))
  }

  function draw(picture: CanvasImageSource, width: number, height: number) {
    resize(width, height)
    context.drawImage(picture, 0, 0)
    shown++
    if (!hasPicture) {
      hasPicture = true
      save.disabled = false
      showState()
    }
  }

  function done(seq: number) {
    send({ t: 'ack', seq })
    const seen = arrived.get(seq)
    if (seen) {
      const now = seen.ageMs + roundTrip / 2 + (performance.now() - seen.at)
      delay = delay ? delay * 0.8 + now * 0.2 : now
    }
    for (const old of [...arrived.keys()]) {
      if (old <= seq)
        arrived.delete(old)
    }
  }

  // ---------------- sound ----------------

  const audio = (() => {
    let output: AudioContext | undefined
    let opus: AudioDecoder | undefined
    let next = 0
    let stamp = 0
    const stop = () => {
      if (opus && opus.state !== 'closed')
        opus.close()
      opus = undefined
      void output?.close().catch(() => {})
      output = undefined
    }
    const playSample = (sample: AudioData) => {
      const to = output
      if (!to)
        return sample.close()
      const buffer = to.createBuffer(sample.numberOfChannels, sample.numberOfFrames, sample.sampleRate)
      for (let channel = 0; channel < sample.numberOfChannels; channel++)
        sample.copyTo(buffer.getChannelData(channel), { planeIndex: channel, format: 'f32-planar' })
      sample.close()
      // One piece after the other, a little behind: enough for an uneven network, and never growing.
      if (next < to.currentTime + 0.01 || next > to.currentTime + 0.35)
        next = to.currentTime + 0.06
      const source = to.createBufferSource()
      source.buffer = buffer
      source.connect(to.destination)
      source.start(next)
      next += buffer.duration
    }
    const play = (data: Uint8Array) => {
      if (!sound.checked)
        return
      if (!opus) {
        output = new AudioContext({ sampleRate: 48_000, latencyHint: 'interactive' })
        next = 0
        opus = new AudioDecoder({ output: playSample, error: stop })
        opus.configure({ codec: 'opus', sampleRate: 48_000, numberOfChannels: 2 })
      }
      opus.decode(new EncodedAudioChunk({ type: 'key', timestamp: stamp, data: data as Uint8Array<ArrayBuffer> }))
      stamp += 20_000
    }
    return { play, stop }
  })()

  // ---------------- mouse and keyboard ----------------

  /** Where the mouse is on the picture, 0 to 1. */
  const at = (event: MouseEvent) => {
    const box = canvas.getBoundingClientRect()
    const part = (n: number, size: number) => Math.min(1, Math.max(0, n / size))
    return { x: part(event.clientX - box.left, box.width), y: part(event.clientY - box.top, box.height) }
  }
  const buttons = ['left', 'middle', 'right', 'back', 'forward'] as const
  const usable = () => hasPicture && !nodeState.locked && !nodeState.asleep

  let moving: { x: number, y: number } | undefined
  let moveQueued = false
  canvas.onpointermove = (event) => {
    if (!usable())
      return
    moving = at(event)
    if (moveQueued)
      return
    // One position per drawn picture is plenty.
    moveQueued = true
    requestAnimationFrame(() => {
      moveQueued = false
      if (moving)
        input({ t: 'input', k: 'move', ...moving })
      moving = undefined
    })
  }
  // The pointer stays with the canvas while a button is down, so a drag that leaves the picture still ends. The buttons
  // themselves come from mouse events: pointer events report only the first of several.
  canvas.onpointerdown = event => canvas.setPointerCapture(event.pointerId)
  canvas.onmousedown = (event) => {
    event.preventDefault()
    canvas.focus()
    if (!usable())
      return
    moving = undefined
    held.add(`button ${event.button}`)
    input({ t: 'input', k: 'button', button: buttons[event.button] ?? 'left', down: true, ...at(event) })
  }
  canvas.onmouseup = (event) => {
    event.preventDefault()
    if (!held.delete(`button ${event.button}`))
      return
    moving = undefined
    input({ t: 'input', k: 'button', button: buttons[event.button] ?? 'left', down: false, ...at(event) })
  }
  canvas.oncontextmenu = event => event.preventDefault()
  canvas.addEventListener('wheel', (event) => {
    event.preventDefault()
    if (!usable())
      return
    // 100 pixels, or 3 lines, are one notch.
    const notch = event.deltaMode === 1 ? 3 : event.deltaMode === 2 ? 1 : 100
    const clamp = (n: number) => Math.max(-100, Math.min(100, n))
    input({ t: 'input', k: 'wheel', dx: clamp(event.deltaX / notch), dy: clamp(-event.deltaY / notch), ...at(event) })
  }, { passive: false })

  const release = () => {
    if (held.size)
      input({ t: 'input', k: 'release' })
    held.clear()
  }
  canvas.onblur = release
  window.addEventListener('blur', release)

  function key(event: KeyboardEvent, down: boolean) {
    event.preventDefault()
    event.stopPropagation()
    if (event.key === 'F11') {
      if (down && !event.repeat)
        toggleFull()
      return
    }
    if (!usable() || !event.code || event.key === 'Process')
      return
    if (down)
      held.add(event.code)
    else
      held.delete(event.code)
    // AltGr types characters (@, €, {): it looks like Ctrl+Alt, but is not a shortcut.
    const typing = [...event.key].length === 1 && !event.metaKey && (event.getModifierState('AltGraph') || !(event.ctrlKey || event.altKey))
    input({ t: 'input', k: 'key', code: event.code, key: event.key.slice(0, 30), down, text: typing || undefined })
  }
  canvas.onkeydown = event => key(event, true)
  canvas.onkeyup = event => key(event, false)

  const press = (name: string) => {
    input({ t: 'input', k: 'press', key: name })
    canvas.focus()
  }

  function showKeys() {
    const list: Array<[string, string]> = platform === 'android'
      ? [['Back', 'back'], ['Home', 'home'], ['Recents', 'recents'], ['Notifications', 'notifications'], ['Wake', 'wake'], ['Unlock', 'unlock'], ['Screen off', 'lock']]
      // Keys this PC keeps for itself.
      : [['Win', 'win'], ['Alt+Tab', 'alt+tab'], ['Alt+F4', 'alt+f4'], ['Esc', 'esc'], ['Task Manager', 'ctrl+shift+esc']]
    keys.replaceChildren(...list.map(([label, name]) => {
      const button = h('button', { className: 'small', textContent: label })
      button.dataset.key = name
      button.onclick = () => press(name)
      return button
    }))
  }

  const typeText = () => {
    if (text.value)
      input({ t: 'input', k: 'text', text: text.value })
    text.value = ''
  }
  typeButton.onclick = typeText
  text.onkeydown = (event) => {
    if (event.key === 'Enter')
      typeText()
  }

  // ---------------- older nodes: single pictures ----------------

  let sending = Promise.resolve()

  async function pictures(mine: number) {
    phase = 'pictures'
    platform = node!.platform
    soundLabel.hidden = true
    showTargets()
    showKeys()
    showState()
    while (mine === turn && wanted()) {
      const started = performance.now()
      try {
        const next = await window.wlink.client.desktop.shot(picked().hwnd, qualities[quality.value]!.maxWidth, node!.fingerprint)
        const data = Uint8Array.from(atob(next.png), c => c.charCodeAt(0))
        const bitmap = await createImageBitmap(new Blob([data], { type: 'image/png' }))
        if (mine === turn) {
          shot = next
          draw(bitmap, next.width, next.height)
          attempts = 0
        }
        bitmap.close()
      }
      catch (error) {
        if (mine !== turn)
          return
        const why = errorText(error)
        clearPicture()
        if (!/is off on the node/.test(why))
          return later(why)
        paused = true
        reason = why
        phase = 'off'
        return showState()
      }
      await new Promise(resolve => setTimeout(resolve, Math.max(100, 800 - (performance.now() - started))))
    }
  }

  /** The live view's input as kvm-input's whole clicks and keys. */
  let lastClick = { at: 0, x: 0, y: 0 }
  function oldInput(value: LiveInput) {
    const picture = shot
    const to = node?.fingerprint
    if (!picture || !to)
      return
    const hwnd = picked().hwnd
    const run = (request: Parameters<typeof window.wlink.client.desktop.input>[0]) => {
      sending = sending.then(() => window.wlink.client.desktop.input({ hwnd, ...request }, to)).then(() => {}, (error) => {
        showNote(errorText(error))
      })
    }
    const where = (p: { x: number, y: number }) => ({ x: Math.round(p.x * picture.width), y: Math.round(p.y * picture.height), scale: picture.scale })
    if (value.k === 'button' && !value.down) {
      if (value.button === 'right')
        return run({ action: 'rightclick', ...where(value) })
      const twice = performance.now() - lastClick.at < 500 && Math.abs(value.x - lastClick.x) < 0.01 && Math.abs(value.y - lastClick.y) < 0.01
      lastClick = { at: twice ? 0 : performance.now(), x: value.x, y: value.y }
      return run({ action: twice ? 'doubleclick' : 'click', ...where(value) })
    }
    if (value.k === 'wheel' && Math.abs(value.dy) >= 0.5)
      return run({ action: 'scroll', delta: Math.max(-50, Math.min(50, Math.round(value.dy) || Math.sign(value.dy))), ...where(value) })
    if (value.k === 'text')
      return run({ action: 'type', text: value.text })
    if (value.k === 'press')
      return run({ action: 'key', key: value.key })
    if (value.k !== 'key' || !value.down)
      return
    if (value.text)
      return run({ action: 'type', text: value.key })
    const name = keyNames[value.key] ?? (/^[a-z0-9]$/i.test(value.key) ? value.key.toLowerCase() : undefined)
    if (name) {
      const modifier = (label: string, ...codes: string[]) => (codes.some(c => held.has(c)) ? [label] : [])
      run({ action: 'key', key: [...modifier('ctrl', 'ControlLeft', 'ControlRight'), ...modifier('alt', 'AltLeft', 'AltRight'), ...modifier('win', 'MetaLeft', 'MetaRight'), ...modifier('shift', 'ShiftLeft', 'ShiftRight'), name].join('+') })
    }
  }

  // ---------------- the bar ----------------

  let windows: Array<{ hwnd: string, title: string, process: string }> = []

  let targetsShown = ''
  function showTargets() {
    const list: Array<[string, string]> = screens.length > 1
      ? screens.map(s => [s.primary ? '' : `screen:${s.id}`, `${s.name} (${s.width}×${s.height})${s.primary ? ', main' : ''}`])
      : [['', 'Whole desktop']]
    list.push(...windows.map((w): [string, string] => [`window:${w.hwnd}`, `${w.title.slice(0, 60)} (${w.process})`]))
    const shape = JSON.stringify(list)
    target.hidden = platform === 'android'
    // Rebuilding an open list closes it: only when something in it changed.
    if (shape === targetsShown)
      return
    targetsShown = shape
    const before = target.value
    target.replaceChildren(...list.map(([value, label]) => h('option', { value, textContent: label, selected: value === before })))
  }

  /** The windows are read again when the pointer reaches the list, so it is fresh when it opens. */
  let readAt = 0
  const readWindows = async () => {
    const from = node?.fingerprint
    if (!from || platform === 'android' || performance.now() - readAt < 2000)
      return
    readAt = performance.now()
    const list = await window.wlink.client.desktop.windows(from).catch(() => undefined)
    if (list && from === node?.fingerprint) {
      windows = list
      showTargets()
    }
  }
  target.onpointerenter = () => void readWindows()
  target.onfocus = () => void readWindows()

  const change = () => {
    if (phase === 'pictures')
      return
    if (phase !== 'live')
      return resume()
    const q = qualities[quality.value]!
    const to = picked()
    // The main monitor by its ID: leaving it out would mean "as before", and a window would stay.
    const monitor = to.screen ?? (screens.find(s => s.primary) ?? screens[0])?.id
    send({ t: 'view', ...(to.hwnd ? { hwnd: to.hwnd } : { screen: monitor }), maxWidth: q.maxWidth, fps: q.fps, kbps: q.kbps, audio: sound.checked })
  }
  target.onchange = () => {
    // Nothing of the last window may be clicked while the new one comes.
    clearPicture()
    showState()
    change()
  }
  quality.onchange = change
  sound.onchange = () => {
    if (!sound.checked)
      audio.stop()
    change()
  }
  nodePicker.onchange = () => {
    chosen = nodePicker.value
    pickNode()
  }
  connect.onclick = () => {
    if (paused)
      return resume()
    paused = true
    reason = ''
    reconnect()
  }
  pop.onclick = async () => {
    if (options.popped)
      return void await window.wlink.client.live.popIn()
    if (node) {
      disconnect()
      update(await window.wlink.client.live.popOut(node.fingerprint))
    }
  }
  save.onclick = () => {
    const stamp = new Date().toLocaleString('sv').replace(/:/g, '.')
    canvas.toBlob((blob) => {
      void blob?.arrayBuffer()
        .then(data => window.wlink.client.live.savePicture(`${node?.name ?? 'node'} ${stamp}`, new Uint8Array(data)))
        .then(file => file && `Saved: ${file}`, error => errorText(error))
        .then((done) => {
          if (done)
            showNote(done)
        })
    }, 'image/png')
  }

  let actual = false
  fit.onclick = () => {
    actual = !actual
    fit.textContent = actual ? 'Fit' : 'Actual size'
    layout()
  }
  let isFull = false
  function toggleFull() {
    void window.wlink.setFullScreen(!isFull)
  }
  full.onclick = () => {
    toggleFull()
    canvas.focus()
  }
  window.wlink.onFullScreen((on) => {
    isFull = on
    full.textContent = on ? 'Leave full screen' : 'Full screen'
    document.body.classList.toggle('live-full', on)
    layout()
  })

  /** The canvas takes exactly the picture's shape, so a position on it is a position on the node's screen. */
  function layout() {
    frame.classList.toggle('actual', actual)
    let width = canvas.width / devicePixelRatio
    let height = canvas.height / devicePixelRatio
    if (!actual) {
      // On the page the picture uses the width and what is left of the window's height; else the whole frame.
      const room = isFull || options.popped ? frame.clientHeight : Math.max(280, window.innerHeight - 300)
      const scale = Math.min(frame.clientWidth / canvas.width, room / canvas.height)
      if (!(scale > 0))
        return
      width = canvas.width * scale
      height = canvas.height * scale
    }
    canvas.style.width = `${Math.floor(width)}px`
    canvas.style.height = `${Math.floor(height)}px`
  }
  new ResizeObserver(layout).observe(frame)
  window.addEventListener('resize', layout)

  // ---------------- from the main process ----------------

  let nodesShown = ''

  function pickNode() {
    const list = state?.nodes ?? []
    const next = list.find(n => n.fingerprint === chosen) ?? list.find(n => n.selected)
    const changed = next?.fingerprint !== node?.fingerprint
    // An older node was updated meanwhile, and has live video now.
    const upgraded = !changed && phase === 'pictures' && !!next?.live
    node = next
    if (changed) {
      // Another node: its own monitors, windows, and picture. Nothing of the last one stays.
      windows = []
      screens = []
      readAt = 0
      targetsShown = ''
      target.replaceChildren()
      platform = next?.platform
      paused = false
      reason = ''
      attempts = 0
      showTargets()
      showKeys()
    }
    if (changed || upgraded)
      reconnect()
    if (node && nodePicker.value !== node.fingerprint)
      nodePicker.value = node.fingerprint
  }

  function update(next: ClientState) {
    const selected = (s?: ClientState) => s?.nodes.find(n => n.selected)?.fingerprint
    const wasOut = !!state?.liveWindow
    // On the client's page the view follows the selected node, until another one is picked in its own list.
    if (!options.popped && state && selected(state) !== selected(next))
      chosen = undefined
    state = next
    const shape = JSON.stringify(next.nodes.map(n => [n.fingerprint, n.name, n.reachable]))
    if (shape !== nodesShown) {
      nodesShown = shape
      nodePicker.replaceChildren(...next.nodes.map(n => h('option', { value: n.fingerprint, textContent: `${n.reachable ? '●' : '○'} ${n.name}`, selected: n.fingerprint === node?.fingerprint })))
      nodePicker.hidden = next.nodes.length < 2
    }
    pickNode()
    if (!options.popped && wasOut !== next.liveWindow) {
      element.classList.toggle('away', next.liveWindow)
      reconnect()
    }
    showState()
  }

  // A minimized window (or one in the tray) needs no video.
  let onPage = false
  const setVisible = () => {
    const now = onPage && document.visibilityState === 'visible'
    if (now === visible)
      return
    visible = now
    reconnect()
  }
  document.addEventListener('visibilitychange', setVisible)

  setInterval(() => {
    if (phase === 'live')
      send({ t: 'ping', at: performance.now() })
    if (visible)
      showStatus()
  }, 1000)
  showKeys()
  showTargets()
  showState()
  showStatus()

  return {
    element,
    update,
    setVisible: (on) => {
      onPage = on
      setVisible()
    },
  }
}
