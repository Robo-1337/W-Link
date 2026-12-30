import * as v from 'valibot'

/**
 * AI sharing: the client forwards Ollama API calls over the link, and the node sends them to its own Ollama.
 *
 * Only calls that run or list models pass. Calls that change models (pull, push, create, copy, delete) do not.
 * The reply streams as numbered sealed frames: a head with the status, then the body in chunks, then an end frame.
 * A missing or reordered frame fails the check, so a cut stream never looks complete.
 */

/**
 * Ollama API paths that sharing allows, without the query string. `/v1/responses` and `/v1/messages` are the newer chat calls
 * of OpenAI's and Anthropic's APIs, which AI apps such as Codex and Claude Code use.
 */
export const sharedOllamaPath = /^\/(?:api\/(?:chat|generate|tags|show|version|ps|embed|embeddings)|v1\/(?:chat\/completions|completions|responses|messages|embeddings|models(?:\/[\w.:-]{1,120})?))$/

/**
 * Largest request body that sharing forwards, in bytes: about what fits in one sealed message (see maxMessageBytes), which
 * both sides hold in memory. A model's pictures and text are far smaller.
 */
export const maxOllamaBodyBytes = 160 * 1024 * 1024

export const ollamaRequestSchema = v.object({
  method: v.picklist(['GET', 'POST']),
  path: v.pipe(v.string(), v.regex(sharedOllamaPath)),
  contentType: v.optional(v.pipe(v.string(), v.maxLength(200))),
  /** The request body as UTF-8 text. Ollama takes JSON only. */
  body: v.optional(v.pipe(v.string(), v.maxLength(maxOllamaBodyBytes))),
})

export type OllamaShareRequest = v.InferOutput<typeof ollamaRequestSchema>

export type OllamaFrame
  = | { kind: 'head', status: number, contentType: string }
    | { kind: 'chunk', data: string }
    | { kind: 'end', chunks: number }
    | { kind: 'error', error: string }

/** The nonce of frame `index` of the reply to a request. Frames are bound to their request and their place. */
export function frameNonce(requestNonce: string, index: number): string {
  return `${requestNonce}-${index}`
}
