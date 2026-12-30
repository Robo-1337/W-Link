import type { NodeLink } from './node-link'
import type { SyncProgress } from './sync-client'
import type { DirEntry } from './workspace'

import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, readdir, rename, rm } from 'node:fs/promises'
import { basename, extname, join, resolve } from 'node:path'

import { errorMessage } from './errors'
import { ConnectionLost } from './file-stream'
import { pullPath, uploadFile } from './sync-client'
import { hashFile, isReservedPath, normalizeRelative } from './workspace'

/**
 * Files that a person sends, gets, and deletes by hand (the client's Files page). Unlike a sync, everything that was
 * picked goes, whatever a .gitignore says; nothing else is touched; and nothing on this PC is ever replaced.
 *
 * To cancel, close the link: every transfer uses a link of its own.
 */

/** Files moved at the same time. */
const parallel = 6

export interface ManualResult {
  files: number
  bytes: number
  seconds: number
  /** What did not go, and why. The others did. */
  failed: Array<{ path: string, error: string }>
  /** Folders of git's or W-Link's own that were left out. */
  leftOut: number
  /** Get: the files and folders in the chosen folder. */
  saved: string[]
}

export class Canceled extends Error {
  constructor() {
    super('Canceled.')
  }
}

const joined = (folder: string, name: string) => (folder ? `${folder}/${name}` : name)

/** A folder of a project on the node, without git's and W-Link's own bookkeeping. */
export async function listFolder(link: NodeLink, project: string, folder = ''): Promise<DirEntry[]> {
  const { entries } = await link.call<{ entries: DirEntry[] }>({ cmd: 'list', project, path: folder || undefined })
  // The names come from the node: only plain ones, never a way out of the folder.
  return entries.filter(entry => entry.name && !/[/\\]/.test(entry.name) && entry.name !== '.' && entry.name !== '..' && !isReservedPath(entry.name) && !/\.wlink-(?:part|tmp)$/.test(entry.name))
}

/** Every file under a folder on the node. */
async function filesBelow(link: NodeLink, project: string, folder: string): Promise<Array<{ path: string, size: number }>> {
  const out: Array<{ path: string, size: number }> = []
  const waiting = [folder]
  while (waiting.length) {
    const lists = await Promise.all(waiting.splice(0, parallel).map(async dir => ({ dir, entries: await listFolder(link, project, dir) })))
    for (const { dir, entries } of lists) {
      for (const entry of entries) {
        if (entry.type === 'dir')
          waiting.push(joined(dir, entry.name))
        else
          out.push({ path: joined(dir, entry.name), size: entry.size ?? 0 })
      }
    }
  }
  return out
}

/** `name`, or "name (2)" and so on, whichever `taken` does not have. */
export function freeName(name: string, taken: (name: string) => boolean): string {
  if (!taken(name))
    return name
  const ending = extname(name)
  const stem = name.slice(0, name.length - ending.length)
  for (let i = 2; ; i++) {
    const next = `${stem} (${i})${ending}`
    if (!taken(next))
      return next
  }
}

/** Which of these names are already in the node's folder (as Windows compares them). A folder that is not there has none. */
export async function namesThere(link: NodeLink, project: string, folder: string, paths: string[]): Promise<string[]> {
  const there = new Set((await listFolder(link, project, folder).catch(() => [])).map(entry => entry.name.toLowerCase()))
  return paths.map(path => basename(resolve(path))).filter(name => there.has(name.toLowerCase()))
}

async function each<T>(link: NodeLink, items: T[], work: (item: T) => Promise<void>, failed: (item: T, error: unknown) => void): Promise<void> {
  let next = 0
  let stop: unknown
  await Promise.all(Array.from({ length: Math.min(parallel, items.length) }, async () => {
    while (stop === undefined && next < items.length) {
      const item = items[next++]!
      try {
        await work(item)
      }
      catch (error) {
        // One file's trouble is that file's; without a connection, nothing else would get through either.
        if (link.closed || error instanceof ConnectionLost)
          stop ??= error
        else
          failed(item, error)
      }
    }
  }))
  if (link.closed)
    throw new Canceled()
  if (stop !== undefined)
    throw stop
}

