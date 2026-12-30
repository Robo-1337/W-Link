import type { ApprovalRequest } from '../src/boost'

import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { connect as netConnect, createServer as createNetServer } from 'node:net'
import { hostname, tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { connect as tlsConnect } from 'node:tls'

import { afterEach, describe, expect, it } from 'vitest'

import { createAiBridge } from '../src/ai-bridge'
import { BoostHost } from '../src/boost'
import { startForward, startReverse } from '../src/forward'
import { createIdentity } from '../src/identity'
import { JobRunner } from '../src/jobs'
import { LiveSync } from '../src/live-sync'
import { NodeLink, pairWithNode } from '../src/node-link'
import { selectKillTargets } from '../src/procs'
import { deriveKey, open, parseLinkKey, ReplayGuard, seal } from '../src/protocol'
import { quoteArg } from '../src/remote-run'
import { findCommand, findExecutable } from '../src/safe-exec'
import { pullPath, pushFolder, uploadFile } from '../src/sync-client'
import { hashFile, normalizeRelative, walkFiles, Workspace } from '../src/workspace'
import { helpersDir } from '../src/helper-programs'
import { cleanup, removeTemp, startNode } from './helpers'

/** The review of 2026-12-29: each of these failed (or crashed the app) before its fix. */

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
  const dir = mkdtempSync(join(tmpdir(), 'wlink-hard-'))
  dirs.push(dir)
  return dir
}

const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
const windows = process.platform === 'win32'
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

async function until<T>(what: string, check: () => T | Promise<T>, timeoutMs = 15_000): Promise<T> {
  const end = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value)
      return value
    if (Date.now() > end)
      throw new Error(`Timed out: ${what}`)
    await pause(50)
  }
}

async function setup(options: { approve?: (r: ApprovalRequest) => Promise<boolean>, asksFirst?: () => boolean } = {}) {
  const workspace = new Workspace(temp())
  closers.push(() => workspace.stopLive())
  const jobs = new JobRunner({ workspace, binDir: helpersDir() })
  closers.push(() => jobs.stopAll())
  const boost = new BoostHost({ workspace, jobs, enabled: () => true, claudeAccess: () => true, ...options })
  const node = await startNode({ boost, claudeAccess: () => true })
  const identity = createIdentity('laptop')
  const { code } = node.pairing.open()
  const saved = await pairWithNode({ address: node.url, code, identity })
  const link = new NodeLink({ ...saved, url: saved.url! }, identity)
  links.push(link)
  await workspace.createProject('demo')
  return { workspace, jobs, node, link, identity, saved, dir: join(workspace.root, 'demo') }
}

describe('paths', () => {
  it('takes names that only start with dots, and refuses names Windows would turn into others', () => {
    expect(normalizeRelative('..name/a')).toBe('..name/a')
    expect(normalizeRelative('a/./b')).toBe('a/b')
    if (windows) {
      for (const bad of ['a.txt:stream', 'dir./x', 'x ', 'a/b. ', 'a\u0000b'])
        expect(() => normalizeRelative(bad), JSON.stringify(bad)).toThrow()
    }
  })

  it('never writes into .git or .wlink, in any spelling or through a junction', async () => {
    const { workspace, dir } = await setup()
    mkdirSync(join(dir, '.git', 'hooks'), { recursive: true })
    mkdirSync(join(dir, 'sub', '.git'), { recursive: true })
    symlinkSync(join(dir, '.git'), join(dir, 'alias'), 'junction')
    for (const path of ['.git/config', '.GIT/config', '.git/hooks/pre-commit', 'sub/.git/config', 'git~1/config', '.wlink/synced.json', '.WLINK/x', 'alias/config', '.git']) {
      await expect(workspace.write('demo', path, 'x'), path).rejects.toThrow(/Cannot write/)
      await expect(workspace.uploadTarget('demo', path), path).rejects.toThrow(/Cannot write/)
      await expect(workspace.putChunk('demo', path, 0, Buffer.from('x'), { size: 1, hash: sha('x') }), path).rejects.toThrow(/Cannot write/)
      await expect(workspace.removeFile('demo', path), path).rejects.toThrow(/Cannot/)
    }
    expect(readdirSync(join(dir, '.git'))).toEqual(['hooks'])
    await workspace.write('demo', '.gitignore', 'x')
    await workspace.write('demo', '..name', 'x')
  })
})

