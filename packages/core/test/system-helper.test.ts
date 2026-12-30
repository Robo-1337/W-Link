import type { ChildProcess } from 'node:child_process'

import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { scriptBytes, scriptHash } from '../src/elevated'
import { helperProgram, helpersDir, helperSources } from '../src/helper-programs'
import { SystemHelperClient, systemHelperExe, systemHelperProtocol } from '../src/node-system-helper'
import { currentUserSid, removeWLinkDevViaHelper, setUpWLinkDevViaHelper } from '../src/wlinkdev'
import { removeTemp } from './helpers'

/**
 * The system helper and the updater as programs. The helper runs here as this user, with stand-in scripts in a temporary
 * folder: nothing is installed, and no account is made.
 */
const dir = mkdtempSync(join(tmpdir(), 'wlink-system-'))
const scripts = join(dir, 'locked')
const pipe = `wlink-system-test-${process.pid}-${Date.now()}`
const windows = process.platform === 'win32'
let helper: ChildProcess
/** What the setup script was started with, and what it saw of the caller's variables. */
const setup = `param([string]$Workspace, [string]$OwnerSid, [string]$AgentSource, [string]$LauncherSource, [string]$Pipe = 'wlink-agent', [string]$ResultFile = '')
Write-Output "PSModulePath-evil: $($env:PSModulePath -like '*evil*')"
Write-Output ('RESULT:' + (@{ ok = $true; steps = @("$Workspace", "$OwnerSid", "$AgentSource", "$LauncherSource", "$Pipe", "[$ResultFile]"); at = 'now' } | ConvertTo-Json -Compress))`

beforeAll(async () => {
  if (!windows)
    return
  mkdirSync(scripts)
  writeFileSync(join(scripts, 'wlinkdev-setup.ps1'), scriptBytes(setup))
  writeFileSync(join(scripts, 'wlinkdev-remove.ps1'), scriptBytes('param([string]$Workspace)\nWrite-Output \'RESULT:{"ok":true,"steps":["removed"],"at":"now"}\''))
  writeFileSync(join(scripts, 'other.ps1'), 'Write-Output "should not run"')
  helper = spawn(systemHelperExe(helpersDir())!, ['--pipe', pipe, '--scripts', scripts, '--allow', await currentUserSid()], { stdio: 'ignore', windowsHide: true })
  const probe = new SystemHelperClient(pipe)
  for (let i = 0; i < 50; i++) {
    if (await probe.ping(500).then(() => true, () => false))
      break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  probe.close()
}, 30_000)
afterAll(() => {
  helper?.kill()
  removeTemp(dir)
})

/** Sends one raw line to the helper and returns the answer to its id. */
function raw(message: object, tries = 20): Promise<{ op: string, error?: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect(`\\\\.\\pipe\\${pipe}`, () => socket.write(`${JSON.stringify(message)}\n`))
    let text = ''
    socket.on('data', (chunk) => {
      text += chunk.toString('utf8')
      for (const line of text.split('\n').filter(l => l.endsWith('}'))) {
        const answer = JSON.parse(line) as { op: string, error?: string }
        if (answer.op === 'error' || answer.op === 'exit') {
          socket.destroy()
          return resolve(answer)
        }
      }
    })
    // Between two connections the helper opens its pipe again: not there for a moment.
    socket.on('error', error => (tries > 0 ? setTimeout(() => raw(message, tries - 1).then(resolve, reject), 50) : reject(error)))
  })
}

describe.runIf(windows)('the system helper', () => {
  it('says which version it is and what its folder holds, so an older one is replaced', async () => {
    const client = new SystemHelperClient(pipe)
    const [info, again] = await Promise.all([client.ping(), client.ping()])
    client.close()
    expect(info).toEqual(again)
    expect(info.protocol).toBe(systemHelperProtocol)
    expect(info.scripts['wlinkdev-setup.ps1']).toBe(scriptHash(setup))
  })

  it('runs the setup with its own paths; the caller names the workspace only', async () => {
    const client = new SystemHelperClient(pipe)
    const workspace = join(dir, 'My Projects')
    const result = await setUpWLinkDevViaHelper(client, { dataDir: dir, workspace })
    expect(result.error).toBeUndefined()
    expect(result.steps).toEqual([workspace, await currentUserSid(), join(scripts, 'wlink-agent.exe'), join(scripts, 'wlink-job.exe'), 'wlink-agent', '[]'])
    expect(JSON.parse(readFileSync(join(dir, 'wlinkdev.json'), 'utf8'))).toMatchObject({ ok: true })
    expect((await removeWLinkDevViaHelper(client, { dataDir: dir, workspace })).steps).toEqual(['removed'])
    expect(existsSync(join(dir, 'wlinkdev.json'))).toBe(false)
    client.close()
  }, 60_000)

  it('refuses variables, arguments, other scripts, and folders that are not a workspace', async () => {
    const run = { op: 'run', id: 'x', script: 'wlinkdev-setup.ps1', workspace: join(dir, 'P') }
    for (const [what, message] of Object.entries({
      env: { ...run, env: { PSModulePath: 'C:\\evil' } },
      args: { ...run, args: ['-AgentSource', 'C:\\evil.exe'] },
      script: { ...run, script: 'other.ps1' },
      path: { ...run, script: '..\\locked\\wlinkdev-setup.ps1' },
    }))
      expect(await raw(message), what).toMatchObject({ op: 'error' })
    for (const workspace of ['', 'P', 'C:', 'C:\\', 'C:\\Windows\\Temp\\x', 'C:\\Program Files\\x', 'C:\\ProgramData\\W-Link\\system', 'C:\\Users', `C:\\Users\\${process.env.USERNAME}`, '\\\\server\\share', '\\\\?\\C:\\x', 'C:\\a" -OwnerSid "S-1-1-0', 'C:\\x\\..\\Windows', 'C:\\a:b'])
      expect(await raw({ ...run, workspace }), JSON.stringify(workspace)).toMatchObject({ op: 'error' })
  }, 60_000)

  it('its pipe is closed to the network, and nobody else can serve it', () => {
    const read = `$p = New-Object IO.Pipes.NamedPipeClientStream('.', '${pipe}', 'InOut'); $p.Connect(3000); $s = $p.GetAccessControl().GetSecurityDescriptorSddlForm('Access'); $p.Dispose(); $s`
    const sddl = execFileSync('powershell', ['-NoProfile', '-Command', read], { encoding: 'utf8', windowsHide: true }).trim()
    expect(sddl).toMatch(/\(D;;[^;]+;;;NU\)/)
    // Administrators may read and write, not create instances (bit 0x4) or change it.
    const admins = /\(A;;(0x[0-9a-f]+);;;BA\)/.exec(sddl)?.[1]
    expect(Number(admins) & 0x4, sddl).toBe(0)
  }, 30_000)
})

