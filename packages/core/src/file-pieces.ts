/**
 * One large file over several connections at once.
 *
 * The file is cut into pieces of 1 MB. Each connection carries whichever piece is next, as fast as it can, so a fast one
 * simply carries more. The receiver puts them in order again before they are hashed and written, holds only a limited
 * number that came early, and says how far it is. Near the end, or when a slow connection holds the others up, a free one
 * brings the missing piece again; whichever copy comes first counts. A connection that breaks loses nothing but its
 * unfinished pieces, which the others take over.
 *
 * On /v1/stream, op `pieces`. After the 101 the node says `{"size", "modified"}` (get) or `{"next", "window"}` (put).
 * - get: the client sends piece numbers (4 bytes each), the node answers with those pieces, in that order.
 * - put: the client sends a piece number and the piece, again and again. The node answers with lines: `{"got"}` for each
 *   piece, on the connection that brought it, `{"next"}` as it gets on, and at the end `{"ok"}`, with `error` when it is
 *   not. Only `got` tells how fast a connection is: what this PC wrote may still wait in its own buffers.
 */
import type { Hash } from 'node:crypto'
import type { FileHandle } from 'node:fs/promises'
import type { Duplex } from 'node:stream'
import type { NetworkPath, NetworkPaths, PathChooser } from './network-paths'

import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { open } from 'node:fs/promises'
import { dirname } from 'node:path'

import { checkRoom } from './file-limit'
import { ConnectionLost, readLine } from './file-stream'

export const pieceBytes = 2 ** 20
/** Pieces that may be on their way or wait for an earlier one: 128 MB of memory at most. */
export const pieceWindow = 128
/** Files from this size on go over all connections: smaller ones are over before it helps. */
export const piecesFrom = 32 * 2 ** 20

/** Puts pieces in order, hashes and writes them. */
export class PieceReceiver {
  /** Pieces that are on the disk, all from the start on. */
  next = 0
  readonly count: number
  failed?: Error
  /** Called whenever `next` or `failed` changed. */
  onChange: () => void = () => {}
  private taken = 0
  private writing = 0
  private readonly early = new Map<number, Buffer>()
  private readonly written = new Set<number>()
  private readonly free: Buffer[] = []
  private readonly hash: Hash = createHash('sha256')

  private constructor(private readonly handle: FileHandle, readonly size: number) {
    this.count = Math.ceil(size / pieceBytes)
  }

  static async open(path: string, size: number): Promise<PieceReceiver> {
    return new PieceReceiver(await open(path, 'w'), size)
  }

  lengthOf(index: number): number {
    return Math.min(pieceBytes, this.size - index * pieceBytes)
  }

  has(index: number): boolean {
    return index < this.taken || this.early.has(index)
  }

  /** A buffer for the next piece that comes in. Give it back with `accept` or `release`. */
  buffer(): Buffer {
    return this.free.pop() ?? Buffer.allocUnsafeSlow(pieceBytes)
  }

  release(buffer: Buffer): void {
    if (this.free.length < pieceWindow)
      this.free.push(buffer)
  }

  /** Takes a whole piece. False: it was there already. */
  accept(index: number, buffer: Buffer): boolean {
    if (this.has(index) || this.failed) {
      this.release(buffer)
      return false
    }
    this.early.set(index, buffer)
    this.advance()
    return true
  }

  private advance(): void {
    while (this.writing < 3 && !this.failed && this.early.has(this.taken)) {
      const index = this.taken++
      const buffer = this.early.get(index)!
      const length = this.lengthOf(index)
      this.early.delete(index)
      this.hash.update(buffer.subarray(0, length))
      this.writing++
      this.handle.write(buffer, 0, length, index * pieceBytes).then(({ bytesWritten }) => {
        if (bytesWritten !== length)
          throw new Error('The disk did not take the whole file.')
        this.written.add(index)
        while (this.written.delete(this.next))
          this.next++
        this.release(buffer)
      }).catch((error: Error) => {
        this.failed ??= error
      }).finally(() => {
        this.writing--
        this.advance()
        this.onChange()
      })
    }
  }

