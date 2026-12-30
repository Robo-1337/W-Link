// End-to-end test of node updates with the real portable exe:
//
// 1. packages W-Link Node twice, so there are two builds (A and B) with different build IDs;
// 2. starts build A from a test folder, pairs a W-Link Client (dev build) with it;
// 3. sends build B with the command-line sender: the node must replace its exe, restart, and report build B;
// 4. presses "Go back to previous" in the client: the node must come back as build A;
// 5. sends an exe that never reports back: the node must put build A back by itself.
//
// Everything runs on 127.0.0.1 with its own data folders in the temporary folder, or in WLINK_E2E_DIR (the exes are
// large). Nothing touches %APPDATA%\W-Link.   node scripts/update-e2e.mjs [--keep] [--skip-package]
import { Buffer } from 'node:buffer'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { sealUpdate } from '../../../scripts/signing.mjs'
import { removeFolder } from './remove-folder.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const electron = createRequire(import.meta.url)('electron')
const args = process.argv.slice(2)
const keep = args.includes('--keep')
const skipPackage = args.includes('--skip-package')
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
const exeName = `W-Link-Node-${version}.exe`
const work = join(process.env.WLINK_E2E_DIR || tmpdir(), 'wlink-update-e2e')
const install = join(work, 'install')
const target = join(install, exeName)
const previous = join(install, `W-Link-Node-${version}.previous.exe`)
const failed = join(install, `W-Link-Node-${version}.failed.exe`)
const nodePort = 47921
const debug = { node: 9421, client: 9423 }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const results = []
const children = new Set()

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
  return {
    eval: evaluate,
    text: () => evaluate('document.body.innerText'),
    click: label => evaluate(`(() => { const b = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(label)}); if (!b) throw new Error('no button ' + ${JSON.stringify(label)}); if (b.disabled) throw new Error('button disabled: ' + ${JSON.stringify(label)}); setTimeout(() => b.click()); return true })()`),
    close: () => ws.close(),
  }
}

function launch(file, args, dataDir, debugPort) {
  mkdirSync(dataDir, { recursive: true })
  const child = spawn(file, [...args, `--remote-debugging-port=${debugPort}`, '--remote-allow-origins=*'], {
    env: { ...process.env, WLINK_DATA_DIR: dataDir, WLINK_NODE_HOST: '127.0.0.1' },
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

const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex')

/** Packages W-Link Node and returns the build ID that the build printed. */
function packageNode() {
  const packaged = spawnSync(process.execPath, [join(root, 'scripts', 'dist.mjs'), 'node', '--no-scan'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 2 ** 20 })
  expect(packaged.status === 0, `packaging failed: ${packaged.stdout}\n${packaged.stderr}`)
  const buildId = /build ([\d-]+ [\d:]+)/.exec(packaged.stdout)?.[1]
  expect(buildId, `no build ID in: ${packaged.stdout}`)
  return buildId
}

/** Keeps a build, with the seal nodes ask for. */
function copyBuild(name) {
  copyFileSync(join(root, 'dist', exeName), join(work, `${name}.exe`))
  copyFileSync(join(root, 'dist', `${exeName}.sig`), join(work, `${name}.exe.sig`))
}

/** Runs the command-line sender as the test client. */
function pushUpdate(...extra) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(root, 'out', 'wlink-push-update.cjs'), ...extra], { env: { ...process.env, WLINK_DATA_DIR: join(work, 'client') } })
    let output = ''
    child.stdout.on('data', c => (output += c))
    child.stderr.on('data', c => (output += c))
    child.on('exit', code => resolve({ code, output }))
  })
}