describe.runIf(windows)('the updater program', () => {
  const update = join(dir, 'update')
  const target = join(update, 'W-Link-Node-1.exe')
  const previous = join(update, 'W-Link-Node-1.previous.exe')
  const read = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')

  /** A stand-in for a W-Link Node build: reports back at once, or never does. */
  function build(file: string, mark: string, healthy: boolean): string {
    const code = join(dir, `${mark}.cs`)
    writeFileSync(code, `class P { static void Main() { var m = "${mark}"; ${healthy ? 'System.IO.File.WriteAllText(System.IO.Path.Combine(System.Environment.GetEnvironmentVariable("WLINK_TEST_DATA"), "update-health.json"), m);' : 'System.Threading.Thread.Sleep(60000);'} } }`)
    const result = spawnSync('C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe', ['/nologo', '/target:winexe', `/out:${file}`, code], { encoding: 'utf8', windowsHide: true })
    expect(result.status, result.stdout).toBe(0)
    return read(file)
  }
  const swap = (...args: string[]) => spawnSync(helperProgram(helpersDir(), 'wlink-update')!, [`target=${target}`, `data=${update}`, 'seconds=5', ...args], { env: { ...process.env, WLINK_TEST_DATA: update }, windowsHide: true })
  const outcome = () => JSON.parse(readFileSync(join(update, 'update-result.json'), 'utf8')) as { ok: boolean, message: string }

  it('swaps, goes back, undoes an update that does not start, and refuses an exe changed after its check', () => {
    mkdirSync(update)
    const incoming = join(dir, 'incoming.exe')
    const a = build(target, 'A', true)
    const b = build(incoming, 'B', true)
    swap('mode=update', `incoming=${incoming}`, `sha256=${b}`)
    expect(outcome()).toMatchObject({ ok: true, message: 'Updated: the new version started.' })
    expect([read(target), read(previous)]).toEqual([b, a])

    swap('mode=rollback')
    expect(outcome()).toMatchObject({ ok: true })
    expect([read(target), read(previous)]).toEqual([a, b])

    const c = build(incoming, 'C', false)
    swap('mode=update', `incoming=${incoming}`, `sha256=${c}`)
    expect(outcome().ok).toBe(false)
    expect(outcome().message).toMatch(/previous one was put back/)
    expect(read(target)).toBe(a)
    expect(readdirSync(update)).toContain('W-Link-Node-1.failed.exe')

    build(incoming, 'D', true)
    swap('mode=update', `incoming=${incoming}`, `sha256=${b}`)
    expect(outcome().message).toMatch(/changed after it was checked/)
    expect(read(target)).toBe(a)
  }, 90_000)
})

describe.runIf(windows)('helper programs', () => {
  it('say what they are and which source they came from', () => {
    const sources = helperSources(helpersDir())
    for (const name of ['wlink-job', 'wlink-agent', 'wlink-system', 'wlink-procs', 'wlink-kvm', 'wlink-input', 'wlink-ui', 'wlink-update', 'wlink-offload'] as const) {
      expect(helperProgram(helpersDir(), name), name).toBeTruthy()
      expect(sources[name], name).toMatch(/^[0-9a-f]{12}$/)
    }
    copyFileSync(helperProgram(helpersDir(), 'wlink-job')!, join(dir, 'x.exe'))
    const version = execFileSync('powershell', ['-NoProfile', '-Command', `$v = (Get-Item '${join(dir, 'x.exe')}').VersionInfo; "$($v.CompanyName)|$($v.ProductName)|$($v.ProductVersion)"`], { encoding: 'utf8', windowsHide: true }).trim()
    expect(version).toBe(`W-Link|W-Link|${sources['wlink-job']}`)
  })
})
