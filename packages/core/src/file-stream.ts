/**
 * Moving the bytes of large files between a socket and the disk, as fast as the network and the disks allow.
 *
 * - Sending reads several pieces ahead and hands them to the socket together, so the network never waits for the disk.
 * - Receiving gathers what comes into the same few large buffers, again and again: in Electron, making a new buffer for
 *   every small piece costs more than the network, the encryption, and the hashing.
 * - A receiver outlives its connection: when that breaks, another one goes on where it stopped, hash included.
 */
import type { Hash } from 'node:crypto'
import type { FileHandle } from 'node:fs/promises'
import type { Duplex } from 'node:stream'

import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { open } from 'node:fs/promises'

const pieceBytes = 2 ** 20
/** Pieces on their way at once: in a disk read, or given to the socket. */
const pieces = 4

/** The connection broke before everything was through. Trying again may work; any other error stays an error. */
export class ConnectionLost extends Error {}

/** Calls `done` once when the socket is of no use any more. Returns how to stop listening. */
function whenGone(socket: Duplex, done: () => void): () => void {
  const events = ['close', 'error', 'end'] as const
  events.forEach(event => socket.on(event, done))
  if (socket.destroyed)
    queueMicrotask(done)
  return () => events.forEach(event => socket.off(event, done))
}

/** Sends the bytes of a file from `from` up to `size`. Resolves when the socket has taken all of them; does not end it. */
export async function sendFile(socket: Duplex, path: string, from: number, size: number, onBytes: (n: number) => void = () => {}): Promise<void> {
  const handle = await open(path, 'r')
  try {
    const length = Math.min(pieceBytes, Math.max(1, size - from))
    const free: Buffer[] = []
    let made = 0
    let waiting = 0
    let failed: Error | undefined
    let wake = () => {}
    const fail = () => {
      failed ??= new ConnectionLost('The connection was lost while a file was being sent.')
      wake()
    }
    const stopListening = whenGone(socket, fail)
    const moment = () => new Promise<void>((resolve) => {
      wake = resolve
    })
    try {
      for (let offset = from; offset < size && !failed;) {
        const buffer = free.pop() ?? (made < pieces ? (made++, Buffer.allocUnsafeSlow(length)) : undefined)
        if (!buffer) {
          await moment()
          continue
        }
        const want = Math.min(length, size - offset)
        const { bytesRead } = await handle.read(buffer, 0, want, offset)
        if (bytesRead !== want)
          throw new Error('The file changed while it was being sent. Try again.')
        if (failed)
          break
        offset += bytesRead
        waiting++
        // The buffer is free again when the socket says that it has taken the piece.
        socket.write(buffer.subarray(0, bytesRead), (error) => {
          waiting--
          if (error)
            return fail()
          free.push(buffer)
          onBytes(bytesRead)
          wake()
        })
      }
      while (waiting && !failed)
        await moment()
      if (failed)
        throw failed
    }
    finally {
      stopListening()
    }
  }
  finally {
    await handle.close()
  }
}

/** Writes a file that comes over one connection, or several in a row, and hashes it on the way. */
export class FileReceiver {
  /** Bytes that arrived so far: where the next connection goes on. */
  offset = 0
  private hash: Hash = createHash('sha256')
  private current?: Buffer
  private used = 0
  private readonly free: Buffer[] = []
  private made = 0
  private writing = 0
  private failed?: Error
  private wake = () => {}

  private constructor(private readonly handle: FileHandle, readonly size: number, private readonly length: number) {}

  static async open(path: string, size: number): Promise<FileReceiver> {
    return new FileReceiver(await open(path, 'w'), size, Math.min(pieceBytes, Math.max(1, size)))
  }

