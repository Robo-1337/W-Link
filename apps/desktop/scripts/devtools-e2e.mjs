// End-to-end test of the client's development helpers through the real apps: a dev W-Link Node and Client, each with
// its own data folder, paired. Then:
//
// - live sync: a linked folder and the node project stay the same while both change;
// - automatic forwarding: a dev server a job starts is forwarded here, and closed when the job ends;
// - notifications: job ends and the forwarded server (WLINK_NOTIFY_LOG records what would show in Windows);
// - reverse forwarding: the node's 127.0.0.1:<port> reaches a server in this test.
//
//   node scripts/devtools-e2e.mjs [--keep]
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { Buffer } from 'node:buffer'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { removeFolder } from './remove-folder.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const electron = createRequire(import.meta.url)('electron')
const keep = process.argv.includes('--keep')
const work = mkdtempSync(join(tmpdir(), 'wlink-devtools-'))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const results = []
const children = new Set()

async function waitFor(what, check, timeoutMs = 30_000) {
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
    await sleep(300)
  }
  throw new Error(`Timed out waiting for ${what}. Last: ${last instanceof Error ? last.message : JSON.stringify(last)?.slice(0, 400)}`)
}

async function connect(port) {
  const page = await waitFor(`the window on port ${port}`, async () => {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    return list.find(t => t.type === 'page' && t.url.includes('index.html'))
  }, 60_000)
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = reject
  })
  let id = 0
  const waiting = new Map()
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data)
    waiting.get(message.id)?.(message)
    waiting.delete(message.id)
  }
  const send = (method, params) => new Promise((resolve) => {
    const n = ++id
    waiting.set(n, resolve)
    ws.send(JSON.stringify({ id: n, method, params }))
  })
  const evaluate = async (expression) => {
    const reply = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (reply.result?.exceptionDetails)
      throw new Error(reply.result.exceptionDetails.exception?.description ?? 'evaluation failed')
    return reply.result?.result?.value
  }
  await waitFor('the page API', async () => evaluate('typeof window.wlink === "object"'))
  const shot = async (file) => {
    const reply = await send('Page.captureScreenshot', { format: 'png' })
    writeFileSync(file, Buffer.from(reply.result.data, 'base64'))
  }
  return { eval: evaluate, shot, close: () => ws.close() }
}

const notifyLog = join(work, 'notifications.jsonl')
function launch(role, dataDir, port, preset) {
  mkdirSync(dataDir, { recursive: true })
  for (const [file, value] of Object.entries(preset))
    writeFileSync(join(dataDir, file), JSON.stringify(value))
  const child = spawn(electron, [join(root, 'out', `main-${role}.cjs`), `--remote-debugging-port=${port}`, '--remote-allow-origins=*'], { env: { ...process.env, WLINK_DATA_DIR: dataDir, WLINK_NODE_HOST: '127.0.0.1', WLINK_NOTIFY_LOG: notifyLog }, stdio: 'ignore' })
  children.add(child)
  return child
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
    throw error
  }
}

function expect(condition, message) {
  if (!condition)
    throw new Error(message)
}

