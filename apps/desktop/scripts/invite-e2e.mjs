// End-to-end test of a pre-paired node with the real portable exe:
//
// 1. a W-Link Client (dev build, its own data folder) makes a pre-paired copy of dist/W-Link-Node-<version>.exe with
//    the testing setup (the command-line tool, as the Client's button does the same);
// 2. the pre-paired exe starts from a test folder with nothing typed: it waits for that client;
// 3. the client app finds it through discovery and pairs by itself; the node starts with Boost, Desktop access, and
//    No limits on and approvals off; a link check runs a job there;
// 4. a second start of the same exe does not open pairing again (the invite is used).
//
// Run `pnpm -F @wlink/desktop dist` (or electron-builder for the node) first.   node scripts/invite-e2e.mjs [--keep]
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { removeFolder } from './remove-folder.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const electron = createRequire(import.meta.url)('electron')
const keep = process.argv.includes('--keep')
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
const nodeExe = join(root, 'dist', `W-Link-Node-${version}.exe`)
const work = join(process.env.WLINK_E2E_DIR || tmpdir(), 'wlink-invite-e2e')
const paired = join(work, 'install', `W-Link-Node-${version}-paired.exe`)
const debug = { node: 9431, client: 9433 }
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
    await sleep(500)
  }
  throw new Error(`Timed out waiting for ${what}. Last: ${last instanceof Error ? last.message : JSON.stringify(last)?.slice(0, 300)}`)
}

async function connect(port) {
  const page = await waitFor(`the window on DevTools port ${port}`, async () => {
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
  const send = (method, params = {}) => new Promise((resolve) => {
    const n = ++id
    waiting.set(n, resolve)
    ws.send(JSON.stringify({ id: n, method, params }))
  })
  return {
    eval: async (expression) => {
      const reply = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
      if (reply.result?.exceptionDetails)
        throw new Error(reply.result.exceptionDetails.exception?.description ?? 'evaluation failed')
      return reply.result?.result?.value
    },
    close: () => ws.close(),
  }
}

function launch(file, args, dataDir, debugPort, env = {}) {
  mkdirSync(dataDir, { recursive: true })
  const child = spawn(file, [...args, `--remote-debugging-port=${debugPort}`, '--remote-allow-origins=*'], {
    env: { ...process.env, WLINK_DATA_DIR: dataDir, WLINK_NODE_HOST: '127.0.0.1', ...env },
    stdio: 'ignore',
  })
  children.add(child)
  child.on('exit', () => children.delete(child))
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

const cli = (tool, ...args) => spawnSync(process.execPath, [join(root, 'out', tool), ...args], { env: { ...process.env, WLINK_DATA_DIR: join(work, 'client') }, encoding: 'utf8' })

function killTestNodes() {
  const script = `Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like '${join(work, 'install').replace(/'/g, '\'\'')}\\*' } | ForEach-Object { & "$env:SystemRoot\\System32\\taskkill.exe" /PID $_.ProcessId /T /F | Out-Null }`
  spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' })
}

let client
let node
let exitCode = 0
try {
  expect(existsSync(nodeExe), `${nodeExe} is missing: run pnpm -F @wlink/desktop dist first`)
  await removeFolder(work)
  mkdirSync(join(work, 'install'), { recursive: true })

  await step('the client app makes a pre-paired Node exe (testing setup)', async () => {
    // Its own AI bridge port, so it does not meet a W-Link Client already running on this PC.
    mkdirSync(join(work, 'client'), { recursive: true })
    writeFileSync(join(work, 'client', 'client-settings.json'), JSON.stringify({ bridge: { enabled: true, port: 11493, autoRoute: true, fallbackLocal: false, localUrl: 'http://127.0.0.1:11434' } }))
    launch(electron, [join(root, 'out', 'main-client.cjs')], join(work, 'client'), debug.client)
    client = await connect(debug.client)
    await waitFor('client identity', async () => existsSync(join(work, 'client', 'client-identity.json')))
    const made = cli('wlink-invite.cjs', 'make', nodeExe, paired, '--testing')
    expect(made.status === 0, made.stderr || made.stdout)
    expect(existsSync(paired.replace(/\.exe$/, '.wlink-invite')), 'no invite file next to the exe')
    expect(readFileSync(paired).equals(readFileSync(nodeExe)), 'the exe itself was changed')
    const listed = cli('wlink-invite.cjs', 'list')
    expect(/testing setup/.test(listed.stdout), listed.stdout)
    const state = await waitFor('the client sees the invite', async () => {
      const s = await client.eval('window.wlink.client.state()')
      return s.invites.waiting.length === 1 && s
    })
    return `${made.stdout.trim()} The client waits for ${state.invites.waiting.length}.`
  })

  await step('the pre-paired exe starts and waits for its client, with nothing typed', async () => {
    mkdirSync(join(work, 'node'), { recursive: true })
    launch(paired, [], join(work, 'node'), debug.node)
    node = await connect(debug.node)
    const state = await waitFor('the node waits for its client', async () => {
      const s = await node.eval('window.wlink.node.state()')
      return s.listening && s.pairing?.invite && s
    })
    expect(state.pairing.code === '', 'the invite secret is shown')
    return `pre-paired for ${state.pairing.inviteFor}`
  })

  await step('the client pairs by itself; the node starts with the testing setup', async () => {
    const state = await waitFor('the client paired', async () => {
      const s = await client.eval('window.wlink.client.state()')
      return s.nodes.length === 1 && s.selected?.reachable && s
    }, 60_000)
    expect(state.invites.waiting.length === 0, 'the invite is still waiting')
    const n = await node.eval('window.wlink.node.state()')
    expect(!n.pairing, 'pairing still open on the node')
    expect(n.devices.length === 1 && n.devices[0].name === state.name, `node devices: ${JSON.stringify(n.devices)}`)
    for (const [key, value] of Object.entries({ boost: true, claudeAccess: true, askBeforeJobs: false, desktopAccess: true, allowUpdates: true, noLimits: true }))
      expect(n.settings[key] === value, `node setting ${key} is ${n.settings[key]}`)
    expect(!existsSync(paired.replace(/\.exe$/, '.wlink-invite')), 'the used invite is still there')
    const job = cli('wlink-job.cjs', 'selftest', 'echo hello from the pre-paired node')
    expect(job.status === 0 && /hello from the pre-paired node/.test(job.stdout), job.stdout + job.stderr)
    return `${state.invites.note}`
  })

  await step('a second start of the same exe does not open pairing again', async () => {
    node.close()
    node = undefined
    killTestNodes()
    await sleep(2000)
    launch(paired, [], join(work, 'node'), debug.node)
    node = await connect(debug.node)
    const state = await waitFor('the node listens', async () => {
      const s = await node.eval('window.wlink.node.state()')
      return s.listening && s
    })
    expect(!state.pairing, 'pairing opened again')
    const audit = readFileSync(join(work, 'node', 'audit.log'), 'utf8')
    for (const action of ['invite-settings', 'invite-waiting', 'pre-paired'])
      expect(audit.includes(`"${action}"`), `no ${action} in the audit log`)
  })
}
catch {
  exitCode = 1
}
finally {
  node?.close()
  client?.close()
  killTestNodes()
  for (const child of children)
    child.kill()
  await sleep(1000)
  if (!keep && exitCode === 0)
    await removeFolder(work)
  console.info(`\n${results.filter(r => r.ok).length}/${results.length} steps passed${keep || exitCode ? `; files in ${work}` : ''}`)
  process.exit(exitCode)
}
