import type { Stats } from 'node:fs'

import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { watch } from 'node:fs'
import { chmod, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'

import type { GitCommand } from './git-args'

import { gitArgsRefusal } from './git-args'
import { createIgnoreMatcher } from './gitignore'
import { findExecutable } from './safe-exec'

const run = promisify(execFile)

/**
 * The node's workspace: one folder (for example `F:\W-Link\Projects`) with one subfolder per project.
 * Every file operation a client asks for goes through here, and every path is checked to stay inside its
 * project, through `..`, absolute paths, drive letters, and symbolic links or junctions alike.
 */

export const projectNamePattern = /^[\w][\w.-]{0,63}$/
/** W-Link's own bookkeeping inside a project. Clients can read it, but sync never touches it. */
export const metaDir = '.wlink'

export class WorkspaceError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WorkspaceError'
  }
}

/** A path relative to a project, with forward slashes, as the protocol carries it. */
export function normalizeRelative(path: string): string {
  const clean = path.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '')
  if (clean === '' || clean === '.')
    return ''
  const parts = clean.split('/')
  if (isAbsolute(clean) || /^[a-z]:/i.test(clean) || parts.some(part => part === '..' || part === ''))
    throw new WorkspaceError(`Path "${path}" must stay inside the project.`)
  // Windows drops dots and spaces at the end of a name and reads `a:b` as a hidden stream of `a`: such a name would
  // become another file than the one that was checked.
  if (process.platform === 'win32' && parts.some(part => part !== '.' && (/[. ]$/.test(part) || /[:\u0000-\u001F]/.test(part))))
    throw new WorkspaceError(`Path "${path}" has a name that Windows cannot use.`)
  return parts.filter(part => part !== '.').join('/')
}

/** Whether a name is git's folder or W-Link's own, in any spelling Windows takes for it (case, its short 8.3 form). */
const reservedName = (name: string) => /^(?:\.git|\.wlink|git~\d+|wlink~\d+)$/i.test(name)

/**
 * Whether a path belongs to git or to W-Link's own bookkeeping, at any depth. Paired devices may read there, but never
 * write: git runs programs that `.git/config` and `.git/hooks` name.
 */
export function isReservedPath(rel: string): boolean {
  return rel.split('/').some(reservedName)
}

