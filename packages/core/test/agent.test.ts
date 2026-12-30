import type { ChildProcess } from 'node:child_process'

import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { AgentClient, agentExe } from '../src/agent'
import { jobLauncher } from '../src/job-launcher'
import { JobRunner } from '../src/jobs'
import { Workspace } from '../src/workspace'
import { helpersDir } from '../src/helper-programs'
import { removeTemp } from './helpers'

/**
 * The agent runs here as the current user (the WLinkDev account is not created by tests). Everything else is what
 * WLinkDev mode does: jobs go over the named pipe, run under the agent, and stream back.
 */
const dir = mkdtempSync(join(tmpdir(), 'wlink-agent-'))
const bin = helpersDir()
const pipe = `wlink-agent-test-${process.pid}-${Date.now()}`
let agentProcess: ChildProcess
const me = execFileSync('C:\\Windows\\System32\\whoami.exe', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }).trim().split(',').map(s => s.replace(/"/g, ''))
const [userName, sid] = [me[0]!.split('\\').pop()!, me[1]!]

beforeAll(async () => {
  const [agent, launcher] = [agentExe(bin), jobLauncher(bin)]
  agentProcess = spawn(agent!, ['--pipe', pipe, '--launcher', launcher!, '--allow', sid], { stdio: 'ignore', windowsHide: true })
  const probe = new AgentClient(pipe)
  for (let i = 0; i < 50; i++) {
    try {
      await probe.ping(500)
      break
    }
    catch {
      await new Promise(resolve => setTimeout(resolve, 200))
    }
  }
  probe.close()
}, 120_000)

afterAll(() => {
  agentProcess?.kill()
  removeTemp(dir)
})

function processRunning(marker: string): boolean {
  const out = execFileSync('powershell', ['-NoProfile', '-Command', `@(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${marker}*' -and $_.Name -eq 'PING.EXE' }).Count`], { encoding: 'utf8', windowsHide: true })
  return Number(out.trim()) > 0
}

async function setup() {
  const workspace = new Workspace(mkdtempSync(join(dir, 'ws-')))
  await workspace.createProject('demo')
  const agent = new AgentClient(pipe)
  const jobs = new JobRunner({ workspace, binDir: bin, runAs: () => ({ agent, user: 'agent-user' }) })
  return { workspace, agent, jobs }
}

describe('the W-Link agent (WLinkDev mode)', () => {
  it('answers ping with the user it runs as', async () => {
    const agent = new AgentClient(pipe)
    const info = await agent.ping()
    expect(info.user.toLowerCase()).toBe(userName.toLowerCase())
    expect(typeof info.elevated).toBe('boolean')
    agent.close()
  })

  it('runs a job through the agent and streams its output and exit code', async () => {
    const { jobs, agent } = await setup()
    const job = await jobs.start({ project: 'demo', command: 'echo from the agent & echo %WLINK_PROJECT% & exit 7' })
    const ended = await jobs.wait(job.id, 30_000)
    expect(ended.state).toBe('failed')
    expect(ended.exitCode).toBe(7)
    expect(ended.runAs).toBe('agent-user')
    const log = jobs.logs(job.id).text
    expect(log).toContain('from the agent')
    expect(log).toContain('demo')
    agent.close()
  }, 60_000)

  it('cancel ends the whole tree in the agent, even an orphaned grandchild', async () => {
    const { jobs, agent } = await setup()
    const marker = `127.0.0.${Math.floor(Math.random() * 200) + 20}`
    const job = await jobs.start({ project: 'demo', command: `powershell -NoProfile -Command "Start-Process -WindowStyle Hidden ping -ArgumentList '-n','300','${marker}'" & ping -n 300 127.0.0.1 >nul` })
    let seen = false
    for (let i = 0; i < 40 && !seen; i++) {
      await new Promise(resolve => setTimeout(resolve, 250))
      seen = processRunning(marker)
    }
    expect(seen).toBe(true)
    expect((await jobs.cancel(job.id)).state).toBe('canceled')
    await new Promise(resolve => setTimeout(resolve, 800))
    expect(processRunning(marker)).toBe(false)
    agent.close()
  }, 60_000)

  it('ends a job when the node\'s connection to the agent drops', async () => {
    const { jobs, agent } = await setup()
    const marker = `127.0.0.${Math.floor(Math.random() * 200) + 20}`
    const job = await jobs.start({ project: 'demo', command: `ping -n 300 ${marker}` })
    for (let i = 0; i < 40 && !processRunning(marker); i++)
      await new Promise(resolve => setTimeout(resolve, 250))
    agent.close()
    const ended = await jobs.wait(job.id, 15_000)
    expect(ended.state).toBe('failed')
    expect(jobs.logs(job.id).text).toContain('connection to the W-Link agent closed')
    await new Promise(resolve => setTimeout(resolve, 800))
    expect(processRunning(marker)).toBe(false)
  }, 60_000)

  it('fails a job (and never runs it as the node\'s user) when the agent is not running', async () => {
    const workspace = new Workspace(mkdtempSync(join(dir, 'ws-')))
    await workspace.createProject('demo')
    const jobs = new JobRunner({ workspace, binDir: bin, runAs: () => ({ agent: new AgentClient('wlink-agent-nobody-here'), user: 'WLinkDev' }) })
    const job = await jobs.start({ project: 'demo', command: 'echo should not run' })
    const ended = await jobs.wait(job.id, 15_000)
    expect(ended.state).toBe('failed')
    const log = jobs.logs(job.id).text
    expect(log).toMatch(/agent is not running/)
    expect(log).not.toMatch(/^should not run/m)
  }, 30_000)
})
