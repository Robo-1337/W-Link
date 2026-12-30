import { Buffer } from 'node:buffer'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

import { afterEach, describe, expect, it } from 'vitest'

import { helpersDir } from '../src/helper-programs'
import { BoostHost, createIdentity, JobRunner, NodeLink, pairWithNode, Workspace } from '../src/index'
import { createFolder, deleteItems, freeName, getItems, listFolder, namesThere, sendItems } from '../src/manual-files'
import { cleanup, removeTemp, startNode } from './helpers'

const dirs: string[] = []
const links: NodeLink[] = []
afterEach(async () => {
  for (const link of links.splice(0))
    link.close()
  await cleanup()
  for (const dir of dirs.splice(0))
    removeTemp(dir)
})
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wlink-manual-'))
  dirs.push(dir)
  return dir
}

async function setup() {
  const root = temp()
  const workspace = new Workspace(root)
  const boost = new BoostHost({ workspace, jobs: new JobRunner({ workspace, binDir: helpersDir() }), enabled: () => true, claudeAccess: () => true })
  const node = await startNode({ boost })
  const identity = createIdentity('laptop')
  const { code } = node.pairing.open()
  const saved = await pairWithNode({ address: node.url, code, identity })
  const link = () => {
    const made = new NodeLink({ ...saved, url: node.url }, identity)
    links.push(made)
    return made
  }
  await workspace.createProject('Files')
  return { root: join(root, 'Files'), link: link(), another: link }
}

