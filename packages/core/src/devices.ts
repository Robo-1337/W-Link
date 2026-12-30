import type { PairedDevice } from './pairing'
import type { JsonStore } from './store'

/**
 * The devices this side has paired with, kept in one JSON file:
 * `devices.json` on the node (paired clients) and `nodes.json` on the client (paired nodes).
 * A device is known by its public-key fingerprint. Forgetting it deletes its pin and link key,
 * so it must pair again with a new code.
 */
export interface KnownDevice extends PairedDevice {
  /** The client keeps the node's address. The node leaves it empty. */
  url?: string
  lastSeen?: number
}

/**
 * Finds a paired device by its name or its ID (the start of its fingerprint: `4E5F 6071` or `4e5f6071`, 4 characters
 * at least). Case and spaces do not matter, so `Galaxy S22` and `galaxys22` both find "Galaxy S22".
 */
export function findDevice<T extends { name: string, fingerprint: string }>(devices: T[], query: string): T | undefined {
  const squeeze = (text: string) => text.toLowerCase().replace(/\s/g, '')
  const wanted = squeeze(query)
  if (!wanted)
    return undefined
  return devices.find(d => d.name.trim().toLowerCase() === query.trim().toLowerCase())
    ?? devices.find(d => squeeze(d.name) === wanted)
    ?? (/^[0-9a-f]{4,64}$/.test(wanted) ? devices.find(d => d.fingerprint.toLowerCase().startsWith(wanted)) : undefined)
}

interface DevicesFile {
  version: 1
  devices: KnownDevice[]
}

export class DeviceRegistry {
  private devices = new Map<string, KnownDevice>()

  constructor(private readonly store: JsonStore, private readonly file: string) {}

  async load(): Promise<this> {
    const saved = await this.store.read<DevicesFile>(this.file)
    this.devices = new Map((saved?.devices ?? []).map(device => [device.fingerprint, device]))
    return this
  }

  private async save(): Promise<void> {
    await this.store.write(this.file, { version: 1, devices: this.list() } satisfies DevicesFile)
  }

  list(): KnownDevice[] {
    return [...this.devices.values()].sort((a, b) => a.pairedAt - b.pairedAt)
  }

  get(fingerprint: string): KnownDevice | undefined {
    return this.devices.get(fingerprint)
  }

  /** Adds a device, or replaces the one with the same fingerprint (pairing again). */
  async add(device: KnownDevice): Promise<void> {
    this.devices.set(device.fingerprint, device)
    await this.save()
  }

  async forget(fingerprint: string): Promise<boolean> {
    const removed = this.devices.delete(fingerprint)
    if (removed)
      await this.save()
    return removed
  }

  /** Records when a device was last seen. Kept in memory only, so each request does not write the disk. */
  touch(fingerprint: string, at = Date.now()): void {
    const device = this.devices.get(fingerprint)
    if (device)
      device.lastSeen = at
  }
}