  /** Closes the whole file and gives its SHA-256. */
  async finish(): Promise<string> {
    await this.handle.close()
    return this.hash.digest('hex')
  }

  async close(): Promise<void> {
    this.failed ??= new Error('The transfer was ended.')
    while (this.writing)
      await new Promise(resolve => setTimeout(resolve, 5))
    await this.handle.close().catch(() => {})
  }
}

/** Reads a stream of parts whose lengths are known only one at a time, straight into the buffers they belong in. */
export class PartReader {
  private at = 0

  /** `target` gives the buffer for the part that comes next and its length, or undefined when none is expected. */
  constructor(private readonly target: () => { buffer: Buffer, length: number } | undefined, private readonly done: () => void) {}

  push(chunk: Buffer): void {
    for (let from = 0; from < chunk.length;) {
      const part = this.target()
      if (!part)
        throw new Error('Bytes came that nobody asked for.')
      const n = chunk.copy(part.buffer, this.at, from, Math.min(chunk.length, from + part.length - this.at))
      from += n
      this.at += n
      if (this.at === part.length) {
        this.at = 0
        this.done()
      }
    }
  }
}

/** Everyone who waits for something to change looks again. */
class Bell {
  private waiting: Array<() => void> = []
  ring = () => {
    this.waiting.splice(0).forEach(wake => wake())
  }

  wait(): Promise<void> {
    return new Promise(resolve => this.waiting.push(resolve))
  }
}

interface Shared {
  /** Pieces that are on their way, by the connections that carry them, since when. */
  carried: Map<number, Map<string, number>>
  bell: Bell
  /** The whole file is through. */
  whole: () => boolean
  /** It ended without that. */
  stopped: boolean
  progress: number
}

const over = (shared: Shared) => shared.stopped || shared.whole()

/**
 * How many pieces a connection takes at a time: about 200 ms of what it carries. A slow one that took more would hold
 * up the others, who can only get so far ahead of its pieces.
 */
class Pace {
  private bytes = 0
  private since = performance.now()
  private rate = 0

  count(n: number): void {
    this.bytes += n
    const passed = performance.now() - this.since
    if (passed > 250) {
      this.rate = this.bytes / passed * 1000
      this.bytes = 0
      this.since = performance.now()
    }
  }

  get pieces(): number {
    return Math.max(2, Math.min(mostAtOnce, Math.ceil(this.rate * 0.2 / pieceBytes)))
  }
}
const mostAtOnce = 16

/** A second copy of a piece is worth it when the first is this late. */
const lateMs = 700

/** The next piece for a connection: the first that nobody carries, else one that another connection is late with. */
function pick(shared: Shared, path: string, from: number, count: number, missing: (index: number) => boolean): number | undefined {
  const end = Math.min(count, from + pieceWindow)
  let late: number | undefined
  for (let index = from; index < end; index++) {
    if (!missing(index))
      continue
    const by = shared.carried.get(index)
    if (!by?.size)
      return index
    if (late === undefined && by.size === 1 && !by.has(path) && performance.now() - [...by.values()][0]! > lateMs)
      late = index
  }
  return late
}

function carry(shared: Shared, index: number, path: string): void {
  const by = shared.carried.get(index) ?? new Map<string, number>()
  by.set(path, performance.now())
  shared.carried.set(index, by)
}

function drop(shared: Shared, path: string): void {
  for (const [index, by] of shared.carried) {
    by.delete(path)
    if (!by.size)
      shared.carried.delete(index)
  }
}

/**
 * Runs `connection` on every path, again after it broke, until the file is through. One that keeps failing while
 * others get on is left out. When none gets on for `patienceMs`, its error is thrown; any other error at once.
 */
