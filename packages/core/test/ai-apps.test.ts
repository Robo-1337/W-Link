import { Buffer } from 'node:buffer'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { aiApps, aiFolders, aiSetup, connectAiApp } from '../src/index'

const server = { command: 'C:\\Program Files\\nodejs\\node.exe', args: ['C:\\Users\\someone\\AppData\\Roaming\\W-Link\\mcp\\wlink-mcp.mjs'] }
let home: string
const at = () => aiFolders({ WLINK_AI_HOME: home })
const app = (id: string) => aiApps.find(a => a.id === id)!
const file = (id: string) => app(id).file(at())
async function put(id: string, text: string) {
  await mkdir(dirname(file(id)), { recursive: true })
  await writeFile(file(id), text)
}
const read = (id: string) => readFile(file(id), 'utf8')

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'wlink-ai-'))
})
afterEach(() => rm(home, { recursive: true, force: true }))

describe('connecting AI apps', () => {
  it.each(aiApps.map(a => a.id))('%s: adds only its own entry, once, and takes only that out again', async (id) => {
    const json = app(id).format === 'json'
    const key = app(id).key!
    const before = json
      ? `${JSON.stringify({ theme: 'dark', [key]: { other: { command: 'x', args: ['1'] } } }, null, 4)}\n`
      : 'model = "o"\n\n[mcp_servers.other]\ncommand = "x"\nargs = ["1"]\n\n# my projects\n[projects.\'C:\\work\']\ntrust_level = "trusted"\n'
    await put(id, before)
    expect(await connectAiApp(app(id), server, at())).toBe(true)
    const text = await read(id)
    if (json) {
      const settings = JSON.parse(text)
      expect(settings[key].wlink).toEqual({ ...app(id).extra, ...server })
      expect(settings[key].other).toEqual({ command: 'x', args: ['1'] })
      expect(settings.theme).toBe('dark')
    }
    else {
      expect(text.startsWith(before)).toBe(true)
      expect(text).toContain('[mcp_servers.wlink]\n')
      expect(text).toContain('command = "C:\\\\Program Files\\\\nodejs\\\\node.exe"')
    }
    expect(await connectAiApp(app(id), server, at())).toBe(false)
    expect(await connectAiApp(app(id), { ...server, command: 'node2', env: { A: '1' } }, at())).toBe(true)
    expect((await read(id)).split('wlink-mcp.mjs')).toHaveLength(2)
    expect(await connectAiApp(app(id), undefined, at())).toBe(true)
    expect(await read(id)).toBe(before)
    expect(await connectAiApp(app(id), undefined, at())).toBe(false)
    expect(await readdir(dirname(file(id)))).toHaveLength(1)
  })

  it('makes a settings file that is not there, and leaves none behind without need', async () => {
    expect(await connectAiApp(app('cursor'), undefined, at())).toBe(false)
    expect(existsSync(file('cursor'))).toBe(false)
    await connectAiApp(app('cursor'), server, at())
    expect(JSON.parse(await read('cursor')).mcpServers.wlink.command).toBe(server.command)
    await connectAiApp(app('codex'), server, at())
    expect(await read('codex')).toMatch(/^\[mcp_servers\.wlink\]\n/)
  })

  it('leaves files alone that it cannot read exactly, and servers of the same name that are not W-Link\'s', async () => {
    for (const [id, text, why] of [
      ['vscode', '{\n  // mine\n  "servers": {}\n}', /not plain JSON/],
      ['cursor', '{"mcpServers": []}', /not what W-Link expects/],
      ['gemini', '{"mcpServers": {"wlink": {"command": "mine"}}}', /another server called/],
      ['codex', '[mcp_servers.wlink]\ncommand = "mine"\n', /another server called/],
      ['codex', 'mcp_servers.wlink.command = "mine"\n', /does not change/],
      ['codex', '[mcp_servers]\nwlink = { command = "mine" }\n', /does not change/],
    ] as const) {
      await put(id, text)
      await expect(connectAiApp(app(id), server, at())).rejects.toThrow(why)
      await connectAiApp(app(id), undefined, at()).catch(() => {})
      expect(await read(id)).toBe(text)
    }
  })

  it('leaves a file alone that is not UTF-8', async () => {
    await put('codex', '')
    const text = Buffer.from('\uFEFFmodel = "o"\n', 'utf16le')
    await writeFile(file('codex'), text)
    await expect(connectAiApp(app('codex'), server, at())).rejects.toThrow(/not a UTF-8/)
    expect((await readFile(file('codex'))).equals(text)).toBe(true)
  })

  it('keeps what the user added to the entry, line ends, a byte order mark, and comments of the next table', async () => {
    await put('cursor', '\uFEFF{\r\n\t"mcpServers": {}\r\n}')
    await connectAiApp(app('cursor'), server, at())
    const text = await read('cursor')
    expect(text.startsWith('\uFEFF{\r\n\t"mcpServers"')).toBe(true)
    expect(text.replace(/\r\n/g, '')).not.toContain('\n')
    const settings = JSON.parse(text.slice(1))
    settings.mcpServers.wlink.autoApprove = ['wlink_status']
    await put('cursor', JSON.stringify(settings))
    await connectAiApp(app('cursor'), { ...server, command: 'other' }, at())
    expect(JSON.parse(await read('cursor')).mcpServers.wlink).toEqual({ ...server, command: 'other', autoApprove: ['wlink_status'] })

    await connectAiApp(app('codex'), { ...server, env: { A: '1' } }, at())
    const block = await read('codex')
    await put('codex', `a = 1\n\n${block}\n# about b\n[b]\nc = 2\n`)
    expect(await connectAiApp(app('codex'), { ...server, env: { A: '1' } }, at())).toBe(false)
    await connectAiApp(app('codex'), undefined, at())
    expect(await read('codex')).toBe('a = 1\n\n\n# about b\n[b]\nc = 2\n')
  })

  it('shows a setup that any other MCP app understands', () => {
    expect(JSON.parse(aiSetup(server))).toEqual({ mcpServers: { wlink: server } })
  })
})