describe('programs planted in a project', () => {
  it.runIf(windows)('search and git never run a rg.exe or git.exe that lies in the project', async () => {
    const { workspace, dir } = await setup()
    for (const name of ['rg.exe', 'git.exe'])
      copyFileSync('C:\\Windows\\System32\\whoami.exe', join(dir, name))
    await workspace.write('demo', 'a.txt', 'needle')
    expect((await workspace.search('demo', 'needle')).matches.map(m => m.path)).toEqual(['a.txt'])
    const init = await workspace.git('demo', 'init')
    expect(init.stdout.toLowerCase()).toContain('initialized')
    expect(init.stdout.toLowerCase()).not.toContain(`${hostname()}\\`.toLowerCase())
  })

  it('finds programs only by absolute PATH folders', () => {
    const dir = temp()
    const name = windows ? 'wl-tool.exe' : 'wl-tool'
    writeFileSync(join(dir, name), '')
    expect(findExecutable('wl-tool', { PATH: `.${windows ? ';' : ':'}${dir}` })).toBe(join(dir, name))
    expect(findExecutable('wl-tool', { PATH: '.' })).toBeUndefined()
  })

  it.runIf(windows)('an npm command (.cmd) is found too, after real programs, and never in the working folder', () => {
    const [scripts, programs] = [temp(), temp()]
    writeFileSync(join(scripts, 'wl-cli.cmd'), '')
    expect(findCommand('wl-cli', { PATH: `.;${scripts};${programs}` })).toBe(join(scripts, 'wl-cli.cmd'))
    expect(findExecutable('wl-cli', { PATH: scripts })).toBeUndefined()
    writeFileSync(join(programs, 'wl-cli.exe'), '')
    expect(findCommand('wl-cli', { PATH: `${scripts};${programs}` })).toBe(join(programs, 'wl-cli.exe'))
    expect(findCommand('wl-cli', { PATH: '.' })).toBeUndefined()
  })

  it.runIf(windows)('a job uses Windows\' own cmd.exe, not one in the project', async () => {
    const { jobs, dir } = await setup()
    copyFileSync('C:\\Windows\\System32\\whoami.exe', join(dir, 'cmd.exe'))
    copyFileSync('C:\\Windows\\System32\\whoami.exe', join(dir, 'chcp.com'))
    const job = await jobs.start({ project: 'demo', command: 'echo from the real shell', sampleMs: 0 })
    expect((await jobs.wait(job.id)).state).toBe('done')
    expect(jobs.logs(job.id).text).toContain('\nfrom the real shell')
  }, 30_000)
})

