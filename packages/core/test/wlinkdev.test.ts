import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { agentExe } from '../src/agent'
import { jobLauncher } from '../src/job-launcher'
import { currentUserSid, readWLinkDev, removeWLinkDev, setUpWLinkDev } from '../src/wlinkdev'
import { helpersDir } from '../src/helper-programs'
import { removeTemp } from './helpers'

/**
 * Only the dry runs: they check the scripts parse and walk every step, and change nothing. The real setup creates a
 * Windows administrator account and needs the owner's UAC approval, so it is never run by tests.
 */
const dir = mkdtempSync(join(tmpdir(), 'wlink-wld-'))
afterAll(() => removeTemp(dir))

describe('wLinkDev setup and removal (dry run)', () => {
  it('lists every setup step and changes nothing', async () => {
    const bin = helpersDir()
    const [agent, launcher, sid] = [agentExe(bin), jobLauncher(bin), await currentUserSid()] as const
    expect(sid).toMatch(/^S-1-5-21-/)
    const result = await setUpWLinkDev({ dataDir: dir, ownerSid: sid, workspace: join(dir, 'Projects'), agentExe: agent!, launcherExe: launcher! }, true)
    expect(result.error).toBeUndefined()
    expect(result.ok).toBe(true)
    expect(result.dryRun).toBe(true)
    expect(result.steps.join('\n')).toMatch(/local user WLinkDev[\s\S]*Administrators|Administratoren|Administrateurs/)
    expect(result.steps.some(s => /Credential Manager/.test(s))).toBe(true)
    expect(result.steps.some(s => /scheduled task 'W-Link Agent'/.test(s))).toBe(true)
    expect(result.steps.some(s => /writable only by administrators/.test(s))).toBe(true)
    // Nothing happened: no workspace folder, no installed agent, and no "set up" state.
    expect(existsSync(join(dir, 'Projects'))).toBe(false)
    expect(await readWLinkDev(dir)).toBeUndefined()
  }, 120_000)

  it('lists every removal step and changes nothing', async () => {
    const result = await removeWLinkDev({ dataDir: dir, workspace: join(dir, 'Projects') }, true)
    expect(result.ok).toBe(true)
    expect(result.steps.some(s => /unregister the scheduled task/.test(s))).toBe(true)
    expect(result.steps.some(s => /Credential Manager/.test(s))).toBe(true)
  }, 120_000)

  it('reports a missing agent file instead of starting', async () => {
    const sid = await currentUserSid()
    const result = await setUpWLinkDev({ dataDir: dir, ownerSid: sid, workspace: join(dir, 'P2'), agentExe: join(dir, 'nope.exe'), launcherExe: join(dir, 'nope2.exe') }, true)
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/Missing file/)
  }, 120_000)
})
