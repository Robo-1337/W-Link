import type { NetworkPaths } from './network-paths'
import type { ClientRequestArgs, IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { ConnectionOptions, TLSSocket } from 'node:tls'

import type { OllamaFrame, OllamaShareRequest } from './ai-share'
import type { LinkReply, LinkRequest } from './commands'
import type { KnownDevice } from './devices'
import type { LiveRequest } from './live'
import type { Identity } from './identity'

import { Buffer } from 'node:buffer'
import { Agent, request as httpsRequest } from 'node:https'
import { connect as tlsConnect } from 'node:tls'

import * as v from 'valibot'

import { frameNonce } from './ai-share'
import { errorMessage } from './errors'
import { ConnectionLost } from './file-stream'
import { certificateFingerprint } from './identity'
import { defaultNodePort } from './node-server'
import { beginPairing, normalizePairingCode, PairingError, pairStartReplySchema } from './pairing'
import { deriveKey, LinkAuthError, maxMessageBytes, open, parseLinkKey, seal } from './protocol'
import { derToPem } from './x509'

/** How long each command may take, in milliseconds. */
// Planning a sync or listing a project hashes files the node has not seen before: minutes for a large project.
/** The node reads whole files to answer these, however large they are: a day, so that only a dead connection ends them. */
const whileReadingFiles = 24 * 60 * 60_000
const timeouts: Partial<Record<LinkRequest['cmd'], number>> = { 'ping': 5000, 'status': 15_000, 'sync-plan': whileReadingFiles, 'manifest': whileReadingFiles, 'changed': whileReadingFiles, 'live-changes': whileReadingFiles, 'file-put': whileReadingFiles, 'git': 130_000, 'ui-wait': 61 * 60_000, 'ui-tree': 120_000, 'ocr': 120_000, 'android-install': 330_000, 'android-uninstall': 330_000, 'android-logcat': 60_000 }

/** What the client does with each frame of a shared Ollama reply. */
export interface OllamaStreamHandlers {
  head: (status: number, contentType: string) => void
  chunk: (data: Uint8Array) => void
}

/** Accepts `192.168.1.20`, `192.168.1.20:47900`, or a full `https://` address, and returns the node's origin. */
export function normalizeNodeUrl(address: string): string {
  const trimmed = address.trim()
  if (!trimmed)
    throw new Error('Enter the node\'s address, such as 192.168.1.20.')
  const url = new URL(/^https?:\/\//.test(trimmed) ? trimmed.replace(/^http:/, 'https:') : `https://${trimmed}`)
  if (!url.port)
    url.port = String(defaultNodePort)
  return url.origin
}

/** Error codes that mean the device at the address is not the pinned node. */
const identityErrors = new Set(['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_SIGNATURE_FAILURE', 'ERR_TLS_CERT_ALTNAME_INVALID', 'WLINK_PIN_MISMATCH'])

/** Turns a network error into a sentence for the user. */
function connectionError(error: unknown, url: string, during: 'pairing' | 'link'): Error {
  const code = (error as NodeJS.ErrnoException).code ?? ''
  if (identityErrors.has(code))
    return new Error(`The device at ${url} is not the paired node: its identity is different. If W-Link Node was reinstalled there, forget it here and pair again.`)
  if (code === 'ECONNRESET' || code === 'EPIPE' || /socket hang up/i.test(errorMessage(error))) {
    return new ConnectionLost(during === 'pairing'
      ? 'The node closed the connection. Press "Pair a device" on the node first, then enter its code here within 2 minutes.'
      : 'The node closed the connection. This PC is not paired with it any more: it was forgotten on the node. Pair again.')
  }
  if (code === 'ECONNREFUSED' || code === 'ETIMEDOUT' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || code === 'UND_ERR_CONNECT_TIMEOUT')
    return new ConnectionLost(`The node at ${url} does not answer. Is W-Link Node running there, and does its firewall allow private networks?`)
  return new ConnectionLost(`The connection to ${url} failed: ${errorMessage(error)}`)
}

/** Where the node goes on with a `put` stream: what it kept from the connection before. Undefined: it is one that never does. */
const streamOffsets = new WeakMap<Duplex, number | undefined>()
export const streamOffset = (socket: Duplex) => streamOffsets.get(socket)

const pinMismatch = () => Object.assign(new Error('The node\'s identity does not match its pin.'), { code: 'WLINK_PIN_MISMATCH' })

/**
 * Opens a mutual TLS 1.3 connection and hands it over only once the peer's public key is checked: against `pin`
 * (a node's pinned fingerprint), or, during pairing (`pin` undefined), only that the peer sent a certificate.
 *
 * Trust comes from the pin alone, never from the certificate acting as its own CA: TLS's chain check is off
 * (`rejectUnauthorized: false`), because Electron's BoringSSL refuses a self-signed anchor without keyCertSign, and the
 * Android Keystore makes exactly such certificates. Nothing is written on the connection before this check passes:
 * the HTTP request gets the socket from `done`, after it.
 */
export function connectPinned(options: ConnectionOptions, pin: string | undefined, done: (error: Error | null, socket?: TLSSocket) => void): void {
  // A handshake that never finishes (a device that accepts TCP and then says nothing) must not hold a request forever.
  const timeoutMs = (options as { timeout?: number }).timeout ?? 15_000
  // No session resumption: every connection does a full handshake, so the node's certificate is always there to check.
  const socket = tlsConnect({ ...options, minVersion: 'TLSv1.3', rejectUnauthorized: false, session: undefined })
  let settled = false
  const finish = (error: Error | null) => {
    if (settled)
      return
    settled = true
    socket.off('error', finish)
    socket.off('close', closed)
    socket.off('timeout', timedOut)
    socket.setTimeout(0)
    if (error) {
      socket.destroy()
      done(error)
    }
    else {
      done(null, socket)
    }
  }
  const closed = () => finish(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))
  const timedOut = () => finish(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }))
  socket.on('error', finish)
  socket.on('close', closed)
  socket.setTimeout(timeoutMs)
  socket.on('timeout', timedOut)
  socket.once('secureConnect', () => {
    const raw = socket.getPeerCertificate()?.raw
    let fingerprint: string | undefined
    try {
      fingerprint = raw ? certificateFingerprint(raw) : undefined
    }
    catch {}
    if (!fingerprint)
      finish(pin ? pinMismatch() : new PairingError('The node sent no certificate.'))
    else if (pin && fingerprint !== pin)
      finish(pinMismatch())
    else
      finish(null)
  })
}

