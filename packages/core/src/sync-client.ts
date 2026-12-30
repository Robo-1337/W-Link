import type { LinkRequest } from './commands'
import type { NodeLink } from './node-link'
import type { HashedFile } from './workspace'

import process from 'node:process'

import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import { chunkBytes } from './commands'
import { errorMessage } from './errors'
import { checkFileLimit, checkRoom, isOverFileLimit } from './file-limit'
import { ConnectionLost, FileReceiver, readLine, sendFile } from './file-stream'
import { getPieces, piecesFrom, putPieces } from './file-pieces'
import { streamOffset } from './node-link'
import { hashFile, isReservedPath, normalizeRelative, walkFiles } from './workspace'

/**
 * Content-hash sync between a folder on the client PC and a project on the node.
 * Files are hashed locally (honoring .gitignore); only new or changed files cross the network, in 2 MB chunks,
 * and each file's hash is checked on arrival.
 */

export interface SyncProgress {
  /** `check`: hashing the local files first; `transfer`: sending or receiving. */
  phase: 'check' | 'transfer'
  file: string
  /** Files sent or received so far, of `total`. */
  done: number
  total: number
  /** Bytes so far, of `totalBytes`. */
  bytes: number
  totalBytes: number
}

export interface PushResult {
  project: string
  files: number
  sent: string[]
  /** Left out: over a file size limit that this PC's or the node's owner set. */
  tooLarge?: string[]
  bytes: number
  unchanged: number
  removed: string[]
  /** Files the node kept although an earlier sync sent them: they changed on the node, or `keep` matched them. */
  kept?: string[]
  seconds: number
  /** Local files hashed now; the rest came from the hash cache (same size and modified time as last time). */
  hashed?: number
  /** Seconds spent finding and hashing the local files. */
  checkSeconds?: number
  /** Local folders and files that could not be read: nothing was removed on the node in that case. */
  unreadable?: string[]
}

/** Hashes every file of a local folder (honoring .gitignore). */
/**
 * One sync request. A node that says "Too many requests" refused it without doing it, so it is sent again after a
 * pause, for up to two minutes: a big project's sync should slow down, not fail halfway.
 */
async function call<T>(link: NodeLink, request: LinkRequest): Promise<T> {
  for (let wait = 500, waited = 0; ; waited += wait, wait = Math.min(wait * 2, 8000)) {
    try {
      return await link.call<T>(request)
    }
    catch (error) {
      if (!/Too many requests/.test(errorMessage(error)) || waited > 120_000)
        throw error
      await new Promise(resolve => setTimeout(resolve, wait))
    }
  }
}

/** Files moved at the same time by Send files and Get files. */
const parallelFiles = 8
/** Files this large or larger go as a raw stream (one connection each); smaller ones in a few sealed requests. */
const streamFrom = 512 * 1024
/** Links whose node has no /v1/stream (an older W-Link Node): they use chunks only. */
const noStreams = new WeakSet<NodeLink>()

/** Whether the node refused a stream because it has none (an older node): then chunks are used instead. */
function streamsMissing(link: NodeLink, error: unknown): boolean {
  const status = (error as { status?: number }).status
  if (status === 401 || status === 404) {
    noStreams.add(link)
    return true
  }
  return false
}

/**
 * Does `work` again when the connection broke under it, until it is through or `link.patienceMs` went by without
 * getting any further: a node that restarts, or Wi-Fi that is gone for a moment, must not cost a long transfer.
 */
async function outlastingBreaks(link: NodeLink, progress: () => number, work: () => Promise<void>): Promise<void> {
  let best = progress()
  let since = Date.now()
  let wait = 250
  for (;;) {
    const began = Date.now()
    try {
      return await work()
    }
    catch (error) {
      if (!(error instanceof ConnectionLost) || link.closed)
        throw error
      if (progress() > best) {
        best = progress()
        since = began
        wait = 250
      }
      if (Date.now() - since > link.patienceMs)
        throw error
    }
    await new Promise(resolve => setTimeout(resolve, wait))
    wait = Math.min(wait * 2, 5000)
  }
}

