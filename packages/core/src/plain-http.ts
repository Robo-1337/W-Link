import type { IncomingHttpHeaders, IncomingMessage } from 'node:http'

import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'

/**
 * A plain HTTP request to a service on this PC (Ollama, W-Link Client's control port) that waits as long as the
 * caller does. `fetch` gives up when the reply's headers take longer than 5 minutes, which a large model answering
 * without streaming, or a tool that waits for a job, easily does.
 */
export function plainRequest(url: string, options: { method?: string, headers?: Record<string, string>, body?: string, signal?: AbortSignal } = {}): Promise<{ status: number, headers: IncomingHttpHeaders, body: IncomingMessage }> {
  return new Promise((resolve, reject) => {
    const send = url.startsWith('https:') ? httpsRequest : httpRequest
    const request = send(url, {
      method: options.method ?? 'GET',
      headers: { ...options.headers, ...(options.body === undefined ? {} : { 'content-length': String(new TextEncoder().encode(options.body).length) }) },
      signal: options.signal,
      // Its own connection: a kept-alive one could be closed by the service just as the request goes out.
      agent: false,
    }, response => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: response }))
    request.on('error', reject)
    request.end(options.body)
  })
}