/** An HTTPS agent whose connections go through connectPinned. */
class PinnedAgent extends Agent {
  constructor(private readonly pin: string | undefined, options: ConstructorParameters<typeof Agent>[0]) {
    super({ ...options, minVersion: 'TLSv1.3', rejectUnauthorized: false, maxCachedSessions: 0 })
  }

  override createConnection(options: ClientRequestArgs, callback?: (error: Error | null, stream: Duplex) => void): undefined {
    connectPinned(options as ConnectionOptions, this.pin, (error, socket) => callback?.(error, socket!))
    return undefined
  }
}

interface PostOptions {
  agent: Agent
  body: string
  signal?: AbortSignal
  timeoutMs?: number
  /** Fails fast when the node does not even accept the connection, without limiting a slow reply. */
  connectTimeoutMs?: number
}

/**
 * One HTTPS POST. Resolves with the response once its headers arrive.
 *
 * A kept-alive connection can be closed by the node just as a request goes out on it (the node closes idle
 * connections after a few seconds, and a busy client may not have seen that yet). Such a request never reached the
 * node, so it is sent once more on a new connection.
 */
function post(url: string, path: string, options: PostOptions, retried = false): Promise<IncomingMessage> {
  const target = new URL(path, url)
  const signals = [options.signal, options.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined].filter(Boolean) as AbortSignal[]
  return new Promise((resolve, reject) => {
    const request = httpsRequest({
      host: target.hostname.replace(/^\[|\]$/g, ''),
      port: target.port,
      path: target.pathname,
      method: 'POST',
      agent: options.agent,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(options.body) },
      signal: signals.length ? AbortSignal.any(signals) : undefined,
    }, resolve)
    request.on('error', (error: NodeJS.ErrnoException) => {
      if (!retried && request.reusedSocket && (error.code === 'ECONNRESET' || error.code === 'EPIPE') && !options.signal?.aborted)
        resolve(post(url, path, options, true))
      else
        reject(error)
    })
    if (options.connectTimeoutMs) {
      const timer = setTimeout(() => request.destroy(Object.assign(new Error('connect timeout'), { code: 'ETIMEDOUT' })), options.connectTimeoutMs)
      request.once('response', () => clearTimeout(timer))
      request.once('error', () => clearTimeout(timer))
      // A socket arrives connected and checked (connectPinned), or kept alive from an earlier request.
      request.once('socket', () => clearTimeout(timer))
    }
    request.end(options.body)
  })
}

async function readText(response: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of response)
    chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

