import type { ApprovalRequest } from '../src/boost'

import { spawn } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { BoostHost } from '../src/boost'
import { nodeFeatures } from '../src/commands'
import { createIdentity } from '../src/identity'
import { checkJobEnv, JobRunner } from '../src/jobs'
import { NodeLink, pairWithNode } from '../src/node-link'
import { killProcesses, killRefusal, listProcesses, summarizeSamples } from '../src/procs'
import { hashCacheFile, localManifest, pushFolder, uploadFile } from '../src/sync-client'
import { peIdentity, readSystemFile, systemFileRefusal } from '../src/system-files'
import { hashFile, Workspace } from '../src/workspace'
import { helpersDir } from '../src/helper-programs'
import { cleanup, removeTemp, startNode } from './helpers'

/**
 * The features of 2026-12-22: job environment variables, windows
 * kept on top for a job, resource samples, a hash cache for re-syncs, syncs that leave node-changed and uploaded files
 * alone, process lists and kills, and read-only system files.
 */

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
  const dir = mkdtempSync(join(tmpdir(), 'wlink-features-'))
  dirs.push(dir)
  return dir
}

const windows = process.platform === 'win32'

async function setup(options: { approve?: (r: ApprovalRequest) => Promise<boolean>, keepOnTop?: (title: string) => Promise<{ release: () => void }> } = {}) {
  const workspace = new Workspace(temp())
  const bin = helpersDir()
  const jobs = new JobRunner({ workspace, binDir: bin, keepOnTop: options.keepOnTop })
  closers.push(() => jobs.stopAll())
  const boost = new BoostHost({ workspace, jobs, enabled: () => true, claudeAccess: () => true, approve: options.approve, binDir: bin })
  const node = await startNode({ boost, claudeAccess: () => true })
  boost.options.audit = node.audit
  const identity = createIdentity('laptop')
  const { code } = node.pairing.open()
  const saved = await pairWithNode({ address: node.url, code, identity })
  const link = new NodeLink({ ...saved, url: saved.url! }, identity)
  links.push(link)
  return { workspace, jobs, node, link, bin }
}

async function runJob(link: NodeLink, request: Record<string, unknown>): Promise<{ id: string, output: string, state: string }> {
  const job = await link.call<{ id: string }>({ cmd: 'job-run', ...request } as never)
  let output = ''
  let offset = 0
  for (let i = 0; i < 300; i++) {
    const part = await link.call<{ text: string, offset: number, done: boolean, state: string }>({ cmd: 'job-logs', id: job.id, offset })
    output += part.text
    offset = part.offset
    if (part.done)
      return { id: job.id, output, state: part.state }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`job ${job.id} did not end`)
}

describe('the node says what it can do', () => {
  it('lists its features in ping', async () => {
    const { link } = await setup()
    const pong = await link.call<{ features: string[] }>({ cmd: 'ping' })
    expect(pong.features).toEqual([...nodeFeatures])
  })
})

describe.runIf(windows)('job environment variables (#12)', () => {
  it('passes env to the command, shows it to the approver and in the job, and refuses bad names', async () => {
    const asked: ApprovalRequest[] = []
    const { link } = await setup({ approve: async (r) => {
      asked.push(r)
      return true
    } })
    await link.call({ cmd: 'project-create', project: 'env' })
    const run = await runJob(link, { project: 'env', command: 'echo A=%CV_GA_A%;B=%CV_GA_B%;ID=%WLINK_JOB_ID%', env: { CV_GA_A: '1', CV_GA_B: 'two words' }, via: 'claude' })
    expect(run.output).toContain('A=1;B=two words;ID=')
    expect(run.output).toMatch(/ID=\d{14}-/)
    expect(asked[0]!.env).toEqual({ CV_GA_A: '1', CV_GA_B: 'two words' })
    const { jobs } = await link.call<{ jobs: Array<{ id: string, env?: Record<string, string> }> }>({ cmd: 'jobs' })
    expect(jobs.find(j => j.id === run.id)!.env).toEqual({ CV_GA_A: '1', CV_GA_B: 'two words' })
    await expect(link.call({ cmd: 'job-run', project: 'env', command: 'echo', env: { 'A=B': '1' } })).rejects.toThrow(/not an environment variable name/)
    await expect(link.call({ cmd: 'job-run', project: 'env', command: 'echo', env: { WLINK_JOB_ID: 'x' } })).rejects.toThrow(/set by W-Link/)
    expect(() => checkJobEnv({ '1ABC': 'x' })).toThrow(/not an environment variable name/)
    expect(checkJobEnv({})).toBeUndefined()
  }, 60_000)
})

