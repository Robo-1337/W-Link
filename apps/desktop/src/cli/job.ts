/**
 * Runs one job on a paired node and prints its output, as this PC's W-Link Client (Boost must be on):
 *
 *   node out/wlink-job.cjs <project> "<command>" [--timeout 600] [--desktop]   (--desktop: on the visible desktop, not as WLinkDev)
 */
import type { JobInfo } from '@wlink/core'

import process from 'node:process'

import { exitWith, openLink, option } from './common'

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const { link } = await openLink(args)
  const timeoutSec = Number(option(args, '--timeout') ?? 600)
  const onDesktop = args.includes('--desktop')
  if (onDesktop)
    args.splice(args.indexOf('--desktop'), 1)
  const [project, command] = args
  if (!project || !command)
    throw new Error('Usage: wlink-job <project> "<command>" [--timeout seconds]')
  try {
    const projects = await link.call<{ projects: Array<{ name: string }> }>({ cmd: 'projects' })
    if (!projects.projects.some(p => p.name === project))
      await link.call({ cmd: 'project-create', project })
    const { id } = await link.call<{ id: string }>({ cmd: 'job-run', project, command, label: 'command line', timeoutSec, onDesktop })
    let offset = 0
    for (;;) {
      const log = await link.call<{ text: string, offset: number, done: boolean }>({ cmd: 'job-logs', id, offset })
      process.stdout.write(log.text)
      offset = log.offset
      if (log.done)
        break
      await new Promise(resolve => setTimeout(resolve, 400))
    }
    const job = (await link.call<{ jobs: JobInfo[] }>({ cmd: 'jobs' })).jobs.find(j => j.id === id)
    process.exitCode = job?.exitCode ?? 1
  }
  finally {
    link.close()
  }
}

main().catch(exitWith)
