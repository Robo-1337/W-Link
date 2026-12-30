/**
 * What the node is receiving and sending right now, for its window's progress bars: project files coming in
 * (Send files), going out (Get files), and node updates. Each transfer counts bytes and files against the totals the
 * client announced, and works out the speed over the last few seconds.
 */

export type TransferDirection = 'receive' | 'send' | 'update'

export interface TransferView {
  id: string
  direction: TransferDirection
  /** Such as "Receiving my-game from LAPTOP". */
  label: string
  device: string
  bytes: number
  totalBytes?: number
  files: number
  totalFiles?: number
  /** Bytes per second over the last 5 seconds. */
  rate: number
  startedAt: number
  updatedAt: number
  done: boolean
}

interface Item extends TransferView {
  samples: Array<[number, number]>
}

/** A transfer with no news for this long has stopped (the client went away). */
const idleMs = 20_000
/** A finished transfer stays on screen this long at 100 %. */
const keepDoneMs = 4000

export class Transfers {
  private readonly items = new Map<string, Item>()

  /** Starts (or restarts) a transfer. */
  begin(id: string, info: { direction: TransferDirection, label: string, device: string, totalBytes?: number, totalFiles?: number }, now = Date.now()): void {
    this.items.set(id, { id, ...info, bytes: 0, files: 0, rate: 0, startedAt: now, updatedAt: now, done: false, samples: [[now, 0]] })
  }

  /** Whether a transfer with this ID is under way. */
  has(id: string): boolean {
    const item = this.items.get(id)
    return !!item && !item.done
  }

  /**
   * Counts `bytes` more, and a finished file when `fileDone`. A transfer that was not begun (a single file, say) is
   * begun with `fallback`, without totals.
   */
  progress(id: string, bytes: number, fileDone: boolean, fallback: Parameters<Transfers['begin']>[1], now = Date.now()): void {
    let item = this.items.get(id)
    if (!item || item.done) {
      this.begin(id, fallback, now)
      item = this.items.get(id)!
    }
    item.bytes += bytes
    if (fileDone)
      item.files++
    item.updatedAt = now
    item.samples.push([now, item.bytes])
    while (item.samples.length > 2 && now - item.samples[0]![0] > 5000)
      item.samples.shift()
    const [t0, b0] = item.samples[0]!
    item.rate = now > t0 ? (item.bytes - b0) / ((now - t0) / 1000) : 0
    if ((item.totalFiles !== undefined && item.files >= item.totalFiles) && (item.totalBytes === undefined || item.bytes >= item.totalBytes))
      item.done = true
  }

  /** Marks a transfer finished. */
  end(id: string, now = Date.now()): void {
    const item = this.items.get(id)
    if (item) {
      item.done = true
      item.updatedAt = now
    }
  }

  /** The transfers to show: under way, or finished a moment ago. */
  list(now = Date.now()): TransferView[] {
    for (const [id, item] of this.items) {
      if (now - item.updatedAt > (item.done ? keepDoneMs : idleMs))
        this.items.delete(id)
    }
    return [...this.items.values()].map(({ samples: _samples, ...view }) => ({ ...view, rate: now - view.updatedAt > 3000 ? 0 : view.rate }))
  }
}