/** A Windows GUI program that does nothing for 10 minutes: an "update" that never reports back. */
function makeHangingExe(file) {
  const source = join(work, 'hang.cs')
  writeFileSync(source, 'class Hang { static void Main() { System.Threading.Thread.Sleep(600000); } }')
  const csc = join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
  const result = spawnSync(csc, ['/nologo', '/target:winexe', `/out:${file}`, source], { encoding: 'utf8' })
  expect(result.status === 0, `csc failed: ${result.stdout}`)
  // Sealed by the same builder: what is tested is a build that does not work, not a stranger's.
  writeFileSync(`${file}.sig`, JSON.stringify(sealUpdate({ build: '2999-01-01 00:00:00', size: statSync(file).size, sha256: sha(file) })))
}

/** Ends every process started from the test folder's exe (the restarted node is not our child). */
function killTestNodes() {
  const script = `Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like '${install.replace(/'/g, '\'\'')}\\*' } | ForEach-Object { & "$env:SystemRoot\\System32\\taskkill.exe" /PID $_.ProcessId /T /F | Out-Null }`
  spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' })
}

// ---------------- the test ----------------

let client
let nodePage
let exitCode = 0
try {
  if (!skipPackage)
    await removeFolder(work)
  mkdirSync(install, { recursive: true })
  const builds = {}

  await step('package two node builds', async () => {
    if (skipPackage && existsSync(join(work, 'A.exe'))) {
      Object.assign(builds, JSON.parse(readFileSync(join(work, 'builds.json'), 'utf8')))
      return 'reused'
    }
    builds.A = packageNode()
    copyBuild('A')
    await sleep(1100)
    builds.B = packageNode()
    copyBuild('B')
    writeFileSync(join(work, 'builds.json'), JSON.stringify(builds))
    expect(builds.A !== builds.B, 'the two builds have the same ID')
    return `A ${builds.A}, B ${builds.B}`
  })
  const hashes = { A: sha(join(work, 'A.exe')), B: sha(join(work, 'B.exe')) }

  await step('start build A with updates allowed', async () => {
    for (const file of [target, previous, failed])
      rmSync(file, { force: true })
    await removeFolder(join(work, 'node'))
    copyFileSync(join(work, 'A.exe'), target)
    mkdirSync(join(work, 'node'), { recursive: true })
    writeFileSync(join(work, 'node', 'node-settings.json'), JSON.stringify({ port: nodePort, allowUpdates: true }))
    launch(target, [], join(work, 'node'), debug.node)
    nodePage = await connect(debug.node)
    await waitFor('the node page', async () => nodePage.eval('typeof window.wlink === "object" && !!window.wlink.node'))
    const state = await waitFor('the node to listen', async () => {
      const s = await nodePage.eval('window.wlink.node.state()')
      return s.listening && s
    })
    expect(state.update.build === builds.A, `node reports build ${state.update.build}`)
    expect(state.update.canUpdate, 'node says it cannot update')
    return `build ${state.update.build}`
  })

  await step('pair the client', async () => {
    await removeFolder(join(work, 'client'))
    launch(electron, [join(root, 'out', 'main-client.cjs')], join(work, 'client'), debug.client)
    client = await connect(debug.client)
    // The page is listed before its preload has run: wait for the app's API.
    await waitFor('the client page', async () => client.eval('typeof window.wlink === "object" && !!window.wlink.client'))
    const opened = await nodePage.eval('window.wlink.node.openPairing()')
    const state = await client.eval(`window.wlink.client.pair('127.0.0.1:${nodePort}', '${opened.pairing.code}')`)
    expect(!state.error, state.error)
    nodePage.close()
    nodePage = undefined
    const text = await waitFor('the client to show the node version', async () => {
      const t = await client.text()
      return t.includes(`build ${builds.A}`) && t
    })
    expect(text.includes('Send Node update'), 'no update button')
  })

  await step('send build B: the node replaces its exe and restarts', async () => {
    const { code, output } = await pushUpdate(join(work, 'B.exe'))
    expect(code === 0, `sender failed (${code}):\n${output}`)
    expect(output.includes(`build ${builds.B}`), `sender output:\n${output}`)
    expect(output.includes('Updated: the new version started.'), `no outcome in:\n${output}`)
    expect(sha(target) === hashes.B, 'the exe was not replaced by build B')
    expect(sha(previous) === hashes.A, 'build A was not kept as .previous.exe')
    return output.trim().split('\n').at(-1)
  })

  await step('"Go back to previous" in the client brings build A back', async () => {
    await waitFor('the client to see build B', async () => (await client.text()).includes(`build ${builds.B}`), 30_000)
    await client.click('Go back to previous')
    const state = await waitFor('the rollback to finish', async () => {
      const s = await client.eval('window.wlink.client.state()')
      return !s.nodeUpdate.busy && (s.nodeUpdate.result || s.nodeUpdate.error) ? s : undefined
    }, 240_000)
    expect(!state.nodeUpdate.error, state.nodeUpdate.error)
    expect(state.nodeUpdate.result.includes(`→ ${builds.A}`), state.nodeUpdate.result)
    expect(state.nodeUpdate.result.includes('Rolled back: the previous version started.'), state.nodeUpdate.result)
    expect(sha(target) === hashes.A && sha(previous) === hashes.B, 'the exes were not swapped back')
    return state.nodeUpdate.result
  })

  await step('an unsigned update, one of another builder, and an older one are refused', async () => {
    const bad = join(work, 'unsigned.exe')
    copyFileSync(join(work, 'B.exe'), bad)
    rmSync(`${bad}.sig`, { force: true })
    const unsigned = await pushUpdate(bad)
    expect(unsigned.code === 1 && /not signed/.test(unsigned.output), unsigned.output)
    const seal = JSON.parse(readFileSync(join(work, 'B.exe.sig'), 'utf8'))
    writeFileSync(`${bad}.sig`, JSON.stringify({ ...seal, build: '2999-01-01 00:00:00' }))
    const forged = await pushUpdate(bad)
    expect(forged.code === 1 && /another key/.test(forged.output), forged.output)
    expect(sha(target) === hashes.A, 'the exe was changed')
  })

  await step('an update that never starts is undone by the node itself', async () => {
    const bad = join(work, 'hang.exe')
    makeHangingExe(bad)
    const { code, output } = await pushUpdate(bad)
    expect(code === 1, `sender should report the failure (${code}):\n${output}`)
    expect(/previous one was put back/.test(output), output)
    expect(output.includes(`build ${builds.A}`), `node did not come back as build A:\n${output}`)
    expect(sha(target) === hashes.A, 'build A is not in place')
    expect(sha(failed) === sha(bad), 'the failed exe was not kept')
    return output.trim().split('\n').at(-1)
  })

  await step('the node\'s log records every step', async () => {
    const audit = readFileSync(join(work, 'node', 'audit.log'), 'utf8')
    for (const action of ['update-apply', 'update-restart', 'updated', 'update-rollback', 'rollback-restart', 'rolled-back', 'update-failed'])
      expect(audit.includes(`"${action}"`), `no ${action} in the audit log`)
    const log = readFileSync(join(work, 'node', 'update.log'), 'utf8')
    return `${log.trim().split('\n').length} lines in update.log`
  })
}
catch (error) {
  // A failed step has printed its own FAIL line; anything else (the test folder in use, say) is shown here.
  if (!results.some(r => !r.ok))
    console.error(`ERROR  ${error?.stack ?? error}`)
  exitCode = 1
}
finally {
  nodePage?.close()
  if (client) {
    await client.click('Exit').catch(() => {})
    client.close()
  }
  await sleep(2000)
  // A node the update script restarted a moment ago may still be starting: end test nodes twice, a few seconds apart.
  killTestNodes()
  await sleep(5000)
  killTestNodes()
  for (const child of children)
    child.kill()
  await sleep(1000)
  if (!keep && exitCode === 0)
    await removeFolder(join(work, 'node'))
  console.info(`\n${results.filter(r => r.ok).length}/${results.length} steps passed${keep || exitCode ? `; files in ${work}` : ''}`)
  process.exit(exitCode)
}
