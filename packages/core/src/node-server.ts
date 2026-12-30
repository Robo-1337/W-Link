import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Server } from 'node:https'
import type { Socket } from 'node:net'
import type { TLSSocket } from 'node:tls'

import type { OllamaFrame } from './ai-share'
import type { AuditLog } from './audit'
import type { BoostHost } from './boost'
import type { BoostRequest, DesktopRequest, LinkReply, LinkRequest, UpdateRequest } from './commands'
import type { DesktopHost } from './desktop'
import type { LiveHost } from './live'
import type { DeviceRegistry, KnownDevice } from './devices'
import type { Identity } from './identity'
import type { PairedDevice, PairingWindow } from './pairing'
import type { UpdateHost } from './update'

import { Buffer } from 'node:buffer'
import { createServer } from 'node:https'
import { randomBytes } from 'node:crypto'
import { createServer as createNetServer, connect as netConnect, isIP } from 'node:net'

import * as v from 'valibot'

import { frameNonce, maxOllamaBodyBytes, ollamaRequestSchema } from './ai-share'
import { boostCommands, desktopCommands, nodeFeatures, piecesRequestSchema, requestSchema, speedRequestSchema, streamRequestSchema, updateCommands } from './commands'
import { liveRequestSchema } from './live'
import { wakeOnLan } from './wake'
import { errorMessage } from './errors'
import { certificateFingerprint, shortFingerprint } from './identity'
import { pairFinishSchema, PairingError, pairStartSchema } from './pairing'
import { plainRequest } from './plain-http'
import { answerSpeedTest } from './speed-test'
import { deriveKey, LinkAuthError, maxMessageBytes, open, parseLinkKey, ReplayGuard, seal } from './protocol'
import { derToPem } from './x509'

export const defaultNodePort = 47900

export interface NodeServerOptions {
  identity: Identity
  /** Paired clients. Only these may connect, except while pairing is open. */
  devices: DeviceRegistry
  pairing: PairingWindow
  /** Node telemetry for the `status` command. */
  telemetry: () => Promise<unknown>
  /** Whether AI sharing is on. Read on every call, so the switch works without a restart. */
  shareAi?: () => boolean
  /** The Ollama that AI sharing forwards to: this PC's own. */
  ollamaUrl?: string
  /** Client addresses that may connect. Without a list, only loopback and private network addresses may. */
  allowIps?: string[]
  /** More networks to accept besides the private ones, as CIDR ranges (a VPN such as WireGuard): "10.6.0.0/24". */
  extraNetworks?: () => string[]
  /** Command requests per device per minute. AI calls have their own, higher limit. */
  rateLimitPerMinute?: number
  audit?: AuditLog
  log?: (line: string) => void
  /** Called for each authenticated request, for example to show the active devices. */
  onActivity?: (device: KnownDevice, what: string) => void
  /** Called after a device paired successfully and was saved. */
  onPaired?: (device: PairedDevice) => void
  /** Called after a client asked the node to forget it, and it was removed. */
  onForgotten?: (device: KnownDevice) => void
  /** CPU/GPU Boost and the remote tools for AI apps. Without it, Boost commands are refused. */
  boost?: BoostHost
  /** The node's **AI Access** switch: requests tagged `via: "claude"` need it. Off when not given. */
  claudeAccess?: () => boolean
  /** Desktop access (window list, screenshots, input). Without it, desktop commands are refused. */
  desktop?: DesktopHost
  /** The live view (video, sound, and input on one connection). Without it, `/v1/live` is refused. */
  live?: LiveHost
  /** Node updates over the link. Without it, update commands are refused. */
  update?: UpdateHost
  /** The node's **No limits** switch: paired devices' requests have no per-minute limits at all. */
  unlimited?: () => boolean
}

export interface NodeServer {
  server: Server
  /** Drops every open connection of one device, for example after it was forgotten. */
  disconnect: (fingerprint: string) => void
  /**
   * Closes open port forwards, reverse forwards, and file streams: all of them (Boost went off, Stop all), or only
   * those of AI apps (AI Access went off). A switch that is off must also end what it had allowed. Returns how many.
   */
  closeTunnels: (which?: 'all' | 'claude') => number
  /** Stops listening and drops every connection. */
  close: () => Promise<void>
}