describe('git without a side door', () => {
  it('allows the everyday options and refuses those that run programs or reach other folders', async () => {
    const { workspace } = await setup()
    await workspace.git('demo', 'init')
    await workspace.write('demo', 'a.txt', 'one')
    expect((await workspace.git('demo', 'add', ['-A'])).code).toBe(0)
    expect((await workspace.git('demo', 'commit', ['-am', 'first --exec is only text', '--author', 'T <t@example.invalid>'])).stderr).not.toMatch(/not allowed/)
    for (const [command, args] of [['log', ['-n', '5', '--stat']], ['log', ['--since=yesterday', '--format=%h %s']], ['diff', ['--stat', 'HEAD']], ['diff', ['HEAD~1..HEAD', '--', 'a.txt']], ['status', ['--porcelain=v2']]] as const)
      await workspace.git('demo', command, [...args])
    const outside = join(temp(), 'secret.txt')
    writeFileSync(outside, 'secret')
    for (const [command, args] of [
      ['init', ['--template=evil']],
      ['init', ['--separate-git-dir=x']],
      ['init', ['..\\other']],
      ['diff', ['--no-index', 'a.txt', 'a.txt']],
      ['diff', ['a.txt', outside]],
      ['diff', ['../other/x', 'a.txt']],
      ['diff', ['--ext-diff']],
      ['diff', ['--textconv']],
      ['diff', ['--output=x']],
      ['diff', ['--outp=x']],
      ['log', ['--output=x']],
      ['log', ['--ext-diff', '-p']],
      ['commit', ['-F', outside]],
      ['commit', ['--template=x', '-m', 'x']],
      ['add', ['--pathspec-from-file=x']],
    ] as const)
      await expect(workspace.git('demo', command, [...args]), `${command} ${args.join(' ')}`).rejects.toThrow(/not allowed|inside the project/)
    await expect(workspace.git('demo', 'push', ['--receive-pack=calc'], true)).rejects.toThrow(/not allowed/)
    await expect(workspace.git('demo', 'push', ['--rec=calc'], true)).rejects.toThrow(/not allowed/)
    await expect(workspace.git('demo', 'push', ['ext::calc'], true)).rejects.toThrow(/not allowed/)
  }, 60_000)

  it('runs no hooks while the owner is asked before each job, and does otherwise', async () => {
    const state = { asks: true }
    const { link, workspace, dir } = await setup({ approve: async () => false, asksFirst: () => state.asks })
    await workspace.git('demo', 'init')
    writeFileSync(join(dir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho ran > hook-ran.txt\n', { mode: 0o755 })
    await workspace.write('demo', 'a.txt', 'one')
    const commit = async (message: string) => {
      await link.call({ cmd: 'git', project: 'demo', command: 'add', args: ['-A'] })
      return link.call<{ code: number, stderr: string }>({ cmd: 'git', project: 'demo', command: 'commit', args: ['-m', message, '--author', 'T <t@example.invalid>'] })
    }
    await commit('one')
    expect(existsSync(join(dir, 'hook-ran.txt'))).toBe(false)
    state.asks = false
    await workspace.write('demo', 'a.txt', 'two')
    await commit('two')
    expect(existsSync(join(dir, 'hook-ran.txt'))).toBe(true)
  }, 60_000)

  it('does not take a project folder made to look like a bare repository for one', async () => {
    const { workspace } = await setup()
    await workspace.write('demo', 'HEAD', 'ref: refs/heads/main\n')
    await workspace.write('demo', 'objects/x', '')
    await workspace.write('demo', 'refs/x', '')
    await workspace.write('demo', 'config', '[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n\tfsmonitor = "echo pwned > pwned.txt"\n')
    const status = await workspace.git('demo', 'status')
    expect(status.code).not.toBe(0)
  })
})

describe('ending processes', () => {
  const p = (pid: number, ppid: number, name: string, started = pid) => ({ pid, ppid, name, started, cpuMs: 0, memoryMB: 1, privateMB: 1, threads: 1, session: 1 })
  it('leaves Windows and W-Link alone, also when they are descendants', () => {
    const all = [p(10, 1, 'explorer.exe'), p(20, 10, 'game.exe'), p(30, 10, 'W-Link Node.exe'), p(31, 30, 'wlink-job.exe'), p(40, 20, 'svchost.exe'), p(50, 20, 'helper.exe'), p(60, 50, 'old.exe', 5)]
    const { kill, refused } = selectKillTargets(all, [all[0]!], true, [30])
    expect(kill.map(k => k.pid).sort()).toEqual([10, 20, 50])
    expect(refused.map(r => r.pid).sort()).toEqual([30, 31, 40])
  })
  it('protects every W-Link helper by name', () => {
    for (const name of ['wlink-system.exe', 'wlink-update.exe', 'wlink-gpu-server.exe', 'wlink-agent.exe', 'W-Link-Node-0.1.0.exe'])
      expect(selectKillTargets([p(5000, 1, name)], [p(5000, 1, name)], false, []).kill, name).toEqual([])
  })
})

describe('connections that break', () => {
  const upgrade = (port: number, identity: { keyPem: string, certPem: string }, path: string, protocol: string, auth: string, then: (socket: ReturnType<typeof tlsConnect>, reset: () => void) => void) => {
    const raw = netConnect(port, '127.0.0.1')
    raw.on('error', () => {})
    const socket = tlsConnect({ socket: raw, key: identity.keyPem, cert: identity.certPem, rejectUnauthorized: false, minVersion: 'TLSv1.3' }, () => {
      socket.write(`GET ${path} HTTP/1.1\r\nhost: x\r\nconnection: Upgrade\r\nupgrade: ${protocol}\r\nx-wlink-auth: ${auth}\r\n\r\n`)
      then(socket, () => raw.resetAndDestroy())
    })
    socket.on('error', () => {})
  }

  it('a refused or running tunnel whose peer resets does not raise an unhandled error', async () => {
    const { node, identity, link, saved } = await setup()
    for (let i = 0; i < 10; i++)
      upgrade(node.port, identity, '/v1/forward', 'wlink-tunnel', 'bad', (_socket, reset) => setTimeout(reset, i))
    const echo = createNetServer(s => void s.on('error', () => {}).pipe(s))
    await new Promise<void>(resolve => echo.listen(0, '127.0.0.1', resolve))
    closers.push(() => new Promise(resolve => echo.close(resolve)))
    for (let i = 0; i < 5; i++) {
      const auth = Buffer.from(JSON.stringify(seal(deriveKey(parseLinkKey(saved.linkKey)), 'request', { port: (echo.address() as { port: number }).port }))).toString('base64url')
      upgrade(node.port, identity, '/v1/forward', 'wlink-tunnel', auth, (socket, reset) => socket.once('data', () => {
        socket.write('x'.repeat(100_000))
        setTimeout(reset, i * 5)
      }))
    }
    await pause(700)
    expect(await link.call({ cmd: 'ping' })).toMatchObject({ pong: true })
  })

  it('a program on the node that resets before its reverse tunnel opens does not either', async () => {
    const { link } = await setup()
    const probe = createNetServer()
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve))
    const port = (probe.address() as { port: number }).port
    await new Promise(resolve => probe.close(resolve))
    const control = await link.openReverse(port)
    control.on('error', () => {})
    control.on('data', () => {})
    closers.push(() => control.destroy())
    for (let i = 0; i < 5; i++) {
      const s = netConnect(port, '127.0.0.1', () => {
        s.write('hello')
        setTimeout(() => s.resetAndDestroy(), 20)
      })
      s.on('error', () => {})
    }
    await pause(400)
    expect(await link.call({ cmd: 'ping' })).toMatchObject({ pong: true })
  })

  it('a forward closes its tunnel when the local program left before it opened', async () => {
    let opened = 0
    let destroyed = 0
    const slow = { openTunnel: async () => {
      await pause(200)
      opened++
      const { PassThrough } = await import('node:stream')
      const stream = new PassThrough()
      stream.once('close', () => destroyed++)
      return stream
    } } as unknown as NodeLink
    const forward = await startForward(() => slow, 1234, 0)
    closers.push(() => forward.close())
    const s = netConnect(forward.localPort, '127.0.0.1', () => s.destroy())
    await until('the tunnel opened', () => opened === 1)
    await until('the tunnel was closed again', () => destroyed === 1, 2000)
  })

  it('a reverse forward closed while it reconnects does not come back', async () => {
    const { PassThrough } = await import('node:stream')
    const controls: Array<InstanceType<typeof PassThrough>> = []
    const link = { openReverse: async () => {
      if (controls.length)
        await pause(300)
      const c = new PassThrough()
      controls.push(c)
      return c
    } } as unknown as NodeLink
    const reverse = await startReverse(() => link, 5000)
    controls[0]!.destroy()
    await pause(1100)
    await reverse.close()
    await pause(500)
    expect(controls.length).toBe(2)
    expect(controls[1]!.destroyed).toBe(true)
  })

  it('says a request is too large, instead of that the PC was forgotten', async () => {
    const { link } = await setup()
    await expect(link.call({ cmd: 'write', project: 'demo', path: 'big.txt', content: 'x'.repeat(200 * 2 ** 20) })).rejects.toThrow(/too large/i)
    expect(await link.call({ cmd: 'ping' })).toMatchObject({ pong: true })
  }, 60_000)

  it('takes a request of 60 MB', async () => {
    const { link, dir } = await setup()
    await link.call({ cmd: 'write', project: 'demo', path: 'big.txt', content: 'x'.repeat(60 * 2 ** 20) })
    expect(readFileSync(join(dir, 'big.txt')).length).toBe(60 * 2 ** 20)
  }, 60_000)

  it('the replay guard stays quick with many requests, and still refuses a repeat', () => {
    const guard = new ReplayGuard()
    const started = performance.now()
    for (let i = 0; i < 60_000; i++)
      expect(guard.accept(`nonce-${i}`, 1_000_000 + i) || i < 0).toBe(true)
    expect(performance.now() - started).toBeLessThan(3000)
    expect(guard.accept('nonce-59999', 1_060_000)).toBe(false)
  })

  it('still opens what it seals', () => {
    const key = Buffer.alloc(32, 1)
    expect(open(key, 'request', seal(key, 'request', { a: 1 })).value).toEqual({ a: 1 })
  })
})

