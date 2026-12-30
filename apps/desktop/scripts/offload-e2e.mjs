// End-to-end test of offloaded tools (no DLLs: stand-in exes): a dev W-Link Node and Client, each with its own data
// folder (so the stand-ins stay in the test folder and the user's PATH is never touched), paired; then the stand-ins
// run real commands on the node, pass output and exit codes through, and fall back to this PC when they should.
//
//   node scripts/offload-e2e.mjs [--keep]
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { removeFolder } from './remove-folder.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const electron = createRequire(import.meta.url)('electron')
const keep = process.argv.includes('--keep')
const work = mkdtempSync(join(tmpdir(), 'wlink-offload-'))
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
const folder = join(work, 'project')
/** Runs a stand-in as a terminal would: in the project folder, finding the client through its data folder. */
function standIn(tool, ...args) {
  const result = spawnSync(join(clientDir, 'offload', `${tool}.exe`), args, { cwd: folder, env: { ...process.env, WLINK_DATA_DIR: clientDir, WLINK_VERBOSE: '1' }, encoding: 'utf8', timeout: 120_000 })
  return { code: result.status, out: result.stdout, err: result.stderr }
}

let node
let client
let exitCode = 0
const userPathBefore = spawnSync('powershell.exe', ['-NoProfile', '-Command', '[Environment]::GetEnvironmentVariable("Path","User")'], { encoding: 'utf8' }).stdout
try {
  mkdirSync(folder)
  writeFileSync(join(folder, 'input.txt'), 'alpha\nbeta\n')

  await step('a node and a client, paired', async () => {
    launch('node', join(work, 'node'), 9451, { 'node-settings.json': { port: 47941, boost: true, askBeforeJobs: false } })
    launch('client', clientDir, 9453, { 'client-settings.json': { bridge: { enabled: false, port: 11495, autoRoute: true, fallbackLocal: false, localUrl: '' } } })
    node = await connect(9451)
    client = await connect(9453)
    await waitFor('the node listens', async () => (await node.eval('window.wlink.node.state()')).listening)
    const opened = await node.eval('window.wlink.node.openPairing()')
    const state = await client.eval(`window.wlink.client.pair('127.0.0.1:47941', '${opened.pairing.code}')`)
    expect(!state.error, state.error)
    await waitFor('the link is up', async () => (await client.eval('window.wlink.client.state()')).selected?.reachable)
  })

  await step('turning offload on puts stand-ins in place (in the test folder; the user PATH is untouched)', async () => {
    const state = await client.eval(`window.wlink.client.setOffload({ on: true, tools: 'whoami, findstr, nosuchtool' })`)
    expect(!state.offload.error, state.offload.error)
    expect(state.offload.installed, `not installed: ${JSON.stringify(state.offload)}`)
    for (const tool of ['whoami', 'findstr', 'nosuchtool'])
      expect(existsSync(join(clientDir, 'offload', `${tool}.exe`)), `${tool}.exe missing`)
    expect(existsSync(join(clientDir, 'offload-endpoint.json')), 'no endpoint file')
    return state.offload.folder
  })

  await step('a tool started on this PC runs on the node, with its output and exit code', async () => {
    const found = standIn('findstr', 'beta', 'input.txt')
    expect(found.code === 0 && /beta/.test(found.out) && !/alpha/.test(found.out), `findstr: ${JSON.stringify(found)}`)
    const missing = standIn('findstr', 'gamma', 'input.txt')
    expect(missing.code === 1, `findstr with no match should exit 1: ${JSON.stringify(missing)}`)
    const s = await client.eval('window.wlink.client.state()')
    expect(s.offload.lastRun && !s.offload.lastRun.fallback && s.offload.lastRun.exitCode === 1, `last run: ${JSON.stringify(s.offload.lastRun)}`)
    const audit = readFileSync(join(work, 'node', 'audit.log'), 'utf8')
    expect(/findstr beta input\.txt/.test(audit), 'the node did not run findstr')
    return `exit ${found.code} then ${missing.code}, on ${s.offload.lastRun.node}`
  })

  await step('a tool the node lacks, or an interactive start, runs on this PC instead', async () => {
    const absent = standIn('nosuchtool', 'x')
    expect(absent.code === 9009 && /not installed on this PC/.test(absent.err), `nosuchtool: ${JSON.stringify(absent)}`)
    const interactive = standIn('whoami')
    expect(interactive.code === 0 && interactive.out.trim().length > 0 && /running here/.test(interactive.err), `whoami: ${JSON.stringify(interactive)}`)
  })

  await step('turning offload off removes the stand-ins', async () => {
    const state = await client.eval('window.wlink.client.setOffload({ on: false })')
    expect(!existsSync(join(clientDir, 'offload')), 'stand-ins still there')
    expect(!state.offload.on, 'still on')
    const userPathAfter = spawnSync('powershell.exe', ['-NoProfile', '-Command', '[Environment]::GetEnvironmentVariable("Path","User")'], { encoding: 'utf8' }).stdout
    expect(userPathAfter === userPathBefore, 'the user PATH changed')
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
