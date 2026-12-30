// End-to-end test of the client's Files page through the real apps: sending picked and dropped files and folders, names that
// are already there, browsing, getting, canceling, new folders, and deleting to the trash. Each app has its own data folder,
// all on 127.0.0.1.
//
//   node scripts/files-e2e.mjs [--keep]
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { Buffer } from 'node:buffer'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { removeFolder } from './remove-folder.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const electron = createRequire(import.meta.url)('electron')
const keep = process.argv.includes('--keep')
const work = mkdtempSync(join(tmpdir(), 'wlink-files-'))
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
    // "Move to the trash?": yes.
    if (message.method === 'Page.javascriptDialogOpening')
      void send('Page.handleJavaScriptDialog', { accept: true })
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
  await send('Page.enable')
  await waitFor('the page API', async () => evaluate('typeof window.wlink === "object"'))
  const shot = async (file) => {
    const reply = await send('Page.captureScreenshot', { format: 'png' })
    writeFileSync(file, Buffer.from(reply.result.data, 'base64'))
  }
  return { eval: evaluate, shot, send, close: () => ws.close() }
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

const read = path => (existsSync(path) ? readFileSync(path, 'utf8') : undefined)
const nodeFiles = join(work, 'node', 'Projects', 'Files')
const mine = join(work, 'my things')
const downloads = join(work, 'downloads')

