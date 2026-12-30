/**
 * Desktop access on a paired node from the command line, as this PC's W-Link Client (the node's Desktop access switch
 * must be on):
 *
 *   node out/wlink-kvm.cjs windows
 *   node out/wlink-kvm.cjs shot <file.png> [--hwnd <h>] [--width 1280]
 *   node out/wlink-kvm.cjs input '{"hwnd":"0x1234","action":"click","x":10,"y":20,"scale":1,"mode":"send"}'
 *   node out/wlink-kvm.cjs tree <hwnd> [--all]                       the window's controls (UI Automation)
 *   node out/wlink-kvm.cjs act '{"hwnd":"0x1234","name":"PLAY","action":"invoke"}'
 *   node out/wlink-kvm.cjs ocr [<hwnd>]                               the text on screen, with positions
 *   node out/wlink-kvm.cjs wait '{"kind":"text","text":"Home","hwnd":"0x1234","timeoutSec":120}'
 */
import type { UiElement } from '@wlink/core'

import process from 'node:process'

import { Buffer } from 'node:buffer'
import { writeFileSync } from 'node:fs'

import { exitWith, openLink, option } from './common'

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const { link } = await openLink(args)
  try {
    const [command, value] = args
    if (command === 'windows') {
      const { windows } = await link.call<{ windows: unknown[] }>({ cmd: 'kvm-windows' })
      console.info(JSON.stringify(windows, null, 1))
    }
    else if (command === 'shot' && value) {
      const hwnd = option(args, '--hwnd')
      const width = Number(option(args, '--width') ?? 1280)
      const { png, ...info } = await link.call<{ png: string } & Record<string, unknown>>({ cmd: 'kvm-screenshot', hwnd, maxWidth: width })
      writeFileSync(value, Buffer.from(png, 'base64'))
      console.info(JSON.stringify(info))
    }
    else if (command === 'input' && value) {
      console.info(JSON.stringify(await link.call({ cmd: 'kvm-input', ...JSON.parse(value) })))
    }
    else if (command === 'tree' && value) {
      const tree = await link.call<{ elements: UiElement[], truncated: boolean, minimized?: boolean }>({ cmd: 'ui-tree', hwnd: value, filter: args.includes('--all') ? 'all' : undefined })
      for (const e of tree.elements)
        console.info(`${'  '.repeat(Math.min(e.depth ?? 0, 20))}${e.type}${e.name ? ` "${e.name}"` : ''}${e.value !== undefined ? ` = "${e.value}"` : ''}${e.toggled ? ` [${e.toggled}]` : ''}${e.actions?.length ? ` {${e.actions.join(',')}}` : ''} id=${e.id}`)
      if (tree.minimized)
        console.info('(the window is minimized: restore it to see its controls)')
    }
    else if (command === 'act' && value) {
      console.info(JSON.stringify(await link.call({ cmd: 'ui-act', ...JSON.parse(value) })))
    }
    else if (command === 'ocr') {
      const read = await link.call<{ lines: Array<{ text: string, x: number, y: number, w: number, h: number }> }>({ cmd: 'ocr', hwnd: value })
      for (const line of read.lines)
        console.info(`${line.text}  @${line.x},${line.y} ${line.w}x${line.h}`)
    }
    else if (command === 'wait' && value) {
      console.info(JSON.stringify(await link.call({ cmd: 'ui-wait', ...JSON.parse(value) })))
    }
    else {
      throw new Error('Usage: wlink-kvm windows | shot <file.png> [--hwnd h] [--width n] | input <json> | tree <hwnd> [--all] | act <json> | ocr [hwnd] | wait <json>')
    }
  }
  finally {
    link.close()
  }
}

main().catch(exitWith)
