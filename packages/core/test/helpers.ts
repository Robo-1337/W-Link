import type { AddressInfo } from 'node:net'

import type { NodeServer, NodeServerOptions } from '../src/node-server'

import { chmodSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AuditLog } from '../src/audit'
import { DeviceRegistry } from '../src/devices'
import { createIdentity } from '../src/identity'
import { createNodeServer } from '../src/node-server'
import { PairingWindow } from '../src/pairing'
import { JsonStore } from '../src/store'

const cleanups: Array<() => Promise<void> | void> = []

export async function cleanup(): Promise<void> {
  for (const step of cleanups.splice(0).reverse())
    await step()
}

export function tempStore(): JsonStore {
  const dir = mkdtempSync(join(tmpdir(), 'wlink-test-'))
  cleanups.push(() => removeTemp(dir))
  return new JsonStore(dir)
}

export interface TestNode {
  url: string
  port: number
  identity: ReturnType<typeof createIdentity>
  devices: DeviceRegistry
  pairing: PairingWindow
  audit: AuditLog
  store: JsonStore
  node: NodeServer
}

/** A node on 127.0.0.1 with a random port and a temporary settings folder. */
export async function startNode(options: Partial<NodeServerOptions> = {}): Promise<TestNode> {
  const store = tempStore()
  const identity = options.identity ?? createIdentity('test-node')
  const devices = await new DeviceRegistry(store, 'devices.json').load()
  const pairing = new PairingWindow(identity)
  const audit = new AuditLog(store)
  const node = createNodeServer({ identity, devices, pairing, audit, telemetry: async () => ({ gpus: [{ name: 'Test GPU' }] }), ...options })
  await new Promise<void>(resolve => node.server.listen(0, '127.0.0.1', resolve))
  cleanups.push(async () => {
    await node.close()
    await audit.flush()
  })
  const port = (node.server.address() as AddressInfo).port
  return { url: `https://127.0.0.1:${port}`, port, identity, devices, pairing, audit, store, node }
}

/**
 * Removes a temporary test folder. Windows can hold a new file for a moment (an antivirus scan, git's background
 * upkeep), so this retries for a while and then leaves the folder to the system's temp cleanup rather than fail a test.
 */
export function removeTemp(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
  catch {
    // Git's object files are read-only, and Electron's runtime refuses to delete read-only files. Clear the flag, retry.
    const writable = (path: string) => {
      for (const entry of readdirSync(path, { withFileTypes: true })) {
        const child = join(path, entry.name)
        if (entry.isDirectory())
          writable(child)
        else
          chmodSync(child, 0o666)
      }
    }
    try {
      writable(dir)
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
    }
    catch {}
  }
}
