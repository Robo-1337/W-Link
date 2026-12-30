import type { NodeLink } from './node-link'

/**
 * Multi-node AI routing: which node (or the laptop's own Ollama) answers an Ollama call.
 *
 * For a call that names a model, the order is:
 *   1. reachable nodes that already have the model loaded in VRAM (no load wait), the selected node first;
 *   2. reachable nodes that have the model installed;
 *   3. the selected node, then the other reachable nodes;
 *   4. the laptop's own Ollama, when fallback is on.
 * The bridge tries them in this order until one answers, so a node that is off falls through to the next.
 */

export interface AiTarget {
  /** Shown in the client and in the `x-wlink-node` reply header. */
  label: string
  link?: NodeLink
  /** A local Ollama to proxy to directly, such as http://127.0.0.1:11434. */
  localUrl?: string
}

export interface RouteNode {
  id: string
  name: string
  link: NodeLink
  selected: boolean
  reachable: boolean
  /** Models loaded in VRAM right now (from the node's telemetry). */
  loaded: string[]
  /** Models installed on the node. */
  installed: string[]
}

export interface RouteOptions {
  /** Pick the node by model. Off: always the selected node. */
  autoRoute: boolean
  /** The laptop's own Ollama, used when no node answers. Undefined: no fallback. */
  fallbackUrl?: string
}

/** Ollama treats `qwen3` and `qwen3:latest` as the same model. */
export function normalizeModel(name: string): string {
  const trimmed = name.trim()
  return trimmed.includes(':') ? trimmed : `${trimmed}:latest`
}

/** The model a call names: `model` in the JSON body, or the name in `/v1/models/<name>`. */
export function modelOfCall(path: string, body?: string): string | undefined {
  const fromPath = path.match(/^\/v1\/models\/(.+)$/)?.[1]
  if (fromPath)
    return decodeURIComponent(fromPath)
  if (!body)
    return undefined
  try {
    const parsed = JSON.parse(body) as { model?: unknown, name?: unknown }
    const model = parsed.model ?? parsed.name
    return typeof model === 'string' && model ? model : undefined
  }
  catch {
    return undefined
  }
}

/** The candidates for one call, best first. */
export function routeCandidates(model: string | undefined, nodes: RouteNode[], options: RouteOptions): AiTarget[] {
  const out: AiTarget[] = []
  const add = (node: RouteNode) => {
    if (!out.some(t => t.link === node.link))
      out.push({ label: node.name, link: node.link })
  }
  const bySelection = [...nodes].sort((a, b) => Number(b.selected) - Number(a.selected))
  const reachable = bySelection.filter(n => n.reachable)
  if (options.autoRoute && model) {
    const wanted = normalizeModel(model)
    const has = (list: string[]) => list.some(name => normalizeModel(name) === wanted)
    reachable.filter(n => has(n.loaded)).forEach(add)
    reachable.filter(n => has(n.installed)).forEach(add)
  }
  const selected = nodes.find(n => n.selected)
  if (selected?.reachable)
    add(selected)
  if (options.autoRoute)
    reachable.forEach(add)
  // Nothing is known to answer: try the selected node anyway (it may be back) before falling back.
  if (selected && !out.length)
    add(selected)
  if (options.fallbackUrl)
    out.push({ label: 'this PC (local Ollama)', localUrl: options.fallbackUrl })
  return out
}
