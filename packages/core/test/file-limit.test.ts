import { Buffer } from 'node:buffer'
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { BoostHost, checkRoom, createIdentity, JobRunner, limitBytes, LiveSync, NodeLink, pairWithNode, pullPath, pushFolder, sizeText, uploadFile, Workspace } from '../src/index'
import { helpersDir } from '../src/helper-programs'
import { hashFile } from '../src/workspace'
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
  const dir = mkdtempSync(join(tmpdir(), 'wlink-limit-'))
  dirs.push(dir)
  return dir
}

/** A node and a client; `limits` holds each side's own file size limit in bytes. */
async function setup() {
  const limits: { node?: number, client?: number } = {}
  const root = temp()
  const workspace = new Workspace(root)
  closers.push(() => workspace.stopLive())
  const jobs = new JobRunner({ workspace, binDir: helpersDir() })
  closers.push(() => jobs.stopAll())
  const boost = new BoostHost({ workspace, jobs, enabled: () => true, claudeAccess: () => true, maxFileBytes: () => limits.node })
  const node = await startNode({ boost, claudeAccess: () => true })
  const identity = createIdentity('laptop')
  const { code } = node.pairing.open()
  const saved = await pairWithNode({ address: node.url, code, identity })
  const link = new NodeLink({ ...saved, url: saved.url! }, identity)
  link.maxFileBytes = () => limits.client
  links.push(link)
  await link.call({ cmd: 'project-create', project: 'app' })
  return { limits, link, nodeDir: join(root, 'app') }
}

async function until(what: string, check: () => boolean): Promise<void> {
  const end = Date.now() + 15_000
  while (!check()) {
    if (Date.now() > end)
      throw new Error(`Timed out: ${what}`)
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

const KB = 1024
const big = 3 * 1024 * KB
const upload = async (link: NodeLink, path: string, file: string) => uploadFile(link, 'app', path, file, { path, size: statSync(file).size, hash: await hashFile(file) })

describe('hashing a file', () => {
  it('gives the SHA-256 of files of every length around its buffers', async () => {
    const file = join(temp(), 'f')
    for (const size of [0, 1, 4095, 4096, 4097, 4 * 2 ** 20 - 1, 4 * 2 ** 20, 4 * 2 ** 20 + 1, 13 * 2 ** 20 + 7]) {
      const data = randomBytes(size)
      writeFileSync(file, data)
      expect(await hashFile(file), String(size)).toBe(createHash('sha256').update(data).digest('hex'))
    }
  })
})

describe('file size limits', () => {
  it('there is none unless the owner sets one', () => {
    expect([undefined, 0, -1, Number.NaN, '5'].map(limitBytes)).toEqual([undefined, undefined, undefined, undefined, undefined])
    expect(limitBytes(1.5)).toBe(1.5 * 2 ** 20)
    expect([500, 1536, 5 * 2 ** 30, 2.5 * 2 ** 40].map(sizeText)).toEqual(['500 bytes', '1.5 KB', '5 GB', '2.5 TB'])
  })

  it.each(['client', 'node'] as const)('a limit of the %s: a sync leaves larger files out, both ways, says which, and removes nothing', async (side) => {
    const { limits, link, nodeDir } = await setup()
    const local = temp()
    writeFileSync(join(local, 'small.txt'), 'small')
    writeFileSync(join(local, 'big.bin'), Buffer.alloc(big, 1))
    expect((await pushFolder(link, local, 'app')).tooLarge).toBeUndefined()
    writeFileSync(join(local, 'small.txt'), 'small 2')
    writeFileSync(join(local, 'big.bin'), Buffer.alloc(big, 2))
    writeFileSync(join(local, 'middle.bin'), Buffer.alloc(200 * KB, 2))
    limits[side] = 100 * KB
    const sent = await pushFolder(link, local, 'app')
    expect([sent.sent, sent.tooLarge?.sort(), sent.removed]).toEqual([['small.txt'], ['big.bin', 'middle.bin'], []])
    // The version from before is still there.
    expect(readFileSync(join(nodeDir, 'big.bin'))[0]).toBe(1)
    const back = temp()
    const got = await pullPath(link, 'app', '', back)
    expect([got.received, got.tooLarge]).toEqual([['small.txt'], ['big.bin']])
    expect(readdirSync(back)).toEqual(['small.txt'])
    await expect(upload(link, 'one.bin', join(local, 'big.bin'))).rejects.toThrow(/"one\.bin" is 3 MB, over (?:this PC|the node)'s file size limit of 100 KB/)
    expect(existsSync(join(nodeDir, 'one.bin'))).toBe(false)
    if (side === 'node')
      await expect(link.call({ cmd: 'write', project: 'app', path: 'w.txt', content: 'x'.repeat(101 * KB) })).rejects.toThrow(/file size limit/)
    limits[side] = undefined
    expect((await pushFolder(link, local, 'app')).sent.sort()).toEqual(['big.bin', 'middle.bin'])
  })

  it('live sync leaves larger files alone on both sides, goes on with the others, and sends them once the limit is gone', async () => {
    const { limits, link, nodeDir } = await setup()
    const local = temp()
    limits.node = 100 * KB
    writeFileSync(join(local, 'big.bin'), Buffer.alloc(big, 1))
    writeFileSync(join(local, 'a.txt'), 'a')
    const sync = new LiveSync({ link: () => link, project: 'app', dir: local, stateFile: join(temp(), 'live.json'), pollMs: 100, fullMs: 500 })
    closers.unshift(() => sync.stop())
    await sync.start()
    await until('the small file', () => existsSync(join(nodeDir, 'a.txt')) && sync.status.state === 'idle')
    expect(sync.status.tooLarge).toEqual(['big.bin'])
    expect([existsSync(join(nodeDir, 'big.bin')), existsSync(join(local, 'big.bin')), sync.status.error]).toEqual([false, true, undefined])
    writeFileSync(join(nodeDir, 'other.bin'), Buffer.alloc(big, 1))
    writeFileSync(join(nodeDir, 'b.txt'), 'b')
    await until('the node\'s small file', () => existsSync(join(local, 'b.txt')) && !!sync.status.tooLarge?.includes('other.bin'))
    expect(existsSync(join(local, 'other.bin'))).toBe(false)
    limits.node = undefined
    await until('both large files', () => existsSync(join(nodeDir, 'big.bin')) && existsSync(join(local, 'other.bin')) && !sync.status.tooLarge)
  }, 40_000)

  it('a file that the drive has no room for is refused before it is sent', async () => {
    const { link, nodeDir } = await setup()
    await expect(checkRoom(temp(), 'huge.bin', 2 ** 52)).rejects.toThrow(/no room for "huge\.bin": it needs 4 PB/)
    await expect(link.openStream({ op: 'put', project: 'app', path: 'huge.bin', size: 2 ** 52, hash: '0'.repeat(64) })).rejects.toThrow(/no room/)
    expect(readdirSync(nodeDir).filter(name => name !== '.wlink')).toEqual([])
  })
})
