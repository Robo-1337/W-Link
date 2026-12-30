import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createIgnoreMatcher } from '../src/gitignore'
import { JobRunner } from '../src/jobs'
import { renderProfile } from '../src/profiles'
import { normalizeRelative, walkFiles, Workspace, WorkspaceError } from '../src/workspace'
import { helpersDir } from '../src/helper-programs'
import { removeTemp } from './helpers'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0))
    removeTemp(dir)
})

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wlink-ws-'))
  dirs.push(dir)
  return dir
}

async function workspaceWithProject() {
  const ws = new Workspace(temp())
  await ws.createProject('demo')
  return ws
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex')

describe('paths stay inside the project', () => {
  it('normalizes and refuses escapes', () => {
    expect(normalizeRelative('src\\a.ts')).toBe('src/a.ts')
    expect(normalizeRelative('./src/')).toBe('src')
    for (const bad of ['../x', 'a/../../x', 'C:\\Windows', '/etc/passwd', 'a//b', '\\\\server\\share'])
      expect(() => normalizeRelative(bad), bad).toThrow(WorkspaceError)
  })

  it('refuses bad project names and missing projects', async () => {
    const ws = await workspaceWithProject()
    await expect(ws.resolve('..')).rejects.toThrow(/valid project name/)
    await expect(ws.resolve('nope')).rejects.toThrow(/no project/)
    await expect(ws.createProject('a b')).rejects.toThrow(/valid project name/)
  })

  it('refuses a junction that leads outside the project', async () => {
    const ws = await workspaceWithProject()
    const outside = temp()
    writeFileSync(join(outside, 'secret.txt'), 'secret')
    symlinkSync(outside, join(ws.root, 'demo', 'link'), 'junction')
    await expect(ws.read('demo', 'link/secret.txt')).rejects.toThrow(/outside the project/)
    await expect(ws.write('demo', 'link/new.txt', 'x')).rejects.toThrow(/outside the project/)
  })
})

describe('files', () => {
  it('writes, reads by lines, lists, and edits exact text', async () => {
    const ws = await workspaceWithProject()
    await ws.write('demo', 'src/a.ts', 'one\ntwo\nthree\ntwo\n')
    expect((await ws.read('demo', 'src/a.ts', { offset: 2, limit: 2 })).content).toBe('two\nthree')
    expect(await ws.list('demo')).toEqual([{ name: 'src', type: 'dir' }])
    await expect(ws.edit('demo', 'src/a.ts', 'two', '2')).rejects.toThrow(/occurs 2 times/)
    await expect(ws.edit('demo', 'src/a.ts', 'four', '4')).rejects.toThrow(/not found/)
    expect(await ws.edit('demo', 'src/a.ts', 'one\ntwo', '1\n2')).toEqual({ path: 'src/a.ts', replacements: 1 })
    expect(await ws.edit('demo', 'src/a.ts', 'two', '2', true)).toEqual({ path: 'src/a.ts', replacements: 1 })
    expect((await ws.read('demo', 'src/a.ts')).content).toBe('1\n2\nthree\n2\n')
    // A replacement with $ signs is taken literally.
    await ws.edit('demo', 'src/a.ts', 'three', '$& $1')
    expect((await ws.read('demo', 'src/a.ts')).content).toContain('$& $1')
  })

  it('refuses to read binary files as text', async () => {
    const ws = await workspaceWithProject()
    writeFileSync(join(ws.root, 'demo', 'b.bin'), Buffer.from([1, 0, 2]))
    await expect(ws.read('demo', 'b.bin')).rejects.toThrow(/binary/)
  })

  it('searches with a regular expression and a glob', async () => {
    const ws = await workspaceWithProject()
    await ws.write('demo', 'a.ts', 'const answer = 42\n')
    await ws.write('demo', 'b.py', 'answer = 41\n')
    await ws.write('demo', '.gitignore', 'ignored/\n')
    await ws.write('demo', 'ignored/c.ts', 'answer\n')
    const all = await ws.search('demo', 'answer\\s*=')
    expect(all.matches.map(m => m.path).sort()).toEqual(['a.ts', 'b.py'])
    const ts = await ws.search('demo', 'answer', { glob: '*.ts' })
    expect(ts.matches.map(m => m.path)).toEqual(['a.ts'])
  })
})

describe('.gitignore', () => {
  it('handles folders, anchors, negation, and **', () => {
    const ignored = createIgnoreMatcher('node_modules/\n/dist\n*.log\n!keep.log\nbuild/**/tmp\n# comment\n')
    expect(ignored('node_modules', true)).toBe(true)
    expect(ignored('pkg/node_modules', true)).toBe(true)
    expect(ignored('dist', true)).toBe(true)
    expect(ignored('src/dist', true)).toBe(false)
    expect(ignored('a/b/x.log', false)).toBe(true)
    expect(ignored('keep.log', false)).toBe(false)
    expect(ignored('build/a/b/tmp', true)).toBe(true)
    expect(ignored('src/index.ts', false)).toBe(false)
  })

  it('applies nested .gitignore files relative to their folder', async () => {
    const dir = temp()
    mkdirSync(join(dir, 'pkg', 'out'), { recursive: true })
    mkdirSync(join(dir, '.git'))
    writeFileSync(join(dir, '.gitignore'), '*.tmp\n')
    writeFileSync(join(dir, 'pkg', '.gitignore'), 'out/\n')
    writeFileSync(join(dir, 'pkg', 'out', 'x.js'), 'x')
    writeFileSync(join(dir, 'pkg', 'a.js'), 'a')
    writeFileSync(join(dir, 'b.tmp'), 'b')
    writeFileSync(join(dir, '.git', 'HEAD'), 'ref')
    expect((await walkFiles(dir)).map(f => f.path)).toEqual(['.gitignore', 'pkg/.gitignore', 'pkg/a.js'])
  })
})

describe('sync on the node', () => {
  it('asks only for changed files, and removes only files that sync brought', async () => {
    const ws = await workspaceWithProject()
    const files = [{ path: 'a.txt', size: 1, hash: sha('a') }, { path: 'b.txt', size: 1, hash: sha('b') }]
    expect((await ws.syncPlan('demo', files, true)).need).toEqual(['a.txt', 'b.txt'])
    for (const [name, text] of [['a.txt', 'a'], ['b.txt', 'b']] as const)
      await ws.putChunk('demo', name, 0, Buffer.from(text), { size: 1, hash: sha(text) })
    await ws.write('demo', 'out/build.js', 'made on the node')
    expect((await ws.syncPlan('demo', files, true)).need).toEqual([])
    // b.txt is gone on the client: removed. out/build.js was never synced: kept.
    const plan = await ws.syncPlan('demo', [files[0]!], true)
    expect(plan.removed).toEqual(['b.txt'])
    expect((await ws.manifest('demo')).map(f => f.path)).toEqual(['a.txt', 'out/build.js'])
  })

  it('adds to the synced list when nothing is removed, and keeps hashes across a restart', async () => {
    const root = temp()
    const ws = new Workspace(root)
    await ws.createProject('demo')
    const a = { path: 'a.txt', size: 1, hash: sha('a') }
    const b = { path: 'b.txt', size: 1, hash: sha('b') }
    await ws.syncPlan('demo', [a], true)
    await ws.putChunk('demo', 'a.txt', 0, Buffer.from('a'), a)
    // A second sync of one more file that removes nothing (--keep): a.txt stays in the list.
    await ws.syncPlan('demo', [b], false)
    await ws.putChunk('demo', 'b.txt', 0, Buffer.from('b'), b)
    // Since 2026-12-22 each path with the hash the sync sent (a later sync removes a vanished file only while it has it).
    expect(JSON.parse(readFileSync(join(root, 'demo', '.wlink', 'synced.json'), 'utf8'))).toEqual({ version: 2, files: { 'a.txt': a.hash, 'b.txt': b.hash } })
    // A full sync now plans nothing, and its hashes are saved for the next start.
    expect((await ws.syncPlan('demo', [a, b], true)).need).toEqual([])
    const saved = JSON.parse(readFileSync(join(root, 'demo', '.wlink', 'hashes.json'), 'utf8')) as Record<string, [number, number, string]>
    expect(saved['a.txt']?.[2]).toBe(sha('a'))
    // A restarted node (a new Workspace) plans the same from the saved hashes.
    expect((await new Workspace(root).syncPlan('demo', [a, b], true)).need).toEqual([])
  })

  it('assembles chunks and rejects a damaged upload', async () => {
    const ws = await workspaceWithProject()
    await ws.putChunk('demo', 'big.bin', 0, Buffer.from('hello '))
    await expect(ws.putChunk('demo', 'big.bin', 3, Buffer.from('x'))).rejects.toThrow(/out of order/)
    await ws.putChunk('demo', 'big.bin', 6, Buffer.from('world'), { size: 11, hash: sha('hello world') })
    expect((await ws.read('demo', 'big.bin')).content).toBe('hello world')
    await expect(ws.putChunk('demo', 'c.txt', 0, Buffer.from('abc'), { size: 3, hash: sha('abd') })).rejects.toThrow(/damaged/)
    await expect(ws.putChunk('demo', '.wlink/synced.json', 0, Buffer.from('[]'), { size: 2, hash: sha('[]') })).rejects.toThrow(/Cannot write/)
  })
})

describe('job profiles', () => {
  it('fills templates and refuses quotes inside quoted fields', () => {
    expect(renderProfile('blender', { scene: 'shot 1.blend' }).command).toBe('blender -b "shot 1.blend" -E CYCLES -o //out/frame_#### -a -- --cycles-device OPTIX')
    expect(renderProfile('ffmpeg-nvenc', { input: 'in.mp4' }).command).toContain('-c:v hevc_nvenc -preset p5 -cq 23')
    expect(() => renderProfile('blender', { scene: 'a" & del *' })).toThrow(/quotes/)
    expect(() => renderProfile('ffmpeg-nvenc', { input: 'a.mp4', quality: '23 & calc' })).toThrow(/Quality/)
  })
})

/** Whether a process whose command line contains `marker` is running. */
function processRunning(marker: string): boolean {
  const out = execFileSync('powershell', ['-NoProfile', '-Command', `@(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${marker}*' -and $_.Name -eq 'PING.EXE' }).Count`], { encoding: 'utf8', windowsHide: true })
  return Number(out.trim()) > 0
}

describe('jobs', () => {
  async function runner() {
    const ws = await workspaceWithProject()
    return { ws, jobs: new JobRunner({ workspace: ws, binDir: helpersDir() }) }
  }

  it('runs a command in the project, streams its log, and reports the exit code', async () => {
    const { jobs } = await runner()
    const negative = await jobs.start({ project: 'demo', command: 'exit -40' })
    expect((await jobs.wait(negative.id)).exitCode).toBe(-40)
    const job = await jobs.start({ project: 'demo', command: 'echo hello & echo ünïcode & exit 3' })
    const ended = await jobs.wait(job.id)
    expect(ended.state).toBe('failed')
    expect(ended.exitCode).toBe(3)
    expect(ended.jobObject).toBe(true)
    const log = jobs.logs(job.id)
    expect(log.text).toContain('hello')
    expect(log.text).toContain('ünïcode')
    expect(log.done).toBe(true)
    const tail = jobs.logs(job.id, log.offset)
    expect(tail.text).toBe('')
  })

  it('runs the NVENC profile\'s command line even when out/ already exists', async () => {
    const { ws, jobs } = await runner()
    await ws.write('demo', 'out/old.txt', 'x')
    // The profile's shell structure, with echo in place of ffmpeg.
    const { command } = renderProfile('ffmpeg-nvenc', { input: 'in.mp4' })
    const job = await jobs.start({ project: 'demo', command: command.replace(/ffmpeg .*/, 'echo transcoding') })
    await jobs.wait(job.id)
    expect(jobs.logs(job.id).text).toContain('transcoding')
  })

  it('refuses a working folder outside the project', async () => {
    const { jobs } = await runner()
    await expect(jobs.start({ project: 'demo', command: 'dir', cwd: '..' })).rejects.toThrow(/inside the project/)
  })

  it('cancel ends the whole tree, even a grandchild whose parent already exited', async () => {
    const { jobs } = await runner()
    const marker = `127.0.0.${Math.floor(Math.random() * 200) + 20}`
    // PowerShell starts a ping and exits at once, so that ping has no living parent: taskkill /T could not find it.
    const command = `powershell -NoProfile -Command "Start-Process -WindowStyle Hidden ping -ArgumentList '-n','300','${marker}'" & ping -n 300 127.0.0.1 >nul`
    const job = await jobs.start({ project: 'demo', command })
    let seen = false
    for (let i = 0; i < 40 && !seen; i++) {
      await new Promise(resolve => setTimeout(resolve, 250))
      seen = processRunning(marker)
    }
    expect(seen).toBe(true)
    const canceled = await jobs.cancel(job.id)
    expect(canceled.state).toBe('canceled')
    await new Promise(resolve => setTimeout(resolve, 500))
    expect(processRunning(marker)).toBe(false)
  }, 60_000)

  it('stops a job at its timeout, and Stop all cancels queued jobs too', async () => {
    const { jobs } = await runner()
    const slow = await jobs.start({ project: 'demo', command: 'ping -n 30 127.0.0.1 >nul', timeoutSec: 1 })
    expect((await jobs.wait(slow.id)).state).toBe('timeout')
    const a = await jobs.start({ project: 'demo', command: 'ping -n 30 127.0.0.1 >nul' })
    const b = await jobs.start({ project: 'demo', command: 'ping -n 30 127.0.0.1 >nul' })
    const c = await jobs.start({ project: 'demo', command: 'ping -n 30 127.0.0.1 >nul' })
    await new Promise(resolve => setTimeout(resolve, 500))
    expect(jobs.get(c.id)?.state).toBe('queued')
    expect(await jobs.stopAll()).toBe(3)
    expect([a, b, c].map(j => jobs.get(j.id)?.state)).toEqual(['canceled', 'canceled', 'canceled'])
  }, 60_000)
})