function peerOf(response: IncomingMessage): { fingerprint: string, certPem: string } {
  const raw = (response.socket as TLSSocket).getPeerCertificate()?.raw
  if (!raw)
    throw new PairingError('The node sent no certificate.')
  return { fingerprint: certificateFingerprint(raw), certPem: derToPem(raw) }
}

/**
 * Pairs this PC with a node, using the 6-digit code the node shows. Returns the node to save.
 * The node's certificate is not trusted yet during pairing; the code exchange proves who is on the other end.
 */
export async function pairWithNode(options: { address: string, code: string, identity: Identity }): Promise<KnownDevice> {
  const url = normalizeNodeUrl(options.address)
  const code = normalizePairingCode(options.code)
  if (!code)
    throw new PairingError('The code has 6 digits.')
  // No pin yet: the code exchange proves who is on the other end, and every reply must come from the key seen first.
  const agent = new PinnedAgent(undefined, { key: options.identity.keyPem, cert: options.identity.certPem, keepAlive: true, maxSockets: 1 })
  try {
    const call = async (path: string, body: unknown, expectedFingerprint?: string) => {
      let response: IncomingMessage
      try {
        response = await post(url, path, { agent, body: JSON.stringify(body), timeoutMs: 15_000 })
      }
      catch (error) {
        throw connectionError(error, url, 'pairing')
      }
      const peer = peerOf(response)
      if (expectedFingerprint && peer.fingerprint !== expectedFingerprint)
        throw new PairingError('The node changed its identity during pairing.')
      const text = await readText(response)
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      }
      catch {
        throw new PairingError(`The node answered with HTTP ${response.statusCode}.`)
      }
      if (response.statusCode !== 200)
        throw new PairingError((parsed as { error?: string }).error ?? `The node answered with HTTP ${response.statusCode}.`)
      return { peer, value: parsed }
    }

    // The first request only learns the node's certificate; the fingerprint must be known before the key share.
    // So the client opens the TLS connection, reads the node's identity, and only then builds its share.
    const first = await new Promise<{ fingerprint: string, certPem: string }>((resolve, reject) => {
      const target = new URL(url)
      const socketRequest = httpsRequest({ host: target.hostname.replace(/^\[|\]$/g, ''), port: target.port, path: '/', method: 'HEAD', agent, timeout: 15_000 }, (response) => {
        response.resume()
        try {
          resolve(peerOf(response))
        }
        catch (error) {
          reject(error)
        }
      })
      socketRequest.on('timeout', () => socketRequest.destroy(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })))
      socketRequest.on('error', error => reject(error instanceof PairingError ? error : connectionError(error, url, 'pairing')))
      socketRequest.end()
    })

    const pairing = beginPairing(code, { name: options.identity.name, fingerprint: options.identity.fingerprint }, first.fingerprint)
    const started = await call('/v1/pair/start', pairing.start, first.fingerprint)
    const reply = v.safeParse(pairStartReplySchema, started.value)
    if (!reply.success)
      throw new PairingError('The node sent an invalid pairing reply.')
    const { finish, device } = pairing.complete(reply.output, started.peer)
    await call('/v1/pair/finish', finish, first.fingerprint)
    return { ...device, url }
  }
  finally {
    agent.destroy()
  }
}

/**
 * The client's link to one paired node. Connections use mutual TLS 1.3 and accept only the node's pinned
 * certificate. Requests and replies are also sealed with the link key from pairing.
 */
export class NodeLink {
  private readonly key: Buffer
  private readonly agent: Agent
  /** Closed for good: transfers that wait for a lost connection stop trying. */
  closed = false
  /** File streams under way: closing the link ends them too. */
  private readonly streams = new Set<Duplex>()
  /** How long a transfer tries to get a lost connection back without getting any further. */
  patienceMs = 120_000
  /** The largest file this PC sends or takes, in bytes, when its owner set a limit (file-limit.ts). */
  maxFileBytes?: () => number | undefined

  /** Files that go over every connection to this node at once, when that is on and faster (network-paths.ts). */
  paths?: NetworkPaths

  /** `localAddress`: this PC's address to connect from, which picks the network adapter. Without it the system chooses. */
  constructor(readonly node: KnownDevice & { url: string }, private readonly identity: Identity, readonly localAddress?: string) {
    this.key = deriveKey(parseLinkKey(node.linkKey))
    // Only the node's pinned key passes (connectPinned), checked on every new connection before a request goes out.
    this.agent = new PinnedAgent(node.fingerprint, { key: identity.keyPem, cert: identity.certPem, keepAlive: true, localAddress })
  }

