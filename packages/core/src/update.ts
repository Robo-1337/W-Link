import type { AuditLog } from './audit'
import type { UpdateRequest } from './commands'
import type { KnownDevice } from './devices'
import type { NodeLink } from './node-link'
import type { Telemetry } from './telemetry'
import type { Transfers } from './transfers'

import { Buffer } from 'node:buffer'
import { createReadStream } from 'node:fs'
import { appendFile, mkdir, open, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { chunkBytes } from './commands'
import { shortFingerprint } from './identity'
import { isSealedBy, readSeal } from './update-seal'
import { hashFile } from './workspace'

/**
 * Node updates over the link: a paired client sends a new W-Link Node exe in chunks, the node checks it, and then
 * replaces its own exe and restarts (see the app's updater). It needs the node's **Allow updates** switch, which
 * starts off, and every step is in the audit log.
 */

/** The largest update a node takes, unless it sets `maxBytes`: far above any build, and no way to fill its disk. */
export const maxUpdateBytes = 1024 * 2 ** 20

export interface UpdateInfo {
  file: string
  size: number
  hash: string
  label?: string
  device: KnownDevice
}

export interface UpdateHostOptions {
  /** Where uploads are kept until they are applied. */
  dir: string
  /** The node's **Allow updates** switch. Off by default; read on every request. */
  enabled: () => boolean
  /** Why this node cannot update itself at all (for example, it does not run from the W-Link Node exe), or undefined. */
  unavailable?: () => string | undefined
  /** Replaces the node's exe with `info.file` and restarts. Resolves with a message once the restart is under way. */
  apply: (info: UpdateInfo) => Promise<string>
  /** Puts the previous exe back and restarts. */
  rollback?: () => Promise<string>
  /** Hands the PC to the WLinkDev account (the node's WLinkDev session). Resolves once the switch is under way. */
  switchSession?: (device: KnownDevice) => Promise<string>
  /** Gives the PC back to its owner (from the WLinkDev session). Resolves once WLinkDev is being signed out. */
  returnSession?: (device: KnownDevice, signOut: boolean) => Promise<string>
  /** Undoes a return that waits for the next restart. */
  rearmSession?: (device: KnownDevice) => Promise<string>
  /** Creates (on) or removes (off) the WLinkDev account on the node. Resolves once done. */
  setAccount?: (on: boolean, device: KnownDevice) => Promise<string>
  /** Opens pairing for a new device and returns its code (node-service.ts). */
  openPairing?: (device: KnownDevice) => { code: string, expiresAt: number }
  audit?: AuditLog
  /** The builder's public key (PEM): only updates sealed with it are taken (update-seal.ts). */
  key?: string
  /** The build that runs now: an older one is not an update (going back is `rollback`). */
  build?: string
  maxBytes?: number
  /** Progress of the upload, for the node window. */
  transfers?: Transfers
}

/** The upload in progress. One at a time: a new one from any device replaces it. */
interface Upload {
  fingerprint: string
  file: string
  size: number
}

export class UpdateHost {
  private upload?: Upload
  private busy = false

  constructor(readonly options: UpdateHostOptions) {}

  refusal(): string | undefined {
    if (!this.options.enabled())
      return 'Updates are off on the node. The node owner can turn on "Allow updates from paired devices" in W-Link Node > Settings.'
    return this.options.unavailable?.()
  }

  /** Why an exe that arrived whole may not replace this node, or undefined. */
  private sealRefusal(request: Extract<UpdateRequest, { cmd: 'update-apply' }>): string | undefined {
    if (!this.options.key)
      return undefined
    if (!request.signature || !request.build)
      return 'This update is not signed. The node takes only W-Link Node builds signed by whoever built it: send one made by the same "pnpm dist", with its .sig file next to it, from an up-to-date W-Link Client.'
    if (!isSealedBy(this.options.key, { build: request.build, size: request.size, sha256: request.hash, signature: request.signature }))
      return 'This update is signed with another key than this W-Link Node. Install it at that PC by hand if you trust it.'
    if (this.options.build && request.build < this.options.build)
      return `This update (build ${request.build}) is older than the running one (build ${this.options.build}). Use "Go back to previous" instead.`
    return undefined
  }

  private record(device: KnownDevice, request: UpdateRequest, action: string, detail: string) {
    this.options.audit?.record({ action, device: `${device.name} (${shortFingerprint(device.fingerprint)})${request.via === 'claude' ? ' via AI' : ''}`, detail })
  }

  async handle(request: UpdateRequest, device: KnownDevice): Promise<unknown> {
    switch (request.cmd) {
      case 'update-put': {
        if (this.busy)
          throw new Error('An update is being applied. Wait for the node to restart.')
        const data = Buffer.from(request.data, 'base64')
        const max = this.options.maxBytes ?? maxUpdateBytes
        if (request.offset === 0) {
          await mkdir(this.options.dir, { recursive: true })
          const file = join(this.options.dir, 'incoming.part')
          await writeFile(file, data)
          this.upload = { fingerprint: device.fingerprint, file, size: data.length }
          this.record(device, request, 'update-upload', 'started')
          this.options.transfers?.begin(`${device.fingerprint}:update`, { direction: 'update', label: 'Receiving a W-Link Node update', device: device.name, totalBytes: request.total, totalFiles: 1 })
          this.options.transfers?.progress(`${device.fingerprint}:update`, data.length, false, { direction: 'update', label: 'Receiving a W-Link Node update', device: device.name })
        }
        else {
          const upload = this.upload
          if (!upload || upload.fingerprint !== device.fingerprint)
            throw new Error('No update upload is in progress from this device. Start again from the beginning.')
          if (request.offset !== upload.size)
            throw new Error(`Update chunk out of order: expected offset ${upload.size}, got ${request.offset}.`)
          if (upload.size + data.length > max)
            throw new Error(`The update is larger than the node allows (${Math.round(max / 1024 / 1024)} MB).`)
          await appendFile(upload.file, data)
          upload.size += data.length
          this.options.transfers?.progress(`${device.fingerprint}:update`, data.length, false, { direction: 'update', label: 'Receiving a W-Link Node update', device: device.name })
        }
        return { received: this.upload!.size }
      }
      case 'update-apply': {
        const upload = this.upload
        if (!upload || upload.fingerprint !== device.fingerprint)
          throw new Error('No update was uploaded from this device.')
        if (this.busy)
          throw new Error('An update is already being applied.')
        this.busy = true
        try {
          const size = (await stat(upload.file)).size
          if (size !== request.size || size !== upload.size)
            throw new Error(`The update arrived incomplete: ${size} of ${request.size} bytes.`)
          const hash = await hashFile(upload.file)
          if (hash !== request.hash)
            throw new Error('The update arrived damaged: its SHA-256 does not match. Nothing was changed.')
          const refusal = this.sealRefusal(request)
          if (refusal) {
            this.record(device, request, 'update-refused', refusal)
            throw new Error(`${refusal} Nothing was changed.`)
          }
          // A Windows program starts with "MZ". Anything else is not an exe, whatever its name.
          const handle = await open(upload.file, 'r')
          const head = Buffer.alloc(2)
          await handle.read(head, 0, 2, 0)
          await handle.close()
          if (head.toString('latin1') !== 'MZ')
            throw new Error('The update is not a Windows program. Nothing was changed.')
          this.options.transfers?.end(`${device.fingerprint}:update`)
          const file = join(this.options.dir, `incoming-${hash.slice(0, 12)}.exe`)
          await rm(file, { force: true })
          await rename(upload.file, file)
          this.upload = undefined
          this.record(device, request, 'update-apply', `${request.label ? `${request.label}, ` : ''}${(size / 1024 / 1024).toFixed(1)} MB, sha256 ${hash.slice(0, 16)}`)
          const message = await this.options.apply({ file, size, hash, label: request.label, device })
          return { applying: true, message }
        }
        catch (error) {
          this.busy = false
          throw error
        }
      }
      case 'session-switch': {
        if (!this.options.switchSession)
          throw new Error('This node cannot switch to WLinkDev.')
        if (this.busy)
          throw new Error('An update is being applied.')
        this.record(device, request, 'session-switch', 'asked by the device')
        return { switching: true, message: await this.options.switchSession(device) }
      }
      case 'session-return': {
        if (!this.options.returnSession)
          throw new Error('This node cannot return the PC to its owner.')
        const signOut = request.signOut !== false
        this.record(device, request, 'session-return', signOut ? 'sign WLinkDev out now, asked by the device' : 'at the next restart, asked by the device')
        return { returning: true, message: await this.options.returnSession(device, signOut) }
      }
      case 'session-rearm': {
        if (!this.options.rearmSession)
          throw new Error('This node cannot keep the PC in WLinkDev.')
        this.record(device, request, 'session-rearm', 'asked by the device')
        return { message: await this.options.rearmSession(device) }
      }
      case 'pair-open': {
        // A person pairs a new device; an AI app never adds devices to a node.
        if (request.via === 'claude')
          throw new Error('Pairing a new device is for people, not for AI apps.')
        if (!this.options.openPairing)
          throw new Error('This node cannot open pairing from a paired device.')
        const opened = this.options.openPairing(device)
        this.record(device, request, 'pair-open', 'opened pairing for a new device, asked by the device')
        return opened
      }
      case 'account-set': {
        if (!this.options.setAccount)
          throw new Error('This node cannot manage the W-Link account.')
        this.record(device, request, 'account-set', request.on ? 'create, asked by the device' : 'remove, asked by the device')
        return { message: await this.options.setAccount(request.on, device) }
      }
      case 'update-rollback': {
        if (!this.options.rollback)
          throw new Error('This node cannot roll back.')
        if (this.busy)
          throw new Error('An update is being applied.')
        this.busy = true
        try {
          this.record(device, request, 'update-rollback', 'asked by the device')
          return { applying: true, message: await this.options.rollback() }
        }
        catch (error) {
          this.busy = false
          throw error
        }
      }
    }
  }
}

export interface SendUpdateProgress {
  sent: number
  total: number
}

/**
 * Sends a W-Link Node exe to the node and asks it to apply it. Resolves with the node's answer once the node has
 * accepted the update and started restarting; the link drops shortly after.
 */
export async function sendUpdate(link: NodeLink, file: string, options: { via?: 'app' | 'claude', label?: string, onProgress?: (progress: SendUpdateProgress) => void } = {}): Promise<{ message: string, hash: string, size: number }> {
  const { size } = await stat(file)
  const hash = await hashFile(file)
  const seal = await readSeal(file)
  if (seal && (seal.sha256 !== hash || seal.size !== size))
    throw new Error(`${file}.sig belongs to another build of this file. Build it again.`)
  let offset = 0
  for await (const chunk of createReadStream(file, { highWaterMark: chunkBytes })) {
    const data = chunk as Buffer
    await link.call({ cmd: 'update-put', via: options.via, offset, data: data.toString('base64'), total: size })
    offset += data.length
    options.onProgress?.({ sent: offset, total: size })
  }
  const reply = await link.call<{ message: string }>({ cmd: 'update-apply', via: options.via, size, hash, label: options.label, build: seal?.build, signature: seal?.signature })
  return { message: reply.message, hash, size }
}

/**
 * After an update or rollback was accepted: waits until the node answers again as a new process (its `startedAt`
 * differs from `previousStart`; `previous` is what it said before, to notice a new refusal) and has the update script's outcome, and returns its switches, version, and that
 * outcome. Throws when it does not come back in time.
 */
export async function waitForRestart(link: NodeLink, previousStart: number | undefined, timeoutMs = 180_000, previous?: { lastUpdate?: { at: number } }): Promise<NonNullable<Telemetry['node']>> {
  const deadline = Date.now() + timeoutMs
  let back: { node: NonNullable<Telemetry['node']>, at: number } | undefined
  let refused: string | undefined
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 2000))
    try {
      const telemetry = await link.call<Telemetry>({ cmd: 'status' })
      // Still the same process, and it says that the update did not go through (Android asked, or refused).
      if (previous && telemetry.node?.startedAt === previousStart && telemetry.node?.lastUpdate?.ok === false && telemetry.node.lastUpdate.at !== previous.lastUpdate?.at)
        refused = telemetry.node.lastUpdate.message
      if (refused)
        break
      if (telemetry.node && telemetry.node.startedAt !== previousStart) {
        // The script reports its outcome a moment after the node is back; a node that has none after 20 s is returned without.
        back ??= { node: telemetry.node, at: Date.now() }
        if (telemetry.node.lastUpdate || Date.now() - back.at > 20_000)
          return telemetry.node
      }
    }
    catch {
      // The node is restarting: no answer for a while is expected.
    }
  }
  if (refused)
    throw new Error(refused)
  throw new Error(`The node did not answer within ${Math.round(timeoutMs / 1000)} seconds after the restart. Check W-Link Node on that PC; its update.log is in the W-Link settings folder.`)
}
