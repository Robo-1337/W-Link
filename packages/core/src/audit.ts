import type { JsonStore } from './store'

export interface AuditEntry {
  /** What happened, such as `pair`, `forget`, `reject`, `command`. */
  action: string
  /** The device it concerns: a name and a short fingerprint. */
  device?: string
  detail?: string
}

/**
 * The append-only audit log: `%APPDATA%\W-Link\audit.log`, one JSON object per line.
 * It records security events and every action a paired device asks for. Writes are queued,
 * so lines stay in order, and a failed write never stops the node.
 */
export class AuditLog {
  private queue: Promise<void> = Promise.resolve()

  /** The log is rotated at `maxBytes`: the older part stays next to it as `audit.log.1`. */
  constructor(private readonly store: JsonStore, private readonly file = 'audit.log', private readonly maxBytes = 20 * 2 ** 20) {}

  record(entry: AuditEntry): void {
    const line = JSON.stringify({ at: new Date().toISOString(), ...entry })
    this.queue = this.queue.then(() => this.store.append(this.file, line, this.maxBytes)).catch(() => {})
  }

  /** Waits for every queued line, for a clean exit. */
  flush(): Promise<void> {
    return this.queue
  }
}
