// End-to-end test of the real apps: launches W-Link Node (twice) and W-Link Client as Electron processes,
// each with its own temporary data folder, and drives their windows through the actual buttons and forms
// over a local DevTools port. Nothing touches %APPDATA%\W-Link, and every node listens on 127.0.0.1 only.
//
//   node scripts/e2e.mjs                         fake Ollama on the node
//   node scripts/e2e.mjs --ollama phi4-mini      the real Ollama on 127.0.0.1:11434 with that model
//   node scripts/e2e.mjs --keep                  keep the temporary folder (screenshots, logs, audit.log)
//   node scripts/e2e.mjs --packaged              test the portable exes in dist/ instead of the dev build
import { Buffer } from 'node:buffer'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { createServer, request } from 'node:http'
import { createConnection } from 'node:net'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { removeFolder } from './remove-folder.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const electron = createRequire(import.meta.url)('electron')
const args = process.argv.slice(2)
const realModel = args.includes('--ollama') ? args[args.indexOf('--ollama') + 1] : undefined
const keep = args.includes('--keep')
const packaged = args.includes('--packaged')
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
const exeFor = role => join(root, 'dist', `W-Link-${role === 'node' ? 'Node' : 'Client'}-${version}.exe`)
const work = mkdtempSync(join(tmpdir(), 'wlink-e2e-'))
const shots = join(work, 'shots')
mkdirSync(shots)

const ports = { nodeA: 47911, nodeB: 47912, bridge: 11491, debug: { nodeA: 9411, nodeB: 9412, client: 9413 } }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const results = []
let ollamaUrl = ''
const apps = new Set()

// ---------------- helpers ----------------

async function waitFor(what, check, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs
  let last
  while (Date.now() < end) {
    try {
      last = await check()
      if (last)
        return last
    }
    catch (error) {
      last = error
    }
    await sleep(250)
  }
  throw new Error(`Timed out waiting for ${what}. Last: ${last instanceof Error ? last.message : JSON.stringify(last)?.slice(0, 300)}`)
}

function portOpen(port) {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port }, () => {
      socket.destroy()
      resolve(true)
    })
    socket.on('error', () => resolve(false))
  })
}

/** A DevTools connection to an app window. Confirm dialogs are accepted automatically. */
async function connect(port) {
  const target = await waitFor(`the window on DevTools port ${port}`, async () => {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    return list.find(t => t.type === 'page' && t.url.includes('index.html'))
  })
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = reject
  })
  let id = 0
  const waiting = new Map()
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    // The window closed (Exit): no answer will come, so fail at once instead of waiting forever.
    if (ws.readyState !== WebSocket.OPEN) {
      reject(new Error('the window is closed'))
      return
    }
    const n = ++id
    waiting.set(n, { resolve, reject })
    ws.send(JSON.stringify({ id: n, method, params }))
  })
  ws.onclose = () => {
    for (const { reject } of waiting.values())
      reject(new Error('the window closed'))
    waiting.clear()
  }
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data)
    if (message.method === 'Page.javascriptDialogOpening')
      send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {})
    waiting.get(message.id)?.resolve(message)
    waiting.delete(message.id)
  }
  await send('Page.enable')
  const evaluate = async (expression) => {
    const reply = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (reply.result?.exceptionDetails)
      throw new Error(reply.result.exceptionDetails.exception?.description ?? 'evaluation failed')
    return reply.result?.result?.value
  }
  // The page is listed before its preload has run: wait for the app's API.
  await waitFor(`the page API on port ${port}`, async () => evaluate('typeof window.wlink === "object"'))
  return {
    eval: evaluate,
    text: () => evaluate('document.body.innerText'),
    /** Clicks the first button whose text is exactly `label`. Does not wait for what the click starts. */
    click: label => evaluate(`(() => { const b = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(label)}); if (!b) throw new Error('no button ' + ${JSON.stringify(label)}); if (b.disabled) throw new Error('button disabled: ' + ${JSON.stringify(label)}); setTimeout(() => b.click()); return true })()`),
    /** Fills the n-th text input of the page. */
    fill: (index, value) => evaluate(`(() => { const i = document.querySelectorAll('input[type=text]')[${index}]; i.value = ${JSON.stringify(value)}; i.dispatchEvent(new Event('input')); return true })()`),
    shot: async (name) => {
      const reply = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(shots, `${name}.png`), Buffer.from(reply.result.data, 'base64'))
    },
    close: () => ws.close(),
  }
}

/** Starts one app. `preset` files are written into its data folder first. */
async function launch(name, role, debugPort, preset = {}, env = {}) {
  const dataDir = join(work, name)
  mkdirSync(dataDir, { recursive: true })
  for (const [file, value] of Object.entries(preset))
    writeFileSync(join(dataDir, file), JSON.stringify(value))
  const log = join(work, `${name}.log`)
  const debugArgs = [`--remote-debugging-port=${debugPort}`, '--remote-allow-origins=*']
  const child = spawn(packaged ? exeFor(role) : electron, packaged ? debugArgs : [join(root, 'out', `main-${role}.cjs`), ...debugArgs], {
    env: { ...process.env, WLINK_DATA_DIR: dataDir, WLINK_NODE_HOST: '127.0.0.1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const chunks = []
  child.stdout.on('data', c => chunks.push(c))
  child.stderr.on('data', c => chunks.push(c))
  const exited = new Promise(resolve => child.on('exit', (code) => {
    writeFileSync(log, Buffer.concat(chunks))
    resolve(code)
  }))
  const app = { name, role, dataDir, child, exited, page: undefined }
  apps.add(app)
  app.page = await connect(debugPort)
  return app
}

/** Presses the window's Exit button and waits for the process to end. */
async function exit(app) {
  // The window may close before the click's own reply arrives.
  await app.page.click('Exit').catch((error) => {
    if (!/window (is )?closed/.test(error.message))
      throw error
  })
  const code = await Promise.race([app.exited, sleep(10_000).then(() => 'timeout')])
  app.page.close()
  apps.delete(app)
  if (code === 'timeout')
    throw new Error(`${app.name} did not exit within 10 s`)
  return code
}

async function step(name, run) {
  const started = Date.now()
  try {
    const detail = await run()
    results.push({ name, ok: true })
    console.info(`PASS  ${name}${detail ? `  (${detail})` : ''}  ${Date.now() - started} ms`)
  }
  catch (error) {
    results.push({ name, ok: false })
    console.info(`FAIL  ${name}\n      ${error instanceof Error ? error.message : error}`)
    for (const app of apps)
      await app.page?.shot(`failed-${app.name}`).catch(() => {})
    throw error
  }
}

function expect(condition, message) {
  if (!condition)
    throw new Error(message)
}

function httpGet(port, path, headers = {}, method = 'GET', body) {
  return new Promise((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port, path, method, headers }, (response) => {
      const chunks = []
      response.on('data', c => chunks.push(c))
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') }))
    })
    r.on('error', reject)
    r.end(body)
  })
}

// ---------------- fake Ollama ----------------

async function startFakeOllama({ model = 'fake:1b', words = ['Kon', 'kon', '!'] } = {}) {
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', c => (body += c))
    req.on('end', async () => {
      if (req.url === '/api/version')
        return res.writeHead(200, { 'content-type': 'application/json' }).end('{"version":"0.0.0-fake"}')
      if (req.url === '/api/ps')
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ models: [{ name: model, size: 1073741824, size_vram: 1073741824 }] }))
      if (req.url === '/api/tags') {
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ models: [
          { name: model, size: 1073741824, details: { parameter_size: '1B', quantization_level: 'Q4_K_M' } },
          { name: 'huge:70b', size: 42 * 1073741824, details: { parameter_size: '70B', quantization_level: 'Q4_K_M' } },
        ] }))
      }
      res.writeHead(200, { 'content-type': 'application/x-ndjson' })
      for (const word of words) {
        res.write(`${JSON.stringify({ message: { content: word }, done: false })}\n`)
        await sleep(20)
      }
      res.end(`${JSON.stringify({ done: true })}\n`)
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { server, url: `http://127.0.0.1:${server.address().port}` }
}

/** One chat through the client's bridge: the text and which node answered. */
async function bridgeChat(port, model) {
  const reply = await httpGet(port, '/api/chat', { 'content-type': 'application/json' }, 'POST', JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }))
  const text = reply.body.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)).map(l => l.message?.content ?? '').join('')
  return { status: reply.status, node: decodeURIComponent(reply.headers['x-wlink-node'] ?? ''), text, body: reply.body }
}

