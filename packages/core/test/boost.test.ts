import type { ApprovalRequest } from '../src/boost'

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { BoostHost } from '../src/boost'
import { startForward } from '../src/forward'
import { createIdentity } from '../src/identity'
import { JobRunner } from '../src/jobs'
import { NodeLink, pairWithNode } from '../src/node-link'
import { pullPath, pushFolder } from '../src/sync-client'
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
  const dir = mkdtempSync(join(tmpdir(), 'wlink-boost-'))
  dirs.push(dir)
  return dir
}

async function setup(switches: { boost?: boolean, claude?: boolean, approve?: (r: ApprovalRequest) => Promise<boolean> } = {}) {
  const state = { boost: switches.boost ?? true, claude: switches.claude ?? true }
  const workspace = new Workspace(temp())
  const jobs = new JobRunner({ workspace, binDir: helpersDir() })
  closers.push(() => jobs.stopAll())
  const boost = new BoostHost({ workspace, jobs, enabled: () => state.boost, claudeAccess: () => state.claude, approve: switches.approve })
  const node = await startNode({ boost, claudeAccess: () => state.claude })
  boost.options.audit = node.audit
  const identity = createIdentity('laptop')
  const { code } = node.pairing.open()
  const saved = await pairWithNode({ address: node.url, code, identity })
  const link = new NodeLink({ ...saved, url: saved.url! }, identity)
  links.push(link)
  return { state, workspace, jobs, node, link }
}

