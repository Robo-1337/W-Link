import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { BoostHost } from '../src/boost'
import { createIdentity } from '../src/identity'
import { JobRunner } from '../src/jobs'
import { NodeLink, pairWithNode } from '../src/node-link'
import { localizeArgs, runProjectFor, runRemote } from '../src/remote-run'
import { Workspace } from '../src/workspace'
import { helpersDir } from '../src/helper-programs'
import { cleanup, removeTemp, startNode } from './helpers'

const dirs: string[] = []
const closers: Array<() => unknown> = []
afterEach(async () => {
  for (const close of closers.splice(0))
    await close()
  await cleanup()
  for (const dir of dirs.splice(0))
    removeTemp(dir)
})
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wlink-run-'))
  dirs.push(dir)
  return dir
}

async function setup() {
  const workspace = new Workspace(temp())
  const jobs = new JobRunner({ workspace, binDir: helpersDir() })
  closers.push(() => jobs.stopAll())
  const boost = new BoostHost({ workspace, jobs, enabled: () => true, claudeAccess: () => true })
  const node = await startNode({ boost })
  const identity = createIdentity('laptop')
  const { code } = node.pairing.open()
  const saved = await pairWithNode({ address: node.url, code, identity })
  const link = new NodeLink({ ...saved, url: saved.url! }, identity)
  closers.push(() => link.close())
  return { link, workspace }
}

describe('remote run: a local command on the node\'s CPU and GPU', () => {
  it('mirrors the folder, streams the output, returns the exit code, and brings outputs back (ignored or not)', async () => {
    const { link } = await setup()
    const local = temp()
    writeFileSync(join(local, 'input.txt'), 'from the laptop\n')
    writeFileSync(join(local, '.gitignore'), 'out/\n')
    let output = ''
    const statuses: string[] = []
    const result = await runRemote(link, {
      cwd: local,
      command: 'mkdir out 2>nul & type input.txt > out\\result.txt & echo ran on the node & exit 3',
      onOutput: (text) => {
        output += text
      },
      onStatus: s => statuses.push(s),
    })
    expect(result.exitCode).toBe(3)
    expect(output).toContain('ran on the node')
    expect(output).not.toMatch(/^> |\[W-Link\]/m)
    expect(readFileSync(join(local, 'out', 'result.txt'), 'utf8')).toContain('from the laptop')
    expect(result.received?.received).toEqual(['out/result.txt'])
    expect(new Set(statuses)).toEqual(new Set(['sending', 'running', 'getting']))
    expect(result.project).toBe(runProjectFor(local))
    // A second run sends nothing new and brings back only what changed.
    const again = await runRemote(link, { cwd: local, command: 'echo again' })
    expect(again.sent?.sent).toEqual([])
    expect(again.exitCode).toBe(0)
  }, 60_000)

  it('cancels the job when aborted', async () => {
    const { link } = await setup()
    const local = temp()
    mkdirSync(join(local, 'src'))
    const abort = new AbortController()
    setTimeout(() => abort.abort(), 1500)
    const started = Date.now()
    const result = await runRemote(link, { cwd: local, command: 'ping -n 60 127.0.0.1', signal: abort.signal })
    expect(Date.now() - started).toBeLessThan(15_000)
    expect(result.job.state).toBe('canceled')
    expect(result.exitCode).not.toBe(0)
  }, 60_000)

  it('turns local absolute paths inside the folder into relative ones', () => {
    expect(localizeArgs(['-i', 'C:\\work\\clip.mp4', '--out=C:\\work\\out\\a.mp4', 'D:\\other\\x', 'plain'], 'C:\\work')).toEqual(['-i', 'clip.mp4', '--out=out\\a.mp4', 'D:\\other\\x', 'plain'])
  })
})