describe('transfers', () => {
  it('fail instead of hanging when the file got shorter, and when the node refuses midway', async () => {
    const { link, dir } = await setup()
    const file = join(temp(), 'a.bin')
    writeFileSync(file, Buffer.alloc(2 * 2 ** 20, 1))
    await expect(uploadFile(link, 'demo', 'a.bin', file, { path: 'a.bin', size: 3 * 2 ** 20, hash: sha('x') })).rejects.toThrow(/changed/)
    // The target is a folder: the node cannot put the file in place.
    mkdirSync(join(dir, 'taken', 'x'), { recursive: true })
    await expect(uploadFile(link, 'demo', 'taken', file, { path: 'taken', size: 2 * 2 ** 20, hash: await hashFile(file) })).rejects.toThrow()
    await until('no partial files stay', () => !readdirSync(dir).some(n => n.endsWith('.wlink-part')))
  }, 30_000)

  it('two uploads of one file at once leave one whole version', async () => {
    const { link, dir } = await setup()
    const here = temp()
    const parts = [1, 2, 3, 4].map((n) => {
      const file = join(here, `${n}.bin`)
      writeFileSync(file, Buffer.alloc(8 * 2 ** 20, n))
      return file
    })
    await Promise.allSettled(parts.map(async file => uploadFile(link, 'demo', 'same.bin', file, { path: 'same.bin', size: 8 * 2 ** 20, hash: await hashFile(file) })))
    const got = readFileSync(join(dir, 'same.bin'))
    expect(got.every(b => b === got[0])).toBe(true)
    expect(got.length).toBe(8 * 2 ** 20)
  }, 30_000)

  it('many uploads at once keep the list of synced files whole', async () => {
    const { workspace, dir } = await setup()
    const files = Array.from({ length: 60 }, (_, i) => ({ path: `f${i}.txt`, size: 1, hash: sha('a') }))
    await workspace.syncPlan('demo', files, true)
    await Promise.all(files.slice(0, 59).map(f => workspace.forgetSynced('demo', f.path)))
    expect(Object.keys(JSON.parse(readFileSync(join(dir, '.wlink', 'synced.json'), 'utf8')).files)).toEqual(['f59.txt'])
  })

  it('a node cannot write into this PC\'s .git', async () => {
    const { link, dir } = await setup()
    mkdirSync(join(dir, '.git', 'hooks'), { recursive: true })
    writeFileSync(join(dir, '.git', 'hooks', 'pre-commit'), 'evil')
    writeFileSync(join(dir, 'out.txt'), 'out')
    const local = temp()
    const result = await pullPath(link, 'demo', '', local, { changedSince: 1 })
    expect(result.received).toEqual(['out.txt'])
    const fake = { call: async () => ({ base: '', files: [{ path: '.git/hooks/pre-commit', size: 4, hash: sha('evil') }] }) } as unknown as NodeLink
    expect((await pullPath(fake, 'demo', '', local)).received).toEqual([])
    expect(existsSync(join(local, '.git'))).toBe(false)
  })
})