  /** Another link to the same node (the same pinned key), by another of its addresses and from another of this PC's. */
  via(address: string, localAddress: string): NodeLink {
    const url = new URL(this.node.url)
    url.hostname = address
    return new NodeLink({ ...this.node, url: url.origin }, this.identity, localAddress)
  }

  /** Closes the open connections. */
  close(): void {
    this.closed = true
    this.paths?.close()
    for (const socket of this.streams)
      socket.destroy()
    this.agent.destroy()
  }

  async send(request: LinkRequest): Promise<LinkReply> {
    const envelope = seal(this.key, 'request', request)
    if (envelope.data.length > maxMessageBytes)
      throw new Error(`This request is too large for one message (${Math.round(envelope.data.length / 2 ** 20)} MB, at most ${maxMessageBytes / 2 ** 20} MB encrypted). Send large files with sync or upload.`)
    const response = await this.post('/v1', envelope, undefined, timeouts[request.cmd] ?? 30_000)
    const opened = open(this.key, 'reply', JSON.parse(await readText(response)))
    // A reply must answer this request, not an older one.
    if (opened.nonce !== envelope.nonce)
      throw new LinkAuthError('The reply does not belong to this request.')
    return opened.value as LinkReply
  }

  /**
   * Opens a tunnel to `127.0.0.1:<port>` on the node (port forwarding). Resolves with a socket that carries the raw
   * TCP stream, inside this link's pinned TLS connection.
   */
  openTunnel(port: number, via: 'app' | 'claude' = 'app'): Promise<Duplex> {
    return this.upgrade('/v1/forward', 'wlink-tunnel', { port, via })
  }

  /**
   * Reverse forwarding: asks the node to listen on its own `127.0.0.1:<port>`. The socket that comes back is the
   * control line: the node writes one JSON line `{"id": "..."}` per connection it accepted, and `acceptReverse(id)`
   * opens the tunnel that carries that connection.
   */
  openReverse(port: number, via: 'app' | 'claude' = 'app'): Promise<Duplex> {
    return this.upgrade('/v1/reverse', 'wlink-reverse', { port, via })
  }

  /** Carries one connection the node accepted on a reverse forward (see openReverse). */
  acceptReverse(id: string, via: 'app' | 'claude' = 'app'): Promise<Duplex> {
    return this.upgrade('/v1/reverse-accept', 'wlink-reverse-accept', { id, via })
  }

  /**
   * Opens a streamed file transfer (see BoostHost.stream): `put` then expects exactly `size` raw bytes and answers
   * one JSON line; `get` sends one JSON line with the size, then the bytes.
   */
  async openStream(ask: { op: 'put' | 'get', project: string, path: string, size: number, hash?: string, expect?: { bytes: number, files: number }, upload?: boolean, offset?: number, resume?: string, cancel?: boolean, via?: 'app' | 'claude' } | { op: 'pieces', direction: 'get' | 'put', project: string, path: string, size: number, hash?: string, expect?: { bytes: number, files: number }, upload?: boolean, resume?: string, cancel?: boolean, via?: 'app' | 'claude' } | { op: 'speed', direction: 'get' | 'put', ms: number }): Promise<Duplex> {
    const socket = await this.upgrade('/v1/stream', 'wlink-stream', ask)
    this.streams.add(socket)
    socket.once('close', () => this.streams.delete(socket))
    if (this.closed)
      socket.destroy()
    return socket
  }

  /** Opens a live view (live.ts): video and sound come out of the socket, input goes in. */
  async openLive(ask: LiveRequest): Promise<Duplex> {
    const socket = await this.upgrade('/v1/live', 'wlink-live', ask)
    ;(socket as TLSSocket).setNoDelay?.(true)
    return socket
  }

