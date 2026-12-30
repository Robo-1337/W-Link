import type { ChildProcess } from 'node:child_process'

import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { DesktopHost } from '../src/desktop'
import { createIdentity } from '../src/identity'
import { InputHelper, keepOnTop, listWindows, readPixels, sendInput, setTopmost, takeScreenshot, waitScreen } from '../src/kvm'
import { NodeLink, pairWithNode } from '../src/node-link'
import { helpersDir } from '../src/helper-programs'
import { cleanup, removeTemp, startNode } from './helpers'

/**
 * A throwaway WinForms window (PowerShell) with a text box and a button. It writes the text box and a click count to a
 * file, so the test can see what input arrived. Only this window gets input in these tests.
 */
const dir = mkdtempSync(join(tmpdir(), 'wlink-kvm-'))
const bin = helpersDir()
const title = `W-Link KVM test ${process.pid}-${Date.now()}`
const stateFile = join(dir, 'state.txt')
let form: ChildProcess

beforeAll(async () => {
  const script = join(dir, 'form.ps1')
  writeFileSync(script, `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -Name Dpi -Namespace WLinkTest -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();'
[void][WLinkTest.Dpi]::SetProcessDPIAware()
$f = New-Object Windows.Forms.Form
$f.Text = '${title}'
$f.Width = 420; $f.Height = 240
$f.StartPosition = 'Manual'; $f.Left = 40; $f.Top = 40
$f.ShowInTaskbar = $false
$t = New-Object Windows.Forms.TextBox
$t.Left = 20; $t.Top = 20; $t.Width = 360; $t.Name = 'box'
$b = New-Object Windows.Forms.Button
$b.Left = 20; $b.Top = 70; $b.Width = 160; $b.Height = 40; $b.Text = 'Press me'
$script:clicks = 0
# A swatch that turns red on each click of the button (for pixel reads and waits), and a pad that records drags.
$s = New-Object Windows.Forms.Panel
$s.Left = 200; $s.Top = 70; $s.Width = 40; $s.Height = 40; $s.BackColor = [Drawing.Color]::FromArgb(0, 0, 255)
$b.Add_Click({ $script:clicks++; $s.BackColor = [Drawing.Color]::FromArgb(255, 0, 0) })
$p = New-Object Windows.Forms.Panel
$p.Left = 20; $p.Top = 120; $p.Width = 360; $p.Height = 50; $p.BackColor = [Drawing.Color]::FromArgb(0, 128, 0)
$script:down = '-'; $script:up = '-'; $script:moves = 0; $script:held = $false
# Moves while the button is down (WinForms reports the real mouse's buttons on a move, not the posted ones).
$p.Add_MouseDown({ $script:down = "$($_.X),$($_.Y)"; $script:moves = 0; $script:held = $true })
$p.Add_MouseMove({ if ($script:held) { $script:moves++ } })
$p.Add_MouseUp({ $script:up = "$($_.X),$($_.Y)"; $script:held = $false })
$f.Controls.Add($t); $f.Controls.Add($b); $f.Controls.Add($s); $f.Controls.Add($p)
$timer = New-Object Windows.Forms.Timer
$timer.Interval = 100
$timer.Add_Tick({ $p = $f.PointToScreen([Drawing.Point]::Empty); $o = $f.PointToScreen([Drawing.Point]::Empty); [IO.File]::WriteAllText('${stateFile}', "$($t.Text)|$($script:clicks)|$($o.X),$($o.Y)|$($t.Handle)|$($f.Handle)|$($script:down)|$($script:up)|$($script:moves)") })
$timer.Start()
[Windows.Forms.Application]::Run($f)
`)
  form = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], { stdio: 'ignore' })
  for (let i = 0; i < 100 && !existsSync(stateFile); i++)
    await new Promise(resolve => setTimeout(resolve, 200))
}, 60_000)

afterAll(async () => {
  form?.kill()
  await cleanup()
  removeTemp(dir)
})

