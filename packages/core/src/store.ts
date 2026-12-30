import process from 'node:process'

import { existsSync } from 'node:fs'
import { appendFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * The W-Link settings folder: `%APPDATA%\W-Link` on Windows. Only this Windows user can read it.
 * `WLINK_DATA_DIR` points it elsewhere, for tests and for trying the apps without touching real pairings.
 * `WLINK_SHARED_DIR` is the node's folder shared between its owner and WLinkDev (see wlinkdev.ts, the WLinkDev
 * session), so the node keeps one identity and one set of pairings in either account.
 */
export function defaultConfigDir(): string {
  return process.env.WLINK_DATA_DIR || process.env.WLINK_SHARED_DIR || join(process.env.APPDATA ?? join(homedir(), '.config'), 'W-Link')
}

/**
 * JSON files in one folder. Writes go to a temporary file first and then replace the old file,
 * so a crash or a sudden exit never leaves a half-written settings file behind.
 */
/** Writes to one file run one after the other (two at once would share the temporary file), whichever store asked. */
const writing = new Map<string, Promise<unknown>>()

export class JsonStore {
  constructor(readonly dir = defaultConfigDir()) {}

  path(name: string): string {
    return join(this.dir, name)
  }

  async read<T>(name: string): Promise<T | undefined> {
    const path = this.path(name)
    if (!existsSync(path))
      return undefined
    return JSON.parse(await readFile(path, 'utf8')) as T
  }

  async write(name: string, value: unknown): Promise<string> {
    const path = this.path(name)
    // Taken now: the caller may change the object while an earlier write is still running.
    const text = `${JSON.stringify(value, null, 2)}\n`
    const turn = (writing.get(path) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const temporary = `${path}.${process.pid}.tmp`
      await mkdir(this.dir, { recursive: true })
      await writeFile(temporary, text, { encoding: 'utf8', mode: 0o600 })
      await rename(temporary, path)
    })
    writing.set(path, turn)
    try {
      await turn
    }
    finally {
      if (writing.get(path) === turn)
        writing.delete(path)
    }
    return path
  }

  async remove(name: string): Promise<void> {
    await rm(this.path(name), { force: true })
  }

  /**
   * Adds a line to a log. With `maxBytes`, a log that has grown past it first becomes `<name>.1` (replacing the
   * older one), so a log takes at most about twice that much space.
   */
  async append(name: string, line: string, maxBytes?: number): Promise<void> {
    await mkdir(this.dir, { recursive: true })
    if (maxBytes && await stat(this.path(name)).then(info => info.size > maxBytes, () => false))
      await rename(this.path(name), this.path(`${name}.1`)).catch(() => {})
    await appendFile(this.path(name), `${line}\n`, { encoding: 'utf8', mode: 0o600 })
  }
}