describe.runIf(windows)('keep a job\'s window on top (#3)', () => {
  it('starts the keeper with the title while the job runs and releases it at the end; refused without the option', async () => {
    const calls: string[] = []
    const { link } = await setup({ keepOnTop: async (title) => {
      calls.push(`keep ${title}`)
      return { release: () => calls.push('release') }
    } })
    await link.call({ cmd: 'project-create', project: 'top' })
    const run = await runJob(link, { project: 'top', command: 'ping -n 2 127.0.0.1 >nul', keepOnTop: 'My Game' })
    expect(run.state).toBe('done')
    expect(calls).toEqual(['keep My Game', 'release'])
    const plain = await setup()
    await plain.link.call({ cmd: 'project-create', project: 'top' })
    await expect(plain.link.call({ cmd: 'job-run', project: 'top', command: 'echo', keepOnTop: 'x' })).rejects.toThrow(/cannot keep windows on top/)
  }, 60_000)
})

describe.runIf(windows)('job resource samples (#10)', () => {
  it('samples a busy job\'s CPU and memory through its named Job Object, with a summary', async () => {
    const { link } = await setup()
    await link.call({ cmd: 'project-create', project: 'bench' })
    // About two seconds of one busy core, in a child process (the samples must follow the job's whole tree).
    const run = await runJob(link, { project: 'bench', command: 'powershell -NoProfile -Command "$e=(Get-Date).AddSeconds(2); $x=0; while((Get-Date) -lt $e){$x++}; echo done"', sampleMs: 200 })
    expect(run.output).toContain('done')
    const stats = await link.call<{ via: string, columns: string[], samples: Array<Array<number | string | null>>, next: number, summary: Record<string, number> }>({ cmd: 'job-stats', id: run.id })
    expect(stats.via).toBe('job-object')
    expect(stats.columns.slice(0, 5)).toEqual(['t', 'cpu', 'memoryMB', 'privateMB', 'procs'])
    expect(stats.samples.length).toBeGreaterThanOrEqual(5)
    expect(stats.summary.cpuPeak).toBeGreaterThan(5)
    expect(stats.summary.memoryPeakMB).toBeGreaterThan(10)
    expect(stats.summary.procsPeak).toBeGreaterThanOrEqual(2)
    expect(stats.summary.cpuSeconds).toBeGreaterThan(0.5)
    expect(stats.samples.some(s => typeof s[7] === 'string' && /powershell/i.test(s[7]))).toBe(true)
    const later = await link.call<{ samples: unknown[] }>({ cmd: 'job-stats', id: run.id, from: stats.next })
    expect(later.samples).toEqual([])
    const none = await runJob(link, { project: 'bench', command: 'echo quick', sampleMs: 0 })
    expect((await link.call<{ samples: unknown[] }>({ cmd: 'job-stats', id: none.id })).samples).toEqual([])
  }, 60_000)

  it('summarizes samples', () => {
    expect(summarizeSamples([])).toEqual({})
    const s = summarizeSamples([
      { t: 0, cpu: 0, cpuMs: 0, memoryMB: 10, privateMB: 5, procs: 1 },
      { t: 1000, cpu: 50, cpuMs: 2000, memoryMB: 30, privateMB: 8, procs: 3, gpu: 40, vramMB: 900 },
      { t: 2000, cpu: 30, cpuMs: 3200, memoryMB: 20, privateMB: 7, procs: 2, gpu: 60, vramMB: 950 },
    ])
    expect(s).toMatchObject({ samples: 3, durationMs: 2000, cpuPeak: 50, cpuAverage: 40, cpuSeconds: 3.2, memoryPeakMB: 30, privatePeakMB: 8, procsPeak: 3, gpuPeak: 60, gpuAverage: 50, vramPeakMB: 950 })
  })
})