/** The form's last state line. The form rewrites the file 10 times a second, so a read can catch it half-written. */
function state(): string {
  for (let i = 0; i < 50; i++) {
    try {
      const text = readFileSync(stateFile, 'utf8')
      if (text.split('|').length >= 5)
        return text
    }
    catch {}
  }
  return readFileSync(stateFile, 'utf8')
}
async function until(check: () => boolean) {
  for (let i = 0; i < 50 && !check(); i++)
    await new Promise(resolve => setTimeout(resolve, 100))
  return check()
}

describe('desktop access (KVM helper)', () => {
  it('lists windows with title, process, and bounds', async () => {
    const windows = await listWindows(bin)
    const mine = windows.find(w => w.title === title)
    expect(mine).toBeTruthy()
    expect(mine!.process.toLowerCase()).toBe('powershell')
    expect(mine!.width).toBeGreaterThan(300)
    expect(mine!.hwnd).toMatch(/^0x[0-9A-F]+$/)
  }, 60_000)

  it('captures one window as a PNG, downscaled with its scale reported', async () => {
    const mine = (await listWindows(bin)).find(w => w.title === title)!
    const shot = await takeScreenshot(bin, { hwnd: mine.hwnd })
    const png = Buffer.from(shot.png, 'base64')
    expect(png.subarray(1, 4).toString()).toBe('PNG')
    expect(shot.width).toBe(shot.originalWidth)
    expect(Math.abs(shot.width - mine.width)).toBeLessThanOrEqual(2)
    const small = await takeScreenshot(bin, { hwnd: mine.hwnd, maxWidth: 200 })
    expect(small.width).toBe(200)
    expect(small.scale).toBeCloseTo(200 / shot.originalWidth, 3)
  }, 60_000)

  it('posts a click and text to the window without touching the real mouse or keyboard', async () => {
    const mine = (await listWindows(bin)).find(w => w.title === title)!
    const shot = await takeScreenshot(bin, { hwnd: mine.hwnd, maxWidth: 200 })
    // Where the form's client area starts, in screen pixels, relative to the window's visible top-left: what a model
    // reads off the screenshot. The text box is at (20, 20) in the client area, the button at (20, 70), 160x40.
    const [cx, cy] = state().split('|')[2]!.split(',').map(Number) as [number, number]
    const ox = cx - mine.x
    const oy = cy - mine.y
    const at = (x: number, y: number) => ({ x: (ox + x) * shot.scale, y: (oy + y) * shot.scale, scale: shot.scale })
    const result = await sendInput(bin, { hwnd: mine.hwnd, action: 'type', ...at(40, 28), text: 'héllo W-Link ✓' })
    expect(result.mode).toBe('post')
    await until(() => state().startsWith('héllo W-Link ✓|'))
    expect(state().split('|')[0]).toBe('héllo W-Link ✓')
    await sendInput(bin, { hwnd: mine.hwnd, action: 'click', ...at(60, 90) })
    expect(await until(() => state().split('|')[1] === '1')).toBe(true)
  }, 60_000)

  it('send mode brings the window to the front first, or refuses and sends nothing', async () => {
    const before = state().split('|')[0]!
    // Name the text box: the helper brings its form to the front and focuses it (an earlier click focused the button).
    const box = `0x${Number(state().split('|')[3]).toString(16)}`
    try {
      const result = await sendInput(bin, { hwnd: box, mode: 'send', action: 'type', text: 'SENT' })
      expect(result.mode).toBe('send')
      expect(await until(() => state().split('|')[0]!.endsWith('SENT'))).toBe(true)
    }
    catch (error) {
      // Windows may keep another window in front; then nothing at all may have been typed.
      expect(String(error)).toMatch(/could not be brought to the front/)
      expect(state().split('|')[0]).toBe(before)
    }
  }, 60_000)

  it('the long-running helper clicks, types whatever the layout, and selects with Shift+arrow', async () => {
    const mine = (await listWindows(bin)).find(w => w.title === title)!
    const errors: string[] = []
    const states: unknown[] = []
    const input = await InputHelper.start(bin, s => (s.error ? errors.push(s.error) : states.push(s)), () => {})
    try {
      input.area({ hwnd: mine.hwnd })
      const [cx, cy] = state().split('|')[2]!.split(',').map(Number) as [number, number]
      const at = (x: number, y: number) => ({ x: (cx - mine.x + x) / mine.width, y: (cy - mine.y + y) / mine.height })
      const key = (code: string, text?: string) => {
        input.send({ t: 'input', k: 'key', code, key: text ?? code, down: true, text: text !== undefined })
        input.send({ t: 'input', k: 'key', code, key: text ?? code, down: false, text: text !== undefined })
      }
      input.send({ t: 'input', k: 'button', button: 'left', down: true, ...at(100, 28) })
      input.send({ t: 'input', k: 'button', button: 'left', down: false, ...at(100, 28) })
      // Everything that is there now: Home, Shift+End, Delete.
      key('Home')
      input.send({ t: 'input', k: 'press', key: 'shift+end' })
      key('Delete')
      key('KeyA', 'a')
      key('KeyB', 'b')
      // The same physical key types something else on the other PC: the character counts.
      key('KeyC', 'ж')
      key('KeyD', 'd')
      input.send({ t: 'input', k: 'text', text: 'ef' })
      const typed = await until(() => state().split('|')[0] === 'abжdef')
      if (!typed && errors.some(e => /could not be brought to the front/.test(e)))
        return // Windows kept another window in front; nothing was typed, as in the send-mode test.
      expect(state().split('|')[0]).toBe('abжdef')
      // Shift held, two arrows: with keypad arrows and Num Lock on, nothing would be selected.
      input.send({ t: 'input', k: 'key', code: 'ShiftLeft', key: 'Shift', down: true })
      key('ArrowLeft')
      key('ArrowLeft')
      input.send({ t: 'input', k: 'key', code: 'ShiftLeft', key: 'Shift', down: false })
      key('KeyZ', 'z')
      expect(await until(() => state().split('|')[0] === 'abжdz')).toBe(true)
      expect(states.length).toBeGreaterThan(0)
    }
    finally {
      input.stop()
    }
  }, 60_000)

  it('reads pixels without an image, and waits on the node until one changes colour (#4, #2)', async () => {
    const mine = (await listWindows(bin)).find(w => w.title === title)!
    const [cx, cy] = state().split('|')[2]!.split(',').map(Number) as [number, number]
    const ox = cx - mine.x
    const oy = cy - mine.y
    const swatch = { x: ox + 220, y: oy + 90 }
    const read = await readPixels(bin, { hwnd: mine.hwnd, points: [swatch, { x: ox + 30, y: oy + 140 }, { x: 99_999, y: 5 }] })
    // Blue until the first click (an earlier test may have clicked: then red), the pad green, outside null.
    expect(['#0000ff', '#ff0000']).toContain(read.pixels[0]!.color)
    expect(read.pixels[1]!.color).toBe('#008000')
    expect(read.pixels[2]!.color).toBeNull()
    const quick = await waitScreen(bin, { hwnd: mine.hwnd, kind: 'pixel', ...swatch, color: '#123456', timeoutMs: 300 })
    expect(quick.met).toBe(false)
    expect(quick.ms).toBeGreaterThanOrEqual(300)
    expect(quick.polls).toBeGreaterThan(1)
    // Make it blue again through the form itself is not possible: wait for "not blue" after a click instead.
    const before = read.pixels[0]!.color!
    const waiting = waitScreen(bin, { hwnd: mine.hwnd, kind: 'pixel', ...swatch, color: before === '#ff0000' ? '#0000ff' : '#ff0000', timeoutMs: 10_000 })
    if (before === '#0000ff') {
      await new Promise(resolve => setTimeout(resolve, 300))
      await sendInput(bin, { hwnd: mine.hwnd, action: 'click', x: ox + 60, y: oy + 90 })
      const met = await waiting
      expect(met.met).toBe(true)
      expect(met.color).toBe('#ff0000')
      expect(met.ms).toBeGreaterThan(200)
    }
    else {
      expect((await waiting.catch(() => ({ met: false }))).met).toBe(false)
    }
    const still = await waitScreen(bin, { hwnd: mine.hwnd, kind: 'stable', region: { x: ox, y: oy, width: 380, height: 60 }, stableMs: 200, timeoutMs: 5000 })
    expect(still.met).toBe(true)
    const change = await waitScreen(bin, { hwnd: mine.hwnd, kind: 'change', region: { x: ox + 200, y: oy + 70, width: 40, height: 40 }, timeoutMs: 300 })
    expect(change.met).toBe(false)
  }, 60_000)

  it('cuts a region of a window at full size, and zooms it with sharp pixels (#5)', async () => {
    const mine = (await listWindows(bin)).find(w => w.title === title)!
    const [cx, cy] = state().split('|')[2]!.split(',').map(Number) as [number, number]
    const region = { x: cx - mine.x + 20, y: cy - mine.y + 120, width: 40, height: 30 }
    const shot = await takeScreenshot(bin, { hwnd: mine.hwnd, region, zoom: 4 })
    expect(shot.region).toBe(true)
    expect([shot.originalWidth, shot.originalHeight]).toEqual([40, 30])
    expect([shot.width, shot.height, shot.scale]).toEqual([160, 120, 4])
    expect(shot.originX).toBe(mine.x + region.x)
    const capped = await takeScreenshot(bin, { hwnd: mine.hwnd, region, zoom: 8, maxWidth: 200 })
    expect(capped.width).toBe(200)
    await expect(takeScreenshot(bin, { hwnd: mine.hwnd, region: { x: 5000, y: 5000, width: 10, height: 10 } })).rejects.toThrow(/outside the window/)
  }, 60_000)

  it('drags with the button held: posted, and with real input (#1)', async () => {
    const mine = (await listWindows(bin)).find(w => w.title === title)!
    const [cx, cy] = state().split('|')[2]!.split(',').map(Number) as [number, number]
    const ox = cx - mine.x
    const oy = cy - mine.y
    const posted = await sendInput(bin, { hwnd: mine.hwnd, mode: 'post', action: 'drag', x: ox + 40, y: oy + 145, x2: ox + 300, y2: oy + 140, durationMs: 200 })
    expect(posted.mode).toBe('post')
    expect(await until(() => state().split('|')[6] === '280,20')).toBe(true)
    const [, , , , , down, , moves] = state().split('|')
    expect(down).toBe('20,25')
    expect(Number(moves)).toBeGreaterThan(5)
    // Real input lands on whatever is on top at that point of this PC's screen: the test window goes on top first.
    await setTopmost(bin, mine.hwnd, true)
    try {
      const real = await sendInput(bin, { hwnd: mine.hwnd, action: 'drag', x: ox + 300, y: oy + 135, x2: ox + 60, y2: oy + 150, durationMs: 300, holdMs: 50 })
      expect(real.mode).toBe('send')
      expect(real.ms).toBeGreaterThanOrEqual(300)
      expect(await until(() => state().split('|')[6] === '40,30')).toBe(true)
      expect(state().split('|')[5]).toBe('280,15')
    }
    catch (error) {
      // As for send mode above: Windows may keep another window in front, and then nothing is sent.
      expect(String(error)).toMatch(/could not be brought to the front/)
    }
    finally {
      await setTopmost(bin, mine.hwnd, false)
    }
    await expect(sendInput(bin, { hwnd: mine.hwnd, action: 'drag', x: 1, y: 1 })).rejects.toThrow(/x2, y2/)
  }, 60_000)

  it('makes a window topmost and ordinary again; keeps windows by title on top until released (#3)', async () => {
    const mine = (await listWindows(bin)).find(w => w.title === title)!
    expect((await setTopmost(bin, mine.hwnd, true)).topmost).toBe(true)
    expect((await setTopmost(bin, mine.hwnd, false)).topmost).toBe(false)
    const seen: string[] = []
    const keeper = await keepOnTop(bin, title.slice(0, 20), w => seen.push(w.hwnd))
    expect(await until(() => seen.includes(mine.hwnd))).toBe(true)
    keeper.release()
    await new Promise(resolve => setTimeout(resolve, 1500))
    // Released: it is ordinary again (asking to make it ordinary leaves it so).
    expect((await setTopmost(bin, mine.hwnd, false)).topmost).toBe(false)
  }, 60_000)

  it('refuses posted input without a window, and unknown windows and keys', async () => {
    await expect(sendInput(bin, { action: 'type', mode: 'post', text: 'x' })).rejects.toThrow(/needs a window/)
    await expect(sendInput(bin, { hwnd: '0x1', action: 'click', x: 1, y: 1 })).rejects.toThrow(/no such window/)
    const mine = (await listWindows(bin)).find(w => w.title === title)!
    await expect(sendInput(bin, { hwnd: mine.hwnd, action: 'key', key: 'nosuchkey' })).rejects.toThrow(/Unknown key/)
  }, 60_000)
})

