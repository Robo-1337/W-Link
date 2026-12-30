import process from 'node:process'

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

import { helperProgram, helpersDir } from '@wlink/core'

/**
 * Replacing the running W-Link Node exe with a new one, and restarting it.
 *
 * The portable exe cannot overwrite itself while it runs. So the node starts W-Link's updater (native/helpers,
 * wlink-update.exe) and quits. The updater swaps the exes, starts the new one, and waits up to 60 seconds for it to report
 * that it is listening (`update-health.json`); when it does not, it puts the previous exe back. See wlink-update.cs.
 *
 * Every step goes to `update.log` in the settings folder, and the outcome to `update-result.json`, which the node shows
 * (and records in its audit log) the next time it starts.
 */

declare const __WLINK_BUILD__: string
declare const __WLINK_VERSION__: string
declare const __WLINK_UPDATE_KEY__: string
/** When this app was built: tells two builds of the same version apart. */
export const buildId: string = typeof __WLINK_BUILD__ === 'string' ? __WLINK_BUILD__ : 'dev'
export const appVersion: string = typeof __WLINK_VERSION__ === 'string' ? __WLINK_VERSION__ : '0.0.0'

/** The public key of whoever built this app: only updates sealed with it are taken (core update-seal.ts). */
export const updateKey: string | undefined = (typeof __WLINK_UPDATE_KEY__ === 'string' && __WLINK_UPDATE_KEY__) || undefined

/** The W-Link Node exe this process was started from, or undefined when it runs from source. */
export function runningExe(): string | undefined {
  return process.env.PORTABLE_EXECUTABLE_FILE || undefined
}

export interface UpdateResult {
  ok: boolean
  mode: 'update' | 'rollback'
  message: string
  at: number
}

/**
 * Starts the updater, which outlives this process; the caller quits the app right after. `incoming` is the checked new exe
 * with its SHA-256 (for an update), `dataDir` the settings folder.
 *
 * The updater runs from a copy in the settings folder: the app's own folder is unpacked anew by the exe it starts.
 */
export async function startSwap(options: { mode: 'update' | 'rollback', target: string, incoming?: { file: string, hash: string }, dataDir: string }): Promise<void> {
  const program = helperProgram(helpersDir(), 'wlink-update')
  if (!program)
    throw new Error('The updater (wlink-update.exe) is missing from this W-Link Node.')
  const dir = join(options.dataDir, 'updater')
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const copy = join(dir, 'wlink-update.exe')
  await copyFile(program, copy)
  await writeFile(join(options.dataDir, pendingFile), JSON.stringify({ mode: options.mode, at: Date.now() }), 'utf8')
  const args = [`mode=${options.mode}`, `target=${options.target}`, `pid=${process.pid}`, `data=${options.dataDir}`, ...(options.incoming ? [`incoming=${options.incoming.file}`, `sha256=${options.incoming.hash}`] : [])]
  // Detached: a child of this app would end with it.
  const child = spawn(copy, args, { cwd: options.dataDir, detached: true, stdio: 'ignore', windowsHide: true })
  await new Promise<void>((resolve, reject) => {
    child.once('error', error => reject(new Error(`The updater could not be started: ${error.message}`)))
    child.once('spawn', () => resolve())
  })
  child.unref()
}

/** Written while an update is under way: the node it starts then looks for the outcome. */
const pendingFile = 'update-pending.json'

/** Whether an update started this node, whose outcome is still to come (`update.ps1`: from a version before 2026-12-29). */
export function updatePending(dataDir: string): boolean {
  return existsSync(join(dataDir, pendingFile)) || existsSync(join(dataDir, 'update.ps1'))
}

/** Removes what an update left behind, once its outcome is known. */
export async function cleanUpUpdate(dataDir: string): Promise<void> {
  for (const name of [pendingFile, 'update.ps1', 'updater'])
    await rm(join(dataDir, name), { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {})
}

/** The new node tells the update script that it started and listens. */
export async function reportHealthy(dataDir: string): Promise<void> {
  await writeFile(join(dataDir, 'update-health.json'), JSON.stringify({ build: buildId, pid: process.pid, at: Date.now() }), 'utf8')
}

/** The outcome of the last update or rollback, once: the file is removed after it is read. */
export async function takeUpdateResult(dataDir: string): Promise<UpdateResult | undefined> {
  const file = join(dataDir, 'update-result.json')
  if (!existsSync(file))
    return undefined
  try {
    const text = (await readFile(file, 'utf8')).replace(/^\uFEFF/, '')
    return JSON.parse(text) as UpdateResult
  }
  catch {
    return undefined
  }
  finally {
    await rm(file, { force: true })
  }
}

/** The exe kept from before the last update, when there is one. */
export function previousExe(target: string): string | undefined {
  const file = join(dirname(target), `${basename(target, '.exe')}.previous.exe`)
  return existsSync(file) ? file : undefined
}