/** Sends one file as a raw stream. Resolves once the node checked and stored it. */
async function putStream(link: NodeLink, project: string, rel: string, abs: string, file: HashedFile, via: 'app' | 'claude' | undefined, onBytes: (n: number) => void, upload?: boolean): Promise<void> {
  // Over every connection at once, when there are several.
  const list = file.size >= piecesFrom ? await link.paths?.ready() : undefined
  if (list && list.length > 1)
    return link.paths!.inTurn(() => putPieces(link.paths!, list, link.patienceMs, { project, path: rel, size: file.size, hash: file.hash, upload: upload || undefined, via }, abs, onBytes))
  const resume = randomUUID()
  /** Bytes counted for the progress bar, and bytes the node has for sure. */
  let counted = 0
  let kept = 0
  let nodeKeeps = false
  await outlastingBreaks(link, () => kept, async () => {
    const socket = await link.openStream({ op: 'put', project, path: rel, size: file.size, hash: file.hash, via, upload: upload || undefined, resume })
    // The connection can fail at any moment, also after its answer: never without someone listening.
    socket.on('error', () => {})
    try {
      nodeKeeps = streamOffset(socket) !== undefined
      const from = streamOffset(socket) ?? 0
      kept = Math.max(kept, from)
      onBytes(from - counted)
      counted = from
      const answer = readLine(socket)
      // Exactly the bytes that were hashed: a file that grew meanwhile sends no more, and one that shrank is an error.
      const sent = sendFile(socket, abs, from, file.size, (n) => {
        counted += n
        onBytes(n)
      }).catch((error) => {
        // The node answers before everything was sent only to refuse, and hangs up: then its answer is the error.
        if (error instanceof ConnectionLost)
          return
        throw /^The file changed/.test(errorMessage(error)) ? new Error(`"${rel}" changed while it was being sent. Try again.`) : error
      })
      // Only one of the two is waited for in the end.
      answer.catch(() => {})
      sent.catch(() => {})
      const first = await Promise.race([answer, sent])
      const reply = JSON.parse((first ?? await answer).line) as { ok: boolean, error?: string }
      if (!reply.ok)
        throw new Error(reply.error ?? `"${rel}" was not stored.`)
    }
    finally {
      socket.destroy()
    }
  }).catch(async (error) => {
    // Given up: the node need not wait for the rest.
    if (nodeKeeps && !link.closed)
      await link.openStream({ op: 'put', project, path: rel, size: file.size, hash: file.hash, resume, cancel: true, via }).then(socket => socket.destroy(), () => {})
    throw error
  })
}

/** Receives one file as a raw stream into `partial`. Returns its SHA-256. */
async function getStream(link: NodeLink, project: string, remote: string, partial: string, expect: { bytes: number, files: number } | undefined, via: 'app' | 'claude' | undefined, onBytes: (n: number) => void, size = 0): Promise<string> {
  const list = size >= piecesFrom ? await link.paths?.ready() : undefined
  if (list && list.length > 1)
    return link.paths!.inTurn(() => getPieces(link.paths!, list, link.patienceMs, { project, path: remote, expect, via }, partial, onBytes))
  let receiver: FileReceiver | undefined
  try {
    await outlastingBreaks(link, () => receiver?.offset ?? 0, async () => {
      const from = receiver?.offset ?? 0
      const socket = await link.openStream({ op: 'get', project, path: remote, size: 0, expect: from ? undefined : expect, offset: from || undefined, via })
      socket.on('error', () => {})
      try {
        const { line, rest } = await readLine(socket)
        const { size, offset = 0 } = JSON.parse(line) as { size: number, offset?: number }
        if (!receiver) {
          await checkRoom(dirname(partial), remote, size)
          receiver = await FileReceiver.open(partial, size)
        }
        else if (receiver.size !== size) {
          throw new Error(`"${remote}" changed on the node while it was downloading. Try again.`)
        }
        else if (offset !== from) {
          // An older node, or an Android one: from the beginning.
          onBytes(-from)
          await receiver.restart()
        }
        await receiver.receive(socket, rest, onBytes)
      }
      finally {
        socket.destroy()
      }
    })
    return await receiver!.finish()
  }
  finally {
    await receiver?.close()
  }
}

