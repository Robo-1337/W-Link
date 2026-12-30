import type { LiveSyncEvent } from '../src/live-sync'

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { BoostHost } from '../src/boost'
import { startReverse } from '../src/forward'
import { createIdentity } from '../src/identity'
import { JobRunner } from '../src/jobs'
import { LiveSync } from '../src/live-sync'
import { NodeLink, pairWithNode } from '../src/node-link'
import { detectPorts } from '../src/ports'
import { Workspace } from '../src/workspace'
import { helpersDir } from '../src/helper-programs'
import { cleanup, removeTemp, startNode } from './helpers'

const dirs: string[] = []
const links: NodeLink[] = []
const closers: Array<() => Promise<unknown> | unknown> = []
afterEach(async () => {
  for (const close of closers.splice(0))
    await close()
  links.splice(0).forEach(link => link.close())
  await cleanup()
  for (const dir of dirs.splice(0))
    removeTemp(dir)
})

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wlink-dev-'))
  dirs.push(dir)
  return dir
}

async function setup() {
  const state = { boost: true }
  const workspace = new Workspace(temp())
  closers.push(() => workspace.stopLive())
  const jobs = new JobRunner({ workspace, binDir: helpersDir() })
  closers.push(() => jobs.stopAll())
  const boost = new BoostHost({ workspace, jobs, enabled: () => state.boost, claudeAccess: () => true })
  const node = await startNode({ boost, claudeAccess: () => true })
  const identity = createIdentity('laptop')
  const { code } = node.pairing.open()
  const saved = await pairWithNode({ address: node.url, code, identity })
  const link = new NodeLink({ ...saved, url: saved.url! }, identity)
  links.push(link)
  return { state, workspace, jobs, node, link }
}

async function until<T>(what: string, check: () => T | Promise<T>, timeoutMs = 15_000): Promise<T> {
  const end = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value)
      return value
    if (Date.now() > end)
      throw new Error(`Timed out: ${what}`)
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}

const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : undefined)

describe('ports in job output', () => {
  it('finds the addresses and ports dev servers print', () => {
    expect(detectPorts('  \u001B[32m➜\u001B[39m  Local:   \u001B[36mhttp://localhost:\u001B[1m5173\u001B[22m/\u001B[39m')).toEqual([5173])
    expect(detectPorts('Serving HTTP on 0.0.0.0 port 8000 (http://0.0.0.0:8000/) ...')).toEqual([8000])
    expect(detectPorts('Server listening on port 3000\nready at http://127.0.0.1:3001')).toEqual([3000, 3001])
    expect(detectPorts('INFO:     Uvicorn running on http://[::1]:9000')).toEqual([9000])
    expect(detectPorts('took 5173 ms; version 1.2.3:4567; localhost:80')).toEqual([])
  })

  it('records them in the job, so the client can forward them', async () => {
    const { link } = await setup()
    await link.call({ cmd: 'project-create', project: 'web' })
    const job = await link.call<{ id: string }>({ cmd: 'job-run', project: 'web', command: 'echo   Local:   http://localhost:5173/ && echo listening on port 4000' })
    const done = await until('the job ends', async () => {
      const list = await link.call<{ jobs: Array<{ id: string, state: string, ports?: number[] }> }>({ cmd: 'jobs' })
      return list.jobs.find(j => j.id === job.id && j.state === 'done')
    })
    expect(done?.ports).toEqual([5173, 4000])
  }, 30_000)
})

describe('reverse port forwarding', () => {
  it('lets programs on the node reach a port on this PC, only while Boost is on', async () => {
    const { link, state } = await setup()
    const local = createServer((_req, res) => res.end('service on the laptop'))
    await new Promise<void>(resolve => local.listen(0, '127.0.0.1', resolve))
    closers.push(() => new Promise(resolve => local.close(resolve)))
    const localPort = (local.address() as { port: number }).port
    // The node's side listens on a free port of its own 127.0.0.1 (the test runs both on one PC).
    const probe = createServer()
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve))
    const nodePort = (probe.address() as { port: number }).port
    await new Promise(resolve => probe.close(resolve))

    const reverse = await startReverse(() => link, nodePort, localPort)
    closers.unshift(() => reverse.close())
    for (let i = 0; i < 3; i++)
      expect(await (await fetch(`http://127.0.0.1:${nodePort}/`)).text()).toBe('service on the laptop')
    expect(reverse.connections).toBeGreaterThanOrEqual(1)

    // A second reverse forward on the same node port is refused.
    await expect(link.openReverse(nodePort)).rejects.toThrow(/not free/)
    await reverse.close()
    await until('the node closes the port', async () => !(await fetch(`http://127.0.0.1:${nodePort}/`).then(() => true, () => false)))

    state.boost = false
    await expect(link.openReverse(nodePort)).rejects.toThrow(/Boost is off/)
  }, 30_000)
})

