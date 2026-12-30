/**
 * Runs a command on a paired node's CPU and GPU as if it ran here (see core remote-run.ts):
 *
 *   node out/wlink-run.cjs [--node <name or ID>] [--cwd <folder>] [--desktop] [--no-send] [--no-get] -- <command...>
 *
 * The folder (default: the current one) is mirrored to the node, the command runs there with its output streamed
 * here, files it creates or changes come back, and this exits with the command's exit code. Ctrl+C cancels it.
 */
import process from 'node:process'

import { localizeArgs, quoteArg, runRemote } from '@wlink/core'

import { exitWith, openLink, option } from './common'

async function main(): Promise<void> {
  const all = process.argv.slice(2)
  const split = all.indexOf('--')
  const flags = split >= 0 ? all.slice(0, split) : all
  const words = split >= 0 ? all.slice(split + 1) : []
  const { link, node } = await openLink(flags)
  const cwd = option(flags, '--cwd') ?? process.cwd()
  if (!words.length)
    throw new Error('Usage: wlink-run [--node <name>] [--cwd <folder>] [--desktop] [--no-send] [--no-get] -- <command...>')
  // One argument is a whole command line (quoted by the caller's shell); several are quoted for cmd.exe here.
  const command = words.length === 1 ? words[0]! : localizeArgs(words, cwd).map(quoteArg).join(' ')
  const abort = new AbortController()
  process.once('SIGINT', () => {
    process.stderr.write('\n[wlink run] canceling on the node…\n')
    abort.abort()
  })
  let last = ''
  try {
    const result = await runRemote(link, {
      cwd,
      command,
      onDesktop: flags.includes('--desktop'),
      noSend: flags.includes('--no-send'),
      noGet: flags.includes('--no-get'),
      signal: abort.signal,
      onOutput: text => process.stdout.write(text),
      onStatus: (status, p) => {
        const line = status === 'running' ? `running on ${node.name}` : p ? `${status} ${p.done}/${p.total} files` : status
        if (line !== last && (status !== 'sending' || !p || p.done === p.total || p.done % 200 === 0))
          process.stderr.write(`[wlink run] ${line}\n`)
        last = line
      },
    })
    const back = result.received?.received.length ?? 0
    process.stderr.write(`[wlink run] exit ${result.exitCode} on ${node.name} in ${result.seconds.toFixed(1)} s${back ? `; ${back} file(s) back: ${result.received!.received.slice(0, 5).join(', ')}${back > 5 ? ', …' : ''}` : ''}\n`)
    process.exitCode = result.exitCode
  }
  finally {
    link.close()
  }
}

main().catch(exitWith)