describe('desktop access over the link', () => {
  it('is refused while the node\'s switch is off, and for Claude without AI Access; then lists and captures', async () => {
    const switches = { desktop: false, claude: false }
    const desktop = new DesktopHost({ binDir: bin, enabled: () => switches.desktop })
    const node = await startNode({ desktop, claudeAccess: () => switches.claude })
    const identity = createIdentity('laptop')
    const { code } = node.pairing.open()
    const saved = await pairWithNode({ address: node.url, code, identity })
    const link = new NodeLink({ ...saved, url: saved.url! }, identity)
    try {
      await expect(link.call({ cmd: 'kvm-windows' })).rejects.toThrow(/Desktop access is off/)
      switches.desktop = true
      await expect(link.call({ cmd: 'kvm-windows', via: 'claude' })).rejects.toThrow(/AI Access is off/)
      switches.claude = true
      const { windows } = await link.call<{ windows: Array<{ hwnd: string, title: string }> }>({ cmd: 'kvm-windows', via: 'claude' })
      const mine = windows.find(w => w.title === title)!
      expect(mine).toBeTruthy()
      const shot = await link.call<{ png: string, width: number }>({ cmd: 'kvm-screenshot', hwnd: mine.hwnd, maxWidth: 300, via: 'claude' })
      expect(shot.width).toBe(300)
      expect(Buffer.from(shot.png, 'base64').subarray(1, 4).toString()).toBe('PNG')
      await expect(link.call({ cmd: 'kvm-input', hwnd: 'not a handle', action: 'click' })).rejects.toThrow(/window handle|Invalid/)
      const pixels = await link.call<{ pixels: Array<{ color: string }> }>({ cmd: 'kvm-pixel', hwnd: mine.hwnd, points: [{ x: 5, y: 5 }], via: 'claude' })
      expect(pixels.pixels[0]!.color).toMatch(/^#[0-9a-f]{6}$/)
      const waited = await link.call<{ met: boolean, ms: number }>({ cmd: 'kvm-wait', hwnd: mine.hwnd, kind: 'stable', stableMs: 100, timeoutMs: 5000, via: 'claude' })
      expect(waited.met).toBe(true)
      const region = await link.call<{ width: number, region: boolean }>({ cmd: 'kvm-screenshot', hwnd: mine.hwnd, region: { x: 0, y: 0, width: 50, height: 20 }, zoom: 2, via: 'claude' })
      expect([region.width, region.region]).toEqual([100, true])
      expect(await link.call({ cmd: 'kvm-topmost', hwnd: mine.hwnd, on: false, via: 'claude' })).toMatchObject({ topmost: false })
    }
    finally {
      link.close()
    }
  }, 60_000)
})
