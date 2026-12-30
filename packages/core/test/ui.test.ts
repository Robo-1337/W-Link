import type { ChildProcess } from 'node:child_process'

import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { ocr, uiAct, uiTree, uiWait } from '../src/ui'
import { helpersDir } from '../src/helper-programs'
import { removeTemp } from './helpers'

/**
 * A throwaway WinForms window: a text box, a button, a check box, and a large label for text recognition. It writes
 * its state (text | clicks | checked) to a file, so the test sees what the helper did.
 */
const dir = mkdtempSync(join(tmpdir(), 'wlink-ui-'))
const bin = helpersDir()
const stateFile = join(dir, 'state.txt')
const title = `W-Link UI test ${process.pid}`
let form: ChildProcess
let hwnd = ''
const state = () => readFileSync(stateFile, 'utf8').replace(/^﻿/, '').split('|')

async function until(check: () => boolean, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try {
      if (check())
        return true
    }
    catch {}
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  return false
}

beforeAll(async () => {
  const script = join(dir, 'form.ps1')
  writeFileSync(script, `
Add-Type -AssemblyName System.Windows.Forms
$f = New-Object Windows.Forms.Form
$f.Text = '${title}'; $f.Width = 640; $f.Height = 320; $f.StartPosition = 'Manual'; $f.Left = 80; $f.Top = 80; $f.ShowInTaskbar = $false
$t = New-Object Windows.Forms.TextBox; $t.Left = 20; $t.Top = 20; $t.Width = 300; $t.AccessibleName = 'Note'
$b = New-Object Windows.Forms.Button; $b.Left = 20; $b.Top = 60; $b.Width = 160; $b.Height = 36; $b.Text = 'Press me'
$c = New-Object Windows.Forms.CheckBox; $c.Left = 200; $c.Top = 66; $c.Width = 200; $c.Text = 'Enable thing'
$l = New-Object Windows.Forms.Label; $l.Left = 20; $l.Top = 120; $l.Width = 600; $l.Height = 60; $l.Text = 'Recognize this text'; $l.Font = New-Object Drawing.Font('Segoe UI', 24)
$script:clicks = 0
$b.Add_Click({ $script:clicks++ })
$f.Controls.AddRange(@($t, $b, $c, $l))
$timer = New-Object Windows.Forms.Timer; $timer.Interval = 100
$timer.Add_Tick({ [IO.File]::WriteAllText('${stateFile}', "$($t.Text)|$($script:clicks)|$($c.Checked)") })
$timer.Start()
[Windows.Forms.Application]::Run($f)
`)
  form = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], { stdio: 'ignore' })
  await until(() => existsSync(stateFile), 15_000)
  const found = await uiWait(bin, { kind: 'window', title, timeoutSec: 20 })
  hwnd = (found.found as { hwnd: string }).hwnd
}, 120_000)

afterAll(() => {
  form?.kill()
  removeTemp(dir)
})

describe('UI Automation on the desktop (no screenshots, no coordinates)', () => {
  it('lists the window\'s controls with names, types, values, and actions', async () => {
    const { elements } = await uiTree(bin, { hwnd })
    const button = elements.find(e => e.type === 'Button' && e.name === 'Press me')
    const box = elements.find(e => e.type === 'CheckBox' && e.name === 'Enable thing')
    const edit = elements.find(e => e.type === 'Edit' && e.name === 'Note')
    expect(button?.actions).toContain('invoke')
    expect(box?.toggled).toBe('off')
    expect(edit?.actions).toContain('set')
    expect(button!.w).toBeGreaterThan(0)
  }, 60_000)

  it('presses a button, types into a text box, and ticks a check box by name', async () => {
    const pressed = await uiAct(bin, { hwnd, name: 'Press me' }, 'invoke')
    expect(pressed.how).toBe('invoke')
    expect(await until(() => state()[1] === '1')).toBe(true)
    const typed = await uiAct(bin, { hwnd, type: 'Edit', name: 'Note' }, 'set', { value: 'héllo ✓ W-Link' })
    expect(typed.element.value).toBe('héllo ✓ W-Link')
    expect(await until(() => state()[0] === 'héllo ✓ W-Link')).toBe(true)
    const ticked = await uiAct(bin, { hwnd, type: 'CheckBox', name: 'enable' }, 'toggle', { state: 'on' })
    expect(ticked.element.toggled).toBe('on')
    expect(await until(() => state()[2] === 'True')).toBe(true)
    // By the ID from the tree, too.
    const { elements } = await uiTree(bin, { hwnd })
    const id = elements.find(e => e.name === 'Press me')!.id
    await uiAct(bin, { hwnd, id }, 'invoke')
    expect(await until(() => state()[1] === '2')).toBe(true)
    await expect(uiAct(bin, { hwnd, name: 'No such button' }, 'invoke')).rejects.toThrow(/No such control/)
  }, 60_000)

  it('reads the window\'s text with positions (OCR), and waits for text and windows', async () => {
    const read = await ocr(bin, { hwnd })
    const line = read.lines.find(l => /recognize this text/i.test(l.text))
    expect(line, read.text).toBeTruthy()
    expect(line!.x).toBeGreaterThan(read.originX)
    const seen = await uiWait(bin, { kind: 'text', text: 'Recognize this', target: { hwnd }, timeoutSec: 10 })
    expect(seen.met).toBe(true)
    const absent = await uiWait(bin, { kind: 'text', text: 'never shown anywhere', target: { hwnd }, gone: true, timeoutSec: 5 })
    expect(absent.met).toBe(true)
    const late = await uiWait(bin, { kind: 'window', title: 'W-Link no such window', timeoutSec: 1 })
    expect(late.met).toBe(false)
    const element = await uiWait(bin, { kind: 'element', target: { hwnd, type: 'Button', name: 'Press me' }, timeoutSec: 5 })
    expect(element.met).toBe(true)
  }, 90_000)
})