function inside(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

export interface FileEntry {
  path: string
  size: number
  mtimeMs: number
}

export interface HashedFile {
  path: string
  size: number
  hash: string
}

export interface DirEntry {
  name: string
  type: 'file' | 'dir'
  size?: number
  modified?: number
}

/** SHA-256 of a file, hex. `stopped`: asked between the pieces of a large file, whether anyone still wants it. */
export async function hashFile(path: string, stopped?: () => boolean): Promise<string> {
  const hash = createHash('sha256')
  const handle = await open(path, 'r')
  try {
    // Two buffers that are used again and again, one read ahead while the other is hashed. A read stream makes a new
    // buffer for each piece, which costs so much in Electron that large files took four times as long.
    const length = Math.min(4 * 2 ** 20, Math.max(4096, (await handle.stat()).size + 1))
    let [current, ahead] = [Buffer.allocUnsafe(length), Buffer.allocUnsafe(length)]
    let { bytesRead } = await handle.read(current, 0, length, 0)
    let offset = 0
    while (bytesRead) {
      if (stopped?.())
        throw new Error('Canceled.')
      offset += bytesRead
      const next = handle.read(ahead, 0, length, offset)
      hash.update(current.subarray(0, bytesRead))
      ;({ bytesRead } = await next)
      ;[current, ahead] = [ahead, current]
    }
    return hash.digest('hex')
  }
  finally {
    await handle.close()
  }
}

/** A path as live sync sees it: a file's entry, or that it is gone. */
export type LiveEntry = HashedFile | { path: string, deleted: true }

/** The node's side of live sync for one project: paths that changed, numbered, from a recursive file watcher. */
interface LiveWatch {
  close: () => void
  epoch: string
  seq: number
  /** Path to the number of its last change, and whether it was a create, delete, or rename (`rename`). */
  changes: Map<string, { seq: number, rename: boolean }>
  /** Changes were dropped (too many, or the watcher failed): the next poll gets a full reset. */
  lost: boolean
  polledAt: number
  /** Changes up to this number are not in `changes` any more: a client that has not seen them compares everything. */
  floor: number
}

/** Whether an error says that a file or folder is not there (and not that it could not be looked at). */
function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/** Writes to one bookkeeping file run one after the other. */
const turns = new Map<string, Promise<unknown>>()
function inTurn<T>(key: string, work: () => Promise<T>): Promise<T> {
  const turn = (turns.get(key) ?? Promise.resolve()).catch(() => {}).then(work)
  turns.set(key, turn)
  const done = () => {
    if (turns.get(key) === turn)
      turns.delete(key)
  }
  turn.then(done, done)
  return turn
}

/** Writes a file so that a crash leaves the old one or the new one, never half of it. */
export async function writeWhole(file: string, text: string): Promise<void> {
  const temporary = `${file}.${randomBytes(4).toString('hex')}.wlink-tmp`
  await mkdir(dirname(file), { recursive: true })
  try {
    await writeFile(temporary, text, 'utf8')
    await rename(temporary, file)
  }
  catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

const gitignoreCache = new Map<string, { mtimeMs: number, text: string | undefined }>()
async function gitignoreOf(dir: string): Promise<string | undefined> {
  const file = join(dir, '.gitignore')
  const info = await stat(file).catch(() => undefined)
  const cached = gitignoreCache.get(file)
  if (cached && cached.mtimeMs === (info?.mtimeMs ?? -1))
    return cached.text
  const text = info?.isFile() ? await readFile(file, 'utf8').catch(() => undefined) : undefined
  gitignoreCache.set(file, { mtimeMs: info?.mtimeMs ?? -1, text })
  return text
}

/**
 * Whether sync skips `rel` (a path in `root`, with forward slashes): `.git`, `.wlink`, transfers in progress, and
 * whatever the .gitignore files on the way ignore. The same rules as walkFiles, for a single path.
 */
export async function isSyncIgnored(root: string, rel: string, isDir: boolean): Promise<boolean> {
  const parts = rel.split('/').filter(Boolean)
  if (!parts.length || isReservedPath(rel) || /\.wlink-(?:part|tmp)$/.test(rel))
    return true
  const matchers: Array<ReturnType<typeof createIgnoreMatcher>> = []
  for (let i = 0; i < parts.length; i++) {
    const text = await gitignoreOf(join(root, ...parts.slice(0, i)))
    if (text !== undefined)
      matchers.push(createIgnoreMatcher(text, parts.slice(0, i).join('/')))
    const sub = parts.slice(0, i + 1).join('/')
    if (matchers.some(m => m(sub, i < parts.length - 1 ? true : isDir)))
      return true
  }
  return false
}

/** Where deleted files go, inside a folder's `.wlink`: sync never loses a file outright. */
export async function moveToTrash(root: string, rel: string): Promise<void> {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const target = join(root, metaDir, 'trash', stamp, ...rel.split('/'))
  await mkdir(dirname(target), { recursive: true })
  const file = join(root, ...rel.split('/'))
  // A read-only file cannot be moved on Windows under Electron's runtime: make it writable first.
  await chmod(file, 0o666).catch(() => {})
  await rename(file, target)
}

export class Workspace {
  private readonly live = new Map<string, LiveWatch>()
  private liveTimer?: ReturnType<typeof setInterval>

  /** Hashes by path, size, and time, so a second sync of an unchanged project reads nothing. */
  private readonly hashCache = new Map<string, { size: number, mtimeMs: number, hash: string }>()
  /** Projects whose saved hashes (`.wlink/hashes.json`) were read into `hashCache`. */
  private readonly hashesLoaded = new Set<string>()

  /**
   * A file's SHA-256, from the cache when its size and time are unchanged. The cache is saved per project in
   * `.wlink/hashes.json`, so a restarted node does not read a large project again.
   */
  private async hashOf(abs: string, size: number, mtimeMs: number): Promise<string> {
    const cached = this.hashCache.get(abs)
    if (cached && cached.size === size && cached.mtimeMs === mtimeMs)
      return cached.hash
    const hash = await hashFile(abs)
    this.setHash(abs, { size, mtimeMs, hash })
    return hash
  }

  /** Counts what `hashCache` learned, so the saved hashes are only written again when there is something new. */
  private learned = 0
  private readonly savedAt = new Map<string, number>()
  private setHash(abs: string, entry: { size: number, mtimeMs: number, hash: string }): void {
    this.hashCache.set(abs, entry)
    this.learned++
  }

  private async loadHashes(project: string): Promise<void> {
    if (this.hashesLoaded.has(project))
      return
    this.hashesLoaded.add(project)
    const root = await this.resolve(project, '')
    try {
      const saved = JSON.parse(await readFile(join(root, metaDir, 'hashes.json'), 'utf8')) as Record<string, [number, number, string]>
      for (const [rel, [size, mtimeMs, hash]] of Object.entries(saved)) {
        const abs = join(root, ...rel.split('/'))
        if (!this.hashCache.has(abs))
          this.hashCache.set(abs, { size, mtimeMs, hash })
      }
    }
    catch {}
  }

  private async saveHashes(project: string): Promise<void> {
    const learned = this.learned
    if (this.savedAt.get(project) === learned)
      return
    const root = await this.resolve(project, '')
    const prefix = root + sep
    const saved: Record<string, [number, number, string]> = {}
    for (const [abs, entry] of this.hashCache) {
      if (abs.startsWith(prefix))
        saved[abs.slice(prefix.length).split(sep).join('/')] = [entry.size, entry.mtimeMs, entry.hash]
    }
    const file = join(root, metaDir, 'hashes.json')
    await inTurn(file, () => writeWhole(file, JSON.stringify(saved)))
    this.savedAt.set(project, learned)
  }

  constructor(readonly root: string) {}

  async ensureRoot(): Promise<void> {
    await mkdir(this.root, { recursive: true })
  }

  private projectDir(project: string): string {
    if (!projectNamePattern.test(project))
      throw new WorkspaceError(`"${project}" is not a valid project name. Use letters, digits, dot, dash, and underscore.`)
    return join(this.root, project)
  }

  /** The absolute path for `path` in `project`, after every check. The project must exist. */
  async resolve(project: string, path = ''): Promise<string> {
    const base = this.projectDir(project)
    let realBase: string
    try {
      realBase = await realpath(base)
    }
    catch {
      throw new WorkspaceError(`There is no project "${project}" on the node.`)
    }
    const target = resolve(realBase, normalizeRelative(path))
    if (!inside(realBase, target))
      throw new WorkspaceError(`Path "${path}" must stay inside the project.`)
    // A link inside the project could point outside it. Check the deepest part that exists.
    let probe = target
    for (;;) {
      try {
        const real = await realpath(probe)
        if (!inside(realBase, real))
          throw new WorkspaceError(`Path "${path}" leads outside the project through a link.`)
        break
      }
      catch (error) {
        if (error instanceof WorkspaceError)
          throw error
        const parent = dirname(probe)
        if (parent === probe)
          break
        probe = parent
      }
    }
    return target
  }

  /** `resolve` for a path that is about to be written or removed: never in git's folder or W-Link's own. */
  async resolveForWrite(project: string, path: string, what = 'write'): Promise<{ rel: string, file: string }> {
    const rel = normalizeRelative(path)
    if (!rel || isReservedPath(rel))
      throw new WorkspaceError(`Cannot ${what} "${path}".`)
    const file = await this.resolve(project, rel)
    // A link inside the project can lead there under another name: look at where the path really goes.
    const base = await realpath(this.projectDir(project))
    for (let probe = file; ; probe = dirname(probe)) {
      const real = await realpath(probe).catch(() => undefined)
      if (real !== undefined) {
        if (isReservedPath(relative(base, real).split(sep).join('/')))
          throw new WorkspaceError(`Cannot ${what} "${path}".`)
        break
      }
      if (dirname(probe) === probe)
        break
    }
    return { rel, file }
  }

  async projects(): Promise<Array<{ name: string, modified: number }>> {
    await this.ensureRoot()
    const entries = await readdir(this.root, { withFileTypes: true })
    const projects = await Promise.all(entries.filter(e => e.isDirectory() && projectNamePattern.test(e.name)).map(async e => ({
      name: e.name,
      modified: (await stat(join(this.root, e.name))).mtimeMs,
    })))
    return projects.sort((a, b) => a.name.localeCompare(b.name))
  }

  async createProject(name: string): Promise<{ name: string, created: boolean }> {
    const dir = this.projectDir(name)
    await this.ensureRoot()
    const existed = await stat(dir).then(() => true, () => false)
    await mkdir(dir, { recursive: true })
    return { name, created: !existed }
  }

  async list(project: string, path = ''): Promise<DirEntry[]> {
    const dir = await this.resolve(project, path)
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => {
      throw new WorkspaceError(`"${path || '.'}" is not a folder in ${project}.`)
    })
    const out = await Promise.all(entries.map(async (entry): Promise<DirEntry> => {
      if (entry.isDirectory())
        return { name: entry.name, type: 'dir' }
      const info = await stat(join(dir, entry.name)).catch(() => undefined)
      return { name: entry.name, type: 'file', size: info?.size, modified: info?.mtimeMs }
    }))
    return out.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1))
  }

  /** Reads a text file, whole or by lines. */
  async read(project: string, path: string, options: { offset?: number, limit?: number } = {}): Promise<{ content: string, lines: number, truncated: boolean }> {
    const file = await this.resolve(project, path)
    const info = await stat(file).catch(() => undefined)
    if (!info?.isFile())
      throw new WorkspaceError(`"${path}" is not a file in ${project}.`)
    const text = await readFile(file, 'utf8')
    if (text.includes('\u0000'))
      throw new WorkspaceError(`"${path}" is a binary file. Download it instead.`)
    const all = text.split(/\r?\n/)
    const start = Math.max(0, (options.offset ?? 1) - 1)
    const slice = all.slice(start, options.limit ? start + options.limit : undefined)
    // No size limit: `offset` and `limit` (lines) read a part of a large file.
    return { content: slice.join('\n'), lines: all.length, truncated: start + slice.length < all.length }
  }

  /** Writes a text file atomically, making folders as needed. */
  async write(project: string, path: string, content: string): Promise<{ path: string, bytes: number }> {
    if (!normalizeRelative(path))
      throw new WorkspaceError('Give a file path.')
    const { rel, file } = await this.resolveForWrite(project, path)
    await writeWhole(file, content)
    return { path: rel, bytes: Buffer.byteLength(content) }
  }

  /** Replaces one exact piece of text. It must occur exactly once, unless `replaceAll` is set. */
  async edit(project: string, path: string, oldText: string, newText: string, replaceAll = false): Promise<{ path: string, replacements: number }> {
    if (!oldText)
      throw new WorkspaceError('The text to replace is empty.')
    const file = await this.resolve(project, path)
    const text = await readFile(file, 'utf8').catch(() => {
      throw new WorkspaceError(`"${path}" is not a file in ${project}.`)
    })
    const count = text.split(oldText).length - 1
    if (count === 0)
      throw new WorkspaceError(`The text to replace was not found in "${path}".`)
    if (count > 1 && !replaceAll)
      throw new WorkspaceError(`The text to replace occurs ${count} times in "${path}". Include more context, or replace all.`)
    await this.write(project, path, replaceAll ? text.split(oldText).join(newText) : text.replace(oldText, () => newText))
    return { path: normalizeRelative(path), replacements: replaceAll ? count : 1 }
  }

  /** Searches text files: ripgrep when the node has it, otherwise a built-in search. */
  async search(project: string, pattern: string, options: { path?: string, glob?: string, maxResults?: number, ignoreCase?: boolean } = {}): Promise<{ matches: Array<{ path: string, line: number, text: string }>, truncated: boolean, engine: string }> {
    const dir = await this.resolve(project, options.path ?? '')
    const max = options.maxResults ?? 200
    let regex: RegExp
    try {
      regex = new RegExp(pattern, options.ignoreCase ? 'i' : '')
    }
    catch {
      throw new WorkspaceError(`"${pattern}" is not a valid regular expression.`)
    }
    const base = await this.resolve(project)
    // By full path: a rg.exe in the project must not run in its place.
    const ripgrep = findExecutable('rg')
    try {
      if (!ripgrep)
        throw Object.assign(new Error('ripgrep is not installed'), { code: 'ENOENT' })
      const args = ['--no-config', '--json', '--max-count', '50', '--max-filesize', '8M', ...(options.ignoreCase ? ['-i'] : []), ...(options.glob ? ['--glob', options.glob] : []), '-e', pattern, '.']
      const { stdout } = await run(ripgrep, args, { cwd: dir, maxBuffer: 32 * 2 ** 20, windowsHide: true, timeout: 30_000 }).catch((error: { code?: number | string, stdout?: string }) => {
        // ripgrep exits with 1 when nothing matched.
        if (error.code === 1)
          return { stdout: error.stdout ?? '' }
        throw error
      })
      const matches: Array<{ path: string, line: number, text: string }> = []
      for (const line of stdout.split('\n')) {
        if (!line.startsWith('{"type":"match"'))
          continue
        const m = JSON.parse(line).data
        matches.push({ path: relative(base, join(dir, m.path.text)).replace(/\\/g, '/'), line: m.line_number, text: String(m.lines.text ?? '').trimEnd().slice(0, 400) })
        if (matches.length >= max)
          return { matches, truncated: true, engine: 'ripgrep' }
      }
      return { matches, truncated: false, engine: 'ripgrep' }
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        throw new WorkspaceError(`Search failed: ${(error as Error).message}`)
    }
    // No ripgrep: walk the files (honoring .gitignore) and test each line.
    const matches: Array<{ path: string, line: number, text: string }> = []
    const globRegex = options.glob ? globToRegex(options.glob) : undefined
    for (const file of await walkFiles(dir)) {
      if (globRegex && !globRegex.test(file.path) && !globRegex.test(file.path.split('/').pop()!))
        continue
      if (file.size > 8 * 2 ** 20)
        continue
      const text = await readFile(join(dir, file.path), 'utf8').catch(() => '')
      if (text.includes('\u0000'))
        continue
      const lines = text.split(/\r?\n/)
      for (let i = 0; i < lines.length; i++) {
        if (regex.test(lines[i]!)) {
          matches.push({ path: relative(base, join(dir, file.path)).replace(/\\/g, '/'), line: i + 1, text: lines[i]!.slice(0, 400) })
          if (matches.length >= max)
            return { matches, truncated: true, engine: 'built-in' }
        }
      }
    }
    return { matches, truncated: false, engine: 'built-in' }
  }

  // ---------------- sync ----------------

  /** The file list for a folder or a single file. `base` is the folder the file paths are relative to. */
  async manifestAt(project: string, path = ''): Promise<{ base: string, files: HashedFile[], unreadable?: string[] }> {
    const rel = normalizeRelative(path)
    const target = await this.resolve(project, rel)
    const info = await stat(target).catch(() => {
      throw new WorkspaceError(`"${path || '.'}" does not exist in ${project}.`)
    })
    if (info.isFile()) {
      const parts = rel.split('/')
      return { base: parts.slice(0, -1).join('/'), files: [{ path: parts.at(-1)!, size: info.size, hash: await hashFile(target) }] }
    }
    const files = await this.manifest(project, rel)
    return { base: rel, files: [...files], unreadable: files.unreadable.length ? files.unreadable : undefined }
  }

  /** The project's files (honoring .gitignore, never `.wlink`) with SHA-256 hashes. */
  async manifest(project: string, path = ''): Promise<HashedFile[] & { unreadable: string[] }> {
    await this.loadHashes(project)
    const dir = await this.resolve(project, path)
    const files = await walkFiles(dir)
    const out: HashedFile[] = []
    const unreadable = [...files.unreadable]
    for (const file of files) {
      try {
        out.push({ path: file.path, size: file.size, hash: await this.hashOf(join(dir, file.path), file.size, file.mtimeMs) })
      }
      catch (error) {
        // Locked by a program: there, but unknown. Gone meanwhile: simply not listed.
        if (!isMissing(error))
          unreadable.push(file.path)
      }
    }
    await this.saveHashes(project).catch(() => {})
    return Object.assign(out, { unreadable })
  }

  /**
   * What earlier syncs sent: path → the hash it had then. `.wlink/synced.json` was a plain list of paths before
   * 2026-12-22 (no hashes): then `since` is when that list was written.
   */
  private async readSynced(project: string): Promise<{ files: Map<string, string | undefined>, since?: number, file: string }> {
    const file = await this.resolve(project, `${metaDir}/synced.json`)
    const text = await readFile(file, 'utf8').catch((error) => {
      if (isMissing(error))
        return ''
      throw error
    })
    try {
      const saved = JSON.parse(text || '{}') as string[] | { version?: number, files?: Record<string, string> }
      if (Array.isArray(saved))
        return { files: new Map(saved.map(path => [path, undefined])), since: (await stat(file)).mtimeMs, file }
      return { files: new Map(Object.entries(saved.files ?? {})), file }
    }
    catch {
      return { files: new Map(), file }
    }
  }

  private async writeSynced(file: string, files: Map<string, string | undefined>): Promise<void> {
    const out: Record<string, string> = {}
    for (const path of [...files.keys()].sort())
      out[path] = files.get(path) ?? ''
    await writeWhole(file, JSON.stringify({ version: 2, files: out }))
  }

  /**
   * A file put by an upload (not a sync) is the node's own from now on: a later sync does not remove it, even if an
   * earlier sync once sent a file at that path.
   */
  async forgetSynced(project: string, rel: string): Promise<void> {
    // One at a time: uploads arrive several at once, and each reads the list and writes it back.
    await inTurn(`synced ${this.projectDir(project)}`, async () => {
      const synced = await this.readSynced(project)
      if (synced.files.delete(normalizeRelative(rel)))
        await this.writeSynced(synced.file, synced.files)
    })
  }

  /**
   * Compares a client's file list with the project. Returns the files the node needs, and removes files that an
   * earlier sync brought and that the client no longer has. Build outputs made on the node are never removed:
   * only files listed in `.wlink/synced.json` are, and only while they still have the content that sync sent. A file
   * changed on the node since (a game's save, say), one replaced by an upload, or one matching a `keep` glob is
   * kept, and becomes the node's own.
   */
  async syncPlan(project: string, files: HashedFile[], removeMissing: boolean, keep: string[] = []): Promise<{ need: string[], removed: string[], unchanged: number, kept: string[] }> {
    await this.createProject(project)
    return inTurn(`synced ${this.projectDir(project)}`, () => this.planSync(project, files, removeMissing, keep))
  }

  private async planSync(project: string, files: HashedFile[], removeMissing: boolean, keep: string[]): Promise<{ need: string[], removed: string[], unchanged: number, kept: string[] }> {
    await this.loadHashes(project)
    const root = await this.resolve(project, '')
    // Only sizes and times for the whole project; a file is hashed only when the client sends one of the same size.
    const local = new Map((await walkFiles(root)).map(f => [f.path, f]))
    const need: string[] = []
    for (const file of files) {
      const rel = normalizeRelative(file.path)
      if (isReservedPath(rel))
        continue
      const have = local.get(rel)
      if (!have || have.size !== file.size || await this.hashOf(join(root, ...rel.split('/')), have.size, have.mtimeMs) !== file.hash)
        need.push(rel)
    }
    const synced = await this.readSynced(project)
    const incoming = new Map(files.map(f => [normalizeRelative(f.path), f.hash] as const).filter(([rel]) => !isReservedPath(rel)))
    const keepers = keep.map(glob => globToRegex(normalizeRelative(glob)))
    const removed: string[] = []
    const kept: string[] = []
    if (removeMissing) {
      for (const [rel, sentHash] of synced.files) {
        const have = local.get(rel)
        if (incoming.has(rel) || !have)
          continue
        let changedHere: boolean
        if (sentHash)
          changedHere = await this.hashOf(join(root, ...rel.split('/')), have.size, have.mtimeMs) !== sentHash
        else
          changedHere = synced.since !== undefined && have.mtimeMs > synced.since + 2000
        if (changedHere || keepers.some(k => k.test(rel))) {
          kept.push(rel)
          continue
        }
        const { file } = await this.resolveForWrite(project, rel, 'remove')
        // A read-only file cannot be deleted on Windows (Electron's runtime refuses it): make it writable first.
        await chmod(file, 0o666).catch(() => {})
        await rm(file, { force: true })
        removed.push(rel)
      }
    }
    await this.saveHashes(project).catch(() => {})
    // A sync that removes nothing adds to the list, so a later full sync still knows what came from the client.
    const next = removeMissing ? new Map<string, string | undefined>(incoming) : new Map([...synced.files, ...incoming])
    for (const rel of kept)
      next.delete(rel)
    await this.writeSynced(synced.file, next)
    return { need, removed, unchanged: files.length - need.length, kept }
  }

  /**
   * Writes one chunk of an uploaded file. Chunks arrive in order into a temporary file; the last chunk carries
   * the full size and hash, which are checked before the file replaces the old one.
   */
  async putChunk(project: string, path: string, offset: number, data: Buffer, done?: { size: number, hash: string }): Promise<{ path: string, written: number, complete: boolean }> {
    const { rel, file } = await this.resolveForWrite(project, path)
    const partial = `${file}.wlink-part`
    await mkdir(dirname(file), { recursive: true })
    const handle = await open(partial, offset === 0 ? 'w' : 'r+')
    try {
      const { size } = await handle.stat()
      if (size !== offset)
        throw new WorkspaceError(`Upload of "${rel}" is out of order (have ${size} bytes, chunk starts at ${offset}).`)
      await handle.write(data, 0, data.length, offset)
    }
    finally {
      await handle.close()
    }
    if (!done)
      return { path: rel, written: offset + data.length, complete: false }
    const info = await stat(partial)
    const hash = await hashFile(partial)
    if (info.size !== done.size || hash !== done.hash) {
      await rm(partial, { force: true })
      throw new WorkspaceError(`Upload of "${rel}" arrived damaged (size or hash differs). Send it again.`)
    }
    await rename(partial, file)
    await this.remember(file, hash)
    return { path: rel, written: info.size, complete: true }
  }

  /**
   * Files in a project changed or created since `since` (ms, this PC's clock), with hashes: what a remote run
   * produced. Unlike the manifest it ignores .gitignore (outputs such as build/ are usually ignored), but never
   * lists W-Link's own files or uploads in progress.
   */
  async changedSince(project: string, since: number): Promise<HashedFile[]> {
    const root = await this.resolve(project, '')
    const out: HashedFile[] = []
    const visit = async (dir: string, rel: string) => {
      for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        if (entry.isSymbolicLink())
          continue
        const path = rel ? `${rel}/${entry.name}` : entry.name
        const abs = join(dir, entry.name)
        if (entry.isDirectory()) {
          // git's own files are the node's: a client never takes them.
          if (!reservedName(entry.name))
            await visit(abs, path)
        }
        else if (entry.isFile() && !/\.wlink-(?:part|tmp)$/.test(entry.name)) {
          const info = await stat(abs).catch(() => undefined)
          if (!info)
            continue
          // A second of slack: file times can be rounded, and a file written as the job started counts.
          if (info.mtimeMs >= since - 1000)
            out.push({ path, size: info.size, hash: await this.hashOf(abs, info.size, info.mtimeMs) })
        }
      }
    }
    await visit(root, '')
    return out
  }

  // ---------------- live sync ----------------

  /**
   * The current entry of a path in a project for live sync: a file with its hash, a folder's files, or gone. Throws when
   * the path is there but cannot be looked at now: that is not a deletion.
   */
  private async liveEntries(root: string, rel: string, expandFolder: boolean): Promise<LiveEntry[]> {
    const abs = join(root, ...rel.split('/'))
    const info = await stat(abs).catch((error) => {
      if (isMissing(error))
        return undefined
      throw error
    })
    if (!info)
      return [{ path: rel, deleted: true }]
    if (await isSyncIgnored(root, rel, info.isDirectory()))
      return []
    if (info.isFile())
      return [{ path: rel, size: info.size, hash: await this.hashOf(abs, info.size, info.mtimeMs) }]
    if (!info.isDirectory() || !expandFolder)
      return []
    // A folder that appeared (created, moved, or renamed): its files, which the watcher does not list one by one.
    const out: LiveEntry[] = []
    for (const file of await walkFiles(abs))
      out.push({ path: `${rel}/${file.path}`, size: file.size, hash: await this.hashOf(join(abs, ...file.path.split('/')), file.size, file.mtimeMs) })
    return out
  }

  /**
   * Live sync's change feed. The first call (or one whose cursor is stale) answers `reset`: the client then compares
   * full file lists. Later calls answer what changed since the cursor, plus the current entry of each path in
   * `check` (paths the client changed, so it never overwrites a change made here). The watcher stops after five
   * minutes without a call.
   */
  async liveChanges(project: string, cursor?: string, check: string[] = []): Promise<{ cursor: string, reset: boolean, files: LiveEntry[] }> {
    await this.loadHashes(project)
    const root = await this.resolve(project, '')
    let live = this.live.get(project)
    let reset = false
    if (!live) {
      live = this.startLive(project, root)
      reset = true
    }
    live.polledAt = Date.now()
    const [epoch, seqText] = (cursor ?? '').split(':')
    const since = Number(seqText)
    if (live.lost) {
      // Something was missed: everyone compares everything, also clients that ask later.
      live.lost = false
      live.changes.clear()
      live.floor = ++live.seq
    }
    if (reset || epoch !== live.epoch || !Number.isFinite(since) || since < live.floor) {
      return { cursor: `${live.epoch}:${live.seq}`, reset: true, files: [] }
    }
    const out = new Map<string, LiveEntry>()
    const seq = live.seq
    for (const [rel, change] of live.changes) {
      if (change.seq <= since)
        continue
      try {
        for (const entry of await this.liveEntries(root, rel, change.rename))
          out.set(entry.path, entry)
      }
      catch {
        // In use, or not readable for a moment: told again with the next answer.
        const now = live.changes.get(rel)
        live.changes.set(rel, { seq: ++live.seq, rename: change.rename || !!now?.rename })
      }
    }
    for (const path of check) {
      const rel = normalizeRelative(path)
      if (isReservedPath(rel))
        continue
      if (rel && !out.has(rel)) {
        for (const entry of await this.liveEntries(root, rel, false))
          out.set(entry.path, entry)
      }
    }
    // The list never grows without end: the older half goes, and a client that has not seen it compares everything.
    if (live.changes.size > 20_000) {
      const kept = [...live.changes].sort((a, b) => b[1].seq - a[1].seq).slice(0, 10_000)
      live.changes = new Map(kept)
      live.floor = kept.at(-1)![1].seq
    }
    await this.saveHashes(project).catch(() => {})
    return { cursor: `${live.epoch}:${seq}`, reset: false, files: [...out.values()] }
  }

  private startLive(project: string, root: string): LiveWatch {
    const state: LiveWatch = { close: () => {}, epoch: randomBytes(6).toString('hex'), seq: 0, changes: new Map(), lost: false, polledAt: Date.now(), floor: 0 }
    try {
      const watcher = watch(root, { recursive: true }, (event, name) => {
        if (!name)
          return void (state.lost = true)
        const rel = String(name).split(sep).join('/')
        if (isReservedPath(rel) || /\.wlink-(?:part|tmp)$/.test(rel))
          return
        const old = state.changes.get(rel)
        state.changes.set(rel, { seq: ++state.seq, rename: event === 'rename' || !!old?.rename })
      })
      watcher.on('error', () => {
        state.lost = true
      })
      state.close = () => watcher.close()
    }
    catch {
      state.lost = true
    }
    this.live.set(project, state)
    this.liveTimer ??= setInterval(() => {
      for (const [name, live] of this.live) {
        if (Date.now() - live.polledAt > 5 * 60_000) {
          live.close()
          this.live.delete(name)
        }
      }
      if (!this.live.size) {
        clearInterval(this.liveTimer)
        this.liveTimer = undefined
      }
    }, 60_000)
    this.liveTimer.unref?.()
    return state
  }

  /** Stops every live-sync watcher (the node is closing). */
  stopLive(): void {
    for (const live of this.live.values())
      live.close()
    this.live.clear()
    clearInterval(this.liveTimer)
    this.liveTimer = undefined
  }

  /** Removes a file for live sync: it goes to the project's `.wlink\trash`, never straight away. */
  /** Makes a folder in a project, with the ones above it. */
  async createFolder(project: string, path: string): Promise<{ path: string, created: boolean }> {
    const { rel, file } = await this.resolveForWrite(project, path, 'create')
    const before = await stat(file).catch(() => undefined)
    if (before?.isFile())
      throw new WorkspaceError(`"${rel}" is a file.`)
    await mkdir(file, { recursive: true })
    return { path: rel, created: !before }
  }

  /** Moves a file, or with `folder` a whole folder, to the project's trash. */
  async removeFile(project: string, path: string, expect?: string, folder = false): Promise<{ path: string, removed: boolean }> {
    const { rel, file } = await this.resolveForWrite(project, path, 'remove')
    const info = await stat(file).catch(() => undefined)
    if (!info)
      return { path: rel, removed: false }
    if (!info.isFile() && !(folder && info.isDirectory()))
      throw new WorkspaceError(`"${rel}" is not a file.`)
    // Changed here since the client last saw it: the change must not go with the delete.
    if (expect && info.isFile() && await this.hashOf(file, info.size, info.mtimeMs) !== expect)
      throw new WorkspaceError(`"${rel}" changed on the node meanwhile, so it was not removed.`)
    await moveToTrash(await this.resolve(project, ''), rel)
    return { path: rel, removed: true }
  }

  /** Where a streamed upload goes: the checked final path and its temporary file (see BoostHost.stream). */
  async uploadTarget(project: string, path: string): Promise<{ rel: string, file: string, partial: string }> {
    const { rel, file } = await this.resolveForWrite(project, path)
    await mkdir(dirname(file), { recursive: true })
    // A name of its own: two uploads of one file at once must not write into each other.
    return { rel, file, partial: `${file}.${randomBytes(4).toString('hex')}.wlink-part` }
  }

  /** Puts a streamed upload in place once its size and hash match, or removes it. */
  async commitUpload(target: { rel: string, file: string, partial: string }, size: number, hash: string, expected: { size: number, hash: string }): Promise<void> {
    if (size !== expected.size || hash !== expected.hash) {
      await rm(target.partial, { force: true })
      throw new WorkspaceError(`Upload of "${target.rel}" arrived damaged (size or hash differs). Send it again.`)
    }
    try {
      await rename(target.partial, target.file)
    }
    catch (error) {
      await rm(target.partial, { force: true }).catch(() => {})
      throw error
    }
    await this.remember(target.file, hash)
  }

  /** A file that just arrived, with the hash it was checked against: the next sync need not read it again. */
  private async remember(file: string, hash: string): Promise<void> {
    const info = await stat(file).catch(() => undefined)
    if (info)
      this.setHash(file, { size: info.size, mtimeMs: info.mtimeMs, hash })
  }

  /** A file to stream for download, with its size. */
  async downloadTarget(project: string, path: string): Promise<{ file: string, size: number, modified: number }> {
    const file = await this.resolve(project, path)
    const info = await stat(file).catch(() => undefined)
    if (!info?.isFile())
      throw new WorkspaceError(`"${path}" is not a file in ${project}.`)
    return { file, size: info.size, modified: info.mtimeMs }
  }

  /** Reads one chunk of a file for download. */
  async getChunk(project: string, path: string, offset: number, length: number): Promise<{ data: Buffer, size: number, eof: boolean }> {
    const file = await this.resolve(project, path)
    const info: Stats = await stat(file).catch(() => {
      throw new WorkspaceError(`"${path}" is not a file in ${project}.`)
    })
    if (!info.isFile())
      throw new WorkspaceError(`"${path}" is not a file in ${project}.`)
    const handle = await open(file, 'r')
    try {
      const size = Math.max(0, Math.min(length, info.size - offset))
      const data = Buffer.alloc(size)
      await handle.read(data, 0, size, offset)
      return { data, size: info.size, eof: offset + size >= info.size }
    }
    finally {
      await handle.close()
    }
  }

  // ---------------- git ----------------

  /**
   * Runs one allowed git command in a project. Pushing is off unless the node allows it. `runHooks` false (while the
   * owner is asked before each job): no hooks and no file-system monitor, which are programs the project names.
   */
  async git(project: string, command: GitCommand, args: string[] = [], allowPush = false, runHooks = true): Promise<{ stdout: string, stderr: string, code: number }> {
    const cwd = await this.resolve(project)
    if (command === 'push' && !allowPush)
      throw new WorkspaceError('git push is turned off on this node.')
    const refusal = gitArgsRefusal(command, args)
    if (refusal)
      throw new WorkspaceError(refusal)
    // By full path: a git.exe in the project must not run in its place.
    const git = findExecutable('git')
    if (!git)
      throw new WorkspaceError('git is not installed on the node.')
    // Only a real .git folder makes a repository, not a project whose own files look like one (config, HEAD, objects).
    const settings = ['-c', 'safe.bareRepository=explicit', '-c', 'protocol.ext.allow=never', ...(runHooks ? [] : ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'])]
    const fixed: Record<typeof command, string[]> = {
      status: ['status', '--short', '--branch'],
      diff: ['--no-pager', 'diff', '--no-ext-diff', '--no-textconv'],
      add: ['add'],
      commit: ['commit'],
      log: ['--no-pager', 'log', '--no-ext-diff', '--no-textconv', '--oneline', '-n', '30'],
      init: ['init'],
      push: ['push'],
    }
    try {
      const { stdout, stderr } = await run(git, [...settings, ...fixed[command], ...args], { cwd, maxBuffer: 16 * 2 ** 20, windowsHide: true, timeout: 120_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', GIT_CEILING_DIRECTORIES: this.root } })
      return { stdout: stdout.slice(0, 4 * 2 ** 20), stderr: stderr.slice(0, 2 ** 20), code: 0 }
    }
    catch (error) {
      const e = error as { stdout?: string, stderr?: string, code?: number | string }
      return { stdout: e.stdout ?? '', stderr: e.stderr ?? String(error), code: typeof e.code === 'number' ? e.code : 1 }
    }
  }
}

/** Turns a simple glob (`*.ts`, `src/**\/*.py`) into a regular expression on forward-slash paths. */
export function globToRegex(glob: string): RegExp {
  let out = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!
    if (c === '*') {
      if (glob[i + 1] === '*') {
        out += '.*'
        i++
        if (glob[i + 1] === '/')
          i++
      }
      else {
        out += '[^/]*'
      }
    }
    else if (c === '?') {
      out += '[^/]'
    }
    else {
      out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  return new RegExp(`^${out}$`)
}

/** Files found, and what could not be read: whatever is under those folders is unknown, not gone. */
export type WalkedFiles = FileEntry[] & { unreadable: string[] }

/** Whether `rel` is one of these paths or lies under one. */
export function isUnder(rel: string, paths: Iterable<string>): boolean {
  for (const path of paths) {
    if (rel === path || rel.startsWith(`${path}/`))
      return true
  }
  return false
}

/**
 * Every file under `dir`, honoring .gitignore files on the way, never `.git` or `.wlink`, and not following links.
 * Throws when `dir` itself cannot be read. A folder further in that cannot be is listed in `unreadable`, so no one takes
 * its files for deleted ones.
 */
export async function walkFiles(dir: string): Promise<WalkedFiles> {
  const out: FileEntry[] = []
  const unreadable: string[] = []
  const root = resolve(dir)
  async function visit(folder: string, matchers: Array<ReturnType<typeof createIgnoreMatcher>>) {
    const here = [...matchers]
    const base = relative(root, folder).split(sep).join('/')
    let entries
    let ignoreText: string | undefined
    try {
      entries = await readdir(folder, { withFileTypes: true })
      ignoreText = entries.some(entry => entry.name === '.gitignore' && !entry.isDirectory()) ? await readFile(join(folder, '.gitignore'), 'utf8') : undefined
    }
    catch (error) {
      if (!base)
        throw error
      // Gone since its parent was listed: deleted. Anything else: there, but unknown.
      if (!isMissing(error))
        unreadable.push(base)
      return
    }
    if (ignoreText !== undefined)
      here.push(createIgnoreMatcher(ignoreText, base))
    for (const entry of entries) {
      const abs = join(folder, entry.name)
      const rel = relative(root, abs).split(sep).join('/')
      if (reservedName(entry.name) || entry.name.endsWith('.wlink-part') || entry.name.endsWith('.wlink-tmp'))
        continue
      const isDir = entry.isDirectory()
      if (here.some(m => m(rel, isDir)))
        continue
      if (entry.isSymbolicLink())
        continue
      if (isDir) {
        await visit(abs, here)
      }
      else if (entry.isFile()) {
        const info = await lstat(abs).catch((error) => {
          if (!isMissing(error))
            unreadable.push(rel)
          return undefined
        })
        if (info)
          out.push({ path: rel, size: info.size, mtimeMs: info.mtimeMs })
      }
    }
  }
  await visit(root, [])
  return Object.assign(out.sort((a, b) => a.path.localeCompare(b.path)), { unreadable })
}
