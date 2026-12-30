import { statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import process from 'node:process'

/**
 * Finding the programs W-Link starts itself, by full path.
 *
 * Windows (and Node.js on it) looks for a program named without a path in the working folder first. W-Link starts git,
 * ripgrep and others inside project folders, whose files come from paired devices: a `git.exe` lying there must never
 * run in place of the real one.
 */

/** The Windows folder. */
export function windowsDir(): string {
  const dir = process.env.SystemRoot || process.env.windir
  return dir && isAbsolute(dir) ? dir : 'C:\\Windows'
}

/** One of Windows' own programs, by full path. */
export function system32(name: string): string {
  return join(windowsDir(), 'System32', name)
}

/** Windows PowerShell 5.1, by full path. */
export function powershellExe(): string {
  return join(windowsDir(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

/**
 * A program from PATH, by full path: only in absolute PATH folders, never in the working folder, and only a real
 * program (.exe or .com; scripts need a shell). Undefined when there is none.
 */
export function findExecutable(name: string, env: Record<string, string | undefined> = process.env): string | undefined {
  return findInPath(name, ['.exe', '.com'], env)
}

/** The same, but a script (.cmd or .bat, as npm makes them) counts too when there is no real program. The caller runs it through cmd.exe. */
export function findCommand(name: string, env: Record<string, string | undefined> = process.env): string | undefined {
  return findExecutable(name, env) ?? (process.platform === 'win32' ? findInPath(name, ['.cmd', '.bat'], env) : undefined)
}

function findInPath(name: string, endings: string[], env: Record<string, string | undefined>): string | undefined {
  const windows = process.platform === 'win32'
  const path = env.PATH ?? env.Path ?? Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? ''
  const names = !windows || endings.some(ending => name.toLowerCase().endsWith(ending)) ? [name] : endings.map(ending => name + ending)
  for (const entry of path.split(windows ? ';' : ':')) {
    const dir = entry.trim().replace(/^"|"$/g, '')
    if (!dir || !isAbsolute(dir))
      continue
    for (const file of names) {
      try {
        if (statSync(join(dir, file)).isFile())
          return join(dir, file)
      }
      catch {}
    }
  }
  return undefined
}

/** nvidia-smi: the NVIDIA driver puts it in System32; older ones in their own folder on PATH. */
export function nvidiaSmi(): string | undefined {
  if (process.platform === 'win32') {
    try {
      if (statSync(system32('nvidia-smi.exe')).isFile())
        return system32('nvidia-smi.exe')
    }
    catch {}
  }
  return findExecutable('nvidia-smi')
}