async function overAll(paths: NetworkPath[], chooser: PathChooser, shared: Shared, patienceMs: number, closed: () => boolean, connection: (path: NetworkPath) => Promise<void>): Promise<void> {
  let failed: unknown
  let since = Date.now()
  let best = shared.progress
  // Measurements end and pieces get late by the clock too, not only when bytes come.
  const clock = setInterval(shared.bell.ring, 100)
  try {
    await Promise.all(paths.map(async (path) => {
      let wait = 250
      while (!over(shared)) {
        const before = shared.progress
        try {
          await connection(path)
        }
        catch (error) {
          drop(shared, path.name)
          chooser.down(path.name)
          shared.bell.ring()
          if (over(shared))
            return
          if (!(error instanceof ConnectionLost)) {
            failed = error
            shared.stopped = true
            return
          }
          if (shared.progress > best) {
            best = shared.progress
            since = Date.now()
          }
          if (closed() || Date.now() - since > patienceMs) {
            failed = error
            shared.stopped = true
            return
          }
          wait = shared.progress > before ? 250 : Math.min(wait * 2, 5000)
          const until = Date.now() + wait
          while (!over(shared) && Date.now() < until)
            await shared.bell.wait()
        }
      }
    }))
  }
  finally {
    clearInterval(clock)
    shared.bell.ring()
  }
  if (!shared.whole())
    throw failed ?? new Error('The transfer was ended.')
}

/** Gets one file over all connections into `partial`. Returns its SHA-256. */
export async function getPieces(paths: NetworkPaths, list: NetworkPath[], patienceMs: number, ask: { project: string, path: string, expect?: { bytes: number, files: number }, via?: 'app' | 'claude' }, partial: string, onBytes: (n: number) => void): Promise<string> {
  const chooser = paths.chooser('get', list)
  chooser.resume()
  let receiver: PieceReceiver | undefined
  let opening: Promise<PieceReceiver> | undefined
  let version = ''
  const shared: Shared = { carried: new Map(), bell: new Bell(), whole: () => !!receiver && receiver.next >= receiver.count, stopped: false, progress: 0 }
  try {
    await overAll(list, chooser, shared, patienceMs, () => list.every(path => path.link.closed), async (path) => {
      while (!chooser.active().includes(path.name) && !over(shared))
        await shared.bell.wait()
      if (over(shared))
        return
      const socket = await path.link.openStream({ op: 'pieces', direction: 'get', ...ask, size: 0 })
      socket.on('error', () => {})
      try {
        const { line, rest } = await readLine(socket)
        chooser.up(path.name)
        const { size, modified } = JSON.parse(line) as { size: number, modified: number }
        if (version && version !== `${size} ${modified}`)
          throw new Error(`"${ask.path}" changed on the node while it was downloading. Try again.`)
        version = `${size} ${modified}`
        opening ??= checkRoom(dirname(partial), ask.path, size).then(() => PieceReceiver.open(partial, size))
        const to = receiver ??= await opening
        to.onChange = shared.bell.ring
        const asked: number[] = []
        const pace = new Pace()
        let lost = false
        let bad: unknown
        let buffer: Buffer | undefined
        const reader = new PartReader(() => {
          if (!asked.length)
            return undefined
          buffer ??= to.buffer()
          return { buffer, length: to.lengthOf(asked[0]!) }
        }, () => {
          const index = asked.shift()!
          shared.carried.delete(index)
          if (to.accept(index, buffer!)) {
            shared.progress++
            onBytes(to.lengthOf(index))
          }
          buffer = undefined
          shared.bell.ring()
        })
        const take = (chunk: Buffer) => {
          chooser.count(path.name, chunk.length)
          pace.count(chunk.length)
          try {
            reader.push(chunk)
          }
          catch (error) {
            bad ??= error
            shared.bell.ring()
          }
        }
        const gone = () => {
          lost = true
          shared.bell.ring()
        }
        socket.on('close', gone).on('end', gone).on('data', take)
        if (rest.length)
          take(rest)
        socket.resume()
        try {
          while (!over(shared)) {
            if (bad ?? to.failed)
              throw bad ?? to.failed
            if (lost || socket.destroyed)
              throw new ConnectionLost('The connection was lost while a file was coming.')
            // A few asked ahead, so that the node never waits for the next question.
            while (asked.length < pace.pieces + 1 && chooser.active().includes(path.name)) {
              const index = pick(shared, path.name, to.next, to.count, i => !to.has(i))
              if (index === undefined)
                break
              carry(shared, index, path.name)
              asked.push(index)
              const question = Buffer.allocUnsafe(4)
              question.writeUInt32LE(index)
              socket.write(question)
            }
            await shared.bell.wait()
          }
        }
        finally {
          socket.off('data', take)
          if (buffer)
            to.release(buffer)
        }
      }
      finally {
        socket.destroy()
      }
    })
    return await receiver!.finish()
  }
  catch (error) {
    paths.forget()
    throw error
  }
  finally {
    shared.stopped = true
    shared.bell.ring()
    await receiver?.close()
  }
}