describe('fast re-sync: the local hash cache (#11)', () => {
  it('hashes only files whose size or time changed, and rehash ignores the cache', async () => {
    const local = temp()
    const cacheDir = temp()
    for (let i = 0; i < 30; i++)
      writeFileSync(join(local, `f${i}.txt`), `file ${i}`)
    const cacheFile = hashCacheFile(cacheDir, local)
    const first = await localManifest(local, undefined, { cacheFile })
    expect(first.hashed).toBe(30)
    const second = await localManifest(local, undefined, { cacheFile })
    expect(second.hashed).toBe(0)
    expect([...second]).toEqual([...first])
    // Same size, new content and time: hashed again, with the right hash.
    writeFileSync(join(local, 'f3.txt'), 'FILE 3')
    const later = new Date(Date.now() + 5000)
    utimesSync(join(local, 'f3.txt'), later, later)
    const third = await localManifest(local, undefined, { cacheFile })
    expect(third.hashed).toBe(1)
    expect(third.find(f => f.path === 'f3.txt')!.hash).toBe(await hashFile(join(local, 'f3.txt')))
    expect((await localManifest(local, undefined, { cacheFile, rehash: true })).hashed).toBe(30)
    // A damaged cache is ignored, not trusted.
    writeFileSync(cacheFile, '{not json')
    expect((await localManifest(local, undefined, { cacheFile })).hashed).toBe(30)
  })

  it('a re-sync over the link with one changed file hashes and sends one file', async () => {
    const { link } = await setup()
    const local = temp()
    const cacheDir = temp()
    for (let i = 0; i < 20; i++)
      writeFileSync(join(local, `f${i}.bin`), `content ${i}`.repeat(100))
    const first = await pushFolder(link, local, 'cached', { cacheDir })
    expect(first.sent.length).toBe(20)
    expect(first.hashed).toBe(20)
    writeFileSync(join(local, 'f7.bin'), 'changed')
    const again = await pushFolder(link, local, 'cached', { cacheDir })
    expect(again.hashed).toBe(1)
    expect(again.sent).toEqual(['f7.bin'])
    expect(again.unchanged).toBe(19)
  })
})

