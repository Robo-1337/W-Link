import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'

import { afterEach, describe, expect, it } from 'vitest'

import { createAiBridge } from '../src/ai-bridge'
import { frameNonce } from '../src/ai-share'
import { createIdentity } from '../src/identity'
import { listenLocal } from '../src/listen'
import { NodeLink, pairWithNode } from '../src/node-link'
import { createLinkKey, deriveKey, open, parseLinkKey, seal } from '../src/protocol'
import { cleanup, startNode } from './helpers'

const servers: Server[] = []
const links: NodeLink[] = []

afterEach(async () => {
  links.splice(0).forEach(link => link.close())
  await Promise.all(servers.splice(0).map(server => new Promise((resolve) => {
    server.closeAllConnections()
    server.close(resolve)
  })))
  await cleanup()
})

async function listen(server: Server): Promise<string> {
  servers.push(server)
  await listenLocal(server, 0)
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/** A fake Ollama that streams three NDJSON lines for /api/chat and records what it received. */
function fakeOllama(received: string[]) {
  return createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => {
      body += chunk
    })
    request.on('end', async () => {
      received.push(`${request.method} ${request.url} ${body}`)
      if (request.url === '/api/tags')
        return response.writeHead(200, { 'content-type': 'application/json' }).end('{"models":[{"name":"qwen3:8b"}]}')
      response.writeHead(200, { 'content-type': 'application/x-ndjson' })
      for (const word of ['Kon', 'kon', '!']) {
        response.write(`${JSON.stringify({ message: { content: word }, done: false })}\n`)
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      response.end(`${JSON.stringify({ done: true })}\n`)
    })
  })
}

async function setup(shareAi = true) {
  const received: string[] = []
  const ollamaUrl = await listen(fakeOllama(received))
  const node = await startNode({ ollamaUrl, shareAi: () => shareAi })
  const identity = createIdentity('laptop')
  const { code } = node.pairing.open()
  const saved = await pairWithNode({ address: node.url, code, identity })
  const link = new NodeLink({ ...saved, url: saved.url! }, identity)
  links.push(link)
  const calls: Array<[string, boolean]> = []
  const bridgeUrl = await listen(createAiBridge(() => link, (path, ok) => calls.push([path, ok])))
  return { received, bridgeUrl, calls }
}

