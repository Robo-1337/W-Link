/**
 * Builds W-Link's small Windows programs (the .cs files here) with the C# compiler that ships with Windows, into build/:
 * once, when W-Link is built, not on the PCs it runs on. Each exe says what it is: its name, a description, its version,
 * and a hash of its source (so W-Link can tell an older one). A program whose source did not change is not built again.
 *
 *   node native/helpers/build.mjs
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
export const helpersOut = join(here, 'build')
const windows = process.env.SystemRoot ?? 'C:\\Windows'
const framework = join(windows, 'Microsoft.NET', 'Framework64', 'v4.0.30319')
const winmd = join(windows, 'System32', 'WinMetadata')
const json = ['System.Web.Extensions.dll', 'System.Core.dll']

export const helpers = {
  'wlink-job': { about: 'W-Link job launcher', references: [] },
  'wlink-agent': { about: 'W-Link agent: runs jobs as WLinkDev', references: json },
  'wlink-system': { about: 'W-Link system helper: manages the WLinkDev account', references: json },
  'wlink-procs': { about: 'W-Link process tools', references: [] },
  'wlink-kvm': { about: 'W-Link desktop access: windows, screenshots, input', references: ['System.Drawing.dll'] },
  // The live view's input alone, for windows that run as administrator (packages/core/src/admin-input.ts). No console window.
  'wlink-input': { about: 'W-Link live view: input for administrator windows', from: 'wlink-kvm', define: 'ELEVATED', references: ['System.Drawing.dll', 'System.Core.dll'], target: 'winexe' },
  'wlink-ui': {
    about: 'W-Link desktop access: controls and text recognition',
    references: [
      ...['UIAutomationClient', 'UIAutomationTypes', 'WindowsBase'].map(name => join(framework, 'WPF', `${name}.dll`)),
      'System.Drawing.dll',
      ...json,
      join(framework, 'System.Runtime.dll'),
      join(framework, 'System.Runtime.WindowsRuntime.dll'),
      ...['Foundation', 'Media', 'Graphics', 'Storage', 'Globalization'].map(name => join(winmd, `Windows.${name}.winmd`)),
    ],
  },
  'wlink-update': { about: 'W-Link Node updater', references: json, target: 'winexe' },
  'wlink-offload': { about: 'W-Link: runs this tool on your node', references: json },
}

/** Builds what changed. Returns what each program is: { name: { file, source } }, also written to build/helpers.json. */
export function buildHelpers({ log = () => {} } = {}) {
  if (process.platform !== 'win32')
    return {}
  const csc = join(framework, 'csc.exe')
  if (!existsSync(csc))
    throw new Error(`The C# compiler of .NET Framework 4 is missing (${csc}).`)
  mkdirSync(helpersOut, { recursive: true })
  const list = {}
  let before = {}
  try {
    before = JSON.parse(readFileSync(join(helpersOut, 'helpers.json'), 'utf8'))
  }
  catch {}
  const manifest = join(here, 'app.manifest')
  const icon = join(here, '..', '..', 'apps', 'desktop', 'build', 'icon.ico')
  for (const [name, helper] of Object.entries(helpers)) {
    const file = join(here, `${helper.from ?? name}.cs`)
    const code = readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
    const source = createHash('sha256').update(code).update(readFileSync(manifest, 'utf8').replace(/\r\n/g, '\n')).update(JSON.stringify([helper.about, helper.target ?? 'exe', helper.references.map(r => r.split('\\').pop()), ...(helper.define ? [helper.define] : [])])).digest('hex').slice(0, 12)
    const exe = join(helpersOut, `${name}.exe`)
    list[name] = { source }
    if (before[name]?.source === source && existsSync(exe))
      continue
    const info = join(helpersOut, `${name}.info.cs`)
    const next = join(helpersOut, `${name}.next.exe`)
    writeFileSync(info, [
      'using System.Reflection;',
      `[assembly: AssemblyTitle("${helper.about}")]`,
      `[assembly: AssemblyDescription("${helper.about}")]`,
      '[assembly: AssemblyProduct("W-Link")]',
      '[assembly: AssemblyCompany("W-Link")]',
      '[assembly: AssemblyCopyright("Copyright © 2026 W-Link")]',
      '[assembly: AssemblyVersion("1.0.0.0")]',
      `[assembly: AssemblyInformationalVersion("${source}")]`,
      '',
    ].join('\n'), 'utf8')
    const result = spawnSync(csc, ['/nologo', '/optimize+', '/codepage:65001', `/target:${helper.target ?? 'exe'}`, `/win32manifest:${manifest}`, ...(helper.define ? [`/define:${helper.define}`] : []), ...(existsSync(icon) ? [`/win32icon:${icon}`] : []), ...helper.references.map(r => `/r:${r}`), `/out:${next}`, file, info], { encoding: 'utf8', windowsHide: true })
    rmSync(info, { force: true })
    if (result.status !== 0)
      throw new Error(`${name} did not compile:\n${result.stdout ?? result.error}`)
    rmSync(exe, { force: true })
    renameSync(next, exe)
    log(`built ${name}.exe`)
  }
  writeFileSync(join(helpersOut, 'helpers.json'), `${JSON.stringify(list, null, 2)}\n`)
  return list
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  buildHelpers({ log: line => console.info(line) })
  console.info(`W-Link's helpers are in ${helpersOut}`)
}
