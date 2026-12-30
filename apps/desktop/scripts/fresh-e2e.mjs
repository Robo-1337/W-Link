// The packaged apps on a PC that has nothing but Windows: both exes in an otherwise empty folder, with a PATH that holds
// only Windows' own folders (no Node.js, git, or developer tools), and an empty user profile, temporary folder, and
// settings. Then what a new user does first: pair, send files, run a job, get the result, see the screen, watch it live,
// and let an AI app in. Everything stays on 127.0.0.1.
//
//   node scripts/fresh-e2e.mjs [folder with the exes, default dist] [--keep]
import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { removeFolder } from './remove-folder.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const keep = process.argv.includes('--keep')
const from = resolve(process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? join(root, 'dist'))
const work = mkdtempSync(join(tmpdir(), 'wlink-fresh-'))
const profile = join(work, 'New User')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const results = []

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

// What Windows itself sets, and nothing else of this PC.
const windows = process.env.SystemRoot
const env = {
  ...Object.fromEntries(['SystemRoot', 'SystemDrive', 'ComSpec', 'PATHEXT', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'CommonProgramFiles', 'PUBLIC', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS', 'USERNAME', 'USERDOMAIN', 'COMPUTERNAME'].flatMap(name => (process.env[name] ? [[name, process.env[name]]] : []))),
  windir: windows,
  Path: [join(windows, 'System32'), windows, join(windows, 'System32', 'Wbem'), join(windows, 'System32', 'WindowsPowerShell', 'v1.0')].join(';'),
  USERPROFILE: profile,
  APPDATA: join(profile, 'AppData', 'Roaming'),
  LOCALAPPDATA: join(profile, 'AppData', 'Local'),
  TEMP: join(profile, 'AppData', 'Local', 'Temp'),
  TMP: join(profile, 'AppData', 'Local', 'Temp'),
}
for (const dir of [env.APPDATA, env.TEMP, join(profile, '.cursor'), join(profile, 'My project')])
  mkdirSync(dir, { recursive: true })

const ports = { node: 47931, nodeDebug: 9431, clientDebug: 9432 }
function launch(app, data, debugPort) {
  const file = join(work, readdirSync(work).find(name => name.startsWith(`W-Link-${app}-`) && name.endsWith('.exe')))
  spawn(file, [`--remote-debugging-port=${debugPort}`, '--remote-allow-origins=*'], { cwd: work, env: { ...env, WLINK_DATA_DIR: join(work, data), WLINK_NODE_HOST: '127.0.0.1' }, stdio: 'ignore' })
}

let node
let client
let exitCode = 0
try {
  await step('both apps start from their single exe', async () => {
    for (const name of readdirSync(from).filter(name => /^W-Link-(?:Node|Client)-[\d.]+\.exe$/.test(name)))
      copyFileSync(join(from, name), join(work, name))
    mkdirSync(join(work, 'node'))
    writeFileSync(join(work, 'node', 'node-settings.json'), JSON.stringify({ port: ports.node }))
    launch('Node', 'node', ports.nodeDebug)
    launch('Client', 'client', ports.clientDebug)
    node = await connect(ports.nodeDebug)
    client = await connect(ports.clientDebug)
    const state = await waitFor('the node to listen', async () => {
      const now = await node.eval('window.wlink.node.state()')
      return now.listening ? now : undefined
    })
    const { boost, claudeAccess, desktopAccess, askBeforeJobs, allowUpdates } = state.settings
    expect(!boost && !claudeAccess && !desktopAccess && askBeforeJobs && !allowUpdates, 'a new node starts with something open')
    return `build ${state.update.build}`
  })
  await step('pair with the 6-digit code', async () => {
    const opened = await node.eval('window.wlink.node.openPairing()')
    const state = await client.eval(`window.wlink.client.pair('127.0.0.1:${ports.node}', '${opened.pairing.code}')`)
    expect(state.selected, 'not paired')
  })
  await step('the overview names this PC\'s processor and graphics card', async () => {
    const found = await waitFor('telemetry', async () => {
      const { telemetry } = await node.eval('window.wlink.node.state()')
      return telemetry?.cpu ? telemetry : undefined
    })
    return [found.cpu.model, ...(found.gpus ?? (found.gpu ? [found.gpu] : [])).map(gpu => gpu.name)].filter(Boolean).join(', ')
  })
  await step('send a folder, run a job there, and get its result', async () => {
    await node.eval('window.wlink.node.updateSettings({ boost: true, askBeforeJobs: false })')
    writeFileSync(join(profile, 'My project', 'hello.txt'), 'from a new PC\r\n')
    await client.eval(`window.wlink.client.createProject('first')`)
    await client.eval(`window.wlink.client.linkFolder('first', ${JSON.stringify(join(profile, 'My project'))})`)
    await client.eval(`window.wlink.client.send('first')`)
    await waitFor('the file on the node', () => existsSync(join(work, 'node', 'Projects', 'first', 'hello.txt')))
    const before = await client.eval('window.wlink.client.state()')
    expect(!before.error, before.error)
    await client.eval(`window.wlink.client.runJob('first', 'custom', { command: 'type hello.txt > answer.txt & echo done' })`)
    await waitFor('the job\'s file', () => existsSync(join(work, 'node', 'Projects', 'first', 'answer.txt')))
    await sleep(500)
    await client.eval(`window.wlink.client.get('first', 'answer.txt')`)
    await waitFor('the result here', () => readFileSync(join(profile, 'My project', 'answer.txt'), 'utf8') === 'from a new PC\r\n')
  })
  await step('desktop access lists windows and takes a picture', async () => {
    await node.eval('window.wlink.node.updateSettings({ desktopAccess: true })')
    const list = await client.eval('window.wlink.client.desktop.windows()')
    const shot = await client.eval('window.wlink.client.desktop.shot(undefined, 400).then(s => s.width)')
    expect(list.length && shot, 'nothing came')
    return `${list.length} windows`
  })
  await step('the live view plays', async () => {
    await client.eval(`[...document.querySelectorAll('.size-toggle, #size-toggle')].filter(b => b.textContent.includes('Full view')).forEach(b => b.click())`)
    await client.eval(`[...document.querySelectorAll('nav.tabs button')].find(b => b.textContent === 'Remote desktop').click()`)
    return waitFor('video', async () => client.eval(`(() => { const s = document.querySelector('.rd-status'); return s?.dataset.phase === 'live' && Number(s.dataset.fps) > 0 ? s.textContent : '' })()`))
  })
  await step('an AI app gets its tools without Node.js on the PC, and git says that it is missing', async () => {
    await node.eval('window.wlink.node.updateSettings({ claudeAccess: true })')
    await client.eval(`window.wlink.client.setAiApp('cursor', true).then(() => window.wlink.client.setClaude(true))`)
    const { mcpServers } = await waitFor('the app\'s settings', () => {
      const settings = JSON.parse(readFileSync(join(profile, '.cursor', 'mcp.json'), 'utf8'))
      return settings.mcpServers?.wlink ? settings : undefined
    })
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js')
    const mcp = new Client({ name: 'cursor-test', version: '1.0.0' })
    await mcp.connect(new StdioClientTransport({ ...mcpServers.wlink, env: { ...env, ...mcpServers.wlink.env } }))
    try {
      const { tools } = await mcp.listTools()
      const read = await mcp.callTool({ name: 'wlink_read', arguments: { project: 'first', path: 'hello.txt' } })
      expect(!read.isError && /from a new PC/.test(JSON.stringify(read.content)), JSON.stringify(read))
      const search = await mcp.callTool({ name: 'wlink_search', arguments: { project: 'first', pattern: 'new PC' } })
      expect(!search.isError && /hello\.txt/.test(JSON.stringify(search.content)), `search: ${JSON.stringify(search)}`)
      const git = await mcp.callTool({ name: 'wlink_git', arguments: { project: 'first', command: 'status' } })
      expect(git.isError && /git is not installed/.test(JSON.stringify(git.content)), `git: ${JSON.stringify(git)}`)
      return `${tools.length} tools, run by ${mcpServers.wlink.command.split('\\').pop()}`
    }
    finally {
      await mcp.close()
    }
  })
}
catch (error) {
  exitCode = 1
  if (!results.some(r => !r.ok))
    console.info(error)
}
finally {
  node?.close()
  client?.close()
  // Only what runs from this test's own folder.
  const script = `Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like '${work.replace(/'/g, '\'\'')}\\*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`
  spawnSync('powershell', ['-NoProfile', '-Command', script], { windowsHide: true })
  await sleep(1000)
  if (!keep && !exitCode)
    await removeFolder(work)
  console.info(`\n${results.filter(r => r.ok).length}/${results.length} steps passed${keep || exitCode ? `; files in ${work}` : ''}`)
  process.exit(exitCode)
}