describe('aI sharing over the link', () => {
  it('streams a chat reply from the node Ollama through the local bridge', async () => {
    const { received, bridgeUrl } = await setup()
    const response = await fetch(`${bridgeUrl}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"model":"qwen3:8b"}' })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/x-ndjson')
    const lines = (await response.text()).trim().split('\n').map(line => JSON.parse(line))
    expect(lines.map(line => line.message?.content ?? '').join('')).toBe('Konkon!')
    expect(received).toEqual(['POST /api/chat {"model":"qwen3:8b"}'])

    const tags = await (await fetch(`${bridgeUrl}/api/tags`)).json()
    expect(tags).toEqual({ models: [{ name: 'qwen3:8b' }] })
  })

  it('refuses calls that change models, and everything when sharing is off', async () => {
    const shared = await setup()
    expect((await fetch(`${shared.bridgeUrl}/api/pull`, { method: 'POST', body: '{}' })).status).toBe(404)
    expect((await fetch(`${shared.bridgeUrl}/api/delete`, { method: 'POST', body: '{}' })).status).toBe(404)
    for (const path of ['/api/create', '/api/copy', '/api/push', '/api/blobs/sha256:00', '/api/chat/../pull', '/api//pull', '/v1/responses/../../api/pull', '/v1/models/%2e%2e%2f..%2fapi%2fpull', '/V1/messages', '/api/web_search', '/'])
      expect((await fetch(`${shared.bridgeUrl}${path}`, { method: 'POST', body: '{}' })).status, path).toBe(404)
    expect(shared.received).toEqual([])
    for (const path of ['/v1/responses', '/v1/messages', '/v1/chat/completions', '/api/embed'])
      expect((await fetch(`${shared.bridgeUrl}${path}`, { method: 'POST', body: '{}' })).status, path).not.toBe(404)

    // Too large: the app gets the reason, not a cut connection.
    const large = await fetch(`${shared.bridgeUrl}/api/chat`, { method: 'POST', body: ' '.repeat(161 * 2 ** 20) })
    expect(large.status).toBe(413)
    expect(await large.text()).toMatch(/larger than 160 MB/)

    const closed = await setup(false)
    const response = await fetch(`${closed.bridgeUrl}/api/tags`)
    expect(response.status).toBe(502)
    expect((await response.json()).error).toMatch(/AI sharing is off/)
    expect(closed.received).toEqual([])
  })

  it('serves pages on this PC with CORS, and refuses websites', async () => {
    const { bridgeUrl } = await setup()
    const preflight = await fetch(`${bridgeUrl}/api/chat`, { method: 'OPTIONS', headers: { 'origin': 'app://.', 'access-control-request-headers': 'content-type' } })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('access-control-allow-origin')).toBe('app://.')

    const local = await fetch(`${bridgeUrl}/api/tags`, { headers: { origin: 'http://localhost:5173' } })
    expect(local.status).toBe(200)
    expect(local.headers.get('access-control-allow-origin')).toBe('http://localhost:5173')

    expect((await fetch(`${bridgeUrl}/api/tags`, { headers: { origin: 'https://evil.example' } })).status).toBe(403)
  })

  it('answers 503 while no node is linked', async () => {
    const bridgeUrl = await listen(createAiBridge(() => undefined))
    expect((await fetch(`${bridgeUrl}/api/tags`)).status).toBe(503)
  })
})

describe('the client checks every frame', () => {
  /** A fake node with its own identity that answers with the given frames, sealed with the right link key. */
  async function fakeNode(frames: (nonce: string) => Array<[unknown, string]>) {
    const nodeIdentity = createIdentity('fake-node')
    const clientIdentity = createIdentity('laptop')
    const linkKey = createLinkKey()
    const key = deriveKey(parseLinkKey(linkKey))
    const server = createHttpsServer({ key: nodeIdentity.keyPem, cert: nodeIdentity.certPem, minVersion: 'TLSv1.3' }, (request, response) => {
      let body = ''
      request.on('data', (chunk) => {
        body += chunk
      })
      request.on('end', () => {
        const { nonce } = open(key, 'request', JSON.parse(body))
        response.writeHead(200)
        response.end(frames(nonce).map(([frame, frameNonceValue]) => JSON.stringify(seal(key, 'reply', frame, frameNonceValue))).join('\n'))
      })
    })
    servers.push(server as unknown as Server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const url = `https://127.0.0.1:${(server.address() as AddressInfo).port}`
    const link = new NodeLink({ name: 'fake', fingerprint: nodeIdentity.fingerprint, certPem: nodeIdentity.certPem, linkKey, pairedAt: 0, url }, clientIdentity)
    links.push(link)
    return link
  }

  const head = { kind: 'head', status: 200, contentType: 'application/json' }
  const handlers = { head: () => {}, chunk: () => {} }

  it('rejects frames in the wrong order', async () => {
    const link = await fakeNode(nonce => [[head, frameNonce(nonce, 1)], [{ kind: 'end', chunks: 0 }, frameNonce(nonce, 0)]])
    await expect(link.ai({ method: 'GET', path: '/api/tags' }, handlers)).rejects.toThrow(/out of order/)
  })

  it('rejects a stream without its end frame', async () => {
    const link = await fakeNode(nonce => [[head, frameNonce(nonce, 0)], [{ kind: 'chunk', data: 'e30=' }, frameNonce(nonce, 1)]])
    await expect(link.ai({ method: 'GET', path: '/api/tags' }, handlers)).rejects.toThrow(/stopped before its end/)
  })
})