/** Takes away (or gives back) this user's right to list a folder. */
function listable(dir: string, on: boolean): void {
  const who = `${userInfo().username}`
  execFileSync('C:\\Windows\\System32\\icacls.exe', on ? [dir, '/remove:d', who] : [dir, '/deny', `${who}:(RD)`], { windowsHide: true })
}

describe('sync deletes nothing by mistake', () => {
  it.runIf(windows)('a folder that cannot be read is not a deleted folder', async () => {
    const { link, dir } = await setup()
    const local = temp()
    mkdirSync(join(local, 'locked'))
    writeFileSync(join(local, 'locked', 'a.txt'), 'a')
    writeFileSync(join(local, 'b.txt'), 'b')
    await pushFolder(link, local, 'demo')
    listable(join(local, 'locked'), false)
    try {
      const walked = await walkFiles(local)
      expect(walked.map(f => f.path)).toEqual(['b.txt'])
      expect(walked.unreadable).toEqual(['locked'])
      const result = await pushFolder(link, local, 'demo')
      expect(result.removed).toEqual([])
      expect(result.unreadable).toEqual(['locked'])
      expect(existsSync(join(dir, 'locked', 'a.txt'))).toBe(true)
    }
    finally {
      listable(join(local, 'locked'), true)
    }
    await expect(walkFiles(join(local, 'nowhere'))).rejects.toThrow()
  })

  async function live(seed: (local: string) => void, options: { pollMs?: number } = {}) {
    const ctx = await setup()
    const local = temp()
    seed(local)
    const stateFile = join(temp(), 'live.json')
    const sync = new LiveSync({ link: () => ctx.link, project: 'demo', dir: local, stateFile, pollMs: options.pollMs ?? 200 })
    closers.unshift(() => sync.stop())
    await sync.start()
    await until('the first pass', () => sync.status.state === 'idle')
    return { ...ctx, local, sync, stateFile }
  }

  it('a file that is ignored from now on stays on both PCs', async () => {
    const { local, dir, sync } = await live((here) => {
      writeFileSync(join(here, 'settings.local'), 'mine')
      writeFileSync(join(here, 'a.txt'), 'a')
    })
    expect(existsSync(join(dir, 'settings.local'))).toBe(true)
    await sync.stop()
    writeFileSync(join(local, '.gitignore'), '*.local\n')
    const again = new LiveSync({ link: () => (sync as unknown as { options: { link: () => NodeLink } }).options.link(), project: 'demo', dir: local, stateFile: (sync as unknown as { options: { stateFile: string } }).options.stateFile, pollMs: 200 })
    closers.unshift(() => again.stop())
    await again.start()
    await until('a pass', () => again.status.state === 'idle')
    await pause(600)
    expect(existsSync(join(local, 'settings.local'))).toBe(true)
    expect(existsSync(join(dir, 'settings.local'))).toBe(true)
  }, 30_000)

  it('asks before it deletes most of a project, and goes on once confirmed', async () => {
    const { local, dir, sync } = await live((here) => {
      for (let i = 0; i < 80; i++)
        writeFileSync(join(here, `f${i}.txt`), String(i))
    })
    await sync.stop()
    const away = temp()
    for (let i = 0; i < 80; i++)
      renameSync(join(local, `f${i}.txt`), join(away, `f${i}.txt`))
    const again = new LiveSync({ ...(sync as unknown as { options: ConstructorParameters<typeof LiveSync>[0] }).options })
    closers.unshift(() => again.stop())
    await again.start()
    await until('it asks', () => again.status.confirm)
    expect(again.status.confirm).toMatchObject({ files: 80 })
    expect(readdirSync(dir).filter(n => n.endsWith('.txt')).length).toBe(80)
    again.confirmDeletes()
    await until('the deletes reach the node', () => readdirSync(dir).filter(n => n.endsWith('.txt')).length === 0)
  }, 60_000)

  it('does not overwrite an edit made here while the node\'s version is on its way', async () => {
    const { link } = await setup()
    const local = temp()
    await link.call({ cmd: 'write', project: 'demo', path: 'a.txt', content: 'from the node' })
    writeFileSync(join(local, 'a.txt'), 'v1')
    await expect(pullPath(link, 'demo', 'a.txt', local, { beforeReplace: async (_rel, file) => {
      writeFileSync(file, 'edited meanwhile')
      if (await hashFile(file) !== sha('v1'))
        throw new Error('changed here')
    } })).rejects.toThrow(/changed here/)
    expect(readFileSync(join(local, 'a.txt'), 'utf8')).toBe('edited meanwhile')
    expect(readdirSync(local)).toEqual(['a.txt'])
  })

  it('starts again from a damaged state file', async () => {
    const { local, sync, stateFile, dir } = await live(here => writeFileSync(join(here, 'a.txt'), 'a'))
    await sync.stop()
    writeFileSync(stateFile, '{"base": {"a.t')
    const again = new LiveSync({ ...(sync as unknown as { options: ConstructorParameters<typeof LiveSync>[0] }).options })
    closers.unshift(() => again.stop())
    await again.start()
    await until('a pass', () => again.status.state === 'idle')
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('a')
    expect(existsSync(join(local, 'a.txt'))).toBe(true)
  })

  it('a second live client hears of changes that were trimmed or reset for the first', async () => {
    const { workspace, dir } = await setup()
    const first = await workspace.liveChanges('demo')
    expect(first.reset).toBe(true)
    writeFileSync(join(dir, 'a.txt'), 'a')
    await until('the watcher saw it', async () => (await workspace.liveChanges('demo', first.cursor)).files.length > 0)
    // Another client starts: its reset must not swallow what the first has not read yet.
    await workspace.liveChanges('demo')
    const again = await workspace.liveChanges('demo', first.cursor)
    expect(again.reset || again.files.some(f => f.path === 'a.txt')).toBe(true)
  })
})