// ---------------- the test ----------------

async function main() {
  console.info(`W-Link end-to-end test. Work folder: ${work}`)
  if (packaged) {
    for (const role of ['node', 'client'])
      expect(existsSync(exeFor(role)), `${exeFor(role)} is missing; run pnpm dist first`)
    console.info('Testing the portable exes.')
  }
  else {
    spawnSync(process.execPath, [join(root, 'scripts/build.mjs')], { stdio: 'inherit' })
  }
  for (const port of [ports.nodeA, ports.nodeB, ports.bridge, ...Object.values(ports.debug)])
    expect(!await portOpen(port), `port ${port} is already in use; close other W-Link instances first`)

  const fake = realModel ? undefined : await startFakeOllama()
  // Claude Code's settings go to a throwaway folder: the real ~/.claude.json must not change.
  const claudeConfig = join(work, 'claude-config')
  mkdirSync(claudeConfig)
  // Other AI apps, as far as the AI Switch sees: their settings files, in a throwaway folder.
  const aiHome = join(work, 'ai-home')
  const cursorFile = join(aiHome, '.cursor', 'mcp.json')
  const codexFile = join(aiHome, '.codex', 'config.toml')
  mkdirSync(join(aiHome, '.cursor'), { recursive: true })
  mkdirSync(join(aiHome, '.codex'), { recursive: true })
  const cursorBefore = '{\n  "mcpServers": {\n    "mine": {\n      "command": "x"\n    }\n  }\n}\n'
  writeFileSync(cursorFile, cursorBefore)
  writeFileSync(codexFile, 'model = "test"\n')
  const claudeEnv = { CLAUDE_CONFIG_DIR: claudeConfig, WLINK_AI_HOME: aiHome }
  const realClaudeJson = join(homedir(), '.claude.json')
  // Claude Code itself (this very session, too) writes to that file all the time, so the check is precise:
  // W-Link must never put a "wlink" server into it.
  const wlinkEntries = () => {
    if (!existsSync(realClaudeJson))
      return []
    const hits = []
    const visit = (value, path) => {
      if (!value || typeof value !== 'object')
        return
      for (const [key, child] of Object.entries(value)) {
        if (key === 'mcpServers' && child && typeof child === 'object' && 'wlink' in child)
          hits.push(`${path}/mcpServers/wlink`)
        visit(child, `${path}/${key}`)
      }
    }
    visit(JSON.parse(readFileSync(realClaudeJson, 'utf8')), '')
    return hits
  }
  const wlinkBefore = wlinkEntries()
  ollamaUrl = fake?.url ?? 'http://127.0.0.1:11434'
  const ollamaEnv = { WLINK_OLLAMA_URL: ollamaUrl }
  // Boost and AI Access start OFF, as for a real user; the test turns Boost on in the window. Approvals are off
  // because a native dialog cannot be clicked from here (the approval path has its own unit tests).
  const nodeSettings = port => ({ 'node-settings.json': { port, shareAi: true, boost: false, claudeAccess: false, askBeforeJobs: false, allowIp: '' } })
  // "This PC's" own Ollama for the fallback test: another fake, so the real one is never touched.
  const localOllama = await startFakeOllama({ model: 'local:1b', words: ['from ', 'this ', 'PC'] })
  const nodeBOllama = await startFakeOllama({ model: 'fake-b:1b', words: ['from ', 'node ', 'B'] })
  const clientSettings = { 'client-settings.json': { bridge: { enabled: true, port: ports.bridge, autoRoute: true, fallbackLocal: true, localUrl: localOllama.url } } }

  let nodeA, nodeB, client, code

  await step('both apps start, client shows the pairing form', async () => {
    ;[nodeA, client] = await Promise.all([
      launch('nodeA', 'node', ports.debug.nodeA, nodeSettings(ports.nodeA), ollamaEnv),
      launch('client', 'client', ports.debug.client, clientSettings, claudeEnv),
    ])
    await waitFor('node ready', async () => (await nodeA.page.text()).includes('Ready'))
    await waitFor('client pair form', async () => /pair with a node/i.test(await client.page.text()))
    expect(await portOpen(ports.nodeA), 'node port is not open')
    expect(await portOpen(ports.bridge), 'bridge port is not open')
    await client.page.shot('01-client-unpaired')
  })

  await step('W-Link asks once how large files may be, in both apps', async () => {
    for (const [app, state] of [[client, async () => (await client.page.eval('window.wlink.client.state()')).app], [nodeA, async () => (await nodeA.page.eval('window.wlink.node.state()')).settings]]) {
      const question = () => app.page.eval(`!![...document.querySelectorAll('h2')].find(h => h.textContent === 'Largest file' && h.parentElement.textContent.includes('How large may files be') && h.offsetParent)`)
      expect((await state()).maxFileMB === undefined && await question(), 'not asked')
      if (app === client)
        await app.page.shot('01b-client-file-limit-question')
      await app.page.eval(`document.querySelector('select[data-setting=fileLimit]').parentElement.querySelector('button').click()`)
      await waitFor('the answer', async () => (await state()).maxFileMB === 0 && !await question())
    }
  })

  await step('node opens pairing from its button and shows a 6-digit code', async () => {
    await nodeA.page.click('Pair a device')
    code = await waitFor('code on screen', () => nodeA.page.eval(`document.querySelector('.code')?.textContent.replace(/\\s/g, '')`))
    expect(/^\d{6}$/.test(code), `code is ${code}`)
    expect((await nodeA.page.text()).includes('Tries left\n3'), 'tries left is not 3')
    await nodeA.page.shot('02-node-pairing')
    return `code ${code}`
  })

  await step('the client finds the node on the LAN (mDNS) and a click fills in its address', async () => {
    const nodeId = (await nodeA.page.eval('window.wlink.node.state()')).id
    await client.page.eval(`[...document.querySelectorAll('button')].find(b => b.textContent === 'Find nodes')?.click()`)
    const entry = await waitFor('node A in the list', () => client.page.eval(`[...document.querySelectorAll('button.found-node')].map(b => b.textContent).find(t => t.includes(${JSON.stringify(nodeId)}))`), 15_000)
    await client.page.eval(`[...document.querySelectorAll('button.found-node')].find(b => b.textContent.includes(${JSON.stringify(nodeId)})).click()`)
    const address = await client.page.eval(`document.querySelectorAll('input[type=text]')[0].value`)
    expect(address === `127.0.0.1:${ports.nodeA}`, `address field: ${address}`)
    return entry
  })

  await step('a wrong code fails on the client and uses one try', async () => {
    const wrong = code === '000000' ? '000001' : '000000'
    await client.page.fill(1, wrong)
    await client.page.click('Pair')
    const error = await waitFor('error text', () => client.page.eval(`document.querySelector('.error')?.textContent`))
    expect(/code is wrong/.test(error), `error: ${error}`)
    await waitFor('tries left 2', async () => (await nodeA.page.text()).includes('Tries left\n2'))
  })

  await step('the right code pairs, and both windows show each other', async () => {
    await client.page.fill(1, `${code.slice(0, 3)} ${code.slice(3)}`)
    await client.page.click('Pair')
    const state = await waitFor('client connected', async () => {
      const s = await client.page.eval('window.wlink.client.state()')
      return s.selected?.reachable && s.selected.telemetry ? s : undefined
    })
    const nodeState = await waitFor('node lists the client', async () => {
      const s = await nodeA.page.eval('window.wlink.node.state()')
      return s.devices.length === 1 && !s.pairing ? s : undefined
    })
    expect(state.selected.id === nodeState.id, `client pinned ${state.selected.id}, node is ${nodeState.id}`)
    expect(nodeState.devices[0].id === state.id, `node pinned ${nodeState.devices[0].id}, client is ${state.id}`)
    await waitFor('client pill', async () => (await client.page.text()).includes('Connected'))
    await client.page.shot('03-client-paired')
    await nodeA.page.shot('04-node-paired')
    return `node ${state.selected.id}, client ${state.id}`
  })

  await step('client shows the node\'s live telemetry', async () => {
    const text = await waitFor('telemetry on screen', async () => {
      const t = await client.page.text()
      return /node pc/i.test(t) && t.includes('VRAM') ? t : undefined
    })
    const gpu = (await client.page.eval('window.wlink.client.state()')).selected.telemetry.gpus[0]?.name ?? 'no GPU'
    expect(text.includes(gpu), `GPU ${gpu} not on screen`)
    if (fake)
      expect(text.includes('fake:1b'), 'loaded model not shown')
    return gpu
  })

  await step('AI bridge streams a chat from the node\'s Ollama', async () => {
    const model = realModel ?? 'fake:1b'
    const started = Date.now()
    const reply = await httpGet(ports.bridge, '/api/chat', { 'content-type': 'application/json' }, 'POST', JSON.stringify({ model, stream: true, messages: [{ role: 'user', content: 'Reply with one short word.' }], options: { num_predict: 12 } }))
    expect(reply.status === 200, `status ${reply.status}: ${reply.body.slice(0, 200)}`)
    const lines = reply.body.trim().split('\n').map(line => JSON.parse(line))
    const text = lines.map(line => line.message?.content ?? '').join('')
    expect(lines.at(-1).done === true, 'stream did not end with done')
    if (fake)
      expect(text === 'Konkon!', `text ${text}`)
    expect(text.length > 0, 'empty reply')
    const first = Date.now() - started
    // A second, warm call through W-Link, and the same call straight to Ollama: the difference is the link's cost.
    const timed = async (port) => {
      const at = performance.now()
      const r = await httpGet(port, '/api/chat', { 'content-type': 'application/json' }, 'POST', JSON.stringify({ model, stream: true, messages: [{ role: 'user', content: 'Say hi.' }], options: { num_predict: 8, seed: 1, temperature: 0 } }))
      expect(r.status === 200, `status ${r.status}`)
      return Math.round(performance.now() - at)
    }
    const viaLink = await timed(ports.bridge)
    const direct = await timed(Number(new URL(ollamaUrl).port))
    return `${model}: "${text.trim().slice(0, 40)}" first ${first} ms; warm via W-Link ${viaLink} ms vs direct ${direct} ms`
  })

  await step('AI bridge blocks model changes and websites', async () => {
    expect((await httpGet(ports.bridge, '/api/pull', {}, 'POST', '{}')).status === 404, 'pull not blocked')
    expect((await httpGet(ports.bridge, '/api/delete', {}, 'POST', '{}')).status === 404, 'delete not blocked')
    expect((await httpGet(ports.bridge, '/api/tags', { origin: 'https://evil.example' })).status === 403, 'website not blocked')
    expect((await httpGet(ports.bridge, '/api/tags', { origin: 'http://localhost:5173' })).status === 200, 'local page blocked')
  })

  await step('turning AI sharing off on the node stops the bridge at once', async () => {
    await nodeA.page.eval(`(() => { const box = document.querySelector('input[data-setting=shareAi]'); box.click(); return true })()`)
    await waitFor('setting saved', async () => (await nodeA.page.eval('window.wlink.node.state()')).settings.shareAi === false)
    // The node refuses; with fallback on, this PC's own Ollama answers instead, never the node.
    const off = await httpGet(ports.bridge, '/api/tags')
    expect(off.status === 200 && decodeURIComponent(off.headers['x-wlink-node'] ?? '') === 'this PC (local Ollama)' && /local:1b/.test(off.body), `got ${off.status} from ${off.headers['x-wlink-node']}: ${off.body.slice(0, 200)}`)
    await nodeA.page.eval(`(() => { document.querySelector('input[data-setting=shareAi]').click(); return true })()`)
    await waitFor('setting back on', async () => (await nodeA.page.eval('window.wlink.node.state()')).settings.shareAi === true)
    expect((await httpGet(ports.bridge, '/api/tags')).status === 200, 'bridge did not recover')
  })

  await step('node restart: pairing survives and the client reconnects by itself', async () => {
    await exit(nodeA)
    await waitFor('client notices', async () => !(await client.page.eval('window.wlink.client.state()')).selected.reachable)
    const down = (await client.page.eval('window.wlink.client.state()')).selected.error
    nodeA = await launch('nodeA', 'node', ports.debug.nodeA, {}, ollamaEnv)
    await waitFor('client reconnects', async () => (await client.page.eval('window.wlink.client.state()')).selected.reachable, 30_000)
    expect((await nodeA.page.eval('window.wlink.node.state()')).devices.length === 1, 'node lost the device')
    return `while down: "${down}"`
  })

  await step('client restart: pairing and bridge come back', async () => {
    await exit(client)
    expect(!await portOpen(ports.bridge), 'bridge port still open after client exit')
    client = await launch('client', 'client', ports.debug.client, {}, claudeEnv)
    await waitFor('client reconnects', async () => (await client.page.eval('window.wlink.client.state()')).selected?.reachable, 30_000)
    expect((await httpGet(ports.bridge, '/api/tags')).status === 200, 'bridge not back')
  })

  // ---------------- CPU/GPU Boost ----------------
  const local = join(work, 'laptop-project')
  mkdirSync(join(local, 'src'), { recursive: true })
  mkdirSync(join(local, 'node_modules', 'dep'), { recursive: true })
  writeFileSync(join(local, '.gitignore'), 'node_modules/\nout/\n')
  writeFileSync(join(local, 'src', 'main.txt'), 'hello from the laptop\n')
  writeFileSync(join(local, 'node_modules', 'dep', 'skip.js'), 'must not be sent')
  const clickTab = (page, name) => page.eval(`(() => { [...document.querySelectorAll('nav.tabs button')].find(b => b.textContent === ${JSON.stringify(name)}).click(); return true })()`)
  const setField = (page, selector, value) => page.eval(`(() => { const i = document.querySelector(${JSON.stringify(selector)}); i.value = ${JSON.stringify(value)}; i.dispatchEvent(new Event('input')); return true })()`)
  const clientState = () => client.page.eval('window.wlink.client.state()')
  const waitJob = (label, predicate) => waitFor(label, async () => {
    const s = await clientState()
    return s.boost.jobs.find(predicate)
  }, 120_000)

  await step('Boost is off by default; the client says so, the node owner turns it on in Manual > Jobs', async () => {
    await clickTab(client.page, 'Projects & jobs')
    await waitFor('off notice', async () => /CPU\/GPU Boost is off on the node/.test(await client.page.text()))
    await clickTab(nodeA.page, 'Jobs')
    await nodeA.page.eval(`(() => { document.querySelector('input[data-setting=boost]').click(); return true })()`)
    await waitFor('boost on', async () => (await nodeA.page.eval('window.wlink.node.state()')).settings.boost)
    await waitFor('client sees boost', async () => /new-project/.test(await client.page.eval(`document.querySelector('input[placeholder=new-project]')?.placeholder ?? ''`)), 15_000)
    await client.page.shot('06-client-boost-empty')
  })

  await step('client creates a project, links a folder, and sends files (only what is not ignored)', async () => {
    await setField(client.page, 'input[placeholder=new-project]', 'demo')
    await client.page.click('Create')
    await waitFor('project listed', async () => (await clientState()).boost.projects.includes('demo'))
    // The native folder picker cannot be driven from here; the same call it makes is used instead.
    await client.page.eval(`window.wlink.client.linkFolder('demo', ${JSON.stringify(local)})`)
    await waitFor('send enabled', async () => client.page.eval(`!([...document.querySelectorAll('button')].find(b => b.textContent === 'Send files')?.disabled ?? true)`))
    await client.page.click('Send files')
    const result = await waitFor('sent', async () => {
      const s = await clientState()
      return !s.boost.busy && (s.boost.lastResult?.startsWith('Sent') || s.boost.error) ? s.boost : undefined
    })
    expect(!result.error, result.error)
    const nodeFiles = join(work, 'nodeA', 'Projects', 'demo')
    expect(readFileSync(join(nodeFiles, 'src', 'main.txt'), 'utf8') === 'hello from the laptop\n', 'file not on the node')
    expect(!existsSync(join(nodeFiles, 'node_modules')), '.gitignore was not honored')
    await client.page.shot('07-client-sent')
    return result.lastResult
  })

  await step('a file size limit set in Settings leaves larger files out and says so; without one they go', async () => {
    const setLimit = (kind, amount, unit) => client.page.eval(`(() => {
      const form = [...document.querySelectorAll('select[data-setting=fileLimit]')].at(-1).parentElement
      const set = (key, value) => { const e = form.querySelector('[data-setting=' + key + ']'); e.value = value; e.dispatchEvent(new Event('change')) }
      set('fileLimit', '${kind}'); set('fileLimitAmount', '${amount ?? 1}'); set('fileLimitUnit', '${unit ?? 1}')
      form.querySelector('button').click()
      return true
    })()`)
    const sent = async () => {
      await clickTab(client.page, 'Projects & jobs')
      const before = (await clientState()).boost.lastResult
      await client.page.click('Send files')
      return waitFor('sent', async () => {
        const s = (await clientState()).boost
        return !s.busy && (s.error || s.lastResult !== before) ? s.error ?? s.lastResult : undefined
      })
    }
    writeFileSync(join(local, 'large.bin'), Buffer.alloc(3 * 2 ** 20, 7))
    await clickTab(client.page, 'Settings')
    await setLimit('limit', '2', '1')
    await waitFor('the limit', async () => (await clientState()).app.maxFileMB === 2)
    await client.page.shot('07b-client-file-limit')
    const left = await sent()
    expect(/Left out, over the file size limit: large\.bin/.test(left), left)
    const there = join(work, 'nodeA', 'Projects', 'demo', 'large.bin')
    expect(!existsSync(there), 'the large file went anyway')
    await clickTab(client.page, 'Settings')
    await setLimit('none')
    await waitFor('no limit', async () => (await clientState()).app.maxFileMB === 0)
    const all = await sent()
    expect(existsSync(there) && !/Left out/.test(all), all)
    return left
  })

  await step('the speed test measures the connection both ways and shows it', async () => {
    await clickTab(client.page, 'Network & GPU')
    await client.page.click('Test speed')
    const speed = await waitFor('the result', async () => {
      const s = (await clientState()).speed
      return s && !s.running && (s.result || s.error) ? s : undefined
    }, 40_000)
    expect(speed.result?.downMbps > 100 && speed.result.upMbps > 100, JSON.stringify(speed))
    await waitFor('it is shown', async () => /Test again/.test(await client.page.text()) && /Round trip/.test(await client.page.text()))
    await client.page.shot('07c-client-speed')
    await clickTab(client.page, 'Projects & jobs')
    return `${speed.result.downMbps} and ${speed.result.upMbps} Mbit/s, on this PC alone`
  })

  await step('a CPU job runs in the project with live output in the client', async () => {
    await setField(client.page, 'input[data-field=command]', 'mkdir out 2>nul & type src\\main.txt > out\\result.txt & echo cores=%NUMBER_OF_PROCESSORS% & exit 0')
    await client.page.click('Run on the node')
    const job = await waitJob('job done', j => j.state === 'done' || j.state === 'failed')
    expect(job.state === 'done', `job ${job.state}`)
    const log = await waitFor('log shown', async () => {
      const t = await client.page.eval(`document.querySelector('pre.log')?.textContent ?? ''`)
      return /cores=\d+/.test(t) ? t : undefined
    })
    await client.page.shot('08-client-job-log')
    return log.match(/cores=\d+/)[0]
  })

  await step('GPU Boost: NVENC transcode when the node can, CUDA work on the node\'s GPU either way', async () => {
    const ffmpeg = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=duration=3:size=1280x720:rate=30', '-pix_fmt', 'yuv420p', join(local, 'clip.mp4')])
    if (ffmpeg.status !== 0)
      return 'skipped: no FFmpeg on this PC'
    await client.page.click('Send files')
    await waitFor('clip sent', async () => /Sent 1 of/.test((await clientState()).boost.lastResult ?? ''))
    const tools = (await nodeA.page.eval('window.wlink.node.refreshTools()')).toolchain
    const ff = tools.find(t => t.name === 'FFmpeg')
    const pickProfile = id => client.page.eval(`(() => { const s = [...document.querySelectorAll('select')].find(x => [...x.options].some(o => o.value === 'ffmpeg-nvenc')); s.value = ${JSON.stringify(id)}; s.dispatchEvent(new Event('change')); return true })()`)
    const runAndWait = async () => {
      const before = (await clientState()).boost.jobs.length
      await client.page.click('Run on the node')
      const job = await waitFor('gpu job ends', async () => {
        const s = await clientState()
        return s.boost.jobs.length > before && ['done', 'failed'].includes(s.boost.jobs[0].state) ? s.boost.jobs[0] : undefined
      }, 120_000)
      return { job, log: (await client.page.eval(`window.wlink.client.jobLog(${JSON.stringify(job.id)}, 0)`)).text }
    }
    await pickProfile('ffmpeg-nvenc')
    await waitFor('profile fields', () => client.page.eval(`!!document.querySelector('input[data-field=input]')`))
    await setField(client.page, 'input[data-field=input]', 'clip.mp4')
    await setField(client.page, 'input[data-field=output]', 'clip-hevc.mp4')
    const nvenc = await runAndWait()
    const notes = []
    if (ff?.nvenc) {
      expect(nvenc.job.state === 'done', `transcode ${nvenc.job.state}: ${nvenc.log.slice(-400)}`)
      const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', join(work, 'nodeA', 'Projects', 'demo', 'out', 'clip-hevc.mp4')], { encoding: 'utf8' })
      expect(probe.stdout.trim() === 'hevc', `codec ${probe.stdout}`)
      notes.push(`NVENC HEVC in ${Math.round((nvenc.job.endedAt - nvenc.job.startedAt) / 100) / 10} s`)
    }
    else {
      // This PC's driver is too old for its FFmpeg's NVENC: the job must fail and say why, in the client.
      expect(nvenc.job.state === 'failed' && /driver/i.test(nvenc.log), `expected a driver error, got ${nvenc.job.state}: ${nvenc.log.slice(-300)}`)
      notes.push(`NVENC not usable here (toolchain: "${ff?.note}"), and the job reported it`)
    }
    // CUDA decode and scaling on the GPU, which this driver supports.
    await pickProfile('custom')
    await waitFor('command field', () => client.page.eval(`!!document.querySelector('input[data-field=command]')`))
    await setField(client.page, 'input[data-field=command]', 'ffmpeg -hide_banner -y -hwaccel cuda -hwaccel_output_format cuda -i clip.mp4 -vf scale_cuda=640:360 -f null - 2>&1 | findstr /i "cuda frame="')
    const cuda = await runAndWait()
    expect(cuda.job.state === 'done' && /cuda/i.test(cuda.log) && /frame=\s*90/.test(cuda.log), `cuda job ${cuda.job.state}: ${cuda.log.slice(-400)}`)
    notes.push('CUDA decode + scale_cuda: 90 frames on the GPU')
    await client.page.shot('09-client-gpu-job')
    return notes.join('; ')
  })

  await step('Get files brings the node\'s outputs back into the linked folder', async () => {
    await setField(client.page, 'input[data-field=get-path]', 'out')
    await client.page.click('Get files')
    const result = await waitFor('got', async () => {
      const s = await clientState()
      return !s.boost.busy && (s.boost.lastResult?.startsWith('Got') || s.boost.error) ? s.boost : undefined
    }, 60_000)
    expect(!result.error, result.error)
    expect(readFileSync(join(local, 'out', 'result.txt'), 'utf8').includes('hello from the laptop'), 'result.txt not back')
    return result.lastResult
  })

  await step('cancel from the client ends a running job; the node lists it', async () => {
    await client.page.eval(`(() => { const s = [...document.querySelectorAll('select')].find(x => [...x.options].some(o => o.value === 'custom')); s.value = 'custom'; s.dispatchEvent(new Event('change')); return true })()`)
    await waitFor('command field', () => client.page.eval(`!!document.querySelector('input[data-field=command]')`))
    await setField(client.page, 'input[data-field=command]', 'ping -n 120 127.0.0.1')
    await client.page.click('Run on the node')
    await waitJob('running', j => j.state === 'running' && j.command.includes('ping -n 120'))
    await waitFor('cancel button', () => client.page.eval(`!![...document.querySelectorAll('button')].find(b => b.textContent === 'Cancel job')`))
    await client.page.click('Cancel job')
    await waitJob('canceled', j => j.command.includes('ping -n 120') && j.state === 'canceled')
    await clickTab(nodeA.page, 'Jobs')
    await waitFor('node shows canceled', async () => /canceled/.test(await nodeA.page.text()))
    await nodeA.page.shot('11-node-jobs')
  })

  await step('Stop all on the node cancels running jobs at once', async () => {
    await setField(client.page, 'input[data-field=command]', 'ping -n 120 127.0.0.1')
    await client.page.click('Run on the node')
    await waitJob('running again', j => j.state === 'running')
    await nodeA.page.click('Stop all')
    await waitFor('none active', async () => (await nodeA.page.eval('window.wlink.node.state()')).jobs.every(j => j.state !== 'running' && j.state !== 'queued'))
  })

  await step('port forwarding: a dev server on the node opens in a browser on this PC', async () => {
    const dev = createServer((_req, res) => res.end('dev server on the node'))
    await new Promise(resolve => dev.listen(0, '127.0.0.1', resolve))
    const remote = dev.address().port
    await setField(client.page, 'input[placeholder^="node port"]', String(remote))
    await client.page.click('Forward')
    const forward = await waitFor('forward listed', async () => (await clientState()).boost.forwards.find(f => f.remotePort === remote))
    const page = await httpGet(forward.localPort, '/')
    dev.close()
    expect(page.body === 'dev server on the node', `got ${page.status} ${page.body}`)
    return `node :${remote} → 127.0.0.1:${forward.localPort}`
  })

  // ---------------- AI Switch ----------------
  let mcp
  await step('AI Switch ON registers the W-Link MCP server with Claude Code', async () => {
    await clickTab(client.page, 'AI apps')
    await waitFor('switch shown', async () => /AI Switch: OFF/.test(await client.page.text()))
    await client.page.click('AI Switch: OFF')
    const claude = await waitFor('registered or error', async () => {
      const s = (await clientState()).claude
      const code = s.apps.find(app => app.id === 'claude-code')
      return s.on && (code.registered || code.error) ? { ...s, ...code } : undefined
    }, 60_000)
    await client.page.shot('10-client-claude-on')
    expect(existsSync(join(work, 'client', 'claude-switch.json')), 'no control file')
    const hasClaude = spawnSync('where', ['claude']).status === 0
    if (!hasClaude)
      return `no Claude Code CLI on this PC; the window shows: ${claude.manualCommand}`
    expect(claude.registered, `not registered: ${claude.error}`)
    // Claude Code starts the server itself to check it, exactly as it will in a session.
    const listed = spawnSync('claude', ['mcp', 'get', 'wlink'], { encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: claudeConfig }, shell: true })
    expect(listed.status === 0 && /Connected/i.test(listed.stdout) && !/Failed/i.test(listed.stdout), `claude mcp get: ${listed.stdout}${listed.stderr}`)
    return `Claude Code: "${listed.stdout.match(/Status:.*$/m)?.[0].trim()}"`
  })

  await step('other AI apps: a tick adds W-Link to their settings, and no tick takes it out; apps that are not here say so', async () => {
    const tick = id => client.page.eval(`(() => { document.querySelector('input[data-ai-app="${id}"]').click(); return true })()`)
    const state = async id => (await clientState()).claude.apps.find(app => app.id === id)
    expect(readFileSync(cursorFile, 'utf8') === cursorBefore, 'an app that was not chosen was changed')
    await tick('cursor')
    await waitFor('Cursor connected', async () => (await state('cursor')).registered)
    const settings = JSON.parse(readFileSync(cursorFile, 'utf8'))
    expect(settings.mcpServers.mine?.command === 'x' && settings.mcpServers.wlink, `Cursor: ${JSON.stringify(settings)}`)
    await tick('codex')
    await waitFor('Codex connected', async () => (await state('codex')).registered)
    expect(/^model = "test"\n\n\[mcp_servers\.wlink\]/.test(readFileSync(codexFile, 'utf8')), readFileSync(codexFile, 'utf8'))
    await tick('codex')
    await waitFor('Codex disconnected', async () => !(await state('codex')).registered)
    expect(readFileSync(codexFile, 'utf8') === 'model = "test"\n', readFileSync(codexFile, 'utf8'))
    const text = await client.page.text()
    expect(/Not found on this PC: .*Windsurf/.test(text) && /Copy setup/.test(text), 'the page does not list the other apps')
    await client.page.shot('10b-client-ai-apps')
    return `Cursor starts: ${settings.mcpServers.wlink.command}`
  })

  await step('an AI app, started from its own settings, lists the tools; AI Access OFF refuses them', async () => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js')
    mcp = new Client({ name: 'cursor-test', version: '1.0.0' })
    await mcp.connect(new StdioClientTransport(JSON.parse(readFileSync(cursorFile, 'utf8')).mcpServers.wlink))
    const { tools } = await mcp.listTools()
    const names = tools.map(t => t.name)
    for (const needed of ['wlink_status', 'wlink_sync', 'wlink_run', 'wlink_read', 'wlink_edit', 'wlink_forward', 'wlink_reverse', 'wlink_download', 'wlink_windows', 'wlink_screenshot', 'wlink_ui_input', 'wlink_ui_tree', 'wlink_ui_act', 'wlink_wait', 'wlink_ocr', 'wlink_adb', 'wlink_android_apps', 'wlink_android_install', 'wlink_android_launch', 'wlink_android_logcat', 'wlink_ui_batch', 'wlink_pixel', 'wlink_topmost', 'wlink_job_stats', 'wlink_processes', 'wlink_system_file'])
      expect(names.includes(needed), `missing tool ${needed}`)
    const refused = await mcp.callTool({ name: 'wlink_projects', arguments: {} })
    expect(refused.isError && /AI Access is off/.test(refused.content[0].text), `expected a refusal, got ${JSON.stringify(refused)}`)
    const { lastCall } = (await clientState()).claude
    expect(/\(cursor-test\)$/.test(lastCall), `the window does not name the AI app: ${lastCall}`)
    return `${names.length} tools; last call: ${lastCall}`
  })

  await step('with AI Access on, Claude edits, runs, and reads results on the node', async () => {
    await nodeA.page.eval(`(() => { document.querySelector('input[data-setting=claudeAccess]').click(); return true })()`)
    await waitFor('claude access on', async () => (await nodeA.page.eval('window.wlink.node.state()')).settings.claudeAccess)
    const call = async (name, args) => {
      const r = await mcp.callTool({ name, arguments: args })
      expect(!r.isError, `${name}: ${r.content?.[0]?.text}`)
      return JSON.parse(r.content[0].text)
    }
    const status = await call('wlink_status', {})
    expect(status.selected.node.claudeAccess === true, 'status does not show AI Access')
    await call('wlink_write', { project: 'demo', path: 'tool/hello.py', content: 'print("hi from claude")\n' })
    await call('wlink_edit', { project: 'demo', path: 'tool/hello.py', oldText: 'hi from claude', newText: 'hi from Claude via W-Link' })
    const run = await call('wlink_run', { project: 'demo', command: 'python tool\\hello.py', waitSeconds: 60 })
    expect(run.state === 'done' && /hi from Claude via W-Link/.test(run.output), `run: ${JSON.stringify(run).slice(0, 300)}`)
    const found = await call('wlink_search', { project: 'demo', pattern: 'Claude via' })
    expect(found.matches.length === 1, 'search')
    const read = await call('wlink_read', { project: 'demo', path: 'src/main.txt' })
    expect(read.content.includes('hello from the laptop'), 'read')
    const back = join(work, 'claude-download')
    const dl = await call('wlink_download', { project: 'demo', remotePath: 'tool', localDir: back })
    expect(readFileSync(join(back, 'hello.py'), 'utf8').includes('W-Link'), 'download')
    const escape = await mcp.callTool({ name: 'wlink_read', arguments: { project: 'demo', path: '../../nodeA/node-identity.json' } })
    expect(escape.isError, 'path escape was not refused')
    const audit = readFileSync(join(work, 'nodeA', 'audit.log'), 'utf8')
    expect(/via AI/.test(audit), 'audit log does not say that an AI app asked')
    const s = await clientState()
    return `job ${run.state}, ${dl.receivedCount} file downloaded, ${s.claude.calls} tool calls`
  })

  await step('desktop access: refused while off; on, Claude lists windows and gets a screenshot image', async () => {
    const refused = await mcp.callTool({ name: 'wlink_windows', arguments: {} })
    expect(refused.isError && /Desktop access is off/.test(refused.content[0].text), `expected a refusal: ${JSON.stringify(refused).slice(0, 200)}`)
    await clickTab(nodeA.page, 'Desktop')
    await nodeA.page.eval(`(() => { document.querySelector('input[data-setting=desktopAccess]').click(); return true })()`)
    await waitFor('desktop on', async () => (await nodeA.page.eval('window.wlink.node.state()')).settings.desktopAccess)
    await waitFor('pill shows it', async () => /desktop shared/i.test(await nodeA.page.text()))
    // The controls used below (No limits) are on the Settings page: only the open page is in the window's controls.
    await clickTab(nodeA.page, 'Settings')
    const listed = await mcp.callTool({ name: 'wlink_windows', arguments: {} })
    expect(!listed.isError, listed.content?.[0]?.text)
    const windows = JSON.parse(listed.content[0].text).windows
    // Two test nodes run on this PC, both titled W-Link Node: take node A's own window (its process), when known.
    const nodeWindow = windows.find(w => w.title === 'W-Link Node' && w.pid === nodeA.child.pid) ?? windows.find(w => w.title === 'W-Link Node')
    expect(nodeWindow, `no W-Link window among ${windows.length}`)
    const shot = await mcp.callTool({ name: 'wlink_screenshot', arguments: { hwnd: nodeWindow.hwnd, maxWidth: 400 } })
    expect(!shot.isError && shot.content[0].type === 'image' && shot.content[0].mimeType === 'image/png', `screenshot: ${JSON.stringify(shot).slice(0, 200)}`)
    writeFileSync(join(shots, '14-node-window-as-claude-sees-it.png'), Buffer.from(shot.content[0].data, 'base64'))
    const meta = JSON.parse(shot.content[1].text)
    expect(meta.width === 400 && meta.scale > 0, `meta ${shot.content[1].text}`)
    // Without screenshots: the window's controls by name, acting on one, reading its text, and waiting on the node.
    const json = async (name, args) => {
      const r = await mcp.callTool({ name, arguments: args })
      expect(!r.isError, `${name}: ${r.content?.[0]?.text}`)
      return JSON.parse(r.content[0].text)
    }
    let lastControls = ''
    const tree = await waitFor('controls of the node window', async () => {
      const t = await json('wlink_ui_tree', { hwnd: nodeWindow.hwnd })
      lastControls = t.controls
      return /CheckBox "No limits"/.test(t.controls) && t
    }).catch((error) => {
      throw new Error(`${error.message}\n${lastControls.split('\n').filter(l => /CheckBox|Button|Text/.test(l)).slice(0, 40).join('\n')}`)
    })
    expect(/Button "Exit"/.test(tree.controls), `no Exit button in:\n${tree.controls.slice(0, 1500)}`)
    const ticked = await json('wlink_ui_act', { hwnd: nodeWindow.hwnd, type: 'CheckBox', name: 'No limits', action: 'toggle', state: 'on' })
    expect(ticked.element.toggled === 'on', `toggle: ${JSON.stringify(ticked)}`)
    await waitFor('no limits on', async () => (await nodeA.page.eval('window.wlink.node.state()')).settings.noLimits)
    await json('wlink_ui_act', { hwnd: nodeWindow.hwnd, type: 'CheckBox', name: 'No limits', action: 'toggle', state: 'off' })
    await waitFor('no limits off', async () => !(await nodeA.page.eval('window.wlink.node.state()')).settings.noLimits)
    const read = await json('wlink_ocr', { hwnd: nodeWindow.hwnd })
    expect(/W-Link/i.test(read.lines) && /No limits|Share this desktop/i.test(read.lines), `OCR read: ${read.lines.slice(0, 800).replace(/\n/g, ' | ')}`)
    const waited = await json('wlink_wait', { kind: 'text', text: 'No limits', hwnd: nodeWindow.hwnd, timeoutSec: 20 })
    expect(waited.met === true, `wait: ${JSON.stringify(waited)}`)
    // 2026-12-22: pixels, waits on the screen, a region screenshot, topmost, and all of it again in one batch.
    const pixel = await json('wlink_pixel', { hwnd: nodeWindow.hwnd, x: 10, y: 10 })
    expect(/^#[0-9a-f]{6}$/.test(pixel.color), `pixel: ${JSON.stringify(pixel)}`)
    const slept = await json('wlink_wait', { kind: 'sleep', seconds: 0.3 })
    expect(slept.ms >= 290, `sleep: ${JSON.stringify(slept)}`)
    const still = await json('wlink_wait', { kind: 'stable', hwnd: nodeWindow.hwnd, stableMs: 200, timeoutSec: 10 })
    expect(still.met === true && typeof still.ms === 'number', `stable: ${JSON.stringify(still)}`)
    const part = await mcp.callTool({ name: 'wlink_screenshot', arguments: { hwnd: nodeWindow.hwnd, region: { x: 0, y: 0, width: 120, height: 40 }, zoom: 3 } })
    expect(!part.isError && part.content[0].type === 'image' && JSON.parse(part.content[1].text).width === 360, `region shot: ${JSON.stringify(part).slice(0, 300)}`)
    expect((await json('wlink_topmost', { hwnd: nodeWindow.hwnd })).topmost === true, 'topmost on')
    expect((await json('wlink_topmost', { hwnd: nodeWindow.hwnd, on: false })).topmost === false, 'topmost off')
    const batch = await mcp.callTool({ name: 'wlink_ui_batch', arguments: { hwnd: nodeWindow.hwnd, steps: [
      { action: 'pixel', x: 10, y: 10, expect: pixel.color, label: 'same colour' },
      { action: 'sleep', ms: 50 },
      { action: 'wait', kind: 'stable', stableMs: 100, timeoutMs: 5000 },
      { action: 'act', do: 'read', type: 'CheckBox', name: 'No limits' },
      { action: 'wait', kind: 'text', text: 'No limits', timeoutMs: 20000 },
      { action: 'screenshot', region: { x: 0, y: 0, width: 200, height: 60 } },
    ] } })
    expect(!batch.isError, `batch: ${batch.content?.[0]?.text}`)
    const ran = JSON.parse(batch.content[0].text)
    expect(ran.ok === true && ran.completed === 6 && batch.content[1]?.type === 'image', `batch: ${batch.content[0].text.slice(0, 600)}`)
    const failing = JSON.parse((await mcp.callTool({ name: 'wlink_ui_batch', arguments: { hwnd: nodeWindow.hwnd, steps: [{ action: 'pixel', x: 10, y: 10, expect: pixel.color === '#000000' ? '#ffffff' : '#000000', tolerance: 0 }, { action: 'sleep', ms: 1 }] } })).content[0].text)
    expect(failing.ok === false && failing.failedAt === 1 && failing.completed === 1, `failing batch: ${JSON.stringify(failing)}`)
    // The same desktop by hand: the client's live view lists the node's windows and shows one. (No real
    // mouse or keyboard input here: this PC's own desktop is the node's.)
    await clickTab(client.page, 'Remote desktop')
    await waitFor('windows listed in the picker', async () => client.page.eval(`(() => { const s = document.querySelector('[data-rd=target]'); s.dispatchEvent(new PointerEvent('pointerenter')); return [...s.options].some(o => o.value === ${JSON.stringify(`window:${nodeWindow.hwnd}`)}) })()`))
    await client.page.eval(`(() => { const s = document.querySelector('[data-rd=target]'); s.value = ${JSON.stringify(`window:${nodeWindow.hwnd}`)}; s.dispatchEvent(new Event('change')); return s.value })()`)
    const manual = await waitFor('the node window in the viewer', async () => client.page.eval(`(() => { const s = document.querySelector('.rd-status'); const c = document.querySelector('.rd-screen'); return s.dataset.phase === 'live' && document.querySelector('.rd-notice').hidden && c.width < Math.round(screen.width * devicePixelRatio) - 20 ? c.width + 'x' + c.height : undefined })()`), 30_000)
    await client.page.shot('14b-client-remote-desktop')
    await clickTab(client.page, 'Overview')
    // Off again: only on while needed.
    await nodeA.page.eval(`(() => { document.querySelector('input[data-setting=desktopAccess]').click(); return true })()`)
    await waitFor('desktop off', async () => !(await nodeA.page.eval('window.wlink.node.state()')).settings.desktopAccess)
    return `${windows.length} windows; screenshot ${meta.width}x${meta.height}; by hand ${manual}; ${tree.count} controls; No limits toggled by name; ${read.lines.split('\n').length} OCR lines`
  })

  await step('Claude: job env and samples, fast re-sync with keep, processes, and system files (2026-12-22)', async () => {
    const call = async (name, args) => {
      const r = await mcp.callTool({ name, arguments: args })
      expect(!r.isError, `${name}: ${r.content?.[0]?.text}`)
      return JSON.parse(r.content[0].text)
    }
    const run = await call('wlink_run', { project: 'demo', command: 'echo MODE=%CV_GA_MODE% & powershell -NoProfile -Command "$e=(Get-Date).AddSeconds(1.5); while((Get-Date) -lt $e){}"', env: { CV_GA_MODE: 'fast' }, sampleMs: 200, waitSeconds: 60 })
    expect(run.state === 'done' && /MODE=fast/.test(run.output), `env run: ${JSON.stringify(run).slice(0, 300)}`)
    const stats = await call('wlink_job_stats', { id: run.id })
    expect(stats.samples.length >= 4 && stats.summary.cpuPeak > 0 && stats.summary.memoryPeakMB > 0, `stats: ${JSON.stringify(stats.summary)}`)
    const local = join(work, 'resync')
    mkdirSync(join(local, 'Saves'), { recursive: true })
    for (let i = 0; i < 50; i++)
      writeFileSync(join(local, `f${i}.txt`), `file ${i}`)
    writeFileSync(join(local, 'Saves', 'world_1.json'), '{"day":1}')
    const first = await call('wlink_sync', { localDir: local, project: 'resync' })
    expect(first.sentCount === 51 && first.hashed === 51, `first sync: ${JSON.stringify(first).slice(0, 300)}`)
    writeFileSync(join(local, 'f3.txt'), 'changed')
    rmSync(join(local, 'Saves'), { recursive: true })
    const again = await call('wlink_sync', { localDir: local, project: 'resync', keep: ['Saves/**'] })
    expect(again.hashed === 1 && again.sentCount === 1 && again.keptCount === 1 && again.removedCount === 0, `re-sync: ${JSON.stringify(again).slice(0, 400)}`)
    const listed = await call('wlink_processes', { name: 'electron' })
    expect(listed.count > 0 && /W-Link|electron/i.test(listed.processes), `processes: ${JSON.stringify(listed).slice(0, 300)}`)
    const refused = await call('wlink_processes', { action: 'kill', name: 'csrss.exe' })
    expect(refused.killed.length === 0 && refused.refused.length > 0, `kill refused: ${JSON.stringify(refused)}`)
    const dll = await call('wlink_system_file', { path: 'C:\\Windows\\System32\\ntdll.dll', localDir: join(work, 'sysfiles') })
    expect(dll.size > 100_000 && dll.pe?.machine === 'x64' && readFileSync(dll.localPath).length === dll.size, `system file: ${JSON.stringify(dll)}`)
    const outside = await mcp.callTool({ name: 'wlink_system_file', arguments: { path: join(work, 'nodeA', 'node-identity.json'), localDir: join(work, 'sysfiles') } })
    expect(outside.isError && /Only program files|under the Windows folder/.test(outside.content[0].text), `outside: ${JSON.stringify(outside)}`)
    return `env passed; ${stats.samples.length} samples, cpu peak ${stats.summary.cpuPeak}%; re-sync hashed ${again.hashed} of 50; ntdll ${dll.size} bytes`
  })

  await step('WLinkDev: "Preview steps" lists what setup would do, and changes nothing', async () => {
    await clickTab(nodeA.page, 'Jobs')
    await nodeA.page.click('Preview steps')
    const text = await waitFor('steps listed', async () => {
      const t = await nodeA.page.text()
      return /Setup would:/.test(t) && /scheduled task/i.test(t) ? t : undefined
    }, 90_000)
    const state = await nodeA.page.eval('window.wlink.node.state()')
    expect(!state.wlinkdev.setUp, 'preview must not set anything up')
    expect(state.jobs[0]?.runAs, 'jobs do not show who they ran as')
    await nodeA.page.shot('15-node-wlinkdev-preview')
    await clickTab(nodeA.page, 'Overview')
    return `${state.wlinkdev.last.steps.length} steps listed; jobs run as ${state.jobs[0].runAs}`
  })

  await step('AI Switch OFF: the MCP server exits and Claude Code no longer lists it', async () => {
    await client.page.click('AI Switch: ON')
    const off = await waitFor('off and unregistered', async () => {
      const c = (await clientState()).claude
      return !c.on && c.apps.every(app => !app.registered || app.error) ? c : undefined
    }, 30_000)
    expect(off.apps.every(app => !app.registered), `still registered: ${JSON.stringify(off.apps)}`)
    expect(readFileSync(cursorFile, 'utf8') === cursorBefore, `Cursor's settings are not as they were: ${readFileSync(cursorFile, 'utf8')}`)
    expect(!existsSync(join(work, 'client', 'claude-switch.json')), 'control file still there')
    const closed = await waitFor('mcp server exits', async () => {
      try {
        await mcp.listTools()
        return false
      }
      catch {
        return true
      }
    }, 15_000)
    const listed = spawnSync('claude', ['mcp', 'get', 'wlink'], { encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: claudeConfig }, shell: true })
    expect(listed.status !== 0, `still registered: ${listed.stdout}`)
    const wlinkAfter = wlinkEntries()
    expect(JSON.stringify(wlinkAfter) === JSON.stringify(wlinkBefore), `W-Link changed the real ~/.claude.json: ${wlinkAfter.join(', ')}`)
    await mcp.close().catch(() => {})
    await clickTab(client.page, 'Overview')
    await clickTab(nodeA.page, 'Overview')
    return closed ? 'server exited; real Claude config untouched' : ''
  })

  await step('a second node pairs, and the client switches between them', async () => {
    // electron-builder's portable launcher runs one instance of an exe per PC, so this needs the dev build.
    if (packaged)
      return 'skipped: the portable exe runs once per PC (covered by the dev-build run)'
    nodeB = await launch('nodeB', 'node', ports.debug.nodeB, nodeSettings(ports.nodeB), { WLINK_OLLAMA_URL: nodeBOllama.url })
    await waitFor('node B ready', async () => (await nodeB.page.text()).includes('Ready'))
    await nodeB.page.click('Pair a device')
    const codeB = await waitFor('code B', () => nodeB.page.eval(`document.querySelector('.code')?.textContent.replace(/\\s/g, '')`))
    await client.page.click('Pair another')
    await waitFor('pair form', async () => /pair with a node/i.test(await client.page.text()))
    await client.page.fill(0, `127.0.0.1:${ports.nodeB}`)
    await client.page.fill(1, codeB)
    await client.page.click('Pair')
    const state = await waitFor('two nodes, B selected', async () => {
      const s = await client.page.eval('window.wlink.client.state()')
      return s.nodes.length === 2 && s.selected?.url.endsWith(`:${ports.nodeB}`) && s.selected.reachable ? s : undefined
    })
    const optionCount = await client.page.eval(`document.querySelectorAll('select.node-picker option').length`)
    expect(optionCount === 2, `picker shows ${optionCount} nodes`)
    await client.page.shot('05-client-two-nodes')
    // Switch back to A with the picker.
    const a = state.nodes.find(n => n.url.endsWith(`:${ports.nodeA}`))
    await client.page.eval(`(() => { const s = document.querySelector('select.node-picker'); s.value = ${JSON.stringify(a.fingerprint)}; s.dispatchEvent(new Event('change')); return true })()`)
    await waitFor('A selected and reachable', async () => {
      const s = await client.page.eval('window.wlink.client.state()')
      return s.selected?.url.endsWith(`:${ports.nodeA}`) && s.selected.reachable
    })
  })

  await step('Claude\'s tools use the node they name, whichever node is selected', async () => {
    if (!nodeB)
      return 'skipped: needs two nodes'
    await client.page.eval('window.wlink.client.setClaude(true)')
    const { port, token } = JSON.parse(readFileSync(join(work, 'client', 'claude-switch.json'), 'utf8'))
    const call = async (tool, args) => (await fetch(`http://127.0.0.1:${port}/call`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ tool, args }) })).json()
    const status = await call('wlink_status', {})
    const a = status.result.nodes.find(n => n.url.endsWith(`:${ports.nodeA}`))
    const b = status.result.nodes.find(n => n.url.endsWith(`:${ports.nodeB}`))
    expect(a.selected && a.reachable && b.reachable, JSON.stringify(status.result.nodes))
    // Node A has the project demo and allows Claude; node B allows nothing.
    const onA = await call('wlink_projects', { node: a.id })
    expect(onA.ok && onA.result.node && onA.result.projects.some(p => p.name === 'demo'), JSON.stringify(onA))
    const onB = await call('wlink_projects', { node: b.id })
    expect(!onB.ok && /off on the node/.test(onB.error), JSON.stringify(onB))
    const nobody = await call('wlink_projects', { node: 'NO-SUCH-PC' })
    expect(!nobody.ok && /No paired node is called/.test(nobody.error), JSON.stringify(nobody))
    // A job on A goes on, and its wait ends well, while the person picks node B in the window.
    const waiting = call('wlink_run', { project: 'demo', command: 'ping -n 4 127.0.0.1 >nul & echo still on A', waitSeconds: 30 })
    await sleep(800)
    const fingerprint = async id => (await client.page.eval('window.wlink.client.state()')).nodes.find(n => n.id === id).fingerprint
    await client.page.eval(`window.wlink.client.select('${await fingerprint(b.id)}')`)
    const done = await waiting
    await client.page.eval(`window.wlink.client.select('${await fingerprint(a.id)}')`)
    await client.page.eval('window.wlink.client.setClaude(false)')
    expect(done.ok && done.result.state === 'done' && /still on A/.test(done.result.output), JSON.stringify(done).slice(0, 300))
    await waitFor('A answers again', async () => (await clientState()).selected.reachable)
  })

  await step('AI routing: each model goes to the node that has it loaded, whichever node is selected', async () => {
    if (!nodeB)
      return 'skipped: needs two nodes'
    // The client learns node B's loaded models from its status (every 10 s).
    await waitFor('client knows B has fake-b loaded', async () => (await client.page.eval('window.wlink.client.state()')).nodes.some(n => !n.selected && n.loaded.includes('fake-b:1b')), 30_000)
    const b = await bridgeChat(ports.bridge, 'fake-b:1b')
    expect(b.status === 200 && b.text === 'from node B', `fake-b went to ${b.node}: ${b.text || b.body.slice(0, 200)}`)
    const a = await bridgeChat(ports.bridge, 'fake:1b')
    expect(a.status === 200 && a.text === 'Konkon!', `fake went to ${a.node}: ${a.text}`)
    return `fake-b:1b → ${b.node}; fake:1b → ${a.node} (selected)`
  })

  await step('the models card shows size, quantization, and a VRAM-fit warning', async () => {
    await clickTab(client.page, 'AI models')
    const text = await waitFor('models card', async () => {
      const t = await client.page.text()
      return /models on/i.test(t) && /spills to RAM/.test(t) ? t : undefined
    }, 40_000)
    expect(/Q4_K_M/.test(text) && /fits VRAM|tight/.test(text), 'no fit badges')
    expect(/huge:70b will not fit/.test(text), 'no warning for the 42 GB model')
    await client.page.shot('12-client-models')
    return 'huge:70b (42 GB) flagged; fake:1b fits'
  })

  await step('forget on the node (button): the client is cut off at once', async () => {
    await nodeA.page.click('Forget')
    await waitFor('node list empty', async () => (await nodeA.page.eval('window.wlink.node.state()')).devices.length === 0)
    const error = await waitFor('client sees it', async () => {
      const s = await client.page.eval('window.wlink.client.state()')
      return !s.selected.reachable && s.selected.error ? s.selected.error : undefined
    })
    expect(/not paired|forgotten|closed the connection/.test(error), `client error: ${error}`)
    // Node A's own fake answers "Konkon!"; whoever answers now (B, or the local fallback), it is not A.
    const after = await bridgeChat(ports.bridge, 'fake:1b')
    expect(after.text !== 'Konkon!', 'the bridge still reaches the forgotten node')
    return `client says: "${error}"`
  })

  await step('forget on the client (button): both sides drop node B', async () => {
    if (!nodeB) {
      // Only node A: it already forgot this PC, so the client forgets it alone.
      await client.page.click('Forget this node')
      await waitFor('client has no nodes', async () => (await client.page.eval('window.wlink.client.state()')).nodes.length === 0)
      return 'one node: forgotten on the client'
    }
    const s = await client.page.eval('window.wlink.client.state()')
    const b = s.nodes.find(n => n.url.endsWith(`:${ports.nodeB}`))
    await client.page.eval(`(() => { const s = document.querySelector('select.node-picker'); s.value = ${JSON.stringify(b.fingerprint)}; s.dispatchEvent(new Event('change')); return true })()`)
    await waitFor('B selected', async () => (await client.page.eval('window.wlink.client.state()')).selected?.reachable)
    await client.page.click('Forget this node')
    await waitFor('client forgot B', async () => !(await client.page.eval('window.wlink.client.state()')).nodes.some(n => n.fingerprint === b.fingerprint))
    await waitFor('node B forgot the client', async () => (await nodeB.page.eval('window.wlink.node.state()')).devices.length === 0)
  })

  await step('the node\'s Log tab lists audit entries and filters them', async () => {
    await clickTab(nodeA.page, 'Log')
    await waitFor('entries', async () => /pair-attempt/.test(await nodeA.page.text()), 10_000)
    await nodeA.page.eval(`(() => { const i = document.querySelector('input[placeholder^="Filter"]'); i.value = 'job-cancel'; i.dispatchEvent(new Event('input')); return true })()`)
    const text = await waitFor('filtered', async () => {
      const t = await nodeA.page.text()
      return /job-cancel/.test(t) && !/pair-attempt/.test(t) ? t : undefined
    }, 10_000)
    await nodeA.page.shot('13-node-log')
    await clickTab(nodeA.page, 'Overview')
    return `${(text.match(/job-cancel/g) ?? []).length} job-cancel entries shown`
  })

  await step('with no node answering, the bridge falls back to this PC\'s own Ollama', async () => {
    // Node A forgot this PC, and B is gone too: nothing answers but the local Ollama.
    const reply = await bridgeChat(ports.bridge, 'fake:1b')
    expect(reply.status === 200 && reply.text === 'from this PC', `got ${reply.status} from ${reply.node}: ${reply.text || reply.body.slice(0, 200)}`)
    return `answered by "${reply.node}"`
  })

  await step('Exit closes every app, process, and port', async () => {
    const codes = await Promise.all([nodeA, nodeB, client].filter(Boolean).map(app => exit(app)))
    expect(codes.every(c => c === 0), `exit codes ${codes}`)
    await sleep(500)
    for (const port of [ports.nodeA, ports.nodeB, ports.bridge, ...Object.values(ports.debug)])
      expect(!await portOpen(port), `port ${port} still open`)
  })

  await step('the node\'s audit log recorded the session', async () => {
    const lines = readFileSync(join(work, 'nodeA', 'audit.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
    const actions = lines.map(l => l.action)
    for (const needed of ['start', 'pairing-open', 'pair-attempt', 'pair', 'settings', 'project-create', 'sync-plan', 'job-run', 'job-cancel', 'stop-all', 'forward', 'write', 'edit', 'forget', 'exit'])
      expect(actions.includes(needed), `audit.log has no ${needed}: ${actions.join(', ')}`)
    expect(actions.filter(a => a === 'pair-attempt').length === 2, 'expected 2 pairing attempts')
    return `${actions.length} entries: ${[...new Set(actions)].join(', ')}`
  })

  fake?.server.close()
  localOllama.server.close()
  nodeBOllama.server.close()
}

try {
  await main()
}
catch {}
finally {
  for (const app of apps) {
    app.page?.close()
    // The portable exe is a launcher with the app as its child: end the whole tree.
    spawnSync('taskkill', ['/PID', String(app.child.pid), '/T', '/F'])
  }
  const passed = results.filter(r => r.ok).length
  console.info(`\n${passed}/${results.length} steps passed${results.every(r => r.ok) ? '' : ' - FAILED'}`)
  if (keep || !results.every(r => r.ok))
    console.info(`Screenshots, logs, and data: ${work}`)
  else
    await removeFolder(work)
  process.exit(results.every(r => r.ok) && results.length ? 0 : 1)
}
