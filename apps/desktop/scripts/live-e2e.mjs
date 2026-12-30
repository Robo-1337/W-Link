// End-to-end test of the live view through the real apps: two dev W-Link Nodes and a Client, each with its own data
// folder, all on 127.0.0.1. The nodes share this PC's own desktop, and the test only clicks and types in a window it
// opens itself. Then: video, sound, one window, clicks, typing, Shift+arrow, dragging, the node's Disconnect button and
// switch, the pop-out window, port forwards that stay with their node, and a node that comes back at another address.
//
//   node scripts/live-e2e.mjs [--keep] [--admin]
//
// --admin also turns on administrator windows, for real: it installs the input program and its task on this PC, and removes
// them again. Not on a PC whose own W-Link Node uses them.
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { Buffer } from 'node:buffer'
import { createServer } from 'node:http'
import { createConnection } from 'node:net'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { removeFolder } from './remove-folder.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const electron = createRequire(import.meta.url)('electron')
const keep = process.argv.includes('--keep')
const admin = process.argv.includes('--admin')
const work = mkdtempSync(join(tmpdir(), 'wlink-live-'))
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

async function connect(port, pageName = 'index.html') {
  const page = await waitFor(`the window on port ${port}`, async () => {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    return list.find(t => t.type === 'page' && t.url.includes(pageName))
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
  return { eval: evaluate, shot, send, close: () => ws.close() }
}

const notifyLog = join(work, 'notifications.jsonl')
function launch(role, dataDir, port, preset) {
  mkdirSync(dataDir, { recursive: true })
  for (const [file, value] of Object.entries(preset))
    writeFileSync(join(dataDir, file), JSON.stringify(value))
  const child = spawn(electron, [join(root, 'out', `main-${role}.cjs`), `--remote-debugging-port=${port}`, '--remote-allow-origins=*'], { env: { ...process.env, WLINK_DATA_DIR: dataDir, WLINK_NODE_HOST: '127.0.0.1', WLINK_NOTIFY_LOG: notifyLog, WLINK_FIND_AGAIN_MS: '3000', ...(admin ? { WLINK_TEST_ADMIN_INPUT: '1' } : {}) }, stdio: 'ignore' })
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


// ---------------- a window to look at, click, and type in ----------------

const title = `W-Link live test ${process.pid}`
const stateFile = join(work, 'form.txt')
writeFileSync(join(work, 'form.ps1'), `\uFEFF
Add-Type -AssemblyName System.Windows.Forms
Add-Type -Name Dpi -Namespace WLinkTest -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();'
[void][WLinkTest.Dpi]::SetProcessDPIAware()
$f = New-Object Windows.Forms.Form
$f.Text = '${title}'; $f.ClientSize = New-Object Drawing.Size(480, 300); $f.StartPosition = 'Manual'; $f.Left = 60; $f.Top = 60; $f.TopMost = $true
$t = New-Object Windows.Forms.TextBox; $t.Left = 20; $t.Top = 20; $t.Width = 440
$p = New-Object Windows.Forms.Panel; $p.Left = 20; $p.Top = 60; $p.Width = 440; $p.Height = 220; $p.BackColor = 'Black'
$script:drag = ''; $script:n = 0; $script:moves = 0
$p.Add_MouseDown({ $script:drag = "down $($_.X),$($_.Y)"; $script:moves = 0 })
$p.Add_MouseMove({ if ($_.Button -ne 'None') { $script:moves++ } })
$p.Add_MouseUp({ $script:drag += " up $($_.X),$($_.Y) moves $($script:moves)" })
$f.Controls.Add($t); $f.Controls.Add($p)
$timer = New-Object Windows.Forms.Timer; $timer.Interval = 15
$timer.Add_Tick({
  $script:n++
  $f.BackColor = [Drawing.Color]::FromArgb(255, ($script:n * 5) % 256, 90, 160)
  if ($script:n % 6 -eq 0) { $c = $f.PointToScreen([Drawing.Point]::Empty); try { [IO.File]::WriteAllText('${stateFile}', "$($t.Text)|$($script:drag)|$($c.X),$($c.Y)|$($f.Handle)|$($t.SelectionLength)|end") } catch {} }
})
$timer.Start()
[Windows.Forms.Application]::Run($f)
`)
const form = () => {
  try {
    const parts = readFileSync(stateFile, 'utf8').split('|')
    return parts.at(-1) === 'end' ? { text: parts[0], drag: parts[1], origin: parts[2].split(',').map(Number), hwnd: `0x${Number(parts[3]).toString(16)}`, selected: Number(parts[4]) } : undefined
  }
  catch {
    return undefined
  }
}

const live = page => page.eval(`(() => { const s = document.querySelector('.rd-status'); const n = document.querySelector('.rd-notice'); const c = document.querySelector('.rd-screen'); return { ...s.dataset, text: s.textContent, notice: n.hidden ? '' : n.textContent, width: c.width, height: c.height } })()`)
const playing = (page, what = 'live video') => waitFor(what, async () => {
  const v = await live(page)
  return v.phase === 'live' && !v.notice && Number(v.fps) > 0 ? v : undefined
})
/** Where a point of the test window's client area is on the client's page, while the view shows only that window. */
async function spot(page, x, y) {
  const windows = await page.eval(`window.wlink.client.desktop.windows()`)
  const mine = windows.find(w => w.title === title)
  const [cx, cy] = form().origin
  const box = await page.eval(`(() => { const b = document.querySelector('.rd-screen').getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height } })()`)
  return { x: box.x + (cx - mine.x + x) / mine.width * box.w, y: box.y + (cy - mine.y + y) / mine.height * box.h }
}
const mouse = (page, type, at, extra = {}) => page.send('Input.dispatchMouseEvent', { type, ...at, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra })
async function press(page, code, key, keyCode, extra = {}) {
  const text = [...key].length === 1 ? { text: key } : {}
  await page.send('Input.dispatchKeyEvent', { type: text.text ? 'keyDown' : 'rawKeyDown', code, key, windowsVirtualKeyCode: keyCode, ...text, ...extra })
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', code, key, windowsVirtualKeyCode: keyCode, ...extra })
}
const choose = (page, name, value) => page.eval(`(() => { const s = document.querySelector('[data-rd=${name}]'); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change')); return s.value })()`)
const openTab = (page, name) => page.eval(`[...document.querySelectorAll('nav.tabs button')].find(b => b.textContent === '${name}').click()`)
const button = (page, label) => page.eval(`[...document.querySelectorAll('button')].find(b => b.textContent === '${label}' && b.offsetParent).click()`)

function asksNobody() {
  try {
    return /0x0\s*$/.test(execFileSync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System', '/v', 'ConsentPromptBehaviorAdmin'], { encoding: 'utf8' }).trim())
  }
  catch {
    return false
  }
}

let adminOn = false
let nodeA
let nodeB
let client
let popped
let dev
let exitCode = 0
try {
  await step('two nodes and a client, paired', async () => {
    children.add(spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(work, 'form.ps1')], { stdio: 'ignore' }))
    launch('node', join(work, 'nodeA'), 9481, { 'node-settings.json': { port: 47951, boost: true, askBeforeJobs: false } })
    launch('node', join(work, 'nodeB'), 9482, { 'node-settings.json': { port: 47952, boost: false } })
    launch('client', join(work, 'client'), 9483, { 'client-settings.json': { bridge: { enabled: false, port: 11498, autoRoute: true, fallbackLocal: false, localUrl: '' } } })
    ;[nodeA, nodeB, client] = await Promise.all([connect(9481), connect(9482), connect(9483)])
    for (const [node, port] of [[nodeB, 47952], [nodeA, 47951]]) {
      await waitFor('the node listens', async () => (await node.eval('window.wlink.node.state()')).listening)
      const opened = await node.eval('window.wlink.node.openPairing()')
      const state = await client.eval(`window.wlink.client.pair('127.0.0.1:${port}', '${opened.pairing.code}')`)
      expect(!state.error, state.error)
    }
    // The page keeps the focus while the test window comes to the front on the same PC.
    await client.send('Emulation.setFocusEmulationEnabled', { enabled: true })
    await waitFor('the test window', form)
  })
  await step('the page says that the node does not share its desktop', async () => {
    await openTab(client, 'Remote desktop')
    const v = await waitFor('the refusal', async () => {
      const now = await live(client)
      return /Desktop access is off/.test(now.notice) ? now : undefined
    })
    expect(v.notice.includes('Connect'), 'no Connect button')
  })
  await step('live video of the whole desktop', async () => {
    await nodeA.eval(`window.wlink.node.updateSettings({ desktopAccess: true })`)
    await button(client, 'Connect')
    await playing(client)
    await sleep(3000)
    const rates = []
    for (let i = 0; i < 4; i++) {
      rates.push(await live(client))
      await sleep(1000)
    }
    const fps = rates.map(r => Number(r.fps))
    expect(Math.max(...fps) >= 15, `only ${fps.join(', ')} pictures a second`)
    return `${rates[0].text}; pictures a second: ${fps.join(', ')}`
  })
  await step('sound arrives while it is on', async () => {
    await client.eval(`document.querySelector('[data-rd=sound]').click()`)
    const v = await waitFor('sound packets', async () => {
      const now = await live(client)
      return Number(now.sound) > 20 ? now : undefined
    })
    await client.eval(`document.querySelector('[data-rd=sound]').click()`)
    await playing(client)
    return `${v.sound} packets in a second`
  })
  await step('one window, at its own size', async () => {
    await client.eval(`document.querySelector('[data-rd=target]').dispatchEvent(new PointerEvent('pointerenter'))`)
    const value = await waitFor('the window in the list', async () => client.eval(`[...document.querySelector('[data-rd=target]').options].find(o => o.textContent.includes('${title}'))?.value`))
    await choose(client, 'target', value)
    await playing(client, 'the window')
    const v = await waitFor('the window\'s size', async () => {
      const now = await live(client)
      return now.width < 700 ? now : undefined
    })
    return `${v.width}×${v.height}`
  })
  await step('a click and typed keys land in that window', async () => {
    const at = await spot(client, 100, 30)
    await mouse(client, 'mousePressed', at)
    await mouse(client, 'mouseReleased', at)
    await press(client, 'KeyH', 'h', 72)
    await press(client, 'KeyI', 'i', 73)
    await press(client, 'KeyQ', 'é', 81)
    await waitFor('the text', () => form()?.text === 'hié')
  })
  await step('Shift+arrow selects, and Delete removes', async () => {
    await client.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', code: 'ShiftLeft', key: 'Shift', windowsVirtualKeyCode: 16, modifiers: 8 })
    await press(client, 'ArrowLeft', 'ArrowLeft', 37, { modifiers: 8 })
    await press(client, 'ArrowLeft', 'ArrowLeft', 37, { modifiers: 8 })
    await client.send('Input.dispatchKeyEvent', { type: 'keyUp', code: 'ShiftLeft', key: 'Shift', windowsVirtualKeyCode: 16 })
    await waitFor('the selection', () => form()?.selected === 2)
    await press(client, 'Delete', 'Delete', 46)
    await waitFor('the text', () => form()?.text === 'h')
  })
  await step('a drag moves with the button held', async () => {
    const from = await spot(client, 60, 100)
    const to = await spot(client, 360, 240)
    await mouse(client, 'mousePressed', from)
    for (let i = 1; i <= 10; i++) {
      await mouse(client, 'mouseMoved', { x: from.x + (to.x - from.x) * i / 10, y: from.y + (to.y - from.y) * i / 10 })
      await sleep(30)
    }
    await mouse(client, 'mouseReleased', to)
    const { drag } = await waitFor('the drag', () => (/up/.test(form()?.drag ?? '') ? form() : undefined))
    const [, x1, y1, x2, y2, moves] = drag.match(/down (\d+),(\d+) up (\d+),(\d+) moves (\d+)/).map(Number)
    expect(Math.abs(x1 - 40) <= 3 && Math.abs(y1 - 40) <= 3 && Math.abs(x2 - 340) <= 3 && Math.abs(y2 - 180) <= 3, `it went ${drag}`)
    expect(moves >= 4, `only ${moves} moves arrived`)
    return drag
  })
  await step('losing the focus lets go of a held key', async () => {
    const at = await spot(client, 100, 30)
    await mouse(client, 'mousePressed', at)
    await mouse(client, 'mouseReleased', at)
    await client.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', code: 'ShiftLeft', key: 'Shift', windowsVirtualKeyCode: 16, modifiers: 8 })
    await client.eval(`document.querySelector('.rd-screen').blur()`)
    await sleep(300)
    await mouse(client, 'mousePressed', at)
    await mouse(client, 'mouseReleased', at)
    await press(client, 'End', 'End', 35)
    await press(client, 'KeyX', 'x', 88)
    // With Shift still down the node would have typed X.
    await waitFor('a small x', () => form()?.text === 'hx')
  })
  // Only where Windows starts administrator programs without asking: nobody is there to answer.
  if (asksNobody()) {
    let adminTitle
    const adminFile = join(work, 'admin.txt')
    const openAdmin = (name) => {
      adminTitle = `W-Link live test ${name} administrator ${process.pid}`
      const file = join(work, 'admin.ps1')
      writeFileSync(file, `\uFEFF
Add-Type -AssemblyName System.Windows.Forms
$f = New-Object Windows.Forms.Form; $f.Text = '${adminTitle}'; $f.StartPosition = 'Manual'; $f.Left = 700; $f.Top = 60
$timer = New-Object Windows.Forms.Timer; $timer.Interval = 30000; $timer.Add_Tick({ $f.Close() }); $timer.Start()
$f.KeyPreview = $true; $script:did = ''
$f.Add_MouseClick({ $script:did += 'click '; [IO.File]::WriteAllText('${adminFile}', $script:did) })
$f.Add_KeyPress({ $script:did += $_.KeyChar; [IO.File]::WriteAllText('${adminFile}', $script:did) })
$script:shown = $false
$f.Add_Shown({ if (-not $script:shown) { $script:shown = $true; $f.Hide(); $f.Show() }; $f.Activate() })
[Windows.Forms.Application]::Run($f)
`)
      execFileSync('powershell', ['-NoProfile', '-Command', `Start-Process powershell -Verb RunAs -WindowStyle Hidden -ArgumentList '-NoProfile -ExecutionPolicy Bypass -File "${file}"'`], { windowsHide: true })
    }
    await step('an administrator window in front stops the mouse, and "Free the mouse" frees it', async () => {
      openAdmin('first')
      const warning = () => client.eval(`(() => { const w = document.querySelector('.rd-warning'); return w.hidden ? '' : w.textContent })()`)
      await waitFor('the warning', async () => (await warning()).includes(adminTitle))
      await button(client, 'Free the mouse')
      await waitFor('the mouse to be free', async () => /mouse is free/.test(await warning()))
      const at = await spot(client, 100, 30)
      await mouse(client, 'mousePressed', at)
      await mouse(client, 'mouseReleased', at)
      await press(client, 'End', 'End', 35)
      await press(client, 'KeyY', 'y', 89)
      await waitFor('typing to work again', () => form()?.text === 'hxy')
    })
    if (admin) {
      const target = () => client.eval(`document.querySelector('[data-rd=target]').value`)
      const before = await target()
      await step('with administrator windows on, clicks and keys land in one', async () => {
        adminOn = true
        const state = await nodeA.eval(`window.wlink.node.updateSettings({ adminWindows: true })`)
        expect(state.settings.adminWindows && state.desktop.admin.installed, JSON.stringify(state.desktop.admin))
        // The first one is in the taskbar.
        openAdmin('second')
        await button(client, 'Disconnect')
        await button(client, 'Connect')
        await playing(client, 'the view again')
        await client.eval(`document.querySelector('[data-rd=target]').dispatchEvent(new PointerEvent('pointerenter'))`)
        const value = await waitFor('the administrator window in the list', async () => client.eval(`[...document.querySelector('[data-rd=target]').options].find(o => o.textContent.includes('${adminTitle}'))?.value`))
        await choose(client, 'target', value)
        await sleep(1500)
        const box = await client.eval(`(() => { const b = document.querySelector('.rd-screen').getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 } })()`)
        await mouse(client, 'mousePressed', box)
        await mouse(client, 'mouseReleased', box)
        await press(client, 'KeyW', 'w', 87)
        await waitFor('the click and the key', () => readFileSync(adminFile, 'utf8') === 'click w')
        expect(await client.eval(`document.querySelector('.rd-warning').hidden`), 'it still warns about that window')
      })
      await step('turning that off removes the program and its task', async () => {
        const state = await nodeA.eval(`window.wlink.node.updateSettings({ adminWindows: false })`)
        expect(!state.settings.adminWindows && !state.desktop.admin.installed && !state.desktop.admin.error, JSON.stringify(state.desktop.admin))
        adminOn = false
      })
      await choose(client, 'target', before)
      await playing(client, 'the view of the first window')
    }
  }
  await step('the view pops out into its own window, and comes back', async () => {
    await button(client, 'Pop out')
    popped = await connect(9483, 'live.html')
    await playing(popped, 'video in the pop-out')
    const here = await live(client)
    expect(/its own window/.test(here.notice) && here.phase === 'off', JSON.stringify(here))
    await popped.shot(join(work, 'popped.png'))
    const refused = await popped.eval(`window.wlink.client.forget('x').then(() => 'allowed', e => String(e))`)
    expect(/Refused/.test(refused), 'the pop-out may do more than it needs')
    await popped.eval(`[...document.querySelectorAll('button')].find(b => b.textContent === 'Back to W-Link').click()`)
    popped.close()
    popped = undefined
    await playing(client, 'video back on the page')
    await client.shot(join(work, 'page.png'))
  })
  await step('with a second viewer, the first one can still change its picture', async () => {
    launch('client', join(work, 'client2'), 9484, { 'client-settings.json': { bridge: { enabled: false, port: 11499, autoRoute: true, fallbackLocal: false, localUrl: '' } } })
    const second = await connect(9484)
    const opened = await nodeA.eval('window.wlink.node.openPairing()')
    const state = await second.eval(`window.wlink.client.pair('127.0.0.1:47951', '${opened.pairing.code}')`)
    expect(!state.error, state.error)
    await openTab(second, 'Remote desktop')
    await playing(second, 'video for the second viewer')
    await choose(client, 'target', '')
    await choose(client, 'quality', 'fast')
    const v = await waitFor('the smaller picture', async () => {
      const now = await live(client)
      return now.phase === 'live' && now.width > 700 && now.width <= 1280 && !now.notice && Number(now.fps) > 0 ? now : undefined
    }, 12_000)
    await choose(client, 'quality', 'normal')
    await openTab(second, 'Overview')
    await waitFor('the second viewer to leave', async () => (await nodeA.eval('window.wlink.node.state()')).desktop.live.length === 1)
    second.close()
    return `${v.width}×${v.height}`
  })
  await step('the node shows who watches, and its owner can disconnect them', async () => {
    await openTab(nodeA, 'Desktop')
    await waitFor('the watcher', async () => (await nodeA.eval('document.body.innerText')).includes('is watching this screen'))
    await button(nodeA, 'Disconnect')
    await waitFor('the end', async () => /Disconnected on the node/.test((await live(client)).notice))
    await sleep(2500)
    expect((await nodeA.eval('window.wlink.node.state()')).desktop.live.length === 0, 'the client came back by itself')
  })
  await step('turning the switch off ends the view', async () => {
    await button(client, 'Connect')
    await playing(client)
    await nodeA.eval(`window.wlink.node.updateSettings({ desktopAccess: false })`)
    await waitFor('the end', async () => /turned off on the node/.test((await live(client)).notice))
  })
  await step('a port forward stays with its node when another one is selected', async () => {
    dev = createServer((_request, response) => response.end('from the first node'))
    await new Promise(resolve => dev.listen(0, '127.0.0.1', resolve))
    const state = await client.eval(`window.wlink.client.forward(${dev.address().port}, 0)`)
    const local = state.boost.forwards[0].localPort
    expect(await (await fetch(`http://127.0.0.1:${local}/`)).text() === 'from the first node', 'the forward does not work')
    const other = state.nodes.find(n => !n.selected)
    // The second node has Boost off: a forward that followed the selection would be refused there.
    const after = await client.eval(`window.wlink.client.select('${other.fingerprint}')`)
    expect(after.boost.jobs.length === 0 && after.boost.projects.length === 0, 'the first node\'s jobs are still listed')
    expect(await (await fetch(`http://127.0.0.1:${local}/`)).text() === 'from the first node', 'the forward went to the other node')
    expect(after.boost.forwards[0].selected === false, 'it is shown as the selected node\'s')
    await client.eval(`window.wlink.client.select('${state.nodes.find(n => n.selected).fingerprint}')`)
  })
  await step('turning Boost off closes open forwards', async () => {
    const state = await client.eval('window.wlink.client.state()')
    const socket = createConnection({ host: '127.0.0.1', port: state.boost.forwards[0].localPort })
    let closed = false
    socket.on('close', () => (closed = true)).on('error', () => {})
    await sleep(700)
    expect(!closed, 'the connection was not open')
    await nodeA.eval(`window.wlink.node.updateSettings({ boost: false })`)
    await waitFor('the connection to close', () => closed)
  })
  await step('a node that comes back at another address is found again by its key', async () => {
    await nodeA.eval(`window.wlink.node.updateSettings({ port: 47953 })`)
    const state = await waitFor('the new address', async () => {
      const now = await client.eval('window.wlink.client.state()')
      return now.selected.url.endsWith(':47953') && now.selected.reachable ? now : undefined
    }, 40_000)
    return state.selected.url
  })
}
catch (error) {
  exitCode = 1
  await client?.shot(join(work, 'failed-client.png')).catch(() => {})
  if (!results.some(r => !r.ok))
    console.info(error)
}
finally {
  // Whatever failed, the input program does not stay on this PC.
  if (adminOn)
    await nodeA?.eval(`window.wlink.node.updateSettings({ adminWindows: false })`).catch(error => console.info(`The input program could not be removed: ${error.message}`))
  dev?.close()
  for (const page of [nodeA, nodeB, client, popped])
    page?.close()
  for (const child of children)
    child.kill()
  await sleep(1500)
  if (!keep && exitCode === 0)
    await removeFolder(work)
  console.info(`\n${results.filter(r => r.ok).length}/${results.length} steps passed${keep || exitCode ? `; files in ${work}` : ''}`)
  process.exit(exitCode)
}
