import { readdir, stat } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'

export interface LocalFile {
  /** Where it is on this PC, and where it goes in the project. */
  local: string
  remote: string
  size: number
}

/**
 * One local file, or every file of a local folder (not `.git` or `node_modules`), with its place in a node project:
 * `remotePath`, or for a folder without one, the project's root.
 */
export async function localFiles(localPath: string, remotePath = ''): Promise<LocalFile[]> {
  const source = resolve(localPath)
  const info = await stat(source).catch(() => undefined)
  if (!info)
    throw new Error(`"${localPath}" does not exist on this PC.`)
  if (info.isFile())
    return [{ local: source, remote: remotePath || basename(source), size: info.size }]
  const files: LocalFile[] = []
  const walk = async (dir: string, prefix: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules')
        continue
      const local = join(dir, entry.name)
      const remote = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory())
        await walk(local, remote)
      else if (entry.isFile())
        files.push({ local, remote, size: (await stat(local)).size })
    }
  }
  await walk(source, remotePath.replace(/\/+$/, ''))
  return files
}