  private upgrade(path: string, protocol: string, payload: unknown): Promise<Duplex> {
    const auth = Buffer.from(JSON.stringify(seal(this.key, 'request', payload))).toString('base64url')
    const target = new URL(this.node.url)
    return new Promise((resolve, reject) => {
      const request = httpsRequest({
        host: target.hostname.replace(/^\[|\]$/g, ''),
        port: target.port,
        localAddress: this.localAddress,
        path,
        method: 'GET',
        // A tunnel holds its connection for its whole life, so it never comes from the shared pool: its own pinned
        // connection, checked before the request (and its sealed auth header) is written.
        agent: new PinnedAgent(this.node.fingerprint, { key: this.identity.keyPem, cert: this.identity.certPem, keepAlive: false }),
        headers: { 'connection': 'Upgrade', 'upgrade': protocol, 'x-wlink-auth': auth },
        timeout: 15_000,
      })
      request.on('upgrade', (response, socket, head) => {
        streamOffsets.set(socket, response.headers['x-wlink-offset'] === undefined ? undefined : Number(response.headers['x-wlink-offset']) || 0)
        socket.setTimeout(0)
        // A peer that vanished (asleep, unplugged) is noticed, instead of the connection staying open for ever.
        ;(socket as TLSSocket).setKeepAlive?.(true, 20_000)
        if (head.length)
          socket.unshift(head)
        resolve(socket)
      })
      request.on('response', (response) => {
        let text = ''
        response.on('data', (chunk) => {
          text += chunk
        })
        response.on('end', () => reject(Object.assign(new Error(text.trim() || `The node refused the ${protocol === 'wlink-stream' ? 'stream' : protocol === 'wlink-live' ? 'live view' : protocol.startsWith('wlink-reverse') ? 'reverse forward' : 'tunnel'} (HTTP ${response.statusCode}).`), { status: response.statusCode })))
      })
      request.on('timeout', () => request.destroy(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })))
      request.on('error', error => reject(connectionError(error, this.node.url, 'link')))
      request.end()
    })
  }

  /** Sends a command and returns its result, or throws its error. */
  async call<T = unknown>(request: LinkRequest): Promise<T> {
    const reply = await this.send(request)
    if (!reply.ok)
      throw new Error(reply.error)
    return reply.result as T
  }

  /**
   * Sends one Ollama call to the node's Ollama and streams its reply to `handlers`.
   * Resolves after the end frame. Throws when a frame is forged, out of order, or missing.
   */
  async ai(call: OllamaShareRequest, handlers: OllamaStreamHandlers, signal?: AbortSignal): Promise<void> {
    const envelope = seal(this.key, 'request', call)
    const response = await this.post('/v1/ai', envelope, signal, undefined, 5000)
    const decoder = new TextDecoder()
    let pending = ''
    let index = 0
    let ended = false
    const handle = (line: string) => {
      if (!line.trim() || ended)
        return
      const opened = open(this.key, 'reply', JSON.parse(line))
      if (opened.nonce !== frameNonce(envelope.nonce, index++))
        throw new LinkAuthError('A reply frame is out of order or belongs to another request.')
      const frame = opened.value as OllamaFrame
      if (frame.kind === 'error')
        throw new Error(frame.error)
      if (frame.kind === 'head')
        handlers.head(frame.status, frame.contentType)
      else if (frame.kind === 'chunk')
        handlers.chunk(Buffer.from(frame.data, 'base64'))
      else if (frame.kind === 'end')
        ended = true
    }
    try {
      for await (const bytes of response) {
        pending += decoder.decode(bytes as Buffer, { stream: true })
        const lines = pending.split('\n')
        pending = lines.pop() ?? ''
        lines.forEach(handle)
      }
      handle(pending)
    }
    catch (error) {
      response.destroy()
      throw error
    }
    if (!ended)
      throw new Error('The reply stopped before its end.')
  }

  private async post(path: string, envelope: unknown, signal?: AbortSignal, timeoutMs?: number, connectTimeoutMs?: number): Promise<IncomingMessage> {
    let response: IncomingMessage
    try {
      response = await post(this.node.url, path, { agent: this.agent, body: JSON.stringify(envelope), signal, timeoutMs, connectTimeoutMs })
    }
    catch (error) {
      if (signal?.aborted)
        throw error
      throw connectionError(error, this.node.url, 'link')
    }
    // Belt and braces: connectPinned already checked this connection, but a reply is only trusted from the pinned key.
    const raw = (response.socket as TLSSocket).getPeerCertificate()?.raw
    if (!raw || certificateFingerprint(raw) !== this.node.fingerprint) {
      response.destroy()
      throw connectionError(pinMismatch(), this.node.url, 'link')
    }
    if (response.statusCode === 200)
      return response
    response.resume()
    if (response.statusCode === 401)
      throw new Error('The node rejected the request. This PC may have been forgotten there, or the clocks of the two PCs are more than a minute apart.')
    if (response.statusCode === 429)
      throw new Error('Too many requests. Wait a minute.')
    if (response.statusCode === 413)
      throw new Error('This request is too large for the node. Send large files with sync or upload.')
    throw new Error(`The node answered with HTTP ${response.statusCode}.`)
  }
}
