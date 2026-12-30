import type { JobInfo } from './jobs'
import type { NodeLink } from './node-link'
import type { PullResult, PushResult, SyncProgress } from './sync-client'

import { createHash } from 'node:crypto'
import { basename, isAbsolute, relative, resolve } from 'node:path'

import { pullPath, pushFolder } from './sync-client'

/**
 * Remote run: a command that works on a local folder runs on the node instead, on its CPU and GPU, and behaves as
 * if it ran here. No DLLs and nothing loaded into other programs: the work moves, not the GPU.
 *
 * 1. The folder is mirrored to a project on the node (one per folder; later runs send only what changed).
 * 2. The command runs there as a job (in its Job Object, as WLinkDev when set up), its output streamed back live.
 * 3. Files the run created or changed come back into the folder, .gitignore or not (outputs are usually ignored).
 * 4. The result is the command's own exit code. Aborting (Ctrl+C) cancels the job and its whole process tree.
 */

export interface RemoteRunOptions {
  /** The local folder the command works in. */
  cwd: string
  /** The command line, run by cmd.exe on the node in the mirrored folder. */
  command: string
  /** The node project to mirror into; by default one per local folder (`run-<folder>-<hash>`). */
  project?: string
  /** Run on the node's visible desktop as its user (apps with windows), not in the background. */
  onDesktop?: boolean
  /** Skip mirroring the folder first (the project is already up to date). */
  noSend?: boolean
  /** Skip bringing changed files back. */
  noGet?: boolean
  via?: 'app' | 'claude'
  /** The command's output, as it arrives (stdout and stderr together, as on the node). */
  onOutput?: (text: string) => void
  /** What remote run is doing: sending, running, getting results. */
  onStatus?: (status: string, progress?: SyncProgress) => void
  signal?: AbortSignal
}

export interface RemoteRunResult {
  project: string
  job: JobInfo
  exitCode: number
  sent?: PushResult
  received?: PullResult
  seconds: number
}

/** The node project for a local folder: readable, stable, and unique per folder path. */
export function runProjectFor(cwd: string): string {
  const full = resolve(cwd).toLowerCase()
  const name = basename(full).replace(/[^\w.-]/g, '-').replace(/^[^\w]+/, '').slice(0, 30) || 'folder'
  return `run-${name}-${createHash('sha256').update(full).digest('hex').slice(0, 8)}`
}

/**
 * Makes a command line work on the node: an argument that is an absolute path inside `cwd` becomes relative (the
 * node has the folder, not this PC's path). Other absolute paths are left as they are.
 */
export function localizeArgs(args: string[], cwd: string): string[] {
  const root = resolve(cwd)
  return args.map((arg) => {
    // Also --out=C:\...\file and -o:C:\...
    const match = /^(-{1,2}[\w-]+[=:])?(.*)$/.exec(arg)!
    const [, flag = '', value = ''] = match
    if (!isAbsolute(value) || !/^[a-z]:[\\/]/i.test(value))
      return arg
    const rel = relative(root, value)
    if (/^\.\.(?:[\\/]|$)/.test(rel) || isAbsolute(rel))
      return arg
    return `${flag}${rel || '.'}`
  })
}

/**
 * Quotes one argument for a command line that cmd.exe runs: once for the program (quotes and the backslashes before them),
 * and, where cmd itself would act on a quote or a %name%, once more for cmd (a caret before each special character).
 */
export function quoteArg(arg: string): string {
  if (/^[\w.,:\\/=+@-]+$/.test(arg))
    return arg
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`
  return /["%\r\n]/.test(arg) ? quoted.replace(/[\r\n]+/g, ' ').replace(/[()%!^"<>&|]/g, '^$&') : quoted
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

export async function runRemote(link: NodeLink, options: RemoteRunOptions): Promise<RemoteRunResult> {
  const started = Date.now()
  const project = options.project ?? runProjectFor(options.cwd)
  const via = options.via
  const { projects } = await link.call<{ projects: Array<{ name: string }> }>({ cmd: 'projects', via })
  if (!projects.some(p => p.name === project))
    await link.call({ cmd: 'project-create', project, via })

  let sent: PushResult | undefined
  if (!options.noSend) {
    options.onStatus?.('sending')
    // Files a previous run sent that are gone here are removed there; what runs on the node made stays.
    sent = await pushFolder(link, options.cwd, project, { removeMissing: true, via, onProgress: p => options.onStatus?.('sending', p) })
    // The command would run without them, or with older versions of them.
    if (sent.tooLarge)
      throw new Error(`Not started: ${sent.tooLarge.slice(0, 5).join(', ')}${sent.tooLarge.length > 5 ? ` and ${sent.tooLarge.length - 5} more` : ''} went over the file size limit of this PC or the node (W-Link's Settings).`)
  }

  options.onStatus?.('running')
  let job = await link.call<JobInfo>({ cmd: 'job-run', project, command: options.command, label: 'wlink run', via, onDesktop: options.onDesktop || undefined })
  const cancel = () => void link.call({ cmd: 'job-cancel', id: job.id, via }).catch(() => {})
  options.signal?.addEventListener('abort', cancel, { once: true })

  // The job's log starts with "> command" and ends with a "[W-Link] ..." line: neither belongs to the command.
  let offset = 0
  let pending = ''
  let header = true
  const emit = (text: string, final: boolean) => {
    pending += text
    const lines = pending.split('\n')
    pending = final ? '' : lines.pop()!
    const out = lines.filter((line) => {
      if (header && line.startsWith('> ')) {
        header = false
        return false
      }
      header = false
      return !/^\[W-Link\] /.test(line)
    })
    if (out.length)
      options.onOutput?.(`${out.join('\n')}${final && !text.endsWith('\n') ? '' : '\n'}`)
  }
  try {
    for (let wait = 100; ; wait = Math.min(wait * 1.5, 500)) {
      const log = await link.call<{ text: string, offset: number, done: boolean }>({ cmd: 'job-logs', id: job.id, offset, via })
      offset = log.offset
      if (log.text)
        wait = 100
      emit(log.text, log.done)
      if (log.done)
        break
      await sleep(wait)
    }
  }
  finally {
    options.signal?.removeEventListener('abort', cancel)
  }
  job = (await link.call<{ jobs: JobInfo[] }>({ cmd: 'jobs', via })).jobs.find(j => j.id === job.id) ?? job

  let received: PullResult | undefined
  if (!options.noGet && !options.signal?.aborted) {
    options.onStatus?.('getting')
    received = await pullPath(link, project, '', options.cwd, { via, changedSince: job.startedAt ?? job.queuedAt, onProgress: p => options.onStatus?.('getting', p) })
  }
  const exitCode = typeof job.exitCode === 'number' ? job.exitCode : (job.state === 'done' ? 0 : 1)
  return { project, job, exitCode, sent, received, seconds: (Date.now() - started) / 1000 }
}