describe('files sent and fetched by hand', () => {
  it('sends files and folders with everything in them, but not git\'s own folder', async () => {
    const { root, link } = await setup()
    const here = temp()
    mkdirSync(join(here, 'Trip', 'day 1', 'empty'), { recursive: true })
    mkdirSync(join(here, 'Trip', '.git'))
    writeFileSync(join(here, 'Trip', '.git', 'config'), 'x')
    // A sync would leave this out; a person who picked the folder wants it.
    writeFileSync(join(here, 'Trip', '.gitignore'), '*.jpg')
    writeFileSync(join(here, 'Trip', 'day 1', 'é photo.jpg'), 'picture')
    const big = randomBytes(3 * 2 ** 20 + 5)
    writeFileSync(join(here, 'big.bin'), big)
    writeFileSync(join(here, 'nothing.txt'), '')
    if (process.platform === 'win32')
      symlinkSync(here, join(here, 'Trip', 'loop'), 'junction')
    const seen: number[] = []
    const sent = await sendItems(link, 'Files', 'from me', [join(here, 'Trip'), join(here, 'big.bin'), join(here, 'nothing.txt'), join(here, 'gone.txt')], { onProgress: p => seen.push(p.bytes) })
    expect(sent.files).toBe(4)
    expect(sent.leftOut).toBe(1)
    expect(sent.failed.map(f => f.path).sort()).toEqual(process.platform === 'win32' ? ['from me/Trip/loop', 'from me/gone.txt'] : ['from me/gone.txt'])
    expect(readFileSync(join(root, 'from me', 'big.bin')).equals(big)).toBe(true)
    expect(readFileSync(join(root, 'from me', 'Trip', 'day 1', 'é photo.jpg'), 'utf8')).toBe('picture')
    expect(readFileSync(join(root, 'from me', 'nothing.txt')).length).toBe(0)
    expect(existsSync(join(root, 'from me', 'Trip', '.git'))).toBe(false)
    expect(seen.at(-1)).toBe(sent.bytes)
  }, 30_000)

  it('says which names are taken, and replaces or keeps both', async () => {
    const { root, link } = await setup()
    const here = temp()
    writeFileSync(join(here, 'a.txt'), 'one')
    await sendItems(link, 'Files', '', [join(here, 'a.txt')])
    writeFileSync(join(here, 'A.TXT'), 'two')
    expect(await namesThere(link, 'Files', '', [join(here, 'A.TXT'), join(here, 'b.txt')])).toEqual(['A.TXT'])
    expect(await namesThere(link, 'Files', 'not there', [join(here, 'A.TXT')])).toEqual([])
    await sendItems(link, 'Files', '', [join(here, 'a.txt')], { keepBoth: true })
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('one')
    expect(readFileSync(join(root, 'a (2).txt'), 'utf8')).toBe('two')
    await sendItems(link, 'Files', '', [join(here, 'a.txt')])
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('two')
    expect(freeName('x.tar.gz', n => n === 'x.tar.gz')).toBe('x.tar (2).gz')
  }, 30_000)

  it('gets files and whole folders, never over something that is here', async () => {
    const { root, link } = await setup()
    mkdirSync(join(root, 'out', 'deep', 'empty'), { recursive: true })
    writeFileSync(join(root, 'out', '.gitignore'), '*')
    writeFileSync(join(root, 'out', 'deep', 'result.bin'), Buffer.alloc(2 ** 20, 7))
    writeFileSync(join(root, 'note.txt'), 'theirs')
    const here = temp()
    writeFileSync(join(here, 'note.txt'), 'mine')
    const got = await getItems(link, 'Files', '', ['out', 'note.txt', 'missing'], here)
    expect(readFileSync(join(here, 'note.txt'), 'utf8')).toBe('mine')
    expect(readFileSync(join(here, 'note (2).txt'), 'utf8')).toBe('theirs')
    expect(readFileSync(join(here, 'out', 'deep', 'result.bin')).length).toBe(2 ** 20)
    expect(existsSync(join(here, 'out', '.gitignore'))).toBe(true)
    expect(got.failed).toEqual([{ path: 'missing', error: 'not there any more' }])
    expect(got.saved.map(p => p.slice(here.length + 1)).sort()).toEqual(['note (2).txt', 'out'])
    // From inside a folder: without the folders above.
    const inner = temp()
    await getItems(link, 'Files', 'out/deep', ['result.bin'], inner)
    expect(readdirSync(inner)).toEqual(['result.bin'])
  }, 30_000)

  it('stops a large file in the middle when it is canceled, and leaves nothing half', async () => {
    const { root, link, another } = await setup()
    const here = temp()
    writeFileSync(join(here, 'huge.bin'), Buffer.alloc(300 * 2 ** 20, 1))
    const sending = sendItems(link, 'Files', '', [join(here, 'huge.bin')], { onProgress: p => p.bytes > 20 * 2 ** 20 && link.close() })
    await expect(sending).rejects.toThrow('Canceled.')
    expect(existsSync(join(root, 'huge.bin'))).toBe(false)
    writeFileSync(join(root, 'huge.bin'), Buffer.alloc(300 * 2 ** 20, 1))
    const second = another()
    const target = temp()
    await expect(getItems(second, 'Files', '', ['huge.bin'], target, { onProgress: p => p.bytes > 20 * 2 ** 20 && second.close() })).rejects.toThrow('Canceled.')
    expect(readdirSync(target)).toEqual([])
  }, 60_000)

  it('makes folders and moves files and folders to the trash', async () => {
    const { root, link } = await setup()
    expect(await createFolder(link, 'Files', 'new/inside')).toBe(true)
    writeFileSync(join(root, 'new', 'inside', 'x.txt'), 'x')
    writeFileSync(join(root, 'y.txt'), 'y')
    expect((await listFolder(link, 'Files')).map(e => e.name)).toEqual(['new', 'y.txt'])
    expect(await deleteItems(link, 'Files', '', ['new', 'y.txt'])).toEqual({ removed: 2, failed: [] })
    expect((await listFolder(link, 'Files')).map(e => e.name)).toEqual([])
    const trash = join(root, '.wlink', 'trash')
    expect(readdirSync(trash).flatMap(stamp => readdirSync(join(trash, stamp))).sort()).toEqual(['new', 'y.txt'])
    for (const bad of ['../out', '.git', 'a/.wlink/b'])
      await expect(createFolder(link, 'Files', bad)).rejects.toThrow()
    await expect(link.call({ cmd: 'file-delete', project: 'Files', path: '', folder: true })).rejects.toThrow()
    await expect(link.call({ cmd: 'file-delete', project: 'Files', path: '.wlink', folder: true })).rejects.toThrow()
  }, 30_000)
})
