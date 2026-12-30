/**
 * The AI apps on this PC that W-Link Client's AI Switch can connect, and their settings files.
 *
 * Each app keeps a list of MCP servers (programs that give an AI its tools) in a file of its own. W-Link adds one entry
 * there, `wlink`, and removes only that entry again: everything else in the file stays. A file that W-Link cannot read
 * exactly (one with comments, say) is left alone, with an error that says so. Claude Code is not in this list: it has a
 * command for this (`claude mcp add`), which W-Link Client uses.
 */
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'

import { errorMessage } from './errors'

/** How an AI app starts W-Link's MCP server. */
export interface AiServer {
  command: string
  args: string[]
  env?: Record<string, string>
}

export interface AiFolders {
  home: string
  appData: string
  localAppData: string
  /** Where Codex keeps its settings, when CODEX_HOME says so. */
  codex?: string
}

export interface AiApp {
  id: string
  name: string
  /** The settings file, and the folder that shows that the app is on this PC. */
  file: (at: AiFolders) => string
  folder: (at: AiFolders) => string
  format: 'json' | 'toml'
  /** The object in a JSON file that holds the servers. */
  key?: string
  /** More fields of the entry: most often a longer limit, since a tool may wait for a job. */
  extra?: Record<string, unknown>
  /** The app splits a command at its spaces (Cursor on Windows): it needs the short form of the path. */
  splitsAtSpaces?: boolean
}

/** Tools can wait for a job for an hour, and copy very large files for longer. */
const longestCallSec = 24 * 60 * 60

/** Claude's app from the Microsoft Store package keeps its settings in the package's own folder, once it has written any. */
const claudeDesktop = (at: AiFolders) => {
  const packaged = join(at.localAppData, 'Packages', 'Claude_pzs8sxrjxfjjc', 'LocalCache', 'Roaming', 'Claude')
  return existsSync(join(packaged, 'claude_desktop_config.json')) ? packaged : join(at.appData, 'Claude')
}
const codexHome = (at: AiFolders) => at.codex || join(at.home, '.codex')

export const aiApps: AiApp[] = [
  { id: 'claude-desktop', name: 'Claude (desktop app)', folder: claudeDesktop, file: at => join(claudeDesktop(at), 'claude_desktop_config.json'), format: 'json', key: 'mcpServers' },
  { id: 'codex', name: 'Codex (OpenAI)', folder: codexHome, file: at => join(codexHome(at), 'config.toml'), format: 'toml', extra: { tool_timeout_sec: longestCallSec } },
  { id: 'gemini', name: 'Gemini CLI', folder: at => join(at.home, '.gemini'), file: at => join(at.home, '.gemini', 'settings.json'), format: 'json', key: 'mcpServers', extra: { timeout: longestCallSec * 1000 } },
  { id: 'cursor', name: 'Cursor', folder: at => join(at.home, '.cursor'), file: at => join(at.home, '.cursor', 'mcp.json'), format: 'json', key: 'mcpServers', splitsAtSpaces: true },
  { id: 'vscode', name: 'VS Code (Copilot)', folder: at => join(at.appData, 'Code', 'User'), file: at => join(at.appData, 'Code', 'User', 'mcp.json'), format: 'json', key: 'servers', extra: { type: 'stdio' } },
  { id: 'windsurf', name: 'Windsurf', folder: at => join(at.home, '.codeium', 'windsurf'), file: at => join(at.home, '.codeium', 'windsurf', 'mcp_config.json'), format: 'json', key: 'mcpServers' },
  { id: 'lmstudio', name: 'LM Studio', folder: at => join(at.home, '.lmstudio'), file: at => join(at.home, '.lmstudio', 'mcp.json'), format: 'json', key: 'mcpServers' },
]

/** This user's folders. WLINK_AI_HOME puts all of them in another folder, for tests. */
export function aiFolders(env: NodeJS.ProcessEnv = process.env): AiFolders {
  if (env.WLINK_AI_HOME)
    return { home: env.WLINK_AI_HOME, appData: join(env.WLINK_AI_HOME, 'AppData', 'Roaming'), localAppData: join(env.WLINK_AI_HOME, 'AppData', 'Local') }
  const home = homedir()
  return { home, appData: env.APPDATA || join(home, 'AppData', 'Roaming'), localAppData: env.LOCALAPPDATA || join(home, 'AppData', 'Local'), codex: env.CODEX_HOME }
}

export const aiServerName = 'wlink'
/** What tells W-Link's own entry from someone else's of the same name. */
const mark = 'wlink-mcp.mjs'
const taken = `it already has another server called "${aiServerName}"`

/** The settings any other MCP app understands, for its owner to paste. */
export const aiSetup = (server: AiServer) => JSON.stringify({ mcpServers: { [aiServerName]: entryOf(server) } }, null, 2)

const entryOf = (server: AiServer, extra?: Record<string, unknown>) => ({
  ...extra,
  command: server.command,
  args: server.args,
  ...(server.env && Object.keys(server.env).length ? { env: server.env } : {}),
})

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const isOurs = (value: unknown) => JSON.stringify(value).includes(mark)