let node
let client
let at
let exitCode = 0
const state = () => client.eval('window.wlink.client.state()')
const idle = () => waitFor('the page to be ready', async () => !(await state()).files.busy)
const click = label => client.eval(`(() => { const b = [...document.querySelectorAll('button')].filter(b => b.offsetParent && b.textContent.trim() === ${JSON.stringify(label)}).pop(); if (!b) throw new Error('no button ' + ${JSON.stringify(label)}); if (b.disabled) throw new Error('disabled: ' + ${JSON.stringify(label)}); setTimeout(() => b.click()) })()`)
const rows = () => client.eval(`[...document.querySelectorAll('.file-row:not(.head) .crumb')].map(b => b.textContent)`)
const page = () => client.eval('document.getElementById("view")?.innerText ?? document.body.innerText')
const shown = what => waitFor(`"${what}" on the page`, async () => (await page()).includes(what))
const tick = name => client.eval(`document.querySelector('.file-row input[data-name=${JSON.stringify(name)}]').click()`)
const send = (paths, folder = '') => client.eval(`window.wlink.client.files.send('${at}', 'Files', ${JSON.stringify(folder)}, ${JSON.stringify(paths)})`)
try {
  mkdirSync(join(mine, 'Trip', 'day 1'), { recursive: true })
  mkdirSync(downloads)
  writeFileSync(join(mine, 'Trip', '.gitignore'), '*')
  writeFileSync(join(mine, 'Trip', 'day 1', 'photo é.jpg'), 'picture')
  writeFileSync(join(mine, 'letter.txt'), 'first')
  // Electron's own file functions take an .asar file for a folder: small and large ones must go like any other file.
  writeFileSync(join(mine, 'app.asar'), 'not a folder')
  writeFileSync(join(mine, 'large.asar'), Buffer.alloc(3 * 2 ** 20, 5))

  await step('a node and a client, paired', async () => {
    launch('node', join(work, 'node'), 9475, { 'node-settings.json': { port: 47945, boost: true, askBeforeJobs: false, maxFileMB: 0 } })
    launch('client', join(work, 'client'), 9477, { 'client-settings.json': { maxFileMB: 0, bridge: { enabled: false, port: 11493, autoRoute: true, fallbackLocal: false, localUrl: '' } } })
    node = await connect(9475)
    client = await connect(9477)
    await waitFor('the node listens', async () => (await node.eval('window.wlink.node.state()')).listening)
    const opened = await node.eval('window.wlink.node.openPairing()')
    await client.eval(`window.wlink.client.pair('127.0.0.1:47945', '${opened.pairing.code}')`)
    await waitFor('the link is up', async () => (await state()).selected?.telemetry?.node?.boost)
    at = (await state()).nodes[0].fingerprint
    await client.eval(`[...document.querySelectorAll('nav.tabs button')].find(b => b.textContent === 'Files').click()`)
    await shown('Nothing here yet.')
  })
  await step('files and a folder, dropped on the page, arrive whole', async () => {
    const files = ['Trip', 'letter.txt', 'app.asar', 'large.asar'].map(name => join(mine, name))
    const { x, y } = await client.eval(`(() => { const b = document.querySelector('.drop').getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + 12 } })()`)
    for (const type of ['dragEnter', 'dragOver', 'drop'])
      await client.send('Input.dispatchDragEvent', { type, x, y, data: { items: [], files, dragOperationsMask: 1 } })
    await shown('Sent 5 files')
    expect(read(join(nodeFiles, 'Trip', 'day 1', 'photo é.jpg')) === 'picture' && read(join(nodeFiles, 'letter.txt')) === 'first' && read(join(nodeFiles, 'app.asar')) === 'not a folder', 'something is missing')
    expect(readFileSync(join(nodeFiles, 'large.asar')).length === 3 * 2 ** 20, 'the large one is not whole')
    await waitFor('the list', async () => (await rows()).length === 4)
    return (await rows()).join(', ')
  })
  await step('a name that is there already: keep both, cancel, or replace', async () => {
    writeFileSync(join(mine, 'letter.txt'), 'second')
    await idle()
    await send([join(mine, 'letter.txt')])
    await shown('letter.txt is already in this folder')
    await click('Keep both')
    await waitFor('the second letter', () => read(join(nodeFiles, 'letter (2).txt')) === 'second')
    expect(read(join(nodeFiles, 'letter.txt')) === 'first', 'the first letter was replaced')
    await idle()
    await send([join(mine, 'letter.txt')])
    await shown('letter.txt is already in this folder')
    await click('Cancel')
    await waitFor('no question', async () => !(await state()).files.ask)
    expect(read(join(nodeFiles, 'letter.txt')) === 'first', 'Cancel sent it')
    await send([join(mine, 'letter.txt')])
    await shown('letter.txt is already in this folder')
    await click('Replace')
    await waitFor('the new letter', () => read(join(nodeFiles, 'letter.txt')) === 'second')
  })
  await step('a new folder opens, and what is sent there shows', async () => {
    await idle()
    await client.eval(`document.querySelector('[data-field=files-folder]').value = 'For work'`)
    await click('New folder')
    await shown('They go to the project Files > For work')
    expect(existsSync(join(nodeFiles, 'For work')), 'no folder on the node')
    await send([join(mine, 'letter.txt')], 'For work')
    await waitFor('the letter in the list', async () => (await rows()).join() === 'letter.txt')
    // The path above the list leads back.
    await client.eval(`document.querySelector('.crumbs .crumb').click()`)
    await waitFor('the first folder', async () => (await rows()).includes('Trip/'))
  })
  await step('ticked files and folders are saved here, never over what is here', async () => {
    writeFileSync(join(downloads, 'letter.txt'), 'my own')
    await tick('Trip')
    await tick('letter.txt')
    await shown('Get 2 selected…')
    await client.shot(join(work, 'files.png'))
    await client.eval(`window.wlink.client.files.get('${at}', 'Files', '', ['Trip', 'letter.txt', 'large.asar'], ${JSON.stringify(downloads)})`)
    await shown('Show in folder')
    expect(read(join(downloads, 'letter.txt')) === 'my own' && read(join(downloads, 'letter (2).txt')) === 'second' && read(join(downloads, 'Trip', 'day 1', 'photo é.jpg')) === 'picture' && readFileSync(join(downloads, 'large.asar')).length === 3 * 2 ** 20, 'not what was asked for')
    expect(readdirSync(downloads).length === 4, `left behind: ${readdirSync(downloads)}`)
  })
  await step('Cancel stops a large file, and nothing of it stays', async () => {
    writeFileSync(join(mine, 'huge.bin'), Buffer.alloc(1500 * 2 ** 20, 3))
    const sending = send([join(mine, 'huge.bin')]).catch(() => {})
    await waitFor('the Cancel button', async () => client.eval(`!![...document.querySelectorAll('button')].find(b => b.offsetParent && b.textContent === 'Cancel')`))
    await click('Cancel')
    await sending
    await shown('Canceled.')
    expect(!existsSync(join(nodeFiles, 'huge.bin')), 'it arrived')
  })
  await step('Delete asks, and moves to the trash there', async () => {
    await waitFor('the list', async () => (await rows()).includes('Trip/'))
    await client.eval(`(() => { for (const name of ['large.asar', 'letter.txt', 'app.asar', 'For work', 'Trip', 'letter (2).txt']) { const t = document.querySelector('.file-row input[data-name="' + name + '"]'); if (t && t.checked !== ['Trip', 'letter (2).txt'].includes(name)) t.click() } })()`)
    await shown('Get 2 selected…')
    await click('Delete…')
    await shown('Moved 2 items to the trash')
    expect(!existsSync(join(nodeFiles, 'Trip')) && existsSync(join(nodeFiles, 'letter.txt')), 'the wrong things went')
    const trash = join(nodeFiles, '.wlink', 'trash')
    expect(readdirSync(trash).flatMap(stamp => readdirSync(join(trash, stamp))).sort().join() === 'Trip,letter (2).txt', 'not in the trash')
    await waitFor('the list without them', async () => (await rows()).join() === 'For work/,app.asar,large.asar,letter.txt')
  })
  await step('with Boost off, the page says what to turn on', async () => {
    await node.eval('window.wlink.node.updateSettings({ boost: false })')
    await shown('CPU/GPU Boost is off on that PC')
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
