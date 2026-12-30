import process from 'node:process'

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * W-Link's small Windows programs (native/helpers): the job launcher, the WLinkDev agent, desktop access, and so on. They
 * are built with W-Link and come with it; nothing is compiled on the PCs it runs on.
 */
export type HelperName = 'wlink-job' | 'wlink-agent' | 'wlink-system' | 'wlink-procs' | 'wlink-kvm' | 'wlink-input' | 'wlink-ui' | 'wlink-update' | 'wlink-offload'

/** Where the helpers are: in the packaged app's resources, else where the build puts them. */
export function helpersDir(): string {
  if (process.env.WLINK_HELPERS_DIR)
    return process.env.WLINK_HELPERS_DIR
  const resources = (process as { resourcesPath?: string }).resourcesPath
  const packaged = resources && join(resources, 'helpers')
  if (packaged && existsSync(packaged))
    return packaged
  // From source: apps/desktop/out (the bundles) is three folders below the repository.
  return join(typeof __dirname === 'string' ? __dirname : process.cwd(), '..', '..', '..', 'native', 'helpers', 'build')
}

/** A helper's path, or undefined where there is none (not Windows, or helpers that were not built). */
export function helperProgram(dir: string, name: HelperName): string | undefined {
  const file = join(dir, `${name}.exe`)
  return process.platform === 'win32' && existsSync(file) ? file : undefined
}

/** Which source each helper was built from: the same as its "product version", for telling an older installed copy. */
export function helperSources(dir: string): Partial<Record<HelperName, string>> {
  try {
    const list = JSON.parse(readFileSync(join(dir, 'helpers.json'), 'utf8')) as Partial<Record<HelperName, { source: string }>>
    return Object.fromEntries(Object.entries(list).map(([name, { source }]) => [name, source]))
  }
  catch {
    return {}
  }
}