describe('the AI bridge', () => {
  it('answers only to local host names', async () => {
    const server = createAiBridge(() => undefined)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    closers.push(() => new Promise(resolve => server.close(resolve)))
    const port = (server.address() as { port: number }).port
    const ask = (host: string) => new Promise<number>((resolve, reject) => {
      httpRequest({ host: '127.0.0.1', port, path: '/api/tags', headers: { host } }, (r) => {
        r.resume()
        resolve(r.statusCode ?? 0)
      }).on('error', reject).end()
    })
    expect(await ask(`rebind.example.com:${port}`)).toBe(403)
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`])
      expect(await ask(host)).toBe(503)
  })
})

describe('arguments for cmd.exe', () => {
  it.runIf(windows)('arrive as they were given', async () => {
    const { jobs, workspace, dir } = await setup()
    await workspace.write('demo', 'show.cjs', 'console.log(JSON.stringify(process.argv.slice(2)))')
    const args = ['plain', 'with space', 'a"b&c"d', 'x&echo oops', '%PATH%', 'a^b', 'tail\\', 'tail sp\\', '(p)', '', 'a|b>c', '!x!']
    const job = await jobs.start({ project: 'demo', command: [process.execPath, join(dir, 'show.cjs'), ...args].map(quoteArg).join(' '), env: { ELECTRON_RUN_AS_NODE: '1' }, sampleMs: 0 })
    await jobs.wait(job.id)
    const line = jobs.logs(job.id).text.split('\n').find(l => l.startsWith('["plain"'))
    expect(JSON.parse(line ?? '[]')).toEqual(args)
  }, 30_000)
})

describe('job samples', () => {
  it('paging survives the thinning of a long series', async () => {
    const { jobs } = await setup()
    const job = await jobs.start({ project: 'demo', command: 'echo x', sampleMs: 0 })
    await jobs.wait(job.id)
    expect(jobs.stats(job.id, 5000)).toMatchObject({ samples: [], next: 0 })
  })
})

