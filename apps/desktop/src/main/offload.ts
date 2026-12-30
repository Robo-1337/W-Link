import type { IncomingMessage, Server, ServerResponse } from 'node:http'

import type { JsonStore, NodeLink } from '@wlink/core'

import process from 'node:process'

import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { copyFile, mkdir, readdir, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { join, parse, resolve } from 'node:path'
import { promisify } from 'node:util'

import { errorMessage, helperProgram, helpersDir, localizeArgs, powershellExe, quoteArg, runRemote } from '@wlink/core'

const run = promisify(execFile)

/**
 * Offloaded tools: with it on, running a chosen tool on this PC (ffmpeg, blender, python, cmake…) runs it on the
 * node instead, through remote run (core remote-run.ts). No DLLs and nothing loaded into other programs: a small
 * stand-in exe named after each tool sits in a folder at the front of this user's PATH. It asks this app (over
 * 127.0.0.1, with a token only this Windows user can read) to run the command on the node, and passes the output and
 * exit code through. When the node cannot (not reachable, the tool missing there, or an interactive start with no
 * arguments), the stand-in runs the tool on this PC as if W-Link were not there.
 */

export interface OffloadSettings {
  on: boolean
  tools: string[]
}

export interface OffloadView extends OffloadSettings {
  folder: string
  /** The stand-ins are in place and the folder is on this user's PATH. */
  installed: boolean
  lastRun?: { tool: string, node: string, exitCode: number, seconds: number, back: number, at: number, fallback?: string }
  error?: string
}

/** Folders whose whole contents are never mirrored to a node: a drive, the user profile, Windows. */
function tooBroad(dir: string): boolean {
  const full = resolve(dir).toLowerCase().replace(/\\+$/, '')
  const windows = (process.env.SystemRoot ?? 'C:\\Windows').toLowerCase()
  return /^[a-z]:$/.test(full) || full === homedir().toLowerCase() || full === windows || full.startsWith(`${windows}\\`)
}

export class Offload {
  private server?: Server
  private token = ''
  private lastRun?: OffloadView['lastRun']
  /** Whether a tool is installed on a node, checked once every 10 minutes: key "<node>|<tool>". */
  private readonly present = new Map<string, { ok: boolean, at: number }>()
  private error?: string
  readonly folder: string

  constructor(private readonly store: JsonStore, private readonly host: {
    link: () => NodeLink | undefined
    nodeName: () => string
    settings: () => OffloadSettings
  }) {
    // A test or trial copy (WLINK_DATA_DIR) keeps its stand-ins in its own folder and never touches the user's PATH.
    this.folder = process.env.WLINK_DATA_DIR
      ? join(process.env.WLINK_DATA_DIR, 'offload')
      : join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'W-Link', 'offload')
  }

  view(): OffloadView {
    const settings = this.host.settings()
    return { ...settings, folder: this.folder, installed: settings.on && settings.tools.every(t => existsSync(join(this.folder, `${t}.exe`))), lastRun: this.lastRun, error: this.error }
  }

  /** Starts the endpoint the stand-ins call. */
  async start(): Promise<void> {
    if (this.server)
      return
    this.token = randomBytes(32).toString('hex')
    const server = createServer((request, response) => void this.handle(request, response))
    await new Promise<void>((resolveListen, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolveListen())
    })
    this.server = server
    const { port } = server.address() as { port: number }
    await this.store.write('offload-endpoint.json', { port, token: this.token, pid: process.pid })
  }

  async stop(): Promise<void> {
    await this.store.remove('offload-endpoint.json').catch(() => {})
    const server = this.server
    this.server = undefined
    if (!server)
      return
    // A run still under way is canceled (its connection closes): Exit does not wait for it.
    const closed = new Promise<void>(resolveClose => server.close(() => resolveClose()))
    server.closeAllConnections()
    await closed
  }

  /** Puts the stand-ins for the chosen tools in place and the folder first on this user's PATH (or takes both away). */
  async apply(): Promise<void> {
    const settings = this.host.settings()
    this.error = undefined
    try {
      if (settings.on && settings.tools.length) {
        const exe = helperProgram(helpersDir(), 'wlink-offload')
        if (!exe)
          throw new Error('Offloading needs the W-Link helper programs on Windows (wlink-offload.exe is missing).')
        await mkdir(this.folder, { recursive: true })
        const wanted = new Set(settings.tools.map(t => `${t}.exe`.toLowerCase()))
        for (const name of await readdir(this.folder)) {
          if (!wanted.has(name.toLowerCase()))
            await rm(join(this.folder, name), { force: true })
        }
        for (const tool of settings.tools)
          await copyFile(exe, join(this.folder, `${tool}.exe`))
        if (!process.env.WLINK_DATA_DIR)
          await setUserPath(this.folder, true)
        await this.start()
      }
      else {
        if (!process.env.WLINK_DATA_DIR)
          await setUserPath(this.folder, false)
        await rm(this.folder, { recursive: true, force: true })
      }
    }
    catch (error) {
      this.error = errorMessage(error)
    }
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const given = Buffer.from(String(request.headers['x-wlink-token'] ?? ''))
    const expected = Buffer.from(this.token)
    // Only a stand-in (it can read the token file) and never a web page (browsers send an Origin).
    if (request.method !== 'POST' || request.url !== '/run' || request.headers.origin || given.length !== expected.length || !timingSafeEqual(given, expected)) {
      response.writeHead(403).end()
      return
    }
    const chunks: Buffer[] = []
    for await (const chunk of request)
      chunks.push(chunk as Buffer)
    let ask: { tool?: unknown, args?: unknown, cwd?: unknown }
    try {
      ask = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    }
    catch {
      response.writeHead(400).end()
      return
    }
    response.on('error', () => {})
    response.writeHead(200, { 'content-type': 'application/x-ndjson' })
    const send = (message: unknown) => response.write(`${JSON.stringify(message)}\n`)
    const tool = String(ask.tool ?? '')
    const args = Array.isArray(ask.args) ? ask.args.map(String) : []
    const cwd = String(ask.cwd ?? '')
    const fallback = (why: string) => {
      this.lastRun = { tool, node: this.host.nodeName(), exitCode: -1, seconds: 0, back: 0, at: Date.now(), fallback: why }
      send({ fallback: why })
      response.end()
    }
    const link = this.host.link()
    if (!this.host.settings().on || !this.host.settings().tools.includes(tool))
      return fallback('offloading is off for this tool')
    if (!link)
      return fallback('no node is connected')
    if (!args.length)
      return fallback('started with no arguments (interactive)')
    if (!cwd || !existsSync(cwd) || !statSync(cwd).isDirectory() || tooBroad(cwd))
      return fallback('the current folder is too broad to send (a drive, your profile, or Windows)')
    // Is the tool there at all? (A quick job; a missing tool runs here instead of failing on the node.)
    const key = `${link.node.fingerprint}|${tool}`
    let known = this.present.get(key)
    if (!known || Date.now() - known.at > 600_000) {
      try {
        const where = await runRemote(link, { cwd, command: `where ${quoteArg(tool)} >nul 2>nul`, noSend: true, noGet: true, project: 'wlink-probe' })
        known = { ok: where.exitCode === 0, at: Date.now() }
        this.present.set(key, known)
      }
      catch (error) {
        return fallback(errorMessage(error))
      }
    }
    if (!known.ok)
      return fallback(`${tool} is not installed on ${this.host.nodeName()}`)
    const abort = new AbortController()
    request.socket.once('close', () => abort.abort())
    const started = Date.now()
    try {
      const result = await runRemote(link, {
        cwd,
        command: [tool, ...localizeArgs(args, cwd)].map(quoteArg).join(' '),
        signal: abort.signal,
        onOutput: text => send({ out: text }),
        onStatus: status => send({ status: `${status} on ${this.host.nodeName()}` }),
      })
      this.lastRun = { tool, node: this.host.nodeName(), exitCode: result.exitCode, seconds: (Date.now() - started) / 1000, back: result.received?.received.length ?? 0, at: Date.now() }
      send({ exit: result.exitCode })
    }
    catch (error) {
      send({ error: errorMessage(error) })
    }
    response.end()
  }
}

/**
 * Adds (or removes) a folder at the front of this Windows user's PATH, and tells running programs (new terminals see
 * it; open ones keep their own copy). Only the user's own PATH (HKCU), never the system's.
 */
async function setUserPath(folder: string, present: boolean): Promise<void> {
  const script = `
$folder = '${folder.replace(/'/g, '\'\'')}'
$current = [Environment]::GetEnvironmentVariable('Path', 'User')
$parts = @(($current -split ';') | Where-Object { $_ -and ($_.TrimEnd('\\') -ne $folder.TrimEnd('\\')) })
if (${present ? '$true' : '$false'}) { $parts = @($folder) + $parts }
[Environment]::SetEnvironmentVariable('Path', ($parts -join ';'), 'User')
`
  await run(powershellExe(), ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 60_000 })
}

/** Tool names that can be offloaded: a plain program name, such as ffmpeg or python3. */
export function cleanTools(text: string | string[]): string[] {
  const list = Array.isArray(text) ? text : text.split(/[\s,;]+/)
  return [...new Set(list.map(t => parse(t.trim()).name.toLowerCase()).filter(t => /^[\w.-]{1,40}$/.test(t) && !['wlink', 'cmd', 'powershell', 'explorer'].includes(t)))]
}