describe('live sync', () => {
  async function live(options: { seed?: (local: string, nodeDir: string) => void } = {}) {
    const ctx = await setup()
    await ctx.link.call({ cmd: 'project-create', project: 'app' })
    const local = temp()
    const nodeDir = join(ctx.workspace.root, 'app')
    options.seed?.(local, nodeDir)
    const events: LiveSyncEvent[] = []
    const stateFile = join(temp(), 'live.json')
    const make = () => new LiveSync({ link: () => ctx.link, project: 'app', dir: local, stateFile, pollMs: 200, onEvent: e => events.push(e) })
    const sync = make()
    closers.unshift(() => sync.stop())
    await sync.start()
    await until('the first pass', () => sync.status.state === 'idle')
    return { ...ctx, local, nodeDir, sync, events, make }
  }

  it('merges both sides at the start, then copies edits, new folders, and deletes both ways', async () => {
    const { local, nodeDir, sync } = await live({
      seed: (here, there) => {
        writeFileSync(join(here, 'here.txt'), 'from the laptop')
        mkdirSync(there, { recursive: true })
        writeFileSync(join(there, 'there.txt'), 'from the node')
      },
    })
    expect(read(join(nodeDir, 'here.txt'))).toBe('from the laptop')
    expect(read(join(local, 'there.txt'))).toBe('from the node')

    writeFileSync(join(local, 'here.txt'), 'edited on the laptop')
    await until('the edit reaches the node', () => read(join(nodeDir, 'here.txt')) === 'edited on the laptop')
    writeFileSync(join(nodeDir, 'there.txt'), 'edited on the node')
    await until('the edit reaches the laptop', () => read(join(local, 'there.txt')) === 'edited on the node')

    // A folder made on the node (as a build would), and one moved in here.
    mkdirSync(join(nodeDir, 'gen', 'deep'), { recursive: true })
    writeFileSync(join(nodeDir, 'gen', 'deep', 'out.js'), 'generated')
    await until('the new folder reaches the laptop', () => read(join(local, 'gen', 'deep', 'out.js')) === 'generated')
    const staging = temp()
    mkdirSync(join(staging, 'docs'))
    writeFileSync(join(staging, 'docs', 'a.md'), '# a')
    const { renameSync } = await import('node:fs')
    renameSync(join(staging, 'docs'), join(local, 'docs'))
    await until('the moved folder reaches the node', () => read(join(nodeDir, 'docs', 'a.md')) === '# a')

    rmSync(join(local, 'here.txt'))
    await until('the delete reaches the node', () => !existsSync(join(nodeDir, 'here.txt')))
    expect(readdirSync(join(nodeDir, '.wlink', 'trash')).length).toBe(1)
    rmSync(join(nodeDir, 'there.txt'))
    await until('the delete reaches the laptop', () => !existsSync(join(local, 'there.txt')))
    expect(existsSync(join(local, '.wlink', 'trash'))).toBe(true)
    expect(sync.status.error).toBeUndefined()
  }, 60_000)

  it('honors .gitignore on both sides', async () => {
    const { local, nodeDir } = await live({
      seed: (here) => {
        writeFileSync(join(here, '.gitignore'), 'node_modules/\n*.log\n')
      },
    })
    await until('.gitignore reaches the node', () => existsSync(join(nodeDir, '.gitignore')))
    mkdirSync(join(local, 'node_modules', 'x'), { recursive: true })
    writeFileSync(join(local, 'node_modules', 'x', 'i.js'), 'dep')
    writeFileSync(join(local, 'debug.log'), 'log')
    writeFileSync(join(local, 'kept.txt'), 'kept')
    await until('the kept file reaches the node', () => existsSync(join(nodeDir, 'kept.txt')))
    await new Promise(resolve => setTimeout(resolve, 800))
    expect(existsSync(join(nodeDir, 'node_modules'))).toBe(false)
    expect(existsSync(join(nodeDir, 'debug.log'))).toBe(false)
  }, 60_000)

  it('keeps both versions when a file changed on both PCs while sync was off', async () => {
    const { local, nodeDir, sync, events, make } = await live({ seed: here => writeFileSync(join(here, 'notes.txt'), 'v1') })
    await until('the first copy', () => read(join(nodeDir, 'notes.txt')) === 'v1')
    await sync.stop()
    writeFileSync(join(local, 'notes.txt'), 'laptop v2')
    writeFileSync(join(nodeDir, 'notes.txt'), 'node v2')
    const again = make()
    closers.unshift(() => again.stop())
    await again.start()
    await until('the conflict is settled', () => again.status.conflicts === 1 && again.status.state === 'idle')
    expect(read(join(nodeDir, 'notes.txt'))).toBe('laptop v2')
    const copy = readdirSync(local).find(name => /^notes\.node-conflict-\d{8}-\d{6}\.txt$/.test(name))
    expect(copy && read(join(local, copy))).toBe('node v2')
    expect(events.some(e => e.kind === 'conflict' && e.path === 'notes.txt')).toBe(true)
  }, 60_000)
})