/** Sends one file over all connections. Resolves once the node checked and stored it. */
export async function putPieces(paths: NetworkPaths, list: NetworkPath[], patienceMs: number, ask: { project: string, path: string, size: number, hash: string, upload?: boolean, via?: 'app' | 'claude' }, file: string, onBytes: (n: number) => void): Promise<void> {
  const chooser = paths.chooser('put', list)
  chooser.resume()
  const resume = randomUUID()
  const count = Math.ceil(ask.size / pieceBytes)
  let next = 0
  let window = pieceWindow
  let answer: { ok: boolean, error?: string } | undefined
  const shared: Shared = { carried: new Map(), bell: new Bell(), whole: () => !!answer, stopped: false, progress: 0 }
  const handle = await open(file, 'r')
  const hear = (line: string): number | undefined => {
    const said = JSON.parse(line) as { next?: number, window?: number, got?: number, ok?: boolean, error?: string }
    if (said.window)
      window = Math.min(pieceWindow, said.window)
    if (said.next !== undefined && said.next > next) {
      onBytes(Math.min(ask.size, said.next * pieceBytes) - Math.min(ask.size, next * pieceBytes))
      for (; next < said.next; next++)
        shared.carried.delete(next)
      shared.progress = next
    }
    if (said.ok !== undefined)
      answer ??= { ok: said.ok, error: said.error }
    shared.bell.ring()
    return said.got
  }
  try {
    await overAll(list, chooser, shared, patienceMs, () => list.every(path => path.link.closed), async (path) => {
      while (!chooser.active().includes(path.name) && !over(shared))
        await shared.bell.wait()
      if (over(shared))
        return
      const socket = await path.link.openStream({ op: 'pieces', direction: 'put', ...ask, resume })
      socket.on('error', () => {})
      const free: Buffer[] = []
      const pace = new Pace()
      /** Pieces on this connection that the node has not confirmed. */
      const under = new Set<number>()
      try {
        const { line, rest } = await readLine(socket)
        chooser.up(path.name)
        hear(line)
        let lost = false
        let text = ''
        const take = (chunk: Buffer) => {
          text += chunk.toString('utf8')
          const lines = text.split('\n')
          text = lines.pop()!
          for (const said of lines) {
            const got = hear(said)
            if (got !== undefined && under.delete(got)) {
              const length = Math.min(pieceBytes, ask.size - got * pieceBytes)
              chooser.count(path.name, length)
              pace.count(length)
            }
          }
        }
        const gone = () => {
          lost = true
          shared.bell.ring()
        }
        socket.on('close', gone).on('end', gone).on('data', take)
        if (rest.length)
          take(rest)
        socket.resume()
        try {
          while (!over(shared)) {
            if (lost || socket.destroyed)
              throw new ConnectionLost('The connection was lost while a file was being sent.')
            const index = under.size < pace.pieces && chooser.active().includes(path.name) ? pick(shared, path.name, next, Math.min(count, next + window), i => i >= next) : undefined
            if (index === undefined) {
              await shared.bell.wait()
              continue
            }
            carry(shared, index, path.name)
            const buffer = free.pop() ?? Buffer.allocUnsafeSlow(pieceBytes + 4)
            under.add(index)
            const length = Math.min(pieceBytes, ask.size - index * pieceBytes)
            buffer.writeUInt32LE(index)
            const { bytesRead } = await handle.read(buffer, 4, length, index * pieceBytes)
            if (bytesRead !== length)
              throw new Error(`"${ask.path}" changed while it was being sent. Try again.`)
            socket.write(buffer.subarray(0, length + 4), () => free.push(buffer))
          }
        }
        finally {
          socket.off('data', take)
        }
      }
      finally {
        socket.destroy()
      }
    })
    if (!answer!.ok)
      throw new Error(answer!.error ?? `"${ask.path}" was not stored.`)
  }
  catch (error) {
    paths.forget()
    // Given up: the node need not wait for the rest.
    if (!answer) {
      await Promise.race([
        list[0]!.link.openStream({ op: 'pieces', direction: 'put', ...ask, resume, cancel: true }).then(socket => socket.destroy(), () => {}),
        new Promise(resolve => setTimeout(resolve, 3000).unref()),
      ])
    }
    throw error
  }
  finally {
    shared.stopped = true
    shared.bell.ring()
    await handle.close()
  }
}

