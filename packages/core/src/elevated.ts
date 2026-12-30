import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import { powershellExe } from './safe-exec'

/** The bytes of a script file: with a byte order mark, so Windows PowerShell 5.1 reads it as UTF-8. */
export const scriptBytes = (script: string) => `\uFEFF${script}`

/** The SHA-256 of a script as its file has it. */
export function scriptHash(script: string): string {
  return createHash('sha256').update(scriptBytes(script), 'utf8').digest('hex')
}

const quote = (text: string) => `'${text.replace(/'/g, '\'\'')}'`

function scriptArgs(file: string, args: Record<string, string | boolean>): string[] {
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...Object.entries(args).flatMap(([name, value]) => (value === true ? [`-${name}`] : value === false ? [] : [`-${name}`, value]))]
}

function run(args: string[], timeout: number): Promise<{ code: number, output: string }> {
  return new Promise((resolve) => {
    execFile(powershellExe(), args, { windowsHide: true, timeout, maxBuffer: 16 * 2 ** 20 }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, output: `${stdout}${stderr}` })
    })
  })
}

/** Writes a script to `file` and runs it as this user, without a prompt. */
export async function runScriptFile(file: string, script: string, args: Record<string, string | boolean>, timeoutMs = 120_000): Promise<{ code: number, output: string }> {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, scriptBytes(script), 'utf8')
  return run(scriptArgs(file, args), timeoutMs)
}

/**
 * Writes a script to `file` and runs it as administrator: Windows asks the person at the PC once. Its own output cannot be
 * read (Windows keeps the two apart), so the script writes its result to a file.
 *
 * While the question is on screen, the script and the files it installs (`uses`) are held open against changes, and the
 * script is checked: what runs is what W-Link wrote.
 */
export async function runElevated(file: string, script: string, args: Record<string, string | boolean>, uses: string[] = []): Promise<{ code: number, output: string, declined: boolean }> {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, scriptBytes(script), 'utf8')
  // One command line for the elevated PowerShell, each value in double quotes. No Windows path contains one.
  const line = scriptArgs(file, args).map((arg) => {
    if (/["\r\n]/.test(arg))
      throw new Error('A value for the setup script contains a quote.')
    return /^[\w.-]+$/.test(arg) ? arg : `"${arg.replace(/\\+$/, '$&$&')}"`
  }).join(' ')
  const command = [
    '$ErrorActionPreference = \'Stop\'',
    `$held = @(${[file, ...uses].map(quote).join(', ')}) | ForEach-Object { [IO.File]::Open($_, 'Open', 'Read', 'Read') }`,
    '$sha = [Security.Cryptography.SHA256]::Create()',
    `if ((-join ($sha.ComputeHash(@($held)[0]) | ForEach-Object { $_.ToString('x2') })) -ne '${scriptHash(script)}') { Write-Output 'The setup script was changed by another program.'; exit 77 }`,
    `try { $p = Start-Process -FilePath ${quote(powershellExe())} -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList ${quote(line)}; exit $p.ExitCode } catch { Write-Output $_.Exception.Message; exit 1223 }`,
  ].join('; ')
  const { code, output } = await run(['-NoProfile', '-NonInteractive', '-Command', command], 10 * 60_000)
  return { code, output, declined: code === 1223 || /canceled by the user|cancelled by the user/i.test(output) }
}
