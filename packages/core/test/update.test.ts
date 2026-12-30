import type { UpdateInfo } from '../src/update'

import { Buffer } from 'node:buffer'
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { chunkBytes } from '../src/commands'
import { createIdentity } from '../src/identity'
import { NodeLink, pairWithNode } from '../src/node-link'
import { sendUpdate, UpdateHost } from '../src/update'
import { sealUpdate } from '../src/update-seal'
import { cleanup, removeTemp, startNode } from './helpers'

const dirs: string[] = []
const links: NodeLink[] = []
afterEach(async () => {
  links.splice(0).forEach(link => link.close())
  await cleanup()
  for (const dir of dirs.splice(0))
    removeTemp(dir)
})

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wlink-update-'))
  dirs.push(dir)
  return dir
}

/** A fake exe: "MZ" and random bytes, a little over two chunks long so the upload takes three requests. */
function fakeExe(bytes = chunkBytes * 2 + 12_345, head = 'MZ'): string {
  const file = join(temp(), 'W-Link-Node-test.exe')
  writeFileSync(file, Buffer.concat([Buffer.from(head, 'latin1'), randomBytes(bytes - head.length)]))
  return file
}

async function setup(switches: { enabled?: boolean, claude?: boolean, unavailable?: string, key?: string, build?: string } = {}) {
  const state = { enabled: switches.enabled ?? true, claude: switches.claude ?? false }
  const applied: UpdateInfo[] = []
  let rolledBack = 0
  const update = new UpdateHost({
    dir: temp(),
    enabled: () => state.enabled,
    unavailable: () => switches.unavailable,
    key: switches.key,
    build: switches.build,
    apply: async (info) => {
      applied.push(info)
      return 'Restarting'
    },
    rollback: async () => {
      rolledBack++
      return 'Going back'
    },
  })
  const node = await startNode({ update, claudeAccess: () => state.claude })
  update.options.audit = node.audit
  const pair = async (name: string) => {
    const identity = createIdentity(name)
    const { code } = node.pairing.open()
    const saved = await pairWithNode({ address: node.url, code, identity })
    const link = new NodeLink({ ...saved, url: saved.url! }, identity)
    links.push(link)
    return link
  }
  return { state, update, node, link: await pair('laptop'), pair, applied, rolledBack: () => rolledBack }
}

describe('node updates over the link', () => {
  it('refuses updates while the switch is off, from Claude without AI Access, and where the node cannot update', async () => {
    const { state, link } = await setup({ enabled: false })
    const exe = fakeExe(1000)
    await expect(sendUpdate(link, exe)).rejects.toThrow(/Updates are off/)
    state.enabled = true
    await expect(sendUpdate(link, exe, { via: 'claude' })).rejects.toThrow(/AI Access is off/)
    const other = await setup({ unavailable: 'Updates only work in the W-Link Node exe.' })
    await expect(sendUpdate(other.link, exe)).rejects.toThrow(/only work in the W-Link Node exe/)
  })

  it('receives an exe in chunks, checks it, and hands it to the updater', async () => {
    const { link, applied, node } = await setup()
    const exe = fakeExe()
    const progress: number[] = []
    const result = await sendUpdate(link, exe, { label: 'build 2', onProgress: p => progress.push(p.sent) })
    expect(result.message).toBe('Restarting')
    expect(progress).toHaveLength(3)
    expect(applied).toHaveLength(1)
    const original = readFileSync(exe)
    expect(applied[0]!.hash).toBe(createHash('sha256').update(original).digest('hex'))
    expect(applied[0]!.label).toBe('build 2')
    expect(readFileSync(applied[0]!.file).equals(original)).toBe(true)
    // A second apply while the first is under way is refused.
    await expect(sendUpdate(link, exe)).rejects.toThrow(/being applied/)
    await node.audit.flush()
    expect(readFileSync(node.store.path('audit.log'), 'utf8')).toMatch(/update-apply.*build 2/)
  })

  it('refuses a damaged upload, a non-exe, chunks out of order, and another device\'s upload', async () => {
    const { link, applied, pair } = await setup()
    const exe = fakeExe(5000)
    const data = readFileSync(exe)
    await link.call({ cmd: 'update-put', offset: 0, data: data.subarray(0, 4000).toString('base64') })
    await expect(link.call({ cmd: 'update-put', offset: 3000, data: data.subarray(3000).toString('base64') })).rejects.toThrow(/out of order/)
    await link.call({ cmd: 'update-put', offset: 4000, data: data.subarray(4000).toString('base64') })
    const other = await pair('stranger')
    await expect(other.call({ cmd: 'update-apply', size: 5000, hash: 'a'.repeat(64) })).rejects.toThrow(/No update was uploaded from this device/)
    await expect(link.call({ cmd: 'update-apply', size: 5000, hash: 'a'.repeat(64) })).rejects.toThrow(/damaged/)
    await expect(sendUpdate(link, fakeExe(3000, 'PK'))).rejects.toThrow(/not a Windows program/)
    expect(applied).toHaveLength(0)
  })

  it('takes only updates sealed with its builder\'s key, for exactly that exe, and none older than itself', async () => {
    const pair = () => generateKeyPairSync('ec', { namedCurve: 'P-256', publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
    const [mine, theirs] = [pair(), pair()]
    const { link, applied } = await setup({ key: mine.publicKey, build: '2026-12-29 10:00:00' })
    const sealed = (key: string, build: string, change: Record<string, unknown> = {}) => {
      const exe = fakeExe(5000)
      const seal = sealUpdate(key, { build, size: 5000, sha256: createHash('sha256').update(readFileSync(exe)).digest('hex') })
      writeFileSync(`${exe}.sig`, JSON.stringify({ ...seal, ...change }))
      return exe
    }
    await expect(sendUpdate(link, fakeExe(5000))).rejects.toThrow(/not signed/)
    await expect(sendUpdate(link, sealed(theirs.privateKey, '2026-12-30 10:00:00'))).rejects.toThrow(/another key/)
    await expect(sendUpdate(link, sealed(mine.privateKey, '2026-12-30 10:00:00', { build: '2027-01-01 10:00:00' }))).rejects.toThrow(/another key/)
    await expect(sendUpdate(link, sealed(mine.privateKey, '2026-12-28 10:00:00'))).rejects.toThrow(/older/)
    const swapped = sealed(mine.privateKey, '2026-12-30 10:00:00')
    writeFileSync(swapped, Buffer.concat([Buffer.from('MZ'), randomBytes(4998)]))
    await expect(sendUpdate(link, swapped)).rejects.toThrow(/belongs to another build/)
    expect(applied).toHaveLength(0)
    await sendUpdate(link, sealed(mine.privateKey, '2026-12-30 10:00:00'))
    expect(applied).toHaveLength(1)
  })

  it('asks the updater to roll back', async () => {
    const { link, rolledBack } = await setup()
    expect(await link.call({ cmd: 'update-rollback' })).toMatchObject({ applying: true, message: 'Going back' })
    expect(rolledBack()).toBe(1)
  })
})
