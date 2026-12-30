import type { DirEntry, ManualResult, NodeLink, SyncProgress } from '@wlink/core'
import type { ManualFilesView } from '../shared/contracts'

import { basename } from 'node:path'

import { Canceled, createFolder, deleteItems, errorMessage, getItems, listFolder, namesThere, sendItems } from '@wlink/core'

interface Sending { node: string, project: string, folder: string, paths: string[] }

const count = (n: number, one: string) => `${n.toLocaleString('en')} ${one}${n === 1 ? '' : 's'}`
const megabytes = (bytes: number) => (bytes >= 2 ** 30 ? `${(bytes / 2 ** 30).toFixed(2)} GB` : bytes >= 2 ** 20 ? `${(bytes / 2 ** 20).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`)

/**
 * The client's Files page: what a person sends, gets and deletes by hand. One thing at a time; a transfer has a link of
 * its own, so canceling it (closing that link) touches nothing else, and picking another node does not either.
 */
export class ManualFiles {
  private busy?: ManualFilesView['busy']
  private transfer?: NodeLink
  private progress?: ManualFilesView['progress']
  private startedAt = 0
  private result?: ManualFilesView['result']
  private error?: string
  private asking?: Sending & { taken: string[] }
  /** Goes up whenever something changed on a node, so the page lists its folder again. */
  private changes = 0
  private saved: string[] = []

  constructor(private readonly deps: { link: (node: string) => NodeLink | undefined, newLink: (node: string) => NodeLink, name: (node: string) => string }) {}

  view(): ManualFilesView {
    return { busy: this.busy, progress: this.progress && { ...this.progress }, result: this.result, error: this.error, changes: this.changes, ask: this.asking && { taken: this.asking.taken, count: this.asking.paths.length } }
  }

  private link(node: string): NodeLink {
    const link = this.deps.link(node)
    if (!link)
      throw new Error('That node is not paired any more.')
    return link
  }

  async list(node: string, project: string, folder: string): Promise<DirEntry[]> {
    return listFolder(this.link(node), project, folder)
  }

  /** Runs one action; what goes wrong is shown on the page. */
  private async run(busy: NonNullable<ManualFilesView['busy']>, work: () => Promise<void>): Promise<void> {
    if (this.busy)
      return
    this.busy = busy
    this.error = undefined
    this.result = undefined
    this.saved = []
    try {
      await work()
    }
    catch (error) {
      if (error instanceof Canceled)
        this.result = { text: busy === 'send' ? 'Canceled. Files that had already arrived stay there.' : 'Canceled. Nothing was saved here.', failed: [], canShow: false }
      else
        this.error = errorMessage(error)
    }
    finally {
      this.busy = undefined
      this.progress = undefined
      this.transfer?.close()
      this.transfer = undefined
      this.changes++
    }
  }

  private begin(node: string): NodeLink {
    this.startedAt = Date.now()
    return this.transfer = this.deps.newLink(node)
  }

  private readonly track = (label: string) => (p: SyncProgress) => {
    const seconds = (Date.now() - this.startedAt) / 1000
    // A large file is read once before it goes, so that the other side can check that it arrived whole.
    this.progress = { label: p.phase === 'check' && !p.bytes ? `Reading ${basename(p.file)} first` : label, bytes: p.bytes, totalBytes: p.totalBytes, files: p.done, totalFiles: p.total, rate: seconds > 0.5 ? p.bytes / seconds : 0 }
  }

  private finish(text: string, result: ManualResult): void {
    const { failed } = result
    this.saved = result.saved
    this.result = {
      text: `${text}${result.leftOut ? ` Left out: ${count(result.leftOut, 'folder')} of git's own.` : ''}${failed.length ? ` ${failed.length} could not go:` : ''}`,
      failed: failed.slice(0, 20),
      canShow: result.saved.length > 0,
    }
  }

  /** Sends files and folders. When some names are taken there, the page asks first (`answer`). */
  async send(request: Sending): Promise<void> {
    this.asking = undefined
    if (this.busy || !request.paths.length)
      return
    let taken: string[] = []
    await this.run('look', async () => {
      const link = this.link(request.node)
      await link.call({ cmd: 'project-create', project: request.project })
      taken = await namesThere(link, request.project, request.folder, request.paths)
    })
    if (this.error)
      return
    if (taken.length) {
      this.asking = { ...request, taken }
      return
    }
    await this.go(request, false)
  }

  async answer(how: string): Promise<void> {
    const request = this.asking
    this.asking = undefined
    if (request && (how === 'replace' || how === 'both'))
      await this.go(request, how === 'both')
  }

  private go({ node, project, folder, paths }: Sending, keepBoth: boolean): Promise<void> {
    const name = this.deps.name(node)
    const what = paths.length === 1 ? basename(paths[0]!) : count(paths.length, 'item')
    return this.run('send', async () => {
      const sent = await sendItems(this.begin(node), project, folder, paths, { keepBoth, onProgress: this.track(`Sending ${what} to ${name}`) })
      this.finish(`Sent ${count(sent.files, 'file')} (${megabytes(sent.bytes)}) to ${name} in ${sent.seconds.toFixed(1)} s.`, sent)
    })
  }

  get(node: string, project: string, folder: string, names: string[], target: string): Promise<void> {
    const name = this.deps.name(node)
    const what = names.length === 1 ? names[0]! : count(names.length, 'item')
    return this.run('get', async () => {
      const got = await getItems(this.begin(node), project, folder, names, target, { onProgress: this.track(`Getting ${what} from ${name}`) })
      this.finish(`Saved ${count(got.files, 'file')} (${megabytes(got.bytes)}) in ${target}.`, got)
    })
  }

  remove(node: string, project: string, folder: string, names: string[]): Promise<void> {
    return this.run('delete', async () => {
      const { removed, failed } = await deleteItems(this.link(node), project, folder, names)
      this.result = { text: `Moved ${count(removed, 'item')} to the trash (.wlink\\trash in ${project} on ${this.deps.name(node)}).${failed.length ? ' Not finished:' : ''}`, failed: failed.slice(0, 20), canShow: false }
    })
  }

  /** Makes a folder there. On an older node it comes with the first file that is sent into it. */
  makeFolder(node: string, project: string, path: string): Promise<void> {
    return this.run('folder', async () => {
      const link = this.link(node)
      await link.call({ cmd: 'project-create', project })
      if (!await createFolder(link, project, path))
        this.result = { text: 'This folder is made when you send something into it.', failed: [], canShow: false }
    })
  }

  cancel(): void {
    this.transfer?.close()
  }

  /** What the last Get saved, for showing it in Explorer. */
  lastSaved(): string | undefined {
    return this.saved[0]
  }
}