/** Sends files and folders from this PC into a folder of a project. `keepBoth`: next to what is there, under a new name. */
export async function sendItems(link: NodeLink, project: string, folder: string, paths: string[], options: { keepBoth?: boolean, onProgress?: (p: SyncProgress) => void } = {}): Promise<ManualResult> {
  const started = Date.now()
  const result: ManualResult = { files: 0, bytes: 0, seconds: 0, failed: [], leftOut: 0, saved: [] }
  const taken = new Set(options.keepBoth ? (await listFolder(link, project, folder).catch(() => [])).map(entry => entry.name.toLowerCase()) : [])
  const files: Array<{ local: string, rel: string, size: number }> = []
  const walk = async (local: string, rel: string, top: boolean): Promise<void> => {
    if (link.closed)
      throw new Canceled()
    try {
      const info = await lstat(local)
      if (isReservedPath(basename(local)) && !top) {
        result.leftOut++
      }
      else if (info.isDirectory()) {
        for (const name of await readdir(local))
          await walk(join(local, name), `${rel}/${name}`, false)
      }
      else if (info.isFile()) {
        files.push({ local, rel, size: info.size })
      }
      else {
        // A link can lead anywhere, also back into the folder it is in.
        result.failed.push({ path: rel, error: 'a link, not a file' })
      }
    }
    catch (error) {
      if (error instanceof Canceled)
        throw error
      result.failed.push({ path: rel, error: errorMessage(error) })
    }
  }
  for (const path of paths) {
    const local = resolve(path)
    const wanted = basename(local)
    if (!wanted) {
      result.failed.push({ path, error: 'a whole drive cannot be sent: pick folders in it' })
      continue
    }
    const name = freeName(wanted, candidate => taken.has(candidate.toLowerCase()))
    taken.add(name.toLowerCase())
    await walk(local, joined(folder, name), true)
  }
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0)
  let moved = 0
  const report = (file: string, phase: SyncProgress['phase'] = 'transfer') => options.onProgress?.({ phase, file, done: result.files, total: files.length, bytes: moved, totalBytes })
  report('')
  await each(link, files, async (file) => {
    if (file.size > 64 * 2 ** 20)
      report(file.rel, 'check')
    const hash = await hashFile(file.local, () => link.closed)
    // As large as it is now: it can have grown since it was listed.
    const { size } = await lstat(file.local)
    let own = 0
    try {
      await uploadFile(link, project, file.rel, file.local, { path: file.rel, size, hash }, 'app', (n) => {
        own += n
        moved += n
        report(file.rel)
      }, { upload: true })
    }
    catch (error) {
      moved -= own
      throw error
    }
    result.files++
    result.bytes += size
    report(file.rel)
  }, (file, error) => result.failed.push({ path: file.rel, error: errorMessage(error) }))
  return { ...result, seconds: (Date.now() - started) / 1000 }
}

/** Renames, also when a virus scanner still looks at what just arrived. */
async function settle(from: string, to: string): Promise<void> {
  for (let left = 20; ; left--) {
    try {
      return await rename(from, to)
    }
    catch (error) {
      if (!left || !/^(?:EPERM|EBUSY|EACCES)$/.test((error as NodeJS.ErrnoException).code ?? ''))
        throw error
      await new Promise(done => setTimeout(done, 150))
    }
  }
}

