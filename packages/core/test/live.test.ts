import type { LiveCapture, LiveEvent, LiveInput, LiveSink, LiveView } from '../src/live'

import { Buffer } from 'node:buffer'
import { createServer } from 'node:net'

import { afterEach, describe, expect, it } from 'vitest'

import { BoostHost } from '../src/boost'
import { createIdentity } from '../src/identity'
import { JobRunner } from '../src/jobs'
import { encodeFrame, encodeVideo, decodeVideo, FrameReader, LiveConnection, LiveHost, maxPicturesInFlight } from '../src/live'
import { scanCodeOf } from '../src/live-keys'
import { NodeLink, pairWithNode } from '../src/node-link'
import { Workspace } from '../src/workspace'
import { helpersDir } from '../src/helper-programs'
import { cleanup, startNode, tempStore } from './helpers'

const links: NodeLink[] = []
afterEach(async () => {
  links.splice(0).forEach(link => link.close())
  await cleanup()
})

async function until(what: string, check: () => unknown, timeoutMs = 5000): Promise<void> {
  const end = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > end)
      throw new Error(`Timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

async function setup(options: { failInput?: boolean, slowStart?: number } = {}) {
  const switches = { desktop: true, boost: true, claude: true }
  const seen = { inputs: [] as LiveInput[], views: [] as LiveView[], inputViews: [] as LiveView[], captureStopped: 0, inputStopped: 0, keyframes: 0 }
  let sink!: LiveSink
  const capture: LiveCapture = { view: view => seen.views.push(view), keyframe: () => seen.keyframes++, stop: () => seen.captureStopped++ }
  const store = tempStore()
  const workspace = new Workspace(store.path('projects'))
  const jobs = new JobRunner({ workspace, binDir: helpersDir() })
  const boost = new BoostHost({ workspace, jobs, enabled: () => switches.boost, claudeAccess: () => switches.claude })
  const audits: Array<{ action: string, detail?: string }> = []
  const live = new LiveHost({
    enabled: () => switches.desktop,
    audit: { record: (entry: { action: string }) => audits.push(entry) } as never,
    capture: async (_request, s) => {
      await new Promise(resolve => setTimeout(resolve, options.slowStart ?? 0))
      sink = s
      return capture
    },
    input: async () => {
      if (options.failInput)
        throw new Error('no input helper')
      return { send: input => seen.inputs.push(input), view: view => seen.inputViews.push(view), stop: () => seen.inputStopped++ }
    },
  })
  const node = await startNode({ live, boost, claudeAccess: () => switches.claude })
  const identity = createIdentity('laptop')
  const { code } = node.pairing.open()
  const saved = await pairWithNode({ address: node.url, code, identity })
  const link = new NodeLink({ ...saved, url: saved.url! }, identity)
  links.push(link)
  const open = async () => {
    const got = { events: [] as LiveEvent[], pictures: [] as Array<{ key: boolean, seq: number, data: string }>, audio: 0, closed: false }
    const connection = new LiveConnection(await link.openLive({ codecs: ['h264'] }), {
      event: event => got.events.push(event),
      video: p => got.pictures.push({ key: p.key, seq: p.seq, data: p.data.toString() }),
      audio: () => got.audio++,
      close: () => (got.closed = true),
    })
    return { connection, got }
  }
  return { switches, seen, audits, live, node, link, open, sink: () => sink }
}

describe('live view frames', () => {
  it('come out whole however the network cuts them, and a too large one is refused', () => {
    const frames: Array<[number, string]> = []
    const bytes = Buffer.concat([encodeFrame(1, Buffer.from('one')), encodeFrame(2, Buffer.alloc(0)), encodeFrame(3, Buffer.from('three'))])
    for (const step of [1, 2, 7, bytes.length]) {
      frames.length = 0
      const reader = new FrameReader(1000, (kind, payload) => frames.push([kind, payload.toString()]))
      for (let i = 0; i < bytes.length; i += step)
        reader.push(bytes.subarray(i, i + step))
      expect(frames).toEqual([[1, 'one'], [2, ''], [3, 'three']])
    }
    expect(() => new FrameReader(10, () => {}).push(encodeFrame(1, Buffer.alloc(11)))).toThrow(/too large/)
    const video = decodeVideo(encodeVideo({ key: true, seq: 7, ageMs: 12.4, data: Buffer.from('x') }).subarray(5))
    expect(video).toMatchObject({ key: true, seq: 7, ageMs: 12 })
  })

  it('knows the extended keys', () => {
    expect(scanCodeOf('ArrowLeft')).toEqual({ scan: 0x4B, extended: true })
    expect(scanCodeOf('Numpad4')).toEqual({ scan: 0x4B, extended: false })
    expect(scanCodeOf('KeyA')).toEqual({ scan: 0x1E, extended: false })
    expect(scanCodeOf('constructor')).toBeUndefined()
  })
})

describe('live view over the link', () => {
  it('carries pictures and sound one way, input the other, and logs one start and one end', async () => {
    const t = await setup()
    const { connection, got } = await t.open()
    await until('the capture', () => t.sink())
    t.sink().event({ t: 'picture', codec: 'avc1', width: 640, height: 360 })
    t.sink().video({ key: true, ageMs: 5, data: Buffer.from('picture') })
    t.sink().audio(Buffer.from('sound'))
    await until('a picture and sound', () => got.pictures.length && got.audio)
    expect(got.pictures[0]).toEqual({ key: true, seq: 1, data: 'picture' })
    connection.send({ t: 'input', k: 'button', button: 'left', down: true, x: 0.5, y: 0.25 })
    connection.send({ t: 'input', k: 'button', button: 'left', down: false, x: 0.5, y: 0.25 })
    connection.send({ t: 'input', k: 'text', text: 'secret words' })
    connection.send({ t: 'input', k: 'move', x: 7, y: 0 } as never) // outside the picture: skipped
    connection.send({ t: 'view', maxWidth: 1280 })
    connection.send({ t: 'ping', at: 42 })
    await until('the pong', () => got.events.some(e => e.t === 'pong' && e.at === 42))
    expect(t.seen.inputs.map(i => i.k)).toEqual(['button', 'button', 'text'])
    expect(t.seen.views).toEqual([{ maxWidth: 1280 }])
    expect(t.live.list()).toHaveLength(1)
    connection.close()
    await until('the end', () => t.seen.captureStopped && t.seen.inputStopped)
    expect(t.live.list()).toHaveLength(0)
    const mine = t.audits.filter(a => a.action.startsWith('live-'))
    expect(mine.map(a => a.action)).toEqual(['live-start', 'live-end'])
    expect(mine[1]!.detail).toMatch(/1 clicks, 1 key presses/)
    expect(JSON.stringify(t.audits)).not.toContain('secret')
  })

  it('keeps a window picked while the view is still starting', async () => {
    const t = await setup({ slowStart: 200 })
    const { connection } = await t.open()
    connection.send({ t: 'view', screen: '7', maxWidth: 1280 })
    connection.send({ t: 'view', hwnd: '0x12', fps: 60 })
    await until('the capture to hear of it', () => t.seen.views.length)
    expect(t.seen.views).toEqual([{ hwnd: '0x12', screen: undefined, maxWidth: 1280, fps: 60 }])
    expect(t.seen.inputViews).toEqual(t.seen.views)
  })

  it('skips pictures while too many are unacknowledged', async () => {
    const t = await setup()
    const { connection, got } = await t.open()
    await until('the capture', () => t.sink())
    for (let i = 0; i < maxPicturesInFlight; i++) {
      expect(t.sink().busy()).toBe(false)
      t.sink().video({ key: i === 0, ageMs: 0, data: Buffer.from('p') })
    }
    expect(t.sink().busy()).toBe(true)
    await until('the pictures', () => got.pictures.length === maxPicturesInFlight)
    // A client cannot acknowledge what was never sent.
    connection.send({ t: 'ack', seq: 1_000_000 })
    await until('room', () => !t.sink().busy())
    for (let i = 0; i < maxPicturesInFlight; i++)
      t.sink().video({ key: false, ageMs: 0, data: Buffer.from('p') })
    expect(t.sink().busy()).toBe(true)
  })

  it('is refused to Claude and while the switch is off, and ends when the switch goes off', async () => {
    const t = await setup()
    await expect(t.link.openLive({ via: 'claude' })).rejects.toThrow(/for a person/)
    const { got } = await t.open()
    await until('the capture', () => t.sink())
    t.switches.desktop = false
    expect(t.live.endAll('Desktop access was turned off on the node.')).toBe(1)
    await until('the close', () => got.closed)
    expect(got.events.at(-1)).toMatchObject({ t: 'end', retry: false })
    await expect(t.link.openLive({})).rejects.toThrow(/Desktop access is off/)
  })

  it('leaves nothing running when one part cannot start', async () => {
    const t = await setup({ failInput: true })
    const { got } = await t.open()
    await until('the close', () => got.closed)
    expect(got.events.at(-1)).toMatchObject({ t: 'end', reason: 'no input helper' })
    expect(t.seen.captureStopped).toBe(1)
    expect(t.live.list()).toHaveLength(0)
  })
})

describe('switches that go off', () => {
  it('close the tunnels they had allowed: all of them, or only Claude\'s', async () => {
    const t = await setup()
    const echo = createServer(socket => socket.on('error', () => {}).pipe(socket))
    await new Promise<void>(resolve => echo.listen(0, '127.0.0.1', resolve))
    const port = (echo.address() as { port: number }).port
    try {
      const closed = { app: false, claude: false, reverse: false }
      const app = await t.link.openTunnel(port)
      const claude = await t.link.openTunnel(port, 'claude')
      const reverse = await t.link.openReverse(port === 45_997 ? 45_998 : 45_997)
      app.on('error', () => {}).resume().on('close', () => (closed.app = true))
      claude.on('error', () => {}).resume().on('close', () => (closed.claude = true))
      reverse.on('error', () => {}).resume().on('close', () => (closed.reverse = true))
      expect(t.node.node.closeTunnels('claude')).toBe(1)
      await until('Claude\'s tunnel to close', () => closed.claude)
      expect(closed).toEqual({ app: false, claude: true, reverse: false })
      expect(t.node.node.closeTunnels()).toBe(2)
      await until('the others to close', () => closed.app && closed.reverse)
    }
    finally {
      echo.close()
    }
  })
})
