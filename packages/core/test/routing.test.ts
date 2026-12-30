import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import type { RouteNode } from '../src/ai-router'

import { createServer } from 'node:http'

import { afterEach, describe, expect, it } from 'vitest'

import { createAiBridge } from '../src/ai-bridge'
import { modelOfCall, normalizeModel, routeCandidates } from '../src/ai-router'
import { createIdentity } from '../src/identity'
import { listenLocal } from '../src/listen'
import { NodeLink, pairWithNode } from '../src/node-link'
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

/** A fake Ollama that answers every chat with its own name. */
function ollamaNamed(name: string, calls: string[]) {
  return createServer((request, response) => {
    let body = ''
    request.on('data', chunk => (body += chunk))
    request.on('end', () => {
      calls.push(`${name} ${request.url}`)
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ message: { content: `from ${name}` }, done: true }))
    })
  })
}

describe('route candidates', () => {
  const link = (name: string) => ({ node: { name } }) as unknown as NodeLink
  const a = link('A')
  const b = link('B')
  const c = link('C')
  const nodes = (overrides: Partial<Record<'A' | 'B' | 'C', Partial<RouteNode>>> = {}): RouteNode[] => [
    { id: 'a', name: 'A', link: a, selected: true, reachable: true, loaded: [], installed: ['qwen3:8b'], ...overrides.A },
    { id: 'b', name: 'B', link: b, selected: false, reachable: true, loaded: ['gemma3:4b'], installed: ['gemma3:4b', 'qwen3:8b'], ...overrides.B },
    { id: 'c', name: 'C', link: c, selected: false, reachable: false, loaded: ['qwen3:8b'], installed: ['qwen3:8b'], ...overrides.C },
  ]
  const labels = (model: string | undefined, list: RouteNode[], fallbackUrl?: string, autoRoute = true) => routeCandidates(model, list, { autoRoute, fallbackUrl }).map(t => t.label)

  it('prefers a reachable node with the model already in VRAM, then installed, then the selected node', () => {
    expect(labels('gemma3:4b', nodes())).toEqual(['B', 'A'])
    expect(labels('qwen3:8b', nodes())).toEqual(['A', 'B'])
    expect(labels('gemma3', nodes({ B: { loaded: ['gemma3:latest'] } }))).toEqual(['B', 'A'])
    expect(labels('qwen3:8b', nodes({ B: { loaded: ['qwen3:8b'] } }))).toEqual(['B', 'A'])
    // C has it loaded but is not reachable: never first.
    expect(labels('qwen3:8b', nodes()).includes('C')).toBe(false)
  })

  it('falls back to this PC\'s Ollama last, and tries the selected node when nothing is known to answer', () => {
    expect(labels('qwen3:8b', nodes(), 'http://127.0.0.1:11434')).toEqual(['A', 'B', 'this PC (local Ollama)'])
    const down = nodes({ A: { reachable: false }, B: { reachable: false } })
    expect(labels('qwen3:8b', down, 'http://127.0.0.1:11434')).toEqual(['A', 'this PC (local Ollama)'])
  })

  it('without auto routing, uses only the selected node (and the fallback)', () => {
    expect(labels('gemma3:4b', nodes(), 'http://x', false)).toEqual(['A', 'this PC (local Ollama)'])
  })

  it('reads the model from the body or the path', () => {
    expect(modelOfCall('/api/chat', '{"model":"qwen3:8b"}')).toBe('qwen3:8b')
    expect(modelOfCall('/api/show', '{"name":"gemma3"}')).toBe('gemma3')
    expect(modelOfCall('/v1/models/phi4-mini%3Alatest')).toBe('phi4-mini:latest')
    expect(modelOfCall('/api/tags')).toBeUndefined()
    expect(normalizeModel('qwen3')).toBe('qwen3:latest')
  })
})

describe('the bridge routes across nodes and falls back', () => {
  async function pairedNode(name: string, calls: string[]) {
    const ollamaUrl = await listen(ollamaNamed(name, calls))
    const node = await startNode({ ollamaUrl })
    const identity = createIdentity('laptop')
    const { code } = node.pairing.open()
    const saved = await pairWithNode({ address: node.url, code, identity })
    const link = new NodeLink({ ...saved, name, url: saved.url! }, identity)
    links.push(link)
    return { node, link }
  }

  it('sends each model to the node that has it loaded, skips a node that went away, and uses the local Ollama last', async () => {
    const calls: string[] = []
    const desk = await pairedNode('desk', calls)
    const laptop4060 = await pairedNode('laptop-4060', calls)
    const localUrl = await listen(ollamaNamed('local', calls))
    const state: RouteNode[] = [
      { id: 'desk', name: 'desk', link: desk.link, selected: true, reachable: true, loaded: ['qwen3:8b'], installed: ['qwen3:8b'] },
      { id: '4060', name: 'laptop-4060', link: laptop4060.link, selected: false, reachable: true, loaded: ['gemma3:4b'], installed: ['gemma3:4b'] },
    ]
    const used: string[] = []
    const bridge = await listen(createAiBridge(call => routeCandidates(call.model, state, { autoRoute: true, fallbackUrl: localUrl }), (_p, ok, target) => used.push(`${ok} ${target}`)))
    const chat = async (model: string) => {
      const reply = await fetch(`${bridge}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model, stream: false }) })
      return { status: reply.status, node: decodeURIComponent(reply.headers.get('x-wlink-node') ?? ''), text: (await reply.json()).message?.content }
    }
    expect(await chat('gemma3:4b')).toEqual({ status: 200, node: 'laptop-4060', text: 'from laptop-4060' })
    expect(await chat('qwen3:8b')).toEqual({ status: 200, node: 'desk', text: 'from desk' })

    // The desk node goes away without notice: its calls fall through to the next candidate.
    await desk.node.node.close()
    expect(await chat('qwen3:8b')).toMatchObject({ status: 200, node: 'laptop-4060' })

    // Every node gone: this PC's own Ollama answers.
    await laptop4060.node.node.close()
    expect(await chat('qwen3:8b')).toMatchObject({ status: 200, node: 'this PC (local Ollama)', text: 'from local' })
    expect(used.every(line => line.startsWith('true'))).toBe(true)
  }, 30_000)

  it('answers 502 with every reason when no candidate works and there is no fallback', async () => {
    const calls: string[] = []
    const only = await pairedNode('desk', calls)
    const state: RouteNode[] = [{ id: 'desk', name: 'desk', link: only.link, selected: true, reachable: true, loaded: [], installed: [] }]
    const bridge = await listen(createAiBridge(call => routeCandidates(call.model, state, { autoRoute: true })))
    await only.node.node.close()
    const reply = await fetch(`${bridge}/api/tags`)
    expect(reply.status).toBe(502)
    expect((await reply.json()).error).toMatch(/^desk: /)
  }, 30_000)
})
