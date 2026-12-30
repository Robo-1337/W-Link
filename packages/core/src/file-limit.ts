/**
 * The largest file a W-Link app lets through, when its owner set one. There is none unless they do.
 *
 * Each side applies its own limit to files that come in and go out. A sync leaves larger files out and says which; it
 * knows them by the words "file size limit", which nodes (Windows and Android) put in their refusal.
 */
import { statfs } from 'node:fs/promises'

/** "1.5 GB" */
export function sizeText(bytes: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB', 'PB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${unit && value < 100 ? Number(value.toFixed(1)) : Math.round(value)} ${units[unit]}`
}

/** The limit in bytes from a setting in MB. Undefined: no limit. */
export function limitBytes(megabytes: unknown): number | undefined {
  return typeof megabytes === 'number' && Number.isFinite(megabytes) && megabytes > 0 ? Math.floor(megabytes * 2 ** 20) : undefined
}

/** A limit in MB as the window sends it: 0 for none. Undefined when it is not one. */
export function cleanFileLimit(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.min(value, Number.MAX_SAFE_INTEGER / 2 ** 20) : undefined
}

/** Throws when a file is larger than this side allows. `whose`: "this PC" or "the node". */
export function checkFileLimit(path: string, size: number, limit: number | undefined, whose: string): void {
  if (limit !== undefined && size > limit)
    throw new Error(`"${path}" is ${sizeText(size)}, over ${whose}'s file size limit of ${sizeText(limit)}. It can be changed in W-Link's Settings on ${whose}.`)
}

export function isOverFileLimit(error: unknown): boolean {
  return / file size limit of /.test(String((error as Error)?.message ?? error))
}

/** Throws when `folder`'s drive has no room for a file, before any of it is sent. */
export async function checkRoom(folder: string, path: string, size: number): Promise<void> {
  const drive = await statfs(folder).catch(() => undefined)
  const free = drive && drive.bavail * drive.bsize
  if (free !== undefined && size > free)
    throw new Error(`There is no room for "${path}": it needs ${sizeText(size)}, and the drive has ${sizeText(free)} free.`)
}