/** Gets files and folders of a project into a folder on this PC, under a new name where one is taken. */
export async function getItems(link: NodeLink, project: string, folder: string, names: string[], targetDir: string, options: { onProgress?: (p: SyncProgress) => void } = {}): Promise<ManualResult> {
  const started = Date.now()
  const target = resolve(targetDir)
  const result: ManualResult = { files: 0, bytes: 0, seconds: 0, failed: [], leftOut: 0, saved: [] }
  const there = await listFolder(link, project, folder)
  const files: Array<{ path: string, size: number }> = []
  const folders: string[] = []
  for (const name of names) {
    const entry = there.find(e => e.name === name)
    if (!entry)
      result.failed.push({ path: name, error: 'not there any more' })
    else if (entry.type === 'file')
      files.push({ path: joined(folder, name), size: entry.size ?? 0 })
    else
      folders.push(name), files.push(...await filesBelow(link, project, joined(folder, name)))
  }
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0)
  let moved = 0
  const report = (file: string) => options.onProgress?.({ phase: 'transfer', file, done: result.files, total: files.length, bytes: moved, totalBytes })
  report('')
  // Everything lands in a folder of its own first, so nothing half is ever seen under its real name.
  await mkdir(target, { recursive: true })
  const landing = join(target, `.wlink-${randomBytes(6).toString('hex')}`)
  await mkdir(landing)
  try {
    for (const name of folders)
      await mkdir(join(landing, normalizeRelative(name)), { recursive: true })
    await each(link, files, async (file) => {
      const rel = normalizeRelative(file.path.slice(folder ? folder.length + 1 : 0))
      let own = 0
      try {
        const got = await pullPath(link, project, file.path, join(landing, ...rel.split('/').slice(0, -1)), { onProgress: (p) => {
          moved += p.bytes - own
          own = p.bytes
          report(rel)
        } })
        if (got.tooLarge?.length)
          throw new Error('larger than the file size limit')
        if (!got.received.length)
          throw new Error('nothing arrived')
        moved += got.bytes - own
        result.files++
        result.bytes += got.bytes
        report(rel)
      }
      catch (error) {
        moved -= own
        throw error
      }
    }, (file, error) => result.failed.push({ path: file.path, error: errorMessage(error) }))
    for (const name of await readdir(landing)) {
      const free = freeName(name, candidate => existsSync(join(target, candidate)))
      await settle(join(landing, name), join(target, free))
      result.saved.push(join(target, free))
    }
  }
  finally {
    await rm(landing, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {})
  }
  return { ...result, seconds: (Date.now() - started) / 1000 }
}

/** Moves files and folders of a project to W-Link's trash there (.wlink\trash in the project). */
export async function deleteItems(link: NodeLink, project: string, folder: string, names: string[]): Promise<{ removed: number, failed: ManualResult['failed'] }> {
  const failed: ManualResult['failed'] = []
  let removed = 0
  const there = await listFolder(link, project, folder)
  for (const name of names) {
    const path = joined(folder, name)
    const isFolder = there.find(entry => entry.name === name)?.type === 'dir'
    try {
      await link.call({ cmd: 'file-delete', project, path, folder: isFolder || undefined })
      removed++
    }
    catch (error) {
      if (!isFolder || !/is not a file/.test(errorMessage(error))) {
        failed.push({ path, error: errorMessage(error) })
        continue
      }
      // A node from before 2026-12-30 deletes files only: the folder's files go, and the empty folder stays.
      const files = await filesBelow(link, project, path)
      await each(link, files, async file => void await link.call({ cmd: 'file-delete', project, path: file.path }), (file, reason) => failed.push({ path: file.path, error: errorMessage(reason) }))
      failed.push({ path, error: 'its files are in the trash; the empty folder stays until W-Link Node there is updated' })
    }
  }
  return { removed, failed }
}

/** Makes a folder. False on an older node, which cannot: there, a folder comes with the first file sent into it. */
export async function createFolder(link: NodeLink, project: string, path: string): Promise<boolean> {
  const rel = normalizeRelative(path)
  try {
    await link.call({ cmd: 'folder-create', project, path: rel })
    return true
  }
  catch (error) {
    if (/^Unknown/i.test(errorMessage(error)))
      return false
    throw error
  }
}