describe('sync leaves node-changed and uploaded files alone (#8)', () => {
  it('removes a vanished file only while it has the content the sync sent; keep globs and uploads are kept', async () => {
    const { link, workspace } = await setup()
    const local = temp()
    mkdirSync(join(local, 'Saves', 'Game', 'state'), { recursive: true })
    writeFileSync(join(local, 'main.txt'), 'main')
    writeFileSync(join(local, 'gone.txt'), 'gone')
    writeFileSync(join(local, 'Saves', 'Game', 'state', 'world_1.json'), '{"day":1}')
    writeFileSync(join(local, 'log.txt'), 'log')
    writeFileSync(join(local, 'uploaded.txt'), 'u1')
    await pushFolder(link, local, 'game')
    const root = await workspace.resolve('game', '')
    // On the node, the game writes its save; then the upload replaces another synced file (same content).
    writeFileSync(join(root, 'Saves', 'Game', 'state', 'world_1.json'), '{"day":2}')
    await uploadFile(link, 'game', 'uploaded.txt', join(local, 'uploaded.txt'), { path: 'uploaded.txt', size: 2, hash: await hashFile(join(local, 'uploaded.txt')) }, 'claude', undefined, { upload: true })
    // Locally, everything but main.txt is gone.
    for (const name of ['gone.txt', 'log.txt', 'uploaded.txt', join('Saves', 'Game', 'state', 'world_1.json')])
      removeTemp(join(local, name))
    const result = await pushFolder(link, local, 'game', { keep: ['*.txt.keep', 'log.*'] })
    expect(result.removed).toEqual(['gone.txt'])
    expect(result.kept!.sort()).toEqual(['Saves/Game/state/world_1.json', 'log.txt'])
    expect(readFileSync(join(root, 'Saves', 'Game', 'state', 'world_1.json'), 'utf8')).toBe('{"day":2}')
    expect(readFileSync(join(root, 'uploaded.txt'), 'utf8')).toBe('u1')
    // Kept files are the node's own now: a later sync without keep leaves them too.
    const later = await pushFolder(link, local, 'game')
    expect(later.removed).toEqual([])
    expect(JSON.parse(readFileSync(join(root, '.wlink', 'synced.json'), 'utf8'))).toEqual({ version: 2, files: { 'main.txt': await hashFile(join(local, 'main.txt')) } })
  })

  it('reads the older list of synced paths: files changed after it was written are kept', async () => {
    const workspace = new Workspace(temp())
    await workspace.createProject('old')
    const root = await workspace.resolve('old', '')
    mkdirSync(join(root, '.wlink'))
    writeFileSync(join(root, 'a.txt'), 'a')
    writeFileSync(join(root, 'b.txt'), 'b')
    writeFileSync(join(root, '.wlink', 'synced.json'), JSON.stringify(['a.txt', 'b.txt']))
    const listed = statSync(join(root, '.wlink', 'synced.json')).mtime
    const past = new Date(listed.getTime() - 60_000)
    utimesSync(join(root, 'a.txt'), past, past)
    const future = new Date(listed.getTime() + 60_000)
    utimesSync(join(root, 'b.txt'), future, future)
    const plan = await workspace.syncPlan('old', [], true)
    expect(plan.removed).toEqual(['a.txt'])
    expect(plan.kept).toEqual(['b.txt'])
  })
})

describe.runIf(windows)('process list and kill on the node (#9)', () => {
  it('lists processes with names and memory, ends one by name, and never Windows\' own or W-Link', async () => {
    const { link, bin } = await setup()
    const all = await listProcesses(bin)
    const me = all.processes.find(p => p.pid === process.pid)
    expect(me).toBeTruthy()
    expect(me!.memoryMB).toBeGreaterThan(5)
    expect(all.cores).toBeGreaterThan(0)
    // A uniquely named copy of ping, so nothing else on this PC is touched.
    const name = `wlinktest${process.pid}${Date.now() % 10000}.exe`
    const exe = join(temp(), name)
    copyFileSync('C:\\Windows\\System32\\PING.EXE', exe)
    const child = spawn(exe, ['-n', '60', '127.0.0.1'], { stdio: 'ignore', windowsHide: true })
    const exited = new Promise(resolve => child.once('exit', resolve))
    await new Promise(resolve => setTimeout(resolve, 500))
    const listed = await link.call<{ count: number, processes: Array<{ pid: number, name: string }> }>({ cmd: 'proc-list', name: name.slice(0, 12), via: 'claude' })
    expect(listed.processes.map(p => p.pid)).toContain(child.pid)
    const killed = await link.call<{ killed: Array<{ pid: number }>, refused: unknown[] }>({ cmd: 'proc-kill', name: name.replace(/\.exe$/, ''), via: 'claude' })
    expect(killed.killed.map(k => k.pid)).toEqual([child.pid])
    await exited
    const nothing = await link.call<{ note: string }>({ cmd: 'proc-kill', name, via: 'claude' })
    expect(nothing.note).toMatch(/No process named/)
    const refused = await link.call<{ killed: unknown[], refused: Array<{ error: string }> }>({ cmd: 'proc-kill', name: 'csrss.exe', via: 'claude' })
    expect(refused.killed).toEqual([])
    expect(refused.refused[0]!.error).toMatch(/part of Windows/)
    const self = await link.call<{ killed: unknown[], refused: Array<{ error: string }> }>({ cmd: 'proc-kill', pid: process.pid, via: 'claude' })
    expect(self.killed).toEqual([])
    expect(self.refused[0]!.error).toMatch(/W-Link itself/)
    expect(killRefusal({ pid: 4, name: 'System' }, [])).toMatch(/part of Windows/)
    expect(killRefusal({ pid: 1234, name: 'W-Link-Node-0.1.0.exe' }, [])).toMatch(/W-Link itself/)
    expect(killRefusal({ pid: 1234, name: 'my-game.exe' }, [])).toBeUndefined()
    expect((await killProcesses(bin, [999_999_999])).killed).toEqual([])
  }, 60_000)
})