const read = path => (existsSync(path) ? readFileSync(path, 'utf8') : undefined)
const notices = () => (existsSync(notifyLog) ? readFileSync(notifyLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [])
const clientDir = join(work, 'client')
const folder = join(work, 'web-here')
const nodeProject = join(work, 'node', 'Projects', 'web')

let node
let client
let exitCode = 0
try {
  mkdirSync(folder)
  writeFileSync(join(folder, 'index.html'), '<h1>hello</h1>')

  await step('a node and a client, paired', async () => {
    launch('node', join(work, 'node'), 9471, { 'node-settings.json': { port: 47943, boost: true, askBeforeJobs: false } })
    launch('client', clientDir, 9473, { 'client-settings.json': { bridge: { enabled: false, port: 11497, autoRoute: true, fallbackLocal: false, localUrl: '' } } })
    node = await connect(9471)
    client = await connect(9473)
    await waitFor('the node listens', async () => (await node.eval('window.wlink.node.state()')).listening)
    const opened = await node.eval('window.wlink.node.openPairing()')
    const state = await client.eval(`window.wlink.client.pair('127.0.0.1:47943', '${opened.pairing.code}')`)
    expect(!state.error, state.error)
    await waitFor('the link is up', async () => (await client.eval('window.wlink.client.state()')).selected?.reachable)
  })

  await step('live sync copies the folder, then edits in both directions', async () => {
    await client.eval(`window.wlink.client.createProject('web')`)
    await client.eval(`window.wlink.client.linkFolder('web', ${JSON.stringify(folder)})`)
    const state = await client.eval(`window.wlink.client.dev({ kind: 'live', project: 'web', on: true })`)
    expect(!state.boost.error, state.boost.error)
    await waitFor('index.html on the node', () => read(join(nodeProject, 'index.html')) === '<h1>hello</h1>')
    writeFileSync(join(folder, 'app.js'), 'console.log(1)')
    await waitFor('a new file on the node', () => read(join(nodeProject, 'app.js')) === 'console.log(1)')
    writeFileSync(join(nodeProject, 'built.css'), 'body{}')
    await waitFor('a node file here', () => read(join(folder, 'built.css')) === 'body{}')
    // Electron's own file functions take an .asar file for a folder: one must arrive, and be replaced, like any other.
    for (const text of ['first build', 'second build']) {
      writeFileSync(join(folder, 'app.asar'), text)
      await waitFor(`app.asar (${text})`, () => read(join(nodeProject, 'app.asar')) === text)
    }
    writeFileSync(join(nodeProject, 'app.asar'), 'third build')
    await waitFor('app.asar back here', () => read(join(folder, 'app.asar')) === 'third build')
    const live = (await client.eval('window.wlink.client.state()')).dev.live.web
    expect(live && !live.error, JSON.stringify(live))
    return `${live.sent} sent, ${live.received} received`
  })

  await step('a dev server a job starts is forwarded here, announced, and closed when the job ends', async () => {
    // Python's own web server on the node's 127.0.0.1 (both apps run on this PC, so the client takes another port).
    await client.eval(`window.wlink.client.runJob('web', 'custom', { command: 'python -u -m http.server 47131 --bind 127.0.0.1' })`)
    const auto = await waitFor('the automatic forward', async () => (await client.eval('window.wlink.client.state()')).dev.autoForwards.find(a => a.remotePort === 47131), 60_000)
    const page = await (await fetch(`http://127.0.0.1:${auto.localPort}/index.html`)).text()
    expect(page === '<h1>hello</h1>', `through the forward: ${page.slice(0, 200)}`)
    expect(notices().some(n => /Dev server/.test(n.title) && n.open?.url === `http://127.0.0.1:${auto.localPort}/`), `notifications: ${JSON.stringify(notices())}`)
    await client.eval(`window.wlink.client.cancelJob(${JSON.stringify(auto.jobId)})`)
    await waitFor('the forward closes with the job', async () => {
      const s = await client.eval('window.wlink.client.state()')
      return !s.dev.autoForwards.length && !s.boost.forwards.some(f => f.localPort === auto.localPort)
    })
    await waitFor('the "canceled" notification', () => notices().some(n => /canceled/.test(n.title) && n.open?.jobId === auto.jobId))
    return `node :47131 on 127.0.0.1:${auto.localPort}`
  })

  await step('a job that ends is announced, with its exit code', async () => {
    await client.eval(`window.wlink.client.runJob('web', 'custom', { command: 'exit 3' })`)
    const failed = await waitFor('the "failed" notification', () => notices().find(n => /failed \(exit code 3\)/.test(n.title)))
    return failed.title
  })

  await step('a port of this PC reaches the node (reverse forward), and stops with Stop', async () => {
    const here = createServer((_req, res) => res.end('served by the laptop'))
    await new Promise(resolve => here.listen(0, '127.0.0.1', resolve))
    const localPort = here.address().port
    const state = await client.eval(`window.wlink.client.dev({ kind: 'reverse-add', nodePort: 47132, localPort: ${localPort} })`)
    expect(!state.boost.error, state.boost.error)
    expect(state.dev.reverses.some(r => r.nodePort === 47132 && r.state === 'open'), JSON.stringify(state.dev.reverses))
    const body = await (await fetch('http://127.0.0.1:47132/')).text()
    expect(body === 'served by the laptop', body)
    await client.eval(`window.wlink.client.dev({ kind: 'reverse-remove', nodePort: 47132 })`)
    await waitFor('the node closes the port', async () => !(await fetch('http://127.0.0.1:47132/').then(() => true, () => false)))
    here.close()
  })

  await step('Manual pages show live sync (Projects & jobs), automatic forwarding and this PC\'s ports (Network & GPU)', async () => {
    const open = name => client.eval(`[...document.querySelectorAll('nav.tabs button')].find(b => b.textContent.trim() === ${JSON.stringify(name)}).click()`)
    await open('Projects & jobs')
    const text = await waitFor('live sync', async () => {
      const t = await client.eval('document.body.innerText')
      return /Live sync on/.test(t) && t
    })
    await client.shot(join(work, 'projects-tab.png'))
    await open('Network & GPU')
    await waitFor('the forwarding controls', async () => {
      const t = await client.eval('document.body.innerText')
      return /Forward dev servers automatically/.test(t) && /This PC's ports on the node/.test(t)
    })
    await client.shot(join(work, 'network-tab.png'))
    return /Live sync on[^\n]*/.exec(text)[0]
  })

  await step('turning live sync off stops it', async () => {
    const state = await client.eval(`window.wlink.client.dev({ kind: 'live', project: 'web', on: false })`)
    expect(!state.dev.live.web, 'still on')
    writeFileSync(join(folder, 'later.txt'), 'not synced')
    await sleep(2500)
    expect(!existsSync(join(nodeProject, 'later.txt')), 'a file reached the node after live sync was turned off')
  })
}
catch {
  exitCode = 1
}
finally {
  node?.close()
  client?.close()
  for (const child of children)
    child.kill()
  await sleep(1500)
  if (!keep && exitCode === 0)
    await removeFolder(work)
  console.info(`\n${results.filter(r => r.ok).length}/${results.length} steps passed${keep || exitCode ? `; files in ${work}` : ''}`)
  process.exit(exitCode)
}