  /**
   * Takes bytes from the socket until the file is whole. Throws ConnectionLost when the socket ends before: what came
   * is kept, and `receive` can be called again with another socket that starts at `offset`.
   */
  async receive(socket: Duplex, first?: Buffer, onBytes: (n: number) => void = () => {}): Promise<void> {
    let lost = false
    let paused = false
    const take = (chunk: Buffer) => {
      const part = chunk.length > this.size - this.offset ? chunk.subarray(0, this.size - this.offset) : chunk
      for (let at = 0; at < part.length;) {
        // Normally one is free, since the socket is paused before they run out.
        this.current ??= this.free.pop() ?? (this.made++, Buffer.allocUnsafeSlow(this.length))
        const n = part.copy(this.current, this.used, at)
        at += n
        this.used += n
        this.offset += n
        if (this.used === this.length)
          this.store()
      }
      if (part.length)
        onBytes(part.length)
      if (this.offset >= this.size) {
        socket.off('data', take)
        this.wake()
      }
      else if (!paused && !this.free.length && this.made >= pieces && !this.current) {
        paused = true
        socket.pause()
      }
    }
    const stopListening = whenGone(socket, () => {
      lost = true
      this.wake()
    })
    try {
      if (first?.length)
        take(first)
      if (this.offset < this.size) {
        socket.on('data', take)
        if (!paused)
          socket.resume()
      }
      while (this.offset < this.size && !lost && !this.failed) {
        await this.moment()
        if (paused && this.free.length) {
          paused = false
          socket.resume()
        }
      }
    }
    finally {
      socket.off('data', take)
      stopListening()
    }
    await this.settle()
    if (this.offset < this.size)
      throw new ConnectionLost(`The connection was lost after ${this.offset} of ${this.size} bytes.`)
  }

  /** Begins again from nothing: the other side cannot go on in the middle. */
  async restart(): Promise<void> {
    await this.settle()
    await this.handle.truncate(0)
    this.offset = 0
    this.hash = createHash('sha256')
  }

  /** Closes the whole file and gives its SHA-256. */
  async finish(): Promise<string> {
    await this.settle()
    await this.handle.close()
    return this.hash.digest('hex')
  }

  /** Closes the file as it is. Can be called at any time, and more than once. */
  async close(): Promise<void> {
    await this.settle().catch(() => {})
    await this.handle.close().catch(() => {})
  }

  private moment(): Promise<void> {
    return new Promise((resolve) => {
      this.wake = resolve
    })
  }

  /** Hashes and writes the buffer that is being filled. */
  private store(): void {
    const buffer = this.current!
    const length = this.used
    this.current = undefined
    this.used = 0
    this.hash.update(buffer.subarray(0, length))
    this.writing++
    this.handle.write(buffer, 0, length, this.offset - length).then(({ bytesWritten }) => {
      if (bytesWritten !== length)
        throw new Error('The disk did not take the whole file.')
      this.free.push(buffer)
    }).catch((error: Error) => {
      this.failed ??= error
    }).finally(() => {
      this.writing--
      this.wake()
    })
  }

  /** Everything that arrived is on the disk, or the disk's error is thrown. */
  private async settle(): Promise<void> {
    if (this.used)
      this.store()
    while (this.writing)
      await this.moment()
    if (this.failed)
      throw this.failed
  }
}

/** Reads one line (up to a newline) from a stream, and returns it with whatever came after it. */
export function readLine(socket: Duplex): Promise<{ line: string, rest: Buffer }> {
  return new Promise((resolve, reject) => {
    let buffered = Buffer.alloc(0)
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk])
      const at = buffered.indexOf(10)
      if (at >= 0) {
        cleanup()
        socket.pause()
        resolve({ line: buffered.subarray(0, at).toString('utf8'), rest: buffered.subarray(at + 1) })
      }
      else if (buffered.length > 64 * 1024) {
        cleanup()
        reject(new Error('The node sent no answer line.'))
      }
    }
    const onEnd = () => {
      cleanup()
      reject(new ConnectionLost('The node closed the stream without an answer.'))
    }
    const onError = (error: Error) => {
      cleanup()
      reject(new ConnectionLost(`The connection was lost: ${error.message}`))
    }
    const cleanup = () => {
      socket.removeListener('data', onData)
      socket.removeListener('end', onEnd)
      socket.removeListener('close', onEnd)
      socket.removeListener('error', onError)
    }
    socket.on('data', onData)
    socket.once('end', onEnd)
    socket.once('close', onEnd)
    socket.once('error', onError)
  })
}