/** The largest command body a paired device may send: the largest sealed message, and the envelope around it. */
const maxCommandBytes = maxMessageBytes + 4096
const maxPairingBytes = 4 * 1024
const aiRequestsPerMinute = 600
const pairingRequestsPerMinute = 10

/** Whether an IPv4 address is inside a CIDR range ("10.6.0.0/24"). False for anything that is not IPv4. */
export function inNetwork(address: string, range: string): boolean {
  const ip = address.replace(/^::ffff:/, '')
  const [base, bitsText] = range.trim().split('/')
  const bits = bitsText === undefined ? 32 : Number(bitsText)
  if (isIP(ip) !== 4 || !base || isIP(base) !== 4 || !Number.isInteger(bits) || bits < 0 || bits > 32)
    return false
  const toNumber = (text: string) => text.split('.').reduce((sum, part) => sum * 256 + Number(part), 0)
  // The network part of both: divide instead of shifting (JavaScript's bit operators are 32-bit signed).
  const size = 2 ** (32 - bits)
  return Math.floor(toNumber(ip) / size) === Math.floor(toNumber(base) / size)
}

/** True for loopback and private network addresses (IPv4 and IPv4-mapped IPv6), the only senders a LAN link needs. */
export function isPrivateAddress(address: string): boolean {
  const ip = address.replace(/^::ffff:/, '')
  if (ip === '::1')
    return true
  if (isIP(ip) !== 4)
    return false
  const [a, b] = ip.split('.').map(Number) as [number, number]
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

class TooLargeError extends Error {}

function readBody(request: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    if (Number(request.headers['content-length']) > maxBytes) {
      // Read and dropped, so the answer reaches a client that is still sending.
      request.resume()
      return reject(new TooLargeError('too large'))
    }
    const chunks: Buffer[] = []
    let size = 0
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > maxBytes) {
        reject(new TooLargeError('too large'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      try {
        resolve(Buffer.concat(chunks).toString('utf8'))
      }
      catch (error) {
        reject(error)
      }
    })
    request.on('error', reject)
  })
}

function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
}

/**
 * The node side of W-Link: an HTTPS server with mutual TLS 1.3.
 *
 * Every client presents its own certificate. A client whose public key is not pinned is dropped right after
 * the handshake, before it can send anything, unless pairing is open; then it may use the two pairing
 * endpoints and nothing else. Paired clients use `POST /v1` for commands and `POST /v1/ai` for shared Ollama
 * calls, both sealed with that device's link key.
 */
