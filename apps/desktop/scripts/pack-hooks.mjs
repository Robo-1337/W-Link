/** electron-builder's hooks: whatever it puts into an exe, and the exe itself, carries the builder's signature. */
import { readdirSync } from 'node:fs'
import { join } from 'node:path'

import { signFiles } from '../../../scripts/signing.mjs'

function programsIn(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    return entry.isDirectory() ? programsIn(path) : /\.(?:exe|dll)$/i.test(entry.name) ? [path] : []
  })
}

export async function afterSign(context) {
  signFiles(programsIn(context.appOutDir))
}

/** Called for each program electron-builder makes, last for the portable exe. */
export default async function sign(configuration) {
  signFiles([configuration.path])
}