/** Runs `work` on every item, at most `limit` at a time. The first failure stops new work and is thrown. */
async function eachConcurrently<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  let failed: unknown
  const worker = async () => {
    while (failed === undefined && next < items.length) {
      const item = items[next++]!
      try {
        await work(item)
      }
      catch (error) {
        failed ??= error
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  if (failed !== undefined)
    throw failed
}

/** Where a folder's hash cache lives in `cacheDir`: one file per folder, named by its full path. */
export function hashCacheFile(cacheDir: string, dir: string): string {
  return join(cacheDir, `${createHash('sha256').update(resolve(dir).toLowerCase()).digest('hex').slice(0, 32)}.json`)
}

type CacheEntry = [size: number, mtimeMs: number, hash: string]

/**
 * Hashes every file of a local folder (honoring .gitignore). With `cacheFile`, a file whose size and modified time
 * are what they were at the last sync keeps its hash from then: a sync of a big folder with one changed file hashes
 * one file. `rehash` ignores the cache (and writes a fresh one). Files are hashed a few at a time.
 */
export async function localManifest(dir: string, onProgress?: (p: SyncProgress) => void, options: { cacheFile?: string, rehash?: boolean } = {}): Promise<HashedFile[] & { hashed?: number, unreadable?: string[] }> {
  const files = await walkFiles(dir)
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0)
  let cache = new Map<string, CacheEntry>()
  if (options.cacheFile && !options.rehash) {
    try {
      const saved = JSON.parse(await readFile(options.cacheFile, 'utf8')) as { version?: number, files?: Record<string, CacheEntry> }
      if (saved.version === 1 && saved.files)
        cache = new Map(Object.entries(saved.files))
    }
    catch {}
  }
  const out: HashedFile[] = Array.from({ length: files.length })
  let bytes = 0
  let done = 0
  let hashed = 0
  const report = (path: string, size: number) => {
    bytes += size
    done++
    onProgress?.({ phase: 'check', file: path, done, total: files.length, bytes, totalBytes })
  }
  const toHash: number[] = []
  for (const [i, file] of files.entries()) {
    const known = cache.get(file.path)
    if (known && known[0] === file.size && known[1] === file.mtimeMs && /^[0-9a-f]{64}$/.test(known[2])) {
      out[i] = { path: file.path, size: file.size, hash: known[2] }
      report(file.path, file.size)
    }
    else {
      toHash.push(i)
    }
  }
  await eachConcurrently(toHash, 4, async (i) => {
    const file = files[i]!
    out[i] = { path: file.path, size: file.size, hash: await hashFile(join(dir, file.path)) }
    hashed++
    report(file.path, file.size)
  })
  if (options.cacheFile) {
    const next: Record<string, CacheEntry> = {}
    for (const [i, file] of files.entries())
      next[file.path] = [file.size, file.mtimeMs, out[i]!.hash]
    // A file changed while it was hashed would get a new time: hashed again next time, never wrongly kept.
    const temp = `${options.cacheFile}.${process.pid}.tmp`
    try {
      await mkdir(dirname(options.cacheFile), { recursive: true })
      await writeFile(temp, JSON.stringify({ version: 1, dir: resolve(dir), files: next }), 'utf8')
      await rename(temp, options.cacheFile)
    }
    catch {
      await rm(temp, { force: true }).catch(() => {})
    }
  }
  return Object.assign(out, { hashed, unreadable: files.unreadable })
}

/**
 * Sends one file to a project on the node: as a raw stream when it is large, else in sealed chunks. The node checks
 * its size and hash before it replaces the old file. `onBytes` reports progress, and `finished` once it is stored.
 */
export async function uploadFile(link: NodeLink, project: string, rel: string, abs: string, file: HashedFile, via?: 'app' | 'claude', onBytes: (n: number, finished: boolean) => void = () => {}, options: { upload?: boolean } = {}): Promise<void> {
  checkFileLimit(rel, file.size, link.maxFileBytes?.(), 'this PC')
  if (file.size >= streamFrom && !noStreams.has(link)) {
    try {
      await putStream(link, project, rel, abs, file, via, n => onBytes(n, false), options.upload)
      onBytes(0, true)
      return
    }
    catch (error) {
      if (!streamsMissing(link, error))
        throw error
    }
  }
  const handle = await open(abs, 'r')
  let offset = 0
  try {
    await outlastingBreaks(link, () => 0, async () => {
      // After a break from the beginning: whether the last chunk arrived is not known.
      onBytes(-offset, false)
      offset = 0
      do {
        const length = Math.min(chunkBytes, file.size - offset)
        const data = Buffer.alloc(length)
        if (length && (await handle.read(data, 0, length, offset)).bytesRead !== length)
          throw new Error(`"${rel}" changed while it was being sent. Try again.`)
        const last = offset + length >= file.size
        await call(link, { cmd: 'file-put', project, path: rel, offset, data: data.toString('base64'), done: last ? { size: file.size, hash: file.hash } : undefined, upload: last && options.upload ? true : undefined, via })
        offset += length
        onBytes(length, false)
      } while (offset < file.size)
    })
  }
  finally {
    await handle.close()
  }
  onBytes(0, true)
}

/** Moves one file of a folder. One that is over either side's file size limit is noted instead, and the others go on. */
async function leavingOutTooLarge(tooLarge: string[], rel: string, move: () => Promise<void>): Promise<void> {
  try {
    await move()
  }
  catch (error) {
    if (!isOverFileLimit(error))
      throw error
    tooLarge.push(rel)
  }
}

/** Send files: makes the node's project match the local folder. Files a previous sync brought and that are gone locally are removed on the node. */
export async function pushFolder(link: NodeLink, localDir: string, project: string, options: {
  removeMissing?: boolean
  via?: 'app' | 'claude'
  onProgress?: (p: SyncProgress) => void
  /** A folder for hash caches (see localManifest): a re-sync then hashes only what changed. */
  cacheDir?: string
  /** Hash every file again, ignoring the cache. */
  rehash?: boolean
  /** Globs of node paths a sync never removes (needs a node with the sync-keep feature; older ones ignore it). */
  keep?: string[]
} = {}): Promise<PushResult> {
  const started = Date.now()
  const dir = resolve(localDir)
  if (!(await stat(dir).catch(() => undefined))?.isDirectory())
    throw new Error(`"${localDir}" is not a folder on this PC.`)
  const files = await localManifest(dir, options.onProgress, { cacheFile: options.cacheDir ? hashCacheFile(options.cacheDir, dir) : undefined, rehash: options.rehash })
  const checkSeconds = (Date.now() - started) / 1000
  const plan = await call<{ need: string[], removed: string[], unchanged: number, kept?: string[] }>(link, { cmd: 'sync-plan', project, files: [...files], removeMissing: files.unreadable?.length ? false : options.removeMissing ?? true, keep: options.keep?.length ? options.keep : undefined, via: options.via })
  const sizes = new Map(files.map(f => [f.path, f]))
  const totalBytes = plan.need.reduce((sum, rel) => sum + (sizes.get(rel)?.size ?? 0), 0)
  let bytes = 0
  let done = 0
  // Several files at once: a project of many small files is otherwise mostly waiting for round trips.
  const tooLarge: string[] = []
  await eachConcurrently(plan.need, parallelFiles, async (rel) => {
    const file = sizes.get(rel)
    if (!file)
      return
    await leavingOutTooLarge(tooLarge, rel, () => uploadFile(link, project, rel, join(dir, rel), file, options.via, (n, finished) => {
      bytes += n
      if (finished)
        done++
      options.onProgress?.({ phase: 'transfer', file: rel, done, total: plan.need.length, bytes, totalBytes })
    }))
  })
  return { project, files: files.length, sent: tooLarge.length ? plan.need.filter(rel => !tooLarge.includes(rel)) : plan.need, tooLarge: tooLarge.length ? tooLarge : undefined, bytes, unchanged: plan.unchanged, removed: plan.removed, kept: plan.kept, seconds: (Date.now() - started) / 1000, hashed: files.hashed, checkSeconds, unreadable: files.unreadable?.length ? files.unreadable : undefined }
}

export interface PullResult {
  project: string
  path: string
  localDir: string
  received: string[]
  /** Left out: over a file size limit that this PC's or the node's owner set. */
  tooLarge?: string[]
  bytes: number
  unchanged: number
  seconds: number
}

/**
 * Get files: copies a file or folder of a node project into a local folder, for example build outputs or rendered
 * frames. Only files that differ from the local copy are downloaded. Nothing local is deleted.
 */
export async function pullPath(link: NodeLink, project: string, remotePath: string, localDir: string, options: { via?: 'app' | 'claude', onProgress?: (p: SyncProgress) => void, changedSince?: number, /** `localDir` is the project's own folder here: things land where they are in the project. */ asInProject?: boolean, /** Called just before a local file is replaced; throwing keeps the local file. */ beforeReplace?: (rel: string, local: string) => Promise<void> } = {}): Promise<PullResult> {
  const started = Date.now()
  // A remote run brings back only what it changed (see Workspace.changedSince); Get files, a folder's files.
  const listing = options.changedSince !== undefined
    ? await call<{ base: string, files: HashedFile[] }>(link, { cmd: 'changed', project, since: options.changedSince, via: options.via })
    : await call<{ base: string, files: HashedFile[] }>(link, { cmd: 'manifest', project, path: remotePath, via: options.via })
  // By our own words for the path, never the node's: a folder's files go into that folder, a file next to its neighbours.
  const inside = options.asInProject ? normalizeRelative(remotePath).split('/').filter(Boolean) : []
  const target = resolve(localDir, ...(inside.length && listing.base !== inside.join('/') ? inside.slice(0, -1) : inside))
  // First which files differ from the local copy, so the totals are known (here and on the node) from the start.
  const needed: Array<{ file: HashedFile, rel: string, local: string }> = []
  let unchanged = 0
  for (const file of listing.files) {
    // The node's paths must land inside the chosen folder.
    const rel = normalizeRelative(file.path)
    const local = resolve(target, rel)
    const back = relative(target, local)
    if (!rel || back === '..' || back.startsWith(`..${sep}`) || isAbsolute(back))
      throw new Error(`The node sent an unsafe path: ${file.path}`)
    // This PC's own .git is never the node's to write: git runs programs that files there name.
    if (isReservedPath(rel))
      continue
    const existing = await stat(local).catch(() => undefined)
    if (existing?.isFile() && existing.size === file.size && await hashFile(local) === file.hash)
      unchanged++
    else
      needed.push({ file, rel, local })
  }
  const totalBytes = needed.reduce((sum, n) => sum + n.file.size, 0)
  const received: string[] = []
  let bytes = 0
  let first = true
  /** Puts a file that arrived whole in place, unless the caller's check says that the local one changed meanwhile. */
  const place = async (partial: string, rel: string, local: string) => {
    try {
      await options.beforeReplace?.(rel, local)
      await rename(partial, local)
    }
    catch (error) {
      await rm(partial, { force: true })
      throw error
    }
  }
  const tooLarge: string[] = []
  await eachConcurrently(needed, parallelFiles, ({ file, rel, local }) => leavingOutTooLarge(tooLarge, rel, async () => {
    checkFileLimit(rel, file.size, link.maxFileBytes?.(), 'this PC')
    await mkdir(dirname(local), { recursive: true })
    const partial = `${local}.wlink-part`
    if (file.size >= streamFrom && !noStreams.has(link)) {
      const expect = first ? { bytes: totalBytes, files: needed.length } : undefined
      first = false
      try {
        const hash = await getStream(link, project, listing.base ? `${listing.base}/${rel}` : rel, partial, expect, options.via, (n) => {
          bytes += n
          options.onProgress?.({ phase: 'transfer', file: rel, done: received.length, total: needed.length, bytes, totalBytes })
        }, file.size)
        if (hash !== file.hash) {
          await rm(partial, { force: true })
          throw new Error(`"${rel}" arrived damaged, or changed on the node while it was downloading. Try again.`)
        }
        await place(partial, rel, local)
        received.push(rel)
        options.onProgress?.({ phase: 'transfer', file: rel, done: received.length, total: needed.length, bytes, totalBytes })
        return
      }
      catch (error) {
        await rm(partial, { force: true })
        if (!streamsMissing(link, error))
          throw error
      }
    }
    const handle = await open(partial, 'w')
    const hash = createHash('sha256')
    try {
      let offset = 0
      for (;;) {
        const expect = first ? { bytes: totalBytes, files: needed.length } : undefined
        first = false
        let chunk!: { data: string, size: number, eof: boolean }
        await outlastingBreaks(link, () => 0, async () => {
          chunk = await call(link, { cmd: 'file-get', project, path: listing.base ? `${listing.base}/${rel}` : rel, offset, length: chunkBytes, via: options.via, expect })
        })
        const data = Buffer.from(chunk.data, 'base64')
        await handle.write(data, 0, data.length, offset)
        hash.update(data)
        offset += data.length
        bytes += data.length
        if (chunk.eof || data.length === 0)
          break
        options.onProgress?.({ phase: 'transfer', file: rel, done: received.length, total: needed.length, bytes, totalBytes })
      }
    }
    catch (error) {
      await handle.close()
      await rm(partial, { force: true })
      throw error
    }
    await handle.close()
    if (hash.digest('hex') !== file.hash) {
      await rm(partial, { force: true })
      throw new Error(`"${rel}" arrived damaged, or changed on the node while it was downloading. Try again.`)
    }
    await place(partial, rel, local)
    received.push(rel)
    options.onProgress?.({ phase: 'transfer', file: rel, done: received.length, total: needed.length, bytes, totalBytes })
  }))
  return { project, path: remotePath, localDir: target, received, tooLarge: tooLarge.length ? tooLarge : undefined, bytes, unchanged, seconds: (Date.now() - started) / 1000 }
}