export function createNodeServer(options: NodeServerOptions): NodeServer {
  const replay = new ReplayGuard()
  const hits = new Map<string, number[]>()
  const fingerprints = new WeakMap<TLSSocket, string>()
  const sockets = new Map<string, Set<TLSSocket>>()
  const lastRejectLogged = new Map<string, number>()
  const log = options.log ?? (() => {})
  const ollamaUrl = options.ollamaUrl ?? 'http://127.0.0.1:11434'
  const describe = (name: string, fingerprint: string) => `${name} (${shortFingerprint(fingerprint)})`

  function allowedSender(address: string): boolean {
    if (options.allowIps?.length)
      return options.allowIps.includes(address.replace(/^::ffff:/, ''))
    return isPrivateAddress(address) || (options.extraNetworks?.() ?? []).some(range => inNetwork(address, range))
  }

  /** Counts a request against its bucket's per-minute limit. A refused request is not counted, so waiting is enough. */
  function underRateLimit(bucket: string, limit: number, now = Date.now()): boolean {
    const recent = (hits.get(bucket) ?? []).filter(at => now - at < 60_000)
    hits.set(bucket, recent)
    if (recent.length >= limit)
      return false
    recent.push(now)
    return true
  }

  /** Records a rejected connection, at most once a minute per address, so a flood cannot fill the audit log. */
  function auditReject(address: string, detail: string) {
    const now = Date.now()
    if (now - (lastRejectLogged.get(address) ?? 0) < 60_000)
      return
    lastRejectLogged.set(address, now)
    options.audit?.record({ action: 'reject', device: address, detail })
    log(`rejected ${address}: ${detail}`)
  }

  const server = createServer({
    key: options.identity.keyPem,
    cert: options.identity.certPem,
    minVersion: 'TLSv1.3',
    // Ask every client for its certificate, but check it here against the pins, not against a CA.
    requestCert: true,
    rejectUnauthorized: false,
  })
  // Idle kept-alive connections stay open for 2 minutes (Node.js closes them after 5 seconds): a client that is busy
  // for a few seconds must not send its next request on a connection the node is just closing.
  server.keepAliveTimeout = 120_000
  server.headersTimeout = 125_000

  // A connection that breaks before or during its handshake is the peer's affair, never an unhandled error here.
  server.on('tlsClientError', () => {})
  server.on('connection', (socket: Socket) => {
    const address = socket.remoteAddress ?? ''
    if (!allowedSender(address)) {
      auditReject(address, 'address not allowed')
      socket.destroy()
    }
  })

  server.on('secureConnection', (socket: TLSSocket) => {
    const address = socket.remoteAddress ?? ''
    const raw = socket.getPeerCertificate()?.raw
    let fingerprint: string | undefined
    try {
      fingerprint = raw ? certificateFingerprint(raw) : undefined
    }
    catch {}
    if (!fingerprint) {
      auditReject(address, 'no client certificate')
      socket.destroy()
      return
    }
    if (!options.devices.get(fingerprint) && !options.pairing.active) {
      auditReject(address, `unpaired device ${shortFingerprint(fingerprint)}`)
      socket.destroy()
      return
    }
    fingerprints.set(socket, fingerprint)
    const set = sockets.get(fingerprint) ?? new Set()
    set.add(socket)
    sockets.set(fingerprint, set)
    socket.once('close', () => {
      set.delete(socket)
      if (!set.size)
        sockets.delete(fingerprint)
    })
  })

  async function handlePairing(request: IncomingMessage, response: ServerResponse, socket: TLSSocket, fingerprint: string, step: 'start' | 'finish') {
    const address = socket.remoteAddress ?? ''
    if (!underRateLimit(`pair ${address}`, pairingRequestsPerMinute))
      return json(response, 429, { error: 'Too many pairing requests. Wait a minute.' })
    let body: unknown
    try {
      body = JSON.parse(await readBody(request, maxPairingBytes))
    }
    catch {
      return json(response, 400, { error: 'The pairing request is unreadable.' })
    }
    try {
      if (step === 'start') {
        const message = v.parse(pairStartSchema, body)
        const raw = socket.getPeerCertificate().raw
        const reply = options.pairing.start(message, { fingerprint, certPem: derToPem(raw) })
        // Each start uses one of the code's attempts. A wrong code is only detected on the client, so record every start.
        options.audit?.record({ action: 'pair-attempt', device: describe(message.clientName, fingerprint), detail: address })
        log(`pairing attempt from ${describe(message.clientName, fingerprint)} at ${address}`)
        return json(response, 200, reply)
      }
      const device = options.pairing.finish(v.parse(pairFinishSchema, body), { fingerprint })
      await options.devices.add(device)
      options.audit?.record({ action: 'pair', device: describe(device.name, device.fingerprint), detail: address })
      log(`paired ${describe(device.name, device.fingerprint)}`)
      options.onPaired?.(device)
      return json(response, 200, { ok: true, nodeName: options.identity.name })
    }
    catch (error) {
      const message = error instanceof PairingError ? error.message : error instanceof v.ValiError ? 'The pairing request is invalid.' : 'Pairing failed on the node.'
      options.audit?.record({ action: 'pair-failed', device: `${address} (${shortFingerprint(fingerprint)})`, detail: message })
      return json(response, 400, { error: message })
    }
  }

  /** Opens and checks a sealed request from a paired device. Answers 401 itself and returns undefined when it is not authentic. */
  async function authenticate(request: IncomingMessage, response: ServerResponse, device: KnownDevice, maxBytes: number) {
    const key = deriveKey(parseLinkKey(device.linkKey))
    let opened: ReturnType<typeof open>
    try {
      opened = open(key, 'request', JSON.parse(await readBody(request, maxBytes)))
    }
    catch (error) {
      log(`rejected a request from ${describe(device.name, device.fingerprint)}: ${error instanceof LinkAuthError ? error.message : 'unreadable'}`)
      response.writeHead(error instanceof TooLargeError ? 413 : 401).end()
      return undefined
    }
    if (!replay.accept(opened.nonce)) {
      options.audit?.record({ action: 'reject', device: describe(device.name, device.fingerprint), detail: 'replayed request' })
      log(`rejected a repeated request from ${describe(device.name, device.fingerprint)}`)
      response.writeHead(401).end()
      return undefined
    }
    return { ...opened, key }
  }

  async function dispatch(request: LinkRequest, device: KnownDevice): Promise<unknown> {
    switch (request.cmd) {
      case 'ping': return { pong: true, node: options.identity.name, at: Date.now(), features: nodeFeatures }
      case 'status': return options.telemetry()
      case 'wake': {
        const sentTo = await wakeOnLan(request.macs)
        options.audit?.record({ action: 'wake', device: describe(device.name, device.fingerprint), detail: `${request.macs.join(', ')} → ${sentTo.join(', ')}` })
        return { sentTo }
      }
      default:
        if (desktopCommands.has(request.cmd))
          return options.desktop!.handle(request as DesktopRequest, device)
        if (updateCommands.has(request.cmd))
          return options.update!.handle(request as UpdateRequest, device)
        return options.boost!.handle(request as BoostRequest, device)
      case 'forget-me': {
        // Saved before the reply goes out, so a client that sees "forgotten" can rely on it.
        await options.devices.forget(device.fingerprint)
        options.audit?.record({ action: 'forget', device: describe(device.name, device.fingerprint), detail: 'asked by the device' })
        log(`forgot ${describe(device.name, device.fingerprint)} at its request`)
        options.onForgotten?.(device)
        return { forgotten: true }
      }
    }
  }

  async function handleCommand(request: IncomingMessage, response: ServerResponse, device: KnownDevice) {
    const opened = await authenticate(request, response, device, maxCommandBytes)
    if (!opened)
      return
    let reply: LinkReply
    const parsed = v.safeParse(requestSchema, opened.value)
    if (!parsed.success) {
      reply = { ok: false, error: `Unknown or invalid command: ${parsed.issues[0]?.message ?? ''}` }
    }
    else {
      const { cmd, via } = parsed.output
      const boost = boostCommands.has(cmd)
      const desktop = desktopCommands.has(cmd)
      const update = updateCommands.has(cmd)
      const claudeRefused = via === 'claude' && !(options.claudeAccess?.() ?? false) ? 'AI Access is off on the node. Turn it on in W-Link Node.' : undefined
      // Boost, desktop, and update requests (files, sync, jobs) are not rate limited: they come only from paired
      // devices, behind the node's own switches. The other commands keep a per-device limit.
      const refusal = !(boost || desktop || update) && !options.unlimited?.() && !underRateLimit(`cmd ${device.fingerprint}`, options.rateLimitPerMinute ?? 120)
        ? 'Too many requests. Wait a minute.'
        : boost
          ? (options.boost ? options.boost.refusal(via) : 'CPU/GPU Boost is not available on this node.')
          : desktop
            ? (options.desktop ? options.desktop.refusal() ?? claudeRefused : 'Desktop access is not available on this node.')
            : update
              ? (options.update ? options.update.refusal() ?? claudeRefused : 'Updates are not available on this node.')
              : claudeRefused
      if (refusal) {
        reply = { ok: false, error: refusal }
      }
      else {
        options.onActivity?.(device, via === 'claude' ? `${cmd} (AI)` : cmd)
        try {
          reply = { ok: true, result: await dispatch(parsed.output, device) }
        }
        catch (error) {
          reply = { ok: false, error: errorMessage(error) }
        }
      }
    }
    json(response, 200, seal(opened.key, 'reply', reply, opened.nonce))
    if (parsed.success && parsed.output.cmd === 'forget-me')
      response.once('finish', () => disconnect(device.fingerprint))
  }

  async function handleAi(request: IncomingMessage, response: ServerResponse, device: KnownDevice) {
    const opened = await authenticate(request, response, device, maxOllamaBodyBytes * 2)
    if (!opened)
      return
    let index = 0
    const send = (frame: OllamaFrame) => {
      response.write(`${JSON.stringify(seal(opened.key, 'reply', frame, frameNonce(opened.nonce, index++)))}\n`)
    }
    response.writeHead(200, { 'content-type': 'application/x-ndjson' })

    const parsed = v.safeParse(ollamaRequestSchema, opened.value)
    if (!(options.shareAi?.() ?? true)) {
      send({ kind: 'error', error: 'AI sharing is off on this node.' })
      return response.end()
    }
    if (!parsed.success) {
      send({ kind: 'error', error: 'This Ollama call is not shared. Only calls that run or list models are.' })
      return response.end()
    }
    const call = parsed.output
    options.onActivity?.(device, `ai ${call.path}`)

    const upstream = new AbortController()
    response.on('close', () => upstream.abort())
    try {
      const reply = await plainRequest(`${ollamaUrl}${call.path}`, {
        method: call.method,
        headers: call.contentType ? { 'content-type': call.contentType } : undefined,
        body: call.method === 'POST' ? call.body : undefined,
        signal: upstream.signal,
      })
      send({ kind: 'head', status: reply.status, contentType: reply.headers['content-type'] ?? 'application/json' })
      let chunks = 0
      for await (const chunk of reply.body) {
        send({ kind: 'chunk', data: (chunk as Buffer).toString('base64') })
        chunks++
      }
      send({ kind: 'end', chunks })
    }
    catch (error) {
      if (!upstream.signal.aborted)
        send({ kind: 'error', error: `Ollama on the node failed: ${errorMessage(error)}` })
    }
    response.end()
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const socket = request.socket as TLSSocket
    const fingerprint = fingerprints.get(socket)
    if (!fingerprint)
      return response.writeHead(401).end()
    if (request.method !== 'POST')
      return response.writeHead(404).end()

    if (request.url === '/v1/pair/start' || request.url === '/v1/pair/finish')
      return handlePairing(request, response, socket, fingerprint, request.url === '/v1/pair/start' ? 'start' : 'finish')

    // Checked on every request, so a device forgotten a moment ago is refused even on an open connection.
    const device = options.devices.get(fingerprint)
    if (!device)
      return response.writeHead(401).end()
    options.devices.touch(fingerprint)

    if (request.url === '/v1')
      return handleCommand(request, response, device)
    if (request.url === '/v1/ai') {
      if (!options.unlimited?.() && !underRateLimit(`ai ${fingerprint}`, aiRequestsPerMinute))
        return response.writeHead(429).end()
      return handleAi(request, response, device)
    }
    return response.writeHead(404).end()
  }

  /**
   * Port forwarding: a paired client opens an HTTP upgrade on `/v1/forward` with a sealed `{ port, via }` in the
   * `x-wlink-auth` header. The node then joins that TLS connection to `127.0.0.1:<port>` on this PC. Only local
   * dev servers can be reached, and only while CPU/GPU Boost is on (and AI Access, for AI apps).
   */
  const forwardsSeen = new Set<string>()
  /** Connections accepted on a reverse forward, waiting for the client to open their tunnel (/v1/reverse-accept). */
  const pendingReverse = new Map<string, { fingerprint: string, connection: Socket, timer: ReturnType<typeof setTimeout> }>()
  /** Reverse forwards' listeners, closed with the node. */
  const reverseServers = new Set<ReturnType<typeof createNetServer>>()
  /** Open forwards, reverse forwards and their connections, and file streams, with who asked for each. */
  const tunnels = new Map<TLSSocket, 'app' | 'claude'>()
  const track = (socket: TLSSocket, via: 'app' | 'claude') => {
    tunnels.set(socket, via)
    socket.once('close', () => tunnels.delete(socket))
  }
  server.on('upgrade', (request: IncomingMessage, socket: TLSSocket, head: Buffer) => {
    // From here on the HTTP server no longer looks after this connection: a reset must find someone listening.
    socket.on('error', () => {})
    // A peer that vanished (asleep, unplugged) is noticed, instead of its tunnel staying open for ever.
    socket.setKeepAlive(true, 20_000)
    const refuse = (status: string, why?: string) => {
      if (socket.destroyed || !socket.writable)
        return void socket.destroy()
      socket.end(`HTTP/1.1 ${status}\r\nconnection: close\r\ncontent-type: text/plain\r\n\r\n${why ?? ''}`)
    }
    const fingerprint = fingerprints.get(socket)
    const device = fingerprint ? options.devices.get(fingerprint) : undefined
    const upgrade = String(request.headers.upgrade).toLowerCase()
    const kind = request.url === '/v1/forward' && upgrade === 'wlink-tunnel'
      ? 'forward'
      : request.url === '/v1/stream' && upgrade === 'wlink-stream'
        ? 'stream'
        : request.url === '/v1/reverse' && upgrade === 'wlink-reverse'
          ? 'reverse'
          : request.url === '/v1/reverse-accept' && upgrade === 'wlink-reverse-accept'
            ? 'reverse-accept'
            : request.url === '/v1/live' && upgrade === 'wlink-live' ? 'live' : undefined
    if (!device || !kind)
      return refuse('401 Unauthorized')
    let opened: ReturnType<typeof open>
    try {
      opened = open(deriveKey(parseLinkKey(device.linkKey)), 'request', JSON.parse(Buffer.from(String(request.headers['x-wlink-auth'] ?? ''), 'base64url').toString('utf8')))
    }
    catch {
      return refuse('401 Unauthorized')
    }
    if (!replay.accept(opened.nonce))
      return refuse('401 Unauthorized')
    if (kind === 'live') {
      const parsed = v.safeParse(liveRequestSchema, opened.value)
      if (!parsed.success)
        return refuse('400 Bad Request', 'The live view request is invalid.')
      const refusal = options.live ? options.live.refusal(parsed.output.via) : 'The live view is not available on this node.'
      if (refusal)
        return refuse('403 Forbidden', refusal)
      options.onActivity?.(device, 'live view')
      // Small input messages and pictures go out at once, not gathered into larger packets.
      socket.setNoDelay(true)
      socket.setTimeout(0)
      socket.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: wlink-live\r\nconnection: Upgrade\r\n\r\n')
      options.live!.serve(parsed.output, device, socket, head)
      return
    }
    if (kind === 'stream') {
      // A streamed file: Boost (and AI Access, for AI apps) as for file-put / file-get; no request limits.
      const parsed = v.safeParse(v.union([streamRequestSchema, piecesRequestSchema, speedRequestSchema]), opened.value)
      if (!parsed.success)
        return refuse('400 Bad Request', 'The stream request is invalid.')
      const ask = parsed.output
      const refusal = options.boost ? options.boost.refusal(ask.via) : 'CPU/GPU Boost is not available on this node.'
      if (refusal)
        return refuse('403 Forbidden', refusal)
      if (ask.op === 'speed') {
        options.onActivity?.(device, 'speed test')
        track(socket, ask.via ?? 'app')
        socket.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: wlink-stream\r\nconnection: Upgrade\r\n\r\n')
        return void answerSpeedTest(ask, socket, head)
      }
      options.onActivity?.(device, `${ask.op === 'put' || (ask.op === 'pieces' && ask.direction === 'put') ? 'file-put' : 'file-get'} (stream)${ask.via === 'claude' ? ' (AI)' : ''}`)
      track(socket, ask.via ?? 'app')
      if (ask.op === 'pieces')
        return void options.boost!.pieces(ask, device, socket, head).catch(error => refuse('400 Bad Request', errorMessage(error)))
      options.boost!.stream(ask, device, socket, head).catch(error => refuse('400 Bad Request', errorMessage(error)))
      return
    }
    const ask = opened.value as { port?: unknown, via?: unknown, id?: unknown }
    const port = Number(ask.port)
    const via = ask.via === 'claude' ? 'claude' : 'app'
    const refusal = options.boost ? options.boost.refusal(via) : 'CPU/GPU Boost is not available on this node.'
    if (refusal)
      return refuse('403 Forbidden', refusal)
    if (kind === 'reverse-accept') {
      // One connection of a reverse forward: join it to this tunnel.
      const pending = typeof ask.id === 'string' ? pendingReverse.get(ask.id) : undefined
      if (!pending || pending.fingerprint !== device.fingerprint || pending.connection.destroyed)
        return refuse('404 Not Found', 'That connection is gone.')
      pendingReverse.delete(ask.id as string)
      clearTimeout(pending.timer)
      track(socket, via)
      socket.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: wlink-reverse-accept\r\nconnection: Upgrade\r\n\r\n')
      if (head.length)
        pending.connection.write(head)
      socket.pipe(pending.connection)
      pending.connection.pipe(socket)
      pending.connection.resume()
      socket.once('close', () => pending.connection.destroy())
      socket.once('error', () => pending.connection.destroy())
      pending.connection.once('close', () => socket.destroy())
      pending.connection.once('error', () => socket.destroy())
      return
    }
    if (kind === 'reverse') {
      /*
       * Reverse forwarding: programs on this PC reach a port on the client. The node listens on its own 127.0.0.1
       * only; this connection stays open as the control line, and closing it closes the listener.
       */
      if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === (server.address() as { port?: number } | null)?.port)
        return refuse('400 Bad Request', 'That port cannot be used for a reverse forward (use 1024 to 65535).')
      const listener = createNetServer()
      const mine = new Set<string>()
      const closeAll = () => {
        listener.close()
        reverseServers.delete(listener)
        for (const id of mine) {
          const pending = pendingReverse.get(id)
          if (pending) {
            clearTimeout(pending.timer)
            pending.connection.destroy()
            pendingReverse.delete(id)
          }
        }
      }
      listener.on('connection', (connection) => {
        // The program here can reset it before the client took it.
        connection.on('error', () => {})
        connection.pause()
        const id = randomBytes(12).toString('hex')
        mine.add(id)
        // The client opens the tunnel at once; a connection it never takes is dropped.
        const timer = setTimeout(() => {
          pendingReverse.delete(id)
          connection.destroy()
        }, 15_000)
        pendingReverse.set(id, { fingerprint: device.fingerprint, connection, timer })
        connection.once('close', () => {
          mine.delete(id)
          clearTimeout(timer)
          pendingReverse.delete(id)
        })
        socket.write(`${JSON.stringify({ id })}\n`)
      })
      listener.once('error', (error) => {
        refuse('409 Conflict', `127.0.0.1:${port} on the node is not free (${errorMessage(error)}).`)
      })
      listener.listen(port, '127.0.0.1', () => {
        if (socket.destroyed)
          return void listener.close()
        reverseServers.add(listener)
        track(socket, via)
        socket.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: wlink-reverse\r\nconnection: Upgrade\r\n\r\n')
        options.audit?.record({ action: 'reverse-forward', device: `${describe(device.name, device.fingerprint)}${via === 'claude' ? ' via AI' : ''}`, detail: `node 127.0.0.1:${port} -> the client` })
        options.onActivity?.(device, `reverse :${port}`)
        socket.on('data', () => {})
      })
      socket.once('close', closeAll)
      socket.once('error', closeAll)
      return
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535 || port === (server.address() as { port?: number } | null)?.port)
      return refuse('400 Bad Request', 'That port cannot be forwarded.')
    const key = `${device.fingerprint}:${port}:${via}`
    if (!forwardsSeen.has(key)) {
      forwardsSeen.add(key)
      options.audit?.record({ action: 'forward', device: `${describe(device.name, device.fingerprint)}${via === 'claude' ? ' via AI' : ''}`, detail: `127.0.0.1:${port}` })
    }
    options.onActivity?.(device, `forward :${port}`)
    const upstream = netConnect({ host: '127.0.0.1', port })
    let connected = false
    upstream.once('connect', () => {
      if (socket.destroyed)
        return void upstream.destroy()
      connected = true
      track(socket, via)
      socket.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: wlink-tunnel\r\nconnection: Upgrade\r\n\r\n')
      if (head.length)
        upstream.write(head)
      socket.pipe(upstream)
      upstream.pipe(socket)
    })
    upstream.on('error', (error) => {
      if (!connected)
        refuse('502 Bad Gateway', `Nothing answers on 127.0.0.1:${port} on the node (${errorMessage(error)}).`)
      else
        socket.destroy()
    })
    socket.once('close', () => upstream.destroy())
    socket.once('error', () => upstream.destroy())
  })

  server.on('request', (request: IncomingMessage, response: ServerResponse) => {
    handle(request, response).catch(() => {
      if (!response.headersSent)
        response.writeHead(500).end()
      else
        response.end()
    })
  })

  function disconnect(fingerprint: string) {
    for (const socket of sockets.get(fingerprint) ?? [])
      socket.destroy()
    sockets.delete(fingerprint)
  }

  return {
    server,
    disconnect,
    closeTunnels(which = 'all') {
      const chosen = [...tunnels].filter(([, via]) => which === 'all' || via === which)
      for (const [socket] of chosen)
        socket.destroy()
      return chosen.length
    },
    close() {
      options.live?.endAll('The node is closing.')
      for (const listener of reverseServers)
        listener.close()
      return new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
        // Tunnels, streams, and live views are not HTTP connections any more: without this, closing waits for them.
        for (const fingerprint of [...sockets.keys()])
          disconnect(fingerprint)
      })
    },
  }
}