describe('read-only system files (#13)', () => {
  it('allows program files under the Windows folder only', () => {
    const roots = ['C:\\Windows']
    expect(systemFileRefusal('C:\\Windows\\System32\\ntdll.dll', roots)).toBeUndefined()
    expect(systemFileRefusal('c:\\windows\\system32\\DriverStore\\FileRepository\\nv\\nvoglv64.DLL', roots)).toBeUndefined()
    expect(systemFileRefusal('C:\\Windows\\System32\\config\\SAM', roots)).toMatch(/Only program files/)
    expect(systemFileRefusal('C:\\Windows\\win.ini', roots)).toMatch(/Only program files/)
    expect(systemFileRefusal('C:\\Users\\someone\\secret.dll', roots)).toMatch(/under the Windows folder/)
    expect(systemFileRefusal('C:\\Windows\\..\\Users\\x.dll', roots)).toMatch(/under the Windows folder/)
    expect(systemFileRefusal('C:\\Windows', roots)).toMatch(/Only program files/)
    expect(systemFileRefusal('System32\\ntdll.dll', roots)).toMatch(/full local path/)
    expect(systemFileRefusal('\\\\server\\share\\Windows\\x.dll', roots)).toMatch(/full local path/)
  })

  it.runIf(windows)('reads ntdll.dll in chunks over the link, with its PE identity, and refuses other files', async () => {
    const { link } = await setup()
    const path = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'ntdll.dll')
    const first = await link.call<{ path: string, size: number, data: string, eof: boolean, pe: { timestamp: number, sizeOfImage: number, machine: string } }>({ cmd: 'sys-file-get', path, offset: 0, length: 4096, via: 'claude' })
    expect(first.size).toBe(statSync(path).size)
    expect(first.eof).toBe(false)
    expect(first.pe.machine).toBe('x64')
    expect(first.pe.sizeOfImage).toBeGreaterThan(first.size / 2)
    const direct = await readSystemFile(path, 0, 4096)
    expect(Buffer.from(first.data, 'base64').equals(direct.data)).toBe(true)
    expect(peIdentity(direct.data)).toEqual(first.pe)
    const tail = await link.call<{ eof: boolean, data: string }>({ cmd: 'sys-file-get', path, offset: first.size - 10, via: 'claude' })
    expect(tail.eof).toBe(true)
    expect(Buffer.from(tail.data, 'base64').length).toBe(10)
    await expect(link.call({ cmd: 'sys-file-get', path: 'C:\\Windows\\win.ini', offset: 0 })).rejects.toThrow(/Only program files/)
    await expect(link.call({ cmd: 'sys-file-get', path: join(tmpdir(), 'x.dll'), offset: 0 })).rejects.toThrow(/under the Windows folder/)
    await expect(link.call({ cmd: 'sys-file-get', path: 'C:\\Windows\\System32\\no-such-file-wlink.dll', offset: 0 })).rejects.toThrow(/no file/)
  })
})