describe('switches on the node', () => {
  it('refuses Boost commands while CPU/GPU Boost is off, and Claude requests while AI Access is off', async () => {
    const { state, link } = await setup({ boost: false, claude: false })
    await expect(link.call({ cmd: 'projects' })).rejects.toThrow(/CPU\/GPU Boost is off/)
    state.boost = true
    expect(await link.call({ cmd: 'projects' })).toMatchObject({ projects: [] })
    await expect(link.call({ cmd: 'projects', via: 'claude' })).rejects.toThrow(/AI Access is off/)
    await expect(link.call({ cmd: 'status', via: 'claude' })).rejects.toThrow(/AI Access is off/)
    state.claude = true
    expect(await link.call({ cmd: 'projects', via: 'claude' })).toMatchObject({ projects: [] })
  })

  it('asks the node owner before a job runs, and records a denial', async () => {
    const asked: ApprovalRequest[] = []
    let answer = false
    const { link, node } = await setup({ approve: async (request) => {
      asked.push(request)
      return answer
    } })
    await link.call({ cmd: 'project-create', project: 'demo' })
    await expect(link.call({ cmd: 'job-run', project: 'demo', command: 'echo hi', via: 'claude' })).rejects.toThrow(/did not approve/)
    answer = true
    const job = await link.call<{ id: string }>({ cmd: 'job-run', project: 'demo', command: 'echo hi' })
    expect(job.id).toBeTruthy()
    expect(asked.map(a => [a.via, a.command])).toEqual([['claude', 'echo hi'], ['app', 'echo hi']])
    await node.audit.flush()
    const actions = readFileSync(node.store.path('audit.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l).action)
    expect(actions).toContain('job-denied')
    expect(actions).toContain('job-run')
  })
})

describe('remote development over the link', () => {
  it('creates a project, writes, edits, reads, lists, searches, and runs git', async () => {
    const { link } = await setup()
    await link.call({ cmd: 'project-create', project: 'app', via: 'claude' })
    await link.call({ cmd: 'write', project: 'app', path: 'src/main.py', content: 'print("hello")\n', via: 'claude' })
    await link.call({ cmd: 'edit', project: 'app', path: 'src/main.py', oldText: 'hello', newText: 'hello node', via: 'claude' })
    expect(await link.call({ cmd: 'read', project: 'app', path: 'src/main.py' })).toMatchObject({ content: 'print("hello node")\n' })
    expect(await link.call({ cmd: 'list', project: 'app' })).toEqual({ entries: [{ name: 'src', type: 'dir' }] })
    const found = await link.call<{ matches: Array<{ path: string, line: number }> }>({ cmd: 'search', project: 'app', pattern: 'hello' })
    expect(found.matches).toEqual([expect.objectContaining({ path: 'src/main.py', line: 1 })])
    await expect(link.call({ cmd: 'read', project: 'app', path: '../../secret' })).rejects.toThrow(/inside the project/)

    expect((await link.call<{ code: number }>({ cmd: 'git', project: 'app', command: 'init' })).code).toBe(0)
    await link.call({ cmd: 'git', project: 'app', command: 'add', args: ['-A'] })
    const commit = await link.call<{ code: number, stdout: string, stderr: string }>({ cmd: 'git', project: 'app', command: 'commit', args: ['-m', 'first', '--author', 'W-Link Test <test@example.invalid>'] })
    expect(commit.code === 0 || /user\.(name|email)|identity/i.test(commit.stderr)).toBe(true)
    await expect(link.call({ cmd: 'git', project: 'app', command: 'push' })).rejects.toThrow(/push is turned off/)
    await expect(link.call({ cmd: 'git', project: 'app', command: 'log', args: ['--exec=calc'] })).rejects.toThrow(/not allowed/)
  })

  it('sends a folder by content hash, then sends only what changed, and gets build outputs back', async () => {
    const { link, workspace } = await setup()
    const local = temp()
    mkdirSync(join(local, 'src'))
    mkdirSync(join(local, 'node_modules', 'dep'), { recursive: true })
    writeFileSync(join(local, '.gitignore'), 'node_modules/\n')
    writeFileSync(join(local, 'src', 'a.txt'), 'A')
    writeFileSync(join(local, 'big.bin'), Buffer.alloc(5 * 1024 * 1024 + 123, 7))
    writeFileSync(join(local, 'node_modules', 'dep', 'x.js'), 'ignored')

    const first = await pushFolder(link, local, 'proj')
    expect(first.sent.sort()).toEqual(['.gitignore', 'big.bin', 'src/a.txt'])
    expect(first.bytes).toBe(5 * 1024 * 1024 + 123 + 1 + 14)

    writeFileSync(join(local, 'src', 'a.txt'), 'A2')
    const second = await pushFolder(link, local, 'proj')
    expect(second.sent).toEqual(['src/a.txt'])
    expect(second.unchanged).toBe(2)

    await workspace.write('proj', 'out/result.txt', 'built on the node')
    const back = temp()
    const pulled = await pullPath(link, 'proj', 'out', back)
    expect(pulled.received).toEqual(['result.txt'])
    expect(readFileSync(join(back, 'result.txt'), 'utf8')).toBe('built on the node')
    expect((await pullPath(link, 'proj', 'out', back)).unchanged).toBe(1)
    // Into the linked folder: a folder's files into that folder, one file beside its neighbours, not in a folder of its name.
    const linked = join(back, 'linked')
    await pullPath(link, 'proj', 'out', linked, { asInProject: true })
    const [inOut] = pulled.received
    expect(existsSync(join(linked, 'out', inOut!))).toBe(true)
    const again = join(back, 'one')
    await pullPath(link, 'proj', `out/${inOut}`, again, { asInProject: true })
    await pullPath(link, 'proj', 'big.bin', again, { asInProject: true })
    expect(statSync(join(again, 'out', inOut!)).isFile() && statSync(join(again, 'big.bin')).isFile()).toBe(true)
    const single = await pullPath(link, 'proj', 'big.bin', back)
    expect(single.received).toEqual(['big.bin'])
    expect(readFileSync(join(back, 'big.bin')).length).toBe(5 * 1024 * 1024 + 123)
  })

  it('runs a job over the link with live logs, and cancels it', async () => {
    const { link } = await setup()
    await link.call({ cmd: 'project-create', project: 'p' })
    const quick = await link.call<{ id: string }>({ cmd: 'job-run', project: 'p', command: 'echo built & exit 0', profile: 'build' })
    let log = { text: '', offset: 0, done: false, state: '' }
    for (let i = 0; i < 80 && !log.done; i++) {
      await new Promise(resolve => setTimeout(resolve, 100))
      const part = await link.call<typeof log>({ cmd: 'job-logs', id: quick.id, offset: log.offset })
      log = { ...part, text: log.text + part.text }
    }
    expect(log.state, log.text).toBe('done')
    expect(log.text).toContain('built')

    const slow = await link.call<{ id: string }>({ cmd: 'job-run', project: 'p', command: 'ping -n 60 127.0.0.1' })
    await new Promise(resolve => setTimeout(resolve, 500))
    expect(await link.call({ cmd: 'job-cancel', id: slow.id })).toMatchObject({ state: 'canceled' })
    const list = await link.call<{ jobs: Array<{ id: string, state: string }> }>({ cmd: 'jobs' })
    expect(list.jobs.map(j => j.state).sort()).toEqual(['canceled', 'done'])
  }, 30_000)

  it('forwards a dev server on the node to a local port, only while Boost is on', async () => {
    const { link, state } = await setup()
    const dev = createServer((_req, res) => res.end('dev server on the node'))
    await new Promise<void>(resolve => dev.listen(0, '127.0.0.1', resolve))
    closers.push(() => new Promise(resolve => dev.close(resolve)))
    const remotePort = (dev.address() as { port: number }).port
    const forward = await startForward(() => link, remotePort, 0)
    closers.unshift(() => forward.close())
    const body = await (await fetch(`http://127.0.0.1:${forward.localPort}/`)).text()
    expect(body).toBe('dev server on the node')

    await expect(link.openTunnel(1, 'app')).rejects.toThrow(/Nothing answers|cannot be forwarded/)
    state.boost = false
    await expect(link.openTunnel(remotePort, 'app')).rejects.toThrow(/Boost is off/)
  })
})

describe('no limits on remote files', () => {
  it('writes and reads back a 6 MB text file over the link (above the old 4 MB write and 2 MB read caps)', async () => {
    const { link } = await setup()
    await link.call({ cmd: 'project-create', project: 'big' })
    const line = 'W-Link has no remote file limit. 0123456789 abcdefghijklmnopqrstuvwxyz\n'
    const content = line.repeat(Math.ceil(6 * 1024 * 1024 / line.length))
    await link.call({ cmd: 'write', project: 'big', path: 'big.txt', content })
    const read = await link.call<{ content: string, truncated: boolean }>({ cmd: 'read', project: 'big', path: 'big.txt' })
    expect(read.truncated).toBe(false)
    expect(read.content).toBe(content)
  }, 60_000)
})

describe('streamed transfers', () => {
  it('sends and gets large files as raw streams, byte for byte, with progress', async () => {
    const { link, node } = await setup()
    const local = temp()
    const big = randomBytes(6 * 1024 * 1024 + 123)
    mkdirSync(join(local, 'assets'), { recursive: true })
    writeFileSync(join(local, 'assets', 'big.bin'), big)
    writeFileSync(join(local, 'small.txt'), 'small')
    await link.call({ cmd: 'project-create', project: 'stream' })
    const seen: number[] = []
    const pushed = await pushFolder(link, local, 'stream', { onProgress: p => seen.push(p.bytes) })
    expect(pushed.sent.sort()).toEqual(['assets/big.bin', 'small.txt'])
    expect(pushed.bytes).toBe(big.length + 5)
    expect(seen.length).toBeGreaterThan(3)
    const back = temp()
    const pulled = await pullPath(link, 'stream', 'assets', back)
    expect(pulled.received).toEqual(['big.bin'])
    expect(readFileSync(join(back, 'big.bin')).equals(big)).toBe(true)
    await node.audit.flush()
    expect(readFileSync(node.store.path('audit.log'), 'utf8')).toMatch(/big\.bin \(streamed/)
  }, 60_000)
})
