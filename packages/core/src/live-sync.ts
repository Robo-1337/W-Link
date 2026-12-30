import type { FSWatcher } from 'node:fs'

import type { NodeLink } from './node-link'
import type { HashedFile, LiveEntry } from './workspace'

import { watch } from 'node:fs'
import { lstat, mkdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'

import { errorMessage } from './errors'
import { isOverFileLimit } from './file-limit'
import { pullPath, uploadFile } from './sync-client'
import { hashFile, isReservedPath, isSyncIgnored, isUnder, metaDir, moveToTrash, normalizeRelative, walkFiles, writeWhole } from './workspace'

/**
 * Live sync: a local folder and a node project kept the same while both change, in both directions.
 *
 * Both sides watch their files. Every second (and soon after a local change) the client asks the node what changed
 * there (`live-changes`), and in the same request the current state of the files that changed here. Each path is then
 * compared three ways: here, on the node, and the last version both had (kept in a state file):
 *
 * - changed on one side only: copied to the other side, or deleted there;
 * - changed on both sides: this PC's version wins on the node, and the node's version is kept here as
 *   `name.node-conflict-<time>.ext` (a conflict event says so);
 * - deleted on one side and changed on the other: the changed one comes back.
 *
 * Deleted files are never lost: they go to `.wlink\trash` in the folder or project. Like Send files, sync honors
 * .gitignore, and never touches `.git` or `.wlink`.
 *
 * A file counts as deleted only when it is really gone. One that cannot be read now, or that .gitignore covers since
 * a moment ago, is left alone on both sides. When most of a project seems to be gone, sync stops and asks first.
 */

export interface LiveSyncStatus {
  state: 'starting' | 'syncing' | 'idle' | 'error' | 'stopped'
  /** Files both sides have. */
  files: number
  sent: number
  received: number
  deleted: number
  conflicts: number
  lastSync?: number
  /** The last thing that happened, for the window. */
  last?: string
  error?: string
  /** Left as they are on both sides: over a file size limit that this PC's or the node's owner set. */
  tooLarge?: string[]
  /** Sync waits for the person: this many files would be deleted there (see confirmDeletes). */
  confirm?: { files: number, of: number, where: 'node' | 'here' }
}

export interface LiveSyncEvent {
  kind: 'conflict' | 'error' | 'recovered'
  message: string
  path?: string
}

interface Saved { cursor?: string, base: Record<string, string> }

type Hash = string | undefined

const parallel = 4
/** From this many deletes in one pass on, and more than half of the project: ask first. */
const askFromDeletes = 50

/** A file changed here while its new version was on its way: compared again on the next pass, not an error. */
class ChangedMeanwhile extends Error {}

/** Whether something is at this path. True also when it cannot be looked at: only "not there" means gone. */
function isThere(path: string): Promise<boolean> {
  return lstat(path).then(() => true, (error: NodeJS.ErrnoException) => error.code !== 'ENOENT' && error.code !== 'ENOTDIR')
}

export class LiveSync {
  private base = new Map<string, string>()
  private cursor?: string
  private watcher?: FSWatcher
  private timer?: ReturnType<typeof setTimeout>
  private dirty = new Map<string, boolean>()
  private running = false
  private stopped = false
  private fullDue = true
  private lastFull = 0
  private readonly hashes = new Map<string, { size: number, mtimeMs: number, hash: string }>()
  private failing = false
  private readonly tooLarge = new Set<string>()
  /** A pass worked since the start: only then does a failure count as sync stopping (not a node still waking). */
  private worked = false
  /** The person said that a big delete is meant: the next pass may do it. */
  private deletesConfirmed = false
  readonly status: LiveSyncStatus = { state: 'starting', files: 0, sent: 0, received: 0, deleted: 0, conflicts: 0 }
  readonly dir: string

  constructor(private readonly options: {
    link: () => NodeLink | undefined
    project: string
    dir: string
    /** Where the last version both sides had is kept between runs. */
    stateFile: string
    onEvent?: (event: LiveSyncEvent) => void
    /** How often to ask the node for its changes (ms). */
    pollMs?: number
    /** How often to compare full file lists anyway, in case a change was missed (ms). */
    fullMs?: number
  }) {
    this.dir = resolve(options.dir)
  }

  async start(): Promise<void> {
    if (!(await stat(this.dir).catch(() => undefined))?.isDirectory())
      throw new Error(`"${this.options.dir}" is not a folder on this PC.`)
    // Without a readable state both sides are merged as at the first start: nothing is deleted, differences are kept twice.
    let saved: Partial<Saved> = {}
    try {
      saved = JSON.parse(await readFile(this.options.stateFile, 'utf8')) as Partial<Saved>
    }
    catch {}
    this.base = new Map(Object.entries(saved.base ?? {}))
    this.cursor = saved.cursor
    this.stopped = false
    this.fullDue = true
    this.watcher = watch(this.dir, { recursive: true }, (event, name) => {
      if (!name) {
        this.fullDue = true
      }
      else {
        const rel = String(name).split(sep).join('/')
        if (isReservedPath(rel) || /\.wlink-(?:part|tmp)$/.test(rel))
          return
        this.dirty.set(rel, event === 'rename' || !!this.dirty.get(rel))
      }
      this.schedule(300)
    })
    this.watcher.on('error', () => {
      this.fullDue = true
    })
    this.schedule(0)
  }

  async stop(): Promise<void> {
    this.stopped = true
    clearTimeout(this.timer)
    this.watcher?.close()
    this.watcher = undefined
    this.status.state = 'stopped'
    while (this.running)
      await new Promise(resolve => setTimeout(resolve, 50))
  }

  /** Runs a sync pass now (tests, and the window's "Sync now"). */
  async syncNow(): Promise<void> {
    clearTimeout(this.timer)
    while (this.running)
      await new Promise(resolve => setTimeout(resolve, 20))
    await this.pass()
  }

  /** The person confirmed the deletes sync asked about (status.confirm): the next pass makes them. */
  confirmDeletes(): void {
    this.deletesConfirmed = true
    this.fullDue = true
    this.schedule(0)
  }

  private schedule(ms: number) {
    if (this.stopped)
      return
    clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.pass(), ms)
  }

  private async pass(): Promise<void> {
    if (this.stopped || this.running)
      return
    this.running = true
    const dirty = this.dirty
    this.dirty = new Map()
    try {
      const link = this.options.link()
      if (!link)
        throw new Error('The node is not connected.')
      if (Date.now() - this.lastFull > (this.options.fullMs ?? 120_000))
        this.fullDue = true
      const answer = await link.call<{ cursor: string, reset: boolean, files: LiveEntry[] }>({ cmd: 'live-changes', project: this.options.project, cursor: this.fullDue ? undefined : this.cursor, check: [...dirty.keys()] })
      if (answer.reset || this.fullDue) {
        this.status.state = 'syncing'
        this.fullDue = false
        // Found again below, unless the limit was raised or the file went away.
        this.tooLarge.clear()
        try {
          await this.fullPass(link, answer.cursor)
        }
        catch (error) {
          this.fullDue = true
          throw error
        }
        this.lastFull = Date.now()
      }
      else {
        const node = new Map<string, Hash>()
        const paths = new Set<string>()
        for (const entry of answer.files) {
          if ('deleted' in entry) {
            // A folder that went away: everything both sides had under it.
            node.set(entry.path, undefined)
            paths.add(entry.path)
            for (const rel of this.base.keys()) {
              if (rel.startsWith(`${entry.path}/`)) {
                node.set(rel, undefined)
                paths.add(rel)
              }
            }
          }
          else {
            node.set(entry.path, entry.hash)
            paths.add(entry.path)
          }
        }
        const local = new Map<string, Hash>()
        for (const [rel, renamed] of dirty) {
          for (const [path, hash] of await this.localEntries(rel, renamed)) {
            local.set(path, hash)
            paths.add(path)
            // A local change the node was not asked about (inside a folder that moved in): it has what both had.
            if (!node.has(path))
              node.set(path, this.base.get(path))
          }
        }
        if (paths.size)
          this.status.state = 'syncing'
        await this.reconcile(link, answer.cursor, [...paths], async (rel) => {
          if (local.has(rel))
            return local.get(rel)
          return (await this.localEntries(rel, false)).get(rel)
        }, rel => (node.has(rel) ? node.get(rel) : this.base.get(rel)))
      }
      this.cursor = answer.cursor
      await this.save()
      this.status.state = 'idle'
      this.status.files = this.base.size
      this.status.tooLarge = this.tooLarge.size ? [...this.tooLarge].slice(0, 100) : undefined
      this.status.lastSync = Date.now()
      this.status.error = undefined
      this.status.confirm = undefined
      this.deletesConfirmed = false
      this.worked = true
      if (this.failing) {
        this.failing = false
        this.options.onEvent?.({ kind: 'recovered', message: `Live sync of ${this.options.project} works again.` })
      }
    }
    catch (error) {
      // The changes are tried again on the next pass.
      for (const [rel, renamed] of dirty)
        this.dirty.set(rel, renamed || !!this.dirty.get(rel))
      this.status.state = 'error'
      this.status.error = errorMessage(error)
      if (!this.failing && this.worked) {
        this.failing = true
        this.options.onEvent?.({ kind: 'error', message: `Live sync of ${this.options.project} stopped working: ${this.status.error}` })
      }
    }
    finally {
      this.running = false
      this.schedule(this.dirty.size ? 300 : this.options.pollMs ?? 1000)
    }
  }

  /** Both full file lists, compared with what both had: the first pass, and after anything may have been missed. */
  private async fullPass(link: NodeLink, cursor: string): Promise<void> {
    const local = new Map<string, Hash>()
    const found = await walkFiles(this.dir)
    for (const file of found)
      local.set(file.path, await this.hashOf(join(this.dir, ...file.path.split('/')), file.size, file.mtimeMs))
    const listing = await link.call<{ base: string, files: HashedFile[], unreadable?: string[] }>({ cmd: 'manifest', project: this.options.project })
    const node = new Map<string, Hash>(listing.files.map(f => [f.path, f.hash]))
    // What one side could not read is unknown, not gone: left for a later pass.
    const unknown = [...found.unreadable, ...listing.unreadable ?? []]
    const paths = [...new Set([...local.keys(), ...node.keys(), ...this.base.keys()])].filter(rel => !unknown.length || !isUnder(rel, unknown))
    await this.reconcile(link, cursor, paths, async rel => local.get(rel), rel => node.get(rel))
  }

  /** This PC's entries for a changed path: the file, a folder's files (when it moved in), or gone. */
  private async localEntries(rel: string, expandFolder: boolean): Promise<Map<string, Hash>> {
    const out = new Map<string, Hash>()
    const abs = join(this.dir, ...rel.split('/'))
    const info = await stat(abs).catch(async (error) => {
      if (await isThere(abs))
        throw error
      return undefined
    })
    if (!info) {
      out.set(rel, undefined)
      for (const known of this.base.keys()) {
        if (known.startsWith(`${rel}/`))
          out.set(known, undefined)
      }
      return out
    }
    if (await isSyncIgnored(this.dir, rel, info.isDirectory()))
      return out
    if (info.isFile()) {
      out.set(rel, await this.hashOf(abs, info.size, info.mtimeMs))
    }
    else if (info.isDirectory() && expandFolder) {
      for (const file of await walkFiles(abs))
        out.set(`${rel}/${file.path}`, await this.hashOf(join(abs, ...file.path.split('/')), file.size, file.mtimeMs))
    }
    return out
  }

  private async hashOf(abs: string, size: number, mtimeMs: number): Promise<string> {
    const cached = this.hashes.get(abs)
    if (cached && cached.size === size && cached.mtimeMs === mtimeMs)
      return cached.hash
    const hash = await hashFile(abs)
    this.hashes.set(abs, { size, mtimeMs, hash })
    return hash
  }

  /** The three-way decision for each path, then the copies and deletes it calls for, a few at a time. */
  private async reconcile(link: NodeLink, cursor: string, paths: string[], localOf: (rel: string) => Promise<Hash>, nodeOf: (rel: string) => Hash): Promise<void> {
    const work: Array<() => Promise<void>> = []
    const goneHere: Array<{ rel: string, hash: string }> = []
    const goneThere: Array<{ rel: string, hash: string }> = []
    for (const path of paths) {
      const rel = normalizeRelative(path)
      if (!rel || isReservedPath(rel))
        continue
      const l = await localOf(rel)
      const n = nodeOf(rel)
      const b = this.base.get(rel)
      const agree = (hash: Hash): void => {
        if (hash === undefined)
          this.base.delete(rel)
        else
          this.base.set(rel, hash)
      }
      if (l === n) {
        agree(l)
      }
      else if (l === b) {
        // Changed on the node only.
        if (n === undefined)
          goneThere.push({ rel, hash: b! })
        else
          work.push(() => this.pull(link, rel, l).then(() => agree(n)))
      }
      else if (n === b) {
        // Changed here only.
        if (l === undefined)
          goneHere.push({ rel, hash: b! })
        else
          work.push(() => this.push(link, rel).then(hash => agree(hash)))
      }
      else if (l === undefined) {
        // Deleted here, changed on the node: the node's version comes back.
        work.push(() => this.pull(link, rel, undefined).then(() => agree(n)))
      }
      else if (n === undefined) {
        // Deleted on the node, changed here: this version goes back.
        work.push(() => this.push(link, rel).then(hash => agree(hash)))
      }
      else {
        work.push(() => this.conflict(link, rel).then(hash => agree(hash)))
      }
    }
    const deleteThere = await this.reallyGoneHere(goneHere)
    const deleteHere = await this.reallyGoneThere(link, cursor, goneThere)
    for (const [list, where] of [[deleteThere, 'node'], [deleteHere, 'here']] as const) {
      if (list.length >= askFromDeletes && list.length > this.base.size / 2 && !this.deletesConfirmed) {
        this.status.confirm = { files: list.length, of: this.base.size, where }
        throw new Error(`${list.length} of ${this.base.size} files are gone ${where === 'node' ? 'here' : 'on the node'}. Sync waits before it deletes them ${where === 'node' ? 'on the node' : 'here'} too: confirm it, or put the files back.`)
      }
    }
    for (const { rel, hash } of deleteThere)
      work.push(() => this.deleteThere(link, rel, hash).then(() => void this.base.delete(rel)))
    for (const { rel, hash } of deleteHere)
      work.push(() => this.deleteHere(rel, hash).then(() => void this.base.delete(rel)))
    let next = 0
    let failed: unknown
    await Promise.all(Array.from({ length: Math.min(parallel, work.length) }, async () => {
      while (failed === undefined && next < work.length) {
        try {
          await work[next++]!()
        }
        catch (error) {
          // Settled on the next pass, which compares everything again.
          if (error instanceof ChangedMeanwhile)
            this.fullDue = true
          // Noted by the transfer; nothing changes on either side, and the next full comparison tries again.
          else if (isOverFileLimit(error))
            continue
          else
            failed ??= error
        }
      }
    }))
    if (failed !== undefined)
      throw failed
  }

  /** Of files that are not listed here any more, those that are gone. The others are there, but ignored from now on. */
  private async reallyGoneHere(list: Array<{ rel: string, hash: string }>): Promise<Array<{ rel: string, hash: string }>> {
    const gone = []
    for (const entry of list) {
      if (!await isThere(join(this.dir, ...entry.rel.split('/'))))
        gone.push(entry)
      else if (await isSyncIgnored(this.dir, entry.rel, false).catch(() => false))
        this.base.delete(entry.rel)
    }
    return gone
  }

  /** The same for the node: it is asked about each file, and says "deleted" only for those that are gone. */
  private async reallyGoneThere(link: NodeLink, cursor: string, list: Array<{ rel: string, hash: string }>): Promise<Array<{ rel: string, hash: string }>> {
    const gone = []
    for (let i = 0; i < list.length; i += 5000) {
      const part = list.slice(i, i + 5000)
      const answer = await link.call<{ reset: boolean, files: LiveEntry[] }>({ cmd: 'live-changes', project: this.options.project, cursor, check: part.map(entry => entry.rel) })
      if (answer.reset)
        throw new Error('The node started its change list anew. Comparing again.')
      // Anything else it tells here is not told again: a full comparison brings it.
      const asked = new Set(part.map(entry => entry.rel))
      if (answer.files.some(entry => !asked.has(entry.path)))
        this.fullDue = true
      const deleted = new Set(answer.files.filter(entry => 'deleted' in entry).map(entry => entry.path))
      const there = new Set(answer.files.filter(entry => !('deleted' in entry)).map(entry => entry.path))
      for (const entry of part) {
        // A folder that went away is told as one path.
        if (isUnder(entry.rel, deleted) && !there.has(entry.rel))
          gone.push(entry)
        else if (!there.has(entry.rel))
          this.base.delete(entry.rel)
      }
    }
    return gone
  }

  private async push(link: NodeLink, rel: string): Promise<string> {
    const abs = join(this.dir, ...rel.split('/'))
    const info = await stat(abs)
    const hash = await this.hashOf(abs, info.size, info.mtimeMs)
    await this.notingTooLarge(rel, () => uploadFile(link, this.options.project, rel, abs, { path: rel, size: info.size, hash }))
    this.status.sent++
    this.status.last = `Sent ${rel}`
    return hash
  }

  /** `expected`: this PC's version as it was compared (undefined: none). Another one now is not overwritten. */
  private async pull(link: NodeLink, rel: string, expected: Hash): Promise<void> {
    await this.fetch(link, rel, join(this.dir, ...dirname(rel).split('/').filter(p => p !== '.')), () => this.unchangedHere(rel, expected))
    this.status.received++
    this.status.last = `Received ${rel}`
  }

  /** Gets one file. A file size limit is an error here: the file did not come. */
  private fetch(link: NodeLink, rel: string, to: string, beforeReplace?: () => Promise<void>): Promise<void> {
    return this.notingTooLarge(rel, async () => {
      const result = await pullPath(link, this.options.project, rel, to, { beforeReplace })
      if (result.tooLarge)
        throw new Error(`"${rel}" is over the file size limit of this PC or the node.`)
    })
  }

  private async notingTooLarge(rel: string, move: () => Promise<void>): Promise<void> {
    try {
      await move()
      this.tooLarge.delete(rel)
    }
    catch (error) {
      if (isOverFileLimit(error))
        this.tooLarge.add(rel)
      throw error
    }
  }

  /** Throws when this PC's version is not the one that was compared. */
  private async unchangedHere(rel: string, expected: Hash): Promise<void> {
    const abs = join(this.dir, ...rel.split('/'))
    const now = await isThere(abs) ? await hashFile(abs) : undefined
    if (now !== expected)
      throw new ChangedMeanwhile(`${rel} changed here meanwhile.`)
  }

  private async deleteHere(rel: string, expected: string): Promise<void> {
    if (!await isThere(join(this.dir, ...rel.split('/'))))
      return
    await this.unchangedHere(rel, expected)
    await moveToTrash(this.dir, rel).catch((error) => {
      if ((error as { code?: string }).code !== 'ENOENT')
        throw error
    })
    this.status.deleted++
    this.status.last = `Deleted ${rel} here (in .wlink\\trash)`
  }

  private async deleteThere(link: NodeLink, rel: string, expected: string): Promise<void> {
    await link.call({ cmd: 'file-delete', project: this.options.project, path: rel, expect: expected }).catch((error) => {
      if (/changed on the node meanwhile/.test(errorMessage(error)))
        throw new ChangedMeanwhile(errorMessage(error))
      throw error
    })
    this.status.deleted++
    this.status.last = `Deleted ${rel} on the node (in its .wlink\\trash)`
  }

  /** Both sides changed the file: the node's version is kept here under a new name, and this version goes there. */
  private async conflict(link: NodeLink, rel: string): Promise<string> {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')
    const name = basename(rel)
    const ext = extname(name)
    const copy = `${name.slice(0, name.length - ext.length)}.node-conflict-${stamp}${ext}`
    const temp = join(this.dir, metaDir, 'conflict-download')
    await rm(temp, { recursive: true, force: true })
    await mkdir(temp, { recursive: true })
    await this.fetch(link, rel, temp)
    const target = join(this.dir, ...dirname(rel).split('/').filter(p => p !== '.'), copy)
    await rename(join(temp, name), target)
    const hash = await this.push(link, rel)
    this.status.conflicts++
    this.status.last = `Conflict in ${rel}: the node's version is ${copy}`
    this.options.onEvent?.({ kind: 'conflict', path: rel, message: `${rel} changed on both PCs. This PC's version is now on the node too; the node's version is kept here as ${copy}.` })
    return hash
  }

  private async save(): Promise<void> {
    const saved: Saved = { cursor: this.cursor, base: Object.fromEntries(this.base) }
    await writeWhole(this.options.stateFile, JSON.stringify(saved))
  }
}
