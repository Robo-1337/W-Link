// End-to-end test of W-Link Remote GPU through the apps: a dev W-Link Node (Boost and "Share this GPU" on) runs the
// GPU server; a dev W-Link Client, paired, turns on "Use the node's GPU" (a forward plus remote-gpu.json in its own
// data folder); then Vulkan programs on this PC load the W-Link driver with VK_ADD_DRIVER_FILES (no registry, no
// admin) and run on the node's GPU: a compute job checked against the CPU, and a window surface.
// Both apps run on this PC, so "the node's GPU" is this PC's own.
//
//   native\remote-gpu\build.cmd, then: node scripts/remote-gpu-e2e.mjs [--keep]
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { removeFolder } from './remove-folder.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const native = join(root, '..', '..', 'native', 'remote-gpu', 'build')
const electron = createRequire(import.meta.url)('electron')
const keep = process.argv.includes('--keep')
const work = mkdtempSync(join(tmpdir(), 'wlink-remote-gpu-'))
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
  throw new Error(`Timed out waiting for ${what}. Last: ${last instanceof Error ? last.message : JSON.stringify(last)?.slice(0, 300)}`)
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
  const evaluate = async (expression) => {
    const reply = await new Promise((resolve) => {
      const n = ++id
      waiting.set(n, resolve)
      ws.send(JSON.stringify({ id: n, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }))
    })
    if (reply.result?.exceptionDetails)
      throw new Error(reply.result.exceptionDetails.exception?.description ?? 'evaluation failed')
    return reply.result?.result?.value
  }
  await waitFor('the page API', async () => evaluate('typeof window.wlink === "object"'))
  return { eval: evaluate, close: () => ws.close() }
}

function launch(role, dataDir, port, preset) {
  mkdirSync(dataDir, { recursive: true })
  for (const [file, value] of Object.entries(preset))
    writeFileSync(join(dataDir, file), JSON.stringify(value))
  const child = spawn(electron, [join(root, 'out', `main-${role}.cjs`), `--remote-debugging-port=${port}`, '--remote-allow-origins=*'], { env: { ...process.env, WLINK_DATA_DIR: dataDir, WLINK_NODE_HOST: '127.0.0.1' }, stdio: 'ignore' })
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

const clientDir = join(work, 'client')
/** Runs a Vulkan program as an app on this PC would, with the W-Link driver added for this process only. */
function vulkanApp(exe, ...args) {
  const env = { ...process.env, VK_ADD_DRIVER_FILES: join(native, 'wlink_vk.json'), WLINK_DATA_DIR: clientDir }
  delete env.WLINK_GPU_PORT
  const result = spawnSync(join(native, exe), args, { env, encoding: 'utf8', timeout: 180_000 })
  return { code: result.status, out: `${result.stdout}${result.stderr}` }
}

let node
let client
let exitCode = 0
try {
  for (const file of ['wlink-gpu-server.exe', 'wlink_vk.dll', 'wlink_vk.json', 'wlink-gpu-compute-test.exe', 'wlink-gpu-surface-test.exe'])
    expect(existsSync(join(native, file)), `${file} is missing: run native\\remote-gpu\\build.cmd first`)

  await step('a node sharing its GPU and a client, paired', async () => {
    launch('node', join(work, 'node'), 9461, { 'node-settings.json': { port: 47942, boost: true, askBeforeJobs: false, shareGpu: true } })
    launch('client', clientDir, 9463, { 'client-settings.json': { bridge: { enabled: false, port: 11496, autoRoute: true, fallbackLocal: false, localUrl: '' } } })
    node = await connect(9461)
    client = await connect(9463)
    await waitFor('the node listens', async () => (await node.eval('window.wlink.node.state()')).listening)
    const gpu = await waitFor('the GPU server', async () => {
      const s = (await node.eval('window.wlink.node.state()')).remoteGpu
      if (s.error)
        throw new Error(s.error)
      return s.running && s
    })
    const opened = await node.eval('window.wlink.node.openPairing()')
    const state = await client.eval(`window.wlink.client.pair('127.0.0.1:47942', '${opened.pairing.code}')`)
    expect(!state.error, state.error)
    await waitFor('the link is up', async () => (await client.eval('window.wlink.client.state()')).selected?.reachable)
    return gpu.gpus.join(', ')
  })

  await step('"Use the node\'s GPU" opens a forward, reaches the GPU server and writes remote-gpu.json', async () => {
    const state = await client.eval('window.wlink.client.remoteGpu("on")')
    expect(!state.remoteGpu.error, state.remoteGpu.error)
    expect(state.remoteGpu.on && state.remoteGpu.server?.ok, `not connected: ${JSON.stringify(state.remoteGpu)}`)
    const saved = JSON.parse(readFileSync(join(clientDir, 'remote-gpu.json'), 'utf8'))
    expect(saved.enabled && saved.port === state.remoteGpu.port, `remote-gpu.json: ${JSON.stringify(saved)}`)
    // The node itself listens on 47950 on this same PC, so the client's end had to take another port.
    return `127.0.0.1:${saved.port}`
  })

  await step('a compute program on this PC runs on the node\'s GPU, and every result matches the CPU', async () => {
    const run = vulkanApp('wlink-gpu-compute-test.exe', 'W-Link', '--n', '262144', '--iters', '200', '--repeat', '2')
    expect(run.code === 0 && /PASS/.test(run.out), run.out.slice(-1500))
    const using = /Using: (.*)/.exec(run.out)?.[1]
    const rt = /empty submit \+ wait: average ([\d.]+) ms/.exec(run.out)?.[1]
    const s = await node.eval('window.wlink.node.state()')
    expect(s.remoteGpu.running, 'the GPU server stopped')
    return `${using}; submit + wait ${rt} ms`
  })

  await step('a window on this PC can present from the node\'s GPU', async () => {
    const run = vulkanApp('wlink-gpu-surface-test.exe')
    expect(run.code === 0 && /PASS/.test(run.out), run.out.slice(-1500))
  })

  await step('with the forward off, Vulkan apps skip the W-Link GPU and keep the local ones', async () => {
    const state = await client.eval('window.wlink.client.remoteGpu("off")')
    expect(!state.remoteGpu.on, 'still on')
    const run = vulkanApp('wlink-gpu-compute-test.exe', 'W-Link', '--n', '1024', '--iters', '1', '--repeat', '1')
    expect(run.code !== 0 && /no GPU named like "W-Link"/.test(run.out) && /GPU 0: /.test(run.out), run.out.slice(-1500))
  })

  await step('turning "Share this GPU" off stops the GPU server', async () => {
    const s = await node.eval('window.wlink.node.updateSettings({ shareGpu: false })')
    expect(!s.remoteGpu.on && !s.remoteGpu.running, JSON.stringify(s.remoteGpu))
    const left = spawnSync('tasklist', ['/fi', 'imagename eq wlink-gpu-server.exe', '/fo', 'csv', '/nh'], { encoding: 'utf8' }).stdout
    expect(!/wlink-gpu-server/i.test(left), `still running: ${left}`)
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