/** The text of a JSON settings file with W-Link's entry set, or removed. Undefined: nothing to change. */
export function editJson(text: string, key: string, entry: Record<string, unknown> | undefined): string | undefined {
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : ''
  const body = text.slice(bom.length)
  let settings: unknown
  try {
    settings = body.trim() ? JSON.parse(body) : {}
  }
  catch {
    throw new Error('it is not plain JSON (comments, perhaps), so W-Link does not change it')
  }
  if (!isObject(settings) || (settings[key] !== undefined && !isObject(settings[key])))
    throw new Error('its contents are not what W-Link expects, so W-Link does not change it')
  const servers = settings[key] as Record<string, unknown> | undefined
  const before = servers && Object.hasOwn(servers, aiServerName) ? servers[aiServerName] : undefined
  if (entry) {
    if (before !== undefined && !isOurs(before))
      throw new Error(taken)
    // What the user added to the entry (tools that need no question, say) stays.
    const next = { ...before as object | undefined, ...entry }
    if (JSON.stringify(before) === JSON.stringify(next))
      return undefined
    settings[key] = { ...servers, [aiServerName]: next }
  }
  else {
    if (before === undefined || !isOurs(before))
      return undefined
    delete servers![aiServerName]
  }
  const indent = /\n([ \t]+)\S/.exec(body)?.[1] ?? '  '
  const eol = body.includes('\r\n') ? '\r\n' : '\n'
  return `${bom}${JSON.stringify(settings, null, indent).replace(/\n/g, eol)}${!body.trim() || /\n$/.test(body) ? eol : ''}`
}

/** The same for Codex's TOML file. It is not parsed: W-Link's tables are found by their headers, and the rest is copied. */
export function editToml(text: string, entry: Record<string, unknown> | undefined): string | undefined {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  const own = /^\s*\[\s*mcp_servers\s*\.\s*(?:"wlink"|'wlink'|wlink)\s*(?:\.[^\]]*)?\]/
  const kept: string[] = []
  const ours: string[] = []
  /** Blank lines and comments after W-Link's lines: they belong to what comes next. */
  let between: string[] = []
  let inside = false
  for (const line of lines) {
    if (/^\s*\[/.test(line))
      inside = own.test(line)
    if (inside && ours.length && /^\s*(?:#.*)?$/.test(line)) {
      between.push(line)
      continue
    }
    ;(inside ? ours : kept).push(...between, line)
    between = []
  }
  kept.push(...between)
  // Another way to write a table ("mcp_servers.wlink.command = …") that the headers do not show.
  if (kept.some(line => /^\s*(?:mcp_servers\s*\.\s*)?["']?wlink["']?\s*[.=]/.test(line)) || /^\s*mcp_servers\s*=/m.test(text))
    throw new Error('its list of servers is written in a way W-Link does not change')
  if (ours.length && !ours.some(line => line.includes(mark))) {
    if (!entry)
      return undefined
    throw new Error(taken)
  }
  if (!entry && !ours.length)
    return undefined
  while (kept.length && !kept.at(-1)!.trim())
    kept.pop()
  if (!entry)
    return kept.length ? kept.join(eol) + eol : ''
  const { env, ...fields } = entry as { env?: Record<string, string> }
  // JSON's strings, numbers, and lists of strings are written the same way in TOML.
  const table = (values: Record<string, unknown>) => Object.entries(values).map(([name, value]) => `${name} = ${JSON.stringify(value)}`)
  const block = [`[mcp_servers.${aiServerName}]`, ...table(fields), ...(env ? ['', `[mcp_servers.${aiServerName}.env]`, ...table(env)] : [])]
  // All there already, perhaps with settings the user added.
  if (block.every(line => !line || ours.includes(line)))
    return undefined
  return [...kept, ...(kept.length ? [''] : []), ...block, ''].join(eol)
}

/** Adds W-Link to an AI app's settings, or takes it out. Resolves with whether the file changed. */
export async function connectAiApp(app: AiApp, server: AiServer | undefined, at: AiFolders = aiFolders()): Promise<boolean> {
  const shown = app.file(at)
  try {
    const text = await readFile(shown, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT')
        return undefined
      throw error
    })
    if (text === undefined && !server)
      return false
    if (text && /[\0\uFFFD]/.test(text))
      throw new Error('it is not a UTF-8 text file')
    const entry = server && entryOf(server, app.extra)
    const next = app.format === 'toml' ? editToml(text ?? '', entry) : editJson(text ?? '', app.key!, entry)
    if (next === undefined)
      return false
    // The file itself, when the app's settings are a link to a file kept elsewhere.
    const file = text === undefined ? shown : await realpath(shown)
    await mkdir(dirname(file), { recursive: true })
    const partial = `${file}.${randomBytes(4).toString('hex')}.tmp`
    try {
      await writeFile(partial, next)
      await rename(partial, file)
    }
    catch (error) {
      await rm(partial, { force: true })
      throw error
    }
    return true
  }
  catch (error) {
    throw new Error(`${app.name}'s settings (${shown}) were left as they are: ${errorMessage(error)}.`)
  }
}
