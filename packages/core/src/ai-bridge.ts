import type { IncomingMessage, Server } from 'node:http'

import type { AiTarget } from './ai-router'
import type { NodeLink } from './node-link'

import { Buffer } from 'node:buffer'
import { createServer } from 'node:http'

import { errorMessage } from './errors'

import { modelOfCall } from './ai-router'
import { maxOllamaBodyBytes, sharedOllamaPath } from './ai-share'
import { plainRequest } from './plain-http'

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > maxOllamaBodyBytes) {
        // The rest is read and dropped, up to a limit, so that the app is told why instead of losing its connection.
        chunks.length = 0
        reject(new Error(`The request is larger than ${maxOllamaBodyBytes / 2 ** 20} MB.`))
        if (size > maxOllamaBodyBytes * 4)
          request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', reject)
  })
}

/**
 * Origins that may call the bridge from a web page, like Ollama's own defaults: pages on this PC and desktop apps.
 * A website on the internet has another origin, so it cannot use the link through a browser on this PC.
 */
const allowedOrigin = /^(?:https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?|(?:app|file):\/\/\S*)$/

/**
 * Host names a program on this PC calls the bridge by. A website whose name was pointed at 127.0.0.1 (DNS rebinding)
 * still sends its own name, so it gets nothing.
 */
const localHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i

/**
 * What the bridge asks for each call: the candidates to try, best first. A plain function that returns the one
 * node link (or undefined) also works, for a single node without routing.
 */
export type AiResolver = (call: { method: string, path: string, model?: string }) => AiTarget[] | NodeLink | undefined

function candidatesOf(result: AiTarget[] | NodeLink | undefined): AiTarget[] {
  if (!result)
    return []
  if (Array.isArray(result))
    return result
  return [{ label: result.node.name, link: result }]
}

/**
 * A local Ollama address on the client PC, for example `http://127.0.0.1:11435`.
 * Apps on this PC (the pet, editors, scripts) use it as their Ollama. Each call goes sealed to the node the
 * resolver picks, or to this PC's own Ollama as the last resort. A node that cannot be reached is skipped,
 * as long as no reply has started. The reply names who answered in the `x-wlink-node` header.
 * It listens on 127.0.0.1 only, so other devices on the network cannot use the link through it.
 */
export function createAiBridge(resolve: AiResolver, onCall?: (path: string, ok: boolean, target?: string) => void): Server {
  return createServer(async (request, response) => {
    const path = (request.url ?? '/').split('?')[0]!
    const origin = request.headers.origin
    const cors: Record<string, string> = origin ? { 'access-control-allow-origin': origin, 'vary': 'Origin', 'access-control-expose-headers': 'x-wlink-node' } : {}
    const fail = (status: number, error: string) => {
      onCall?.(path, false)
      if (!response.headersSent)
        response.writeHead(status, { 'content-type': 'application/json', ...cors })
      response.end(JSON.stringify({ error }))
    }
    if (origin && !allowedOrigin.test(origin)) {
      onCall?.(`${path} from ${origin}`, false)
      return response.writeHead(403).end()
    }
    if (!localHost.test(request.headers.host ?? '')) {
      onCall?.(`${path} for ${request.headers.host ?? 'no host'}`, false)
      return response.writeHead(403).end()
    }
    // A web page asks first whether it may send JSON.
    if (request.method === 'OPTIONS') {
      return response.writeHead(204, {
        ...cors,
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': request.headers['access-control-request-headers'] ?? 'content-type',
        'access-control-max-age': '600',
      }).end()
    }
    if ((request.method !== 'GET' && request.method !== 'POST') || !sharedOllamaPath.test(path))
      return fail(404, 'This Ollama call is not shared. Only calls that run or list models are.')

    const abort = new AbortController()
    response.on('close', () => abort.abort())
    let body: string | undefined
    try {
      body = request.method === 'POST' ? await readBody(request) : undefined
    }
    catch (error) {
      return fail(413, errorMessage(error))
    }
    const targets = candidatesOf(resolve({ method: request.method, path, model: modelOfCall(path, body) }))
    if (!targets.length)
      return fail(503, 'W-Link Client is not paired with a node, or AI is off.')

    const errors: string[] = []
    for (const target of targets) {
      if (abort.signal.aborted)
        return
      const head = (status: number, contentType: string) => response.writeHead(status, { 'content-type': contentType, 'x-wlink-node': encodeURIComponent(target.label), ...cors })
      try {
        if (target.link) {
          await target.link.ai({ method: request.method, path, contentType: request.headers['content-type'], body }, {
            head,
            chunk: data => response.write(data),
          }, abort.signal)
        }
        else {
          const reply = await plainRequest(`${target.localUrl}${path}`, {
            method: request.method,
            headers: request.headers['content-type'] ? { 'content-type': request.headers['content-type'] } : undefined,
            body,
            signal: abort.signal,
          })
          head(reply.status, reply.headers['content-type'] ?? 'application/json')
          for await (const chunk of reply.body)
            response.write(chunk)
        }
        response.end()
        onCall?.(path, true, target.label)
        return
      }
      catch (error) {
        if (abort.signal.aborted)
          return
        if (response.headersSent) {
          // The status went out already. Cutting the stream tells the app that the reply is incomplete.
          onCall?.(path, false, target.label)
          response.destroy()
          return
        }
        errors.push(`${target.label}: ${errorMessage(error)}`)
      }
    }
    fail(502, errors.join(' | '))
  })
}
