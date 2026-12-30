import process from 'node:process'

import { Buffer } from 'node:buffer'
import { open, realpath, stat } from 'node:fs/promises'
import { extname, isAbsolute, relative, resolve, win32 } from 'node:path'

/**
 * Read-only access to system files outside the workspace, for naming functions in profiles taken on the node: its
 * ntdll.dll, kernel32.dll, and GPU driver DLLs differ from the client PC's.
 *
 * The rule is narrow on purpose: only program files (DLLs, executables, drivers, symbols, resources) under the
 * Windows folder, after following links and junctions, and only reading. Nothing a person keeps (documents, browser
 * data, keys) lives there as such a file, and the registry hives and logs have other extensions.
 */
export const systemFileExtensions = new Set(['.dll', '.exe', '.sys', '.drv', '.ocx', '.cpl', '.winmd', '.mui', '.pdb', '.tlb', '.efi'])

/** The roots a system file must be in: the Windows folder. */
export function systemFileRoots(): string[] {
  return [process.env.SystemRoot || process.env.windir || 'C:\\Windows']
}

/** Why `path` may not be read, or undefined; checked on the real path, after links. */
export function systemFileRefusal(path: string, roots = systemFileRoots()): string | undefined {
  if (!win32.isAbsolute(path) || /^\\\\/.test(path))
    return 'Give a full local path, such as C:\\Windows\\System32\\ntdll.dll.'
  const ext = extname(path).toLowerCase()
  if (!systemFileExtensions.has(ext))
    return `Only program files can be read outside a project (${[...systemFileExtensions].join(' ')}), not "${ext || 'no extension'}".`
  const inside = roots.some((root) => {
    const back = relative(resolve(root), resolve(path))
    return back !== '' && !back.startsWith('..') && !isAbsolute(back)
  })
  if (!inside)
    return `Only files under the Windows folder (${roots.join(', ')}) can be read outside a project.`
  return undefined
}

/** One chunk of a system file, after the checks (also on the real path). */
export async function readSystemFile(path: string, offset: number, length: number): Promise<{ path: string, size: number, modified: number, data: Buffer, eof: boolean }> {
  const refusal = systemFileRefusal(path)
  if (refusal)
    throw new Error(refusal)
  let real: string
  try {
    real = await realpath(path)
  }
  catch {
    throw new Error(`There is no file ${path} on the node.`)
  }
  const again = systemFileRefusal(real)
  if (again)
    throw new Error(`${path} leads elsewhere: ${again}`)
  const info = await stat(real)
  if (!info.isFile())
    throw new Error(`${path} is not a file.`)
  const handle = await open(real, 'r')
  try {
    const want = Math.max(0, Math.min(length, info.size - offset))
    const data = Buffer.alloc(want)
    const { bytesRead } = want ? await handle.read(data, 0, want, offset) : { bytesRead: 0 }
    return { path: real, size: info.size, modified: info.mtimeMs, data: data.subarray(0, bytesRead), eof: offset + bytesRead >= info.size }
  }
  finally {
    await handle.close()
  }
}

/** A PE file's (DLL, EXE) link time stamp and image size: with the name, the key symbol servers use. */
export function peIdentity(head: Buffer): { timestamp: number, sizeOfImage: number, machine: string } | undefined {
  if (head.length < 64 || head.readUInt16LE(0) !== 0x5A4D)
    return undefined
  const pe = head.readUInt32LE(0x3C)
  if (pe + 0x58 > head.length || head.readUInt32LE(pe) !== 0x00004550)
    return undefined
  const machine = head.readUInt16LE(pe + 4)
  return {
    timestamp: head.readUInt32LE(pe + 8),
    sizeOfImage: head.readUInt32LE(pe + 24 + 56),
    machine: machine === 0x8664 ? 'x64' : machine === 0x14C ? 'x86' : machine === 0xAA64 ? 'arm64' : `0x${machine.toString(16)}`,
  }
}