// ---------------- the node's side ----------------

/** Sends the pieces the client asks for, in that order. */
export async function answerPieces(socket: Duplex, head: Buffer, file: string, size: number, onBytes: (n: number) => void): Promise<void> {
  const handle = await open(file, 'r')
  const count = Math.ceil(size / pieceBytes)
  const asked: number[] = []
  const bell = new Bell()
  const question = Buffer.allocUnsafe(4)
  let over = false
  const reader = new PartReader(() => ({ buffer: question, length: 4 }), () => {
    const index = question.readUInt32LE()
    if (index >= count || asked.length >= pieceWindow)
      throw new Error('A piece that is not there.')
    asked.push(index)
  })
  const end = () => {
    over = true
    bell.ring()
  }
  const take = (chunk: Buffer) => {
    try {
      reader.push(chunk)
    }
    catch {
      socket.destroy()
    }
    bell.ring()
  }
  socket.on('close', end).on('end', end).on('error', end).on('data', take)
  if (head.length)
    take(head)
  const free = Array.from({ length: 6 }, () => Buffer.allocUnsafeSlow(pieceBytes))
  try {
    while (!over && !socket.destroyed) {
      if (!asked.length || !free.length) {
        await bell.wait()
        continue
      }
      const index = asked.shift()!
      const buffer = free.pop()!
      const length = Math.min(pieceBytes, size - index * pieceBytes)
      const { bytesRead } = await handle.read(buffer, 0, length, index * pieceBytes)
      if (bytesRead !== length)
        break
      socket.write(buffer.subarray(0, length), () => {
        free.push(buffer)
        onBytes(length)
        bell.ring()
      })
    }
  }
  finally {
    socket.destroy()
    await handle.close()
  }
}

/** Takes the pieces that come over one connection. Resolves when it ends. */
export function takePieces(socket: Duplex, head: Buffer, to: PieceReceiver): Promise<void> {
  const header = Buffer.allocUnsafe(4)
  let index: number | undefined
  let buffer: Buffer | undefined
  const reader = new PartReader(() => {
    if (index === undefined)
      return { buffer: header, length: 4 }
    buffer ??= to.buffer()
    return { buffer, length: to.lengthOf(index) }
  }, () => {
    if (index === undefined) {
      index = header.readUInt32LE()
      if (index >= to.count || index >= to.next + pieceWindow)
        throw new Error('A piece that does not belong here.')
      return
    }
    to.accept(index, buffer!)
    if (!socket.destroyed)
      socket.write(`{"got":${index}}\n`)
    index = undefined
    buffer = undefined
  })
  return new Promise((resolve) => {
    const take = (chunk: Buffer) => {
      try {
        reader.push(chunk)
      }
      catch {
        socket.destroy()
      }
    }
    const end = () => {
      socket.off('data', take)
      if (buffer)
        to.release(buffer)
      buffer = undefined
      resolve()
    }
    socket.once('close', end).once('end', end).on('error', () => {})
    if (head.length)
      take(head)
    socket.on('data', take)
  })
}
