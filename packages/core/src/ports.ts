/**
 * Ports a dev server says it opened, read from its output, the way VS Code finds them: an address such as
 * `http://localhost:5173/` or `127.0.0.1:8000`, or a line such as "listening on port 3000". The client forwards them.
 */

// Color and cursor codes (ESC [ ... letter) that dev servers put around their URLs.
// eslint-disable-next-line no-control-regex
const ansi = /\u001B\[[0-9;?]*[ -/]*[@-~]/g
const address = /(?:^|[^\w.-])(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])\s*:\s*(\d{2,5})(?!\d)/gi
const phrase = /\b(?:listening|running|serving|started|available|ready)\b[^\n]{0,60}?\bport\s*[:=]?\s*(\d{2,5})(?!\d)/gi

/** Ports found in `text`, in order of appearance, each once. Only 1024 to 65535: below that is no dev server. */
export function detectPorts(text: string): number[] {
  const clean = text.replace(ansi, '')
  const found: Array<{ at: number, port: number }> = []
  for (const pattern of [address, phrase]) {
    pattern.lastIndex = 0
    for (let m = pattern.exec(clean); m; m = pattern.exec(clean))
      found.push({ at: m.index, port: Number(m[1]) })
  }
  const out: number[] = []
  for (const { port } of found.sort((a, b) => a.at - b.at)) {
    if (port >= 1024 && port <= 65535 && !out.includes(port))
      out.push(port)
  }
  return out
}
