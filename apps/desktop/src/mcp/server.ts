/**
 * The W-Link MCP server for Claude Code and other AI apps (stdio).
 *
 * The AI app starts it when the AI Switch in W-Link Client is ON (the switch puts it into the app's settings as `wlink`).
 * It holds no keys and no link of its own: each tool call goes to the running W-Link Client over 127.0.0.1, with
 * the token in `%APPDATA%\W-Link\claude-switch.json`, and the client runs it on the paired node. When the switch is
 * turned OFF, that file goes away, and this server exits.
 */
import process from 'node:process'

import { Buffer } from 'node:buffer'
import { existsSync, readFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

declare const __WLINK_VERSION__: string

const controlName = 'claude-switch.json'
/** W-Link Client puts this file into its own folder's `mcp`. Some AI apps start servers without APPDATA, so look from there. */
const here = dirname(fileURLToPath(import.meta.url))
const dataDir = process.env.WLINK_DATA_DIR
  || (basename(here) === 'mcp' ? dirname(here) : join(process.env.APPDATA ?? join(homedir(), '.config'), 'W-Link'))
const controlPath = join(dataDir, controlName)

function control(): { port: number, token: string } {
  if (!existsSync(controlPath))
    throw new Error('The W-Link AI Switch is OFF, or W-Link Client is not running. Turn the switch ON in W-Link Client.')
  return JSON.parse(readFileSync(controlPath, 'utf8'))
}

/** Waiting for a job ends after an hour, but copying very large files can take longer: a day. */
const longestCallMs = 25 * 60 * 60_000

function post(port: number, token: string, body: string): Promise<{ status: number, text: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: '127.0.0.1',
      port,
      path: '/call',
      method: 'POST',
      agent: false,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'authorization': `Bearer ${token}` },
      signal: AbortSignal.timeout(longestCallMs),
    }, (response) => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('end', () => resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
      response.on('error', reject)
    })
    request.on('error', reject)
    request.end(body)
  })
}

async function callClient(tool: string, args: Record<string, unknown>): Promise<unknown> {
  const { port, token } = control()
  let response: { status: number, text: string }
  try {
    // Not fetch: it gives up after 5 minutes without an answer, and waiting for a job or a window can take longer.
    response = await post(port, token, JSON.stringify({ tool, args, app: server.server.getClientVersion()?.name }))
  }
  catch {
    throw new Error('W-Link Client does not answer. Is it running, with the AI Switch ON?')
  }
  const reply = JSON.parse(response.text) as { ok: boolean, result?: unknown, error?: string }
  if (!reply.ok)
    throw new Error(reply.error ?? `W-Link Client answered HTTP ${response.status}.`)
  return reply.result
}

const server = new McpServer({ name: 'wlink', version: typeof __WLINK_VERSION__ === 'string' ? __WLINK_VERSION__ : '0.0.0' }, {
  instructions: [
    'W-Link gives you a stronger PC on the home network (the node): its GPU and CPU, its tools, and a workspace of projects.',
    'Projects live on the node under its workspace folder; every path you give is relative to a project.',
    'Typical flow: wlink_status, then wlink_sync a local folder to a project (or work in a node project directly with wlink_read/wlink_write/wlink_edit),',
    'then wlink_run a build, test, render, or script there (waitSeconds to wait for it), and wlink_download the outputs.',
    'Jobs run with cmd.exe in the project folder on Windows. The node owner may be asked to approve each job.',
    'Several nodes can be paired. Every tool takes a node (name or ID) and every answer names the node it came from; pass node when you work with a particular one.',
  ].join(' '),
})

type Args = Record<string, unknown>

/** On every tool. Without it a tool uses the node selected in W-Link Client, which the person there can change. */
const nodeArgument = { node: z.string().optional().describe('Which paired node, by name or ID (see wlink_status). Default: the one selected in W-Link Client, which can change at any time: name the node when it matters.') }

function tool(name: string, description: string, shape: Record<string, z.ZodType>, options: { readOnly?: boolean, destructive?: boolean } = {}) {
  server.registerTool(name, {
    description,
    inputSchema: { ...nodeArgument, ...shape },
    annotations: { readOnlyHint: options.readOnly ?? false, destructiveHint: options.destructive ?? false, openWorldHint: false },
  }, async (args: Args) => {
    try {
      const result = await callClient(name, args ?? {})
      // A screenshot comes back as an image the model can look at, with its size and scale as text.
      if (result && typeof result === 'object' && 'image' in result) {
        const { image, ...rest } = result as { image: { data: string, mimeType: string } }
        return { content: [{ type: 'image' as const, data: image.data, mimeType: image.mimeType }, { type: 'text' as const, text: JSON.stringify(rest, null, 2) }] }
      }
      // A batch's screenshots: the steps as text first, then the images in step order.
      if (result && typeof result === 'object' && 'images' in result) {
        const { images, ...rest } = result as { images: Array<{ data: string, mimeType: string }> }
        return { content: [{ type: 'text' as const, text: JSON.stringify(rest, null, 2) }, ...images.map(image => ({ type: 'image' as const, data: image.data, mimeType: image.mimeType }))] }
      }
      return { content: [{ type: 'text' as const, text: typeof result === 'string' ? result : JSON.stringify(result, null, 2) }] }
    }
    catch (error) {
      return { isError: true, content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }] }
    }
  })
}

const project = z.string().describe('Project name on the node (letters, digits, dot, dash, underscore).')
const path = z.string().describe('Path inside the project, with forward slashes.')

tool('wlink_status', 'Paired nodes, the selected node\'s live GPU, VRAM, CPU, RAM, loaded models, its switches (Boost, AI Access, approvals), active jobs, and port forwards.', {}, { readOnly: true })
tool('wlink_models', 'Ollama models on the node: installed (with size) and loaded in VRAM.', {}, { readOnly: true })
tool('wlink_generate', 'Run a prompt on an Ollama model on the node\'s GPU and return the reply.', {
  model: z.string().describe('Model name, for example qwen3:8b.'),
  prompt: z.string(),
  system: z.string().optional(),
  maxTokens: z.number().int().positive().optional(),
})
tool('wlink_toolchain', 'Compilers, SDKs, and GPU tools installed on the node (Node.js, Python, Git, .NET, Rust, CUDA, Blender, FFmpeg with NVENC, PyTorch...).', { refresh: z.boolean().optional() }, { readOnly: true })
tool('wlink_projects', 'List the projects in the node\'s workspace, or create one.', {
  action: z.enum(['list', 'create']).optional().describe('Default: list.'),
  name: z.string().optional().describe('Project name, for create.'),
})
tool('wlink_list', 'List a folder in a node project.', { project, path: path.optional() }, { readOnly: true })
tool('wlink_read', 'Read a text file in a node project, whole or by lines (offset is the first line, from 1).', { project, path, offset: z.number().int().positive().optional(), limit: z.number().int().positive().optional() }, { readOnly: true })
tool('wlink_write', 'Write a text file in a node project (creates folders; replaces the file).', { project, path, content: z.string() }, { destructive: true })
tool('wlink_edit', 'Replace an exact piece of text in a file in a node project. oldText must occur exactly once, unless replaceAll is true.', { project, path, oldText: z.string(), newText: z.string(), replaceAll: z.boolean().optional() }, { destructive: true })
tool('wlink_search', 'Search the files of a node project with a regular expression (ripgrep when the node has it). Honors .gitignore.', {
  project,
  pattern: z.string(),
  path: path.optional(),
  glob: z.string().optional().describe('For example *.ts or src/**/*.py'),
  ignoreCase: z.boolean().optional(),
  maxResults: z.number().int().positive().optional(),
}, { readOnly: true })
tool('wlink_git', 'Run git in a node project: status, diff, add, commit, log, init (push only if the node allows it). args are extra arguments, such as ["-m", "message"] for commit.', {
  project,
  command: z.enum(['status', 'diff', 'add', 'commit', 'log', 'init', 'push']),
  args: z.array(z.string()).optional(),
})
tool('wlink_sync', 'Send files: make a node project match a local folder on this PC. Only new or changed files are sent (content hash, honoring .gitignore); local hashes are cached by size and modified time, so a re-sync of a big folder with few changes takes seconds. Files that an earlier sync sent and that are gone locally are removed on the node, unless they changed on the node since (a save file, say) or were replaced by wlink_upload; files made on the node (build outputs) are kept. Returns sent, removed, and kept.', {
  localDir: z.string().describe('Absolute path of the local folder on this PC.'),
  project,
  removeMissing: z.boolean().optional().describe('Default true. false: remove nothing on the node.'),
  keep: z.array(z.string()).max(100).optional().describe('Globs of node paths never removed, such as Saves/** or *.log.'),
  rehash: z.boolean().optional().describe('Hash every local file again instead of trusting the cache.'),
})
tool('wlink_upload', 'Copy one local file, or every file of a local folder, into a node project (nothing is removed). An uploaded file is the node\'s own afterwards: a later wlink_sync does not remove it.', {
  localPath: z.string().describe('Absolute path on this PC.'),
  project,
  remotePath: path.optional().describe('Where in the project. Default: the file name, or the project root for a folder.'),
})
tool('wlink_download', 'Get files: copy a file or folder of a node project (for example build outputs or rendered frames) into a local folder on this PC. Only changed files are downloaded.', {
  project,
  remotePath: path,
  localDir: z.string().describe('Absolute path of the local destination folder on this PC.'),
})
tool('wlink_run', 'Run a command on the node in a project folder (cmd.exe): builds, tests, scripts, SDK installs, Blender or FFmpeg GPU jobs. It runs in a Windows Job Object; cancel ends its whole process tree. Set waitSeconds (up to 600) to wait and get the output; otherwise read it with wlink_job_logs.', {
  project,
  command: z.string(),
  cwd: path.optional().describe('Folder inside the project to run in.'),
  profile: z.string().optional().describe('A label such as build, test, blender, ffmpeg-nvenc, python-gpu.'),
  label: z.string().optional(),
  timeoutSec: z.number().int().positive().optional().describe('Default 4 hours (none with the node\'s No limits).'),
  waitSeconds: z.number().int().min(0).max(600).optional(),
  onDesktop: z.boolean().optional().describe('Run on the node\'s visible desktop as its signed-in user, not as WLinkDev in the background: for apps with windows (a game, a UI under test) that the desktop-access tools should see.'),
  env: z.record(z.string(), z.string()).optional().describe('Environment variables for the command, such as {"CV_GA_FAST": "1"} (up to 100; not WLINK_*). The node owner sees them when asked to approve.'),
  keepOnTop: z.string().optional().describe('Part of a window title: while the job runs, windows with it stay on top of all others (Windows nodes; needs Desktop access), then become ordinary again. Usually with onDesktop.'),
  sampleMs: z.number().int().min(0).max(60000).optional().describe('CPU, memory, and GPU samples every this many ms while the job runs (default 1000, at least 100; 0 for none). Read them with wlink_job_stats.'),
})
tool('wlink_jobs', 'Recent jobs on the node with their state and exit code.', {}, { readOnly: true })
tool('wlink_job_stats', 'A job\'s resource samples over time (it may still run): CPU share of the whole node (cpu, %), memory (working set and private, MB), process count, whole-GPU load (gpu, %) and VRAM (MB) on NVIDIA nodes, and the biggest process; with peaks and averages in summary. Pass from (the returned next) to get only newer samples.', {
  id: z.string(),
  from: z.number().int().min(0).optional(),
  maxSamples: z.number().int().min(0).max(5000).optional().describe('At most this many rows (thinned evenly). Default 300; 0 for the summary only.'),
}, { readOnly: true })
tool('wlink_processes', 'Processes on the node: action list (default; name filters by part of the name; biggest memory first) or kill (ends every process with exactly that name, such as game.exe, or the one pid; tree also ends their children; background jobs\' processes, which run as WLinkDev, are ended through a taskkill job as WLinkDev). Windows\' own processes and W-Link are never ended. On an Android node, only W-Link Node\'s own processes (its jobs) are visible.', {
  action: z.enum(['list', 'kill']).optional(),
  name: z.string().optional(),
  pid: z.number().int().positive().optional(),
  tree: z.boolean().optional(),
  max: z.number().int().min(1).max(2000).optional().describe('list: at most this many. Default 300.'),
  project: z.string().optional().describe('kill: a node project to run taskkill in as WLinkDev, for background jobs\' processes the node app may not end (default: any project).'),
}, { destructive: true })
tool('wlink_system_file', 'Copy a read-only system file of the node into a local folder on this PC, such as C:\\Windows\\System32\\ntdll.dll, to name functions in profiles taken there (its system DLLs differ from this PC\'s). Only program files (.dll .exe .sys .pdb .mui ...) under the node\'s Windows folder (on an Android node: libraries and frameworks under /system, /apex, /vendor, /product), up to 1 GB. Returns the local path, SHA-256, and for DLLs and EXEs the PE time stamp and image size (the symbol server key).', {
  path: z.string().describe('Full path on the node.'),
  localDir: z.string().describe('Absolute path of the local destination folder on this PC.'),
}, { readOnly: true })
tool('wlink_job_logs', 'Read a job\'s output from a byte offset. Pass the returned offset back to continue; done is true when the job ended and all output was read.', {
  id: z.string(),
  offset: z.number().int().min(0).optional(),
  maxBytes: z.number().int().positive().optional(),
}, { readOnly: true })
tool('wlink_job_cancel', 'Cancel a job: ends its whole process tree on the node.', { id: z.string() }, { destructive: true })
tool('wlink_forward', 'Forward a dev server on the node (listening on its 127.0.0.1:<remotePort>) to http://127.0.0.1:<localPort> on this PC, so a browser here can use it. action: start (default), stop, or list.', {
  action: z.enum(['start', 'stop', 'list']).optional(),
  remotePort: z.number().int().min(1).max(65535).optional(),
  localPort: z.number().int().min(0).max(65535).optional().describe('Default: the same port, or a free one with 0.'),
})

tool('wlink_wake', 'Wake a paired node PC that is asleep or off (Wake-on-LAN, when its network adapter allows it), by name or ID; the selected node by default. Its address was learned while it was on. Then check wlink_status after about a minute. (For an Android node\'s screen: wlink_ui_input key wake.)', {})
tool('wlink_windows', 'Desktop access: list the visible windows on the node\'s desktop (hwnd, title, process, position, minimized, foreground). Needs Desktop access on the node (Screen access on an Android node).', {}, { readOnly: true })
const region = z.object({ x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive() })
const regionDescription = 'A part of the window (or desktop): {x, y, width, height} in pixels from its top-left, of a screenshot with the given scale (real pixels without scale).'
tool('wlink_screenshot', 'Desktop access: a screenshot of one window (hwnd from wlink_windows; it may be behind other windows) or of the whole desktop, to check a UI, a render, or an app\'s state. Returns the image and its scale. With region, only that part, at full resolution, and zoom enlarges it (sharp pixels) to check small details.', {
  hwnd: z.string().optional().describe('Window handle such as 0x1A2B3C. Leave out for the whole desktop.'),
  maxWidth: z.number().int().min(16).max(4096).optional().describe('Default 1280 (1600 with region).'),
  region: region.optional().describe(regionDescription),
  scale: z.number().optional().describe('The scale of the screenshot that region was read from. Default 1 (real pixels).'),
  zoom: z.number().min(1).max(8).optional().describe('Enlarge the picture (mostly with region), up to 8.'),
}, { readOnly: true })
tool('wlink_pixel', 'Desktop access: the colour (#rrggbb) of one pixel, or of up to 64 points, of a window or the desktop: no image, cheap (tens of ms on the node). For fast state checks (which screen is up).', {
  hwnd: z.string().optional().describe('Leave out for the whole desktop.'),
  x: z.number().optional(),
  y: z.number().optional(),
  points: z.array(z.tuple([z.number(), z.number()])).max(64).optional().describe('Several points at once: [[x, y], ...].'),
  scale: z.number().optional().describe('The scale of the screenshot the points were read from. Default 1 (real pixels).'),
}, { readOnly: true })
tool('wlink_topmost', 'Desktop access: keep a window on top of all others (on, the default) or make it ordinary again (on false), so checks that read the screen see it. front also brings it to the front. Windows nodes only. To keep the window of a job on top while the job runs, use wlink_run keepOnTop instead.', {
  hwnd: z.string(),
  on: z.boolean().optional(),
  front: z.boolean().optional(),
})
tool('wlink_ui_input', 'Desktop access: click, type, press a key, scroll, or drag in a window on the node. x and y are pixels in the screenshot image (from the window\'s top-left); pass that screenshot\'s scale. mode post (default with hwnd) sends messages to the window without moving the real mouse; mode send uses real input and first brings the window to the front (for apps that ignore posted input). action drag goes from x,y to x2,y2 over durationMs with the button held (real input by default; on an Android node, a swipe): for lists that ignore the mouse wheel. action restore un-minimizes a window. For many steps in one call, use wlink_ui_batch.', {
  hwnd: z.string().optional(),
  action: z.enum(['click', 'doubleclick', 'rightclick', 'type', 'key', 'scroll', 'restore', 'drag']),
  mode: z.enum(['post', 'send']).optional(),
  x: z.number().optional(),
  y: z.number().optional(),
  scale: z.number().optional().describe('The scale wlink_screenshot returned.'),
  text: z.string().optional().describe('For type.'),
  key: z.string().optional().describe('For key: enter, tab, escape, backspace, delete, arrows, home, end, f1-f12, a letter; in send mode also combinations such as ctrl+s. On an Android node: wake (turns the screen on), unlock (also swipes a lock screen without a PIN away), back, home, recents, notifications, quicksettings, lock, enter, backspace, or one character.'),
  delta: z.number().int().optional().describe('For scroll: steps, negative is down.'),
  x2: z.number().optional().describe('For drag: where it ends (same pixels and scale as x, y).'),
  y2: z.number().optional(),
  durationMs: z.number().int().min(0).max(60000).optional().describe('For drag: how long the move takes. Default 300.'),
  holdMs: z.number().int().min(0).max(10000).optional().describe('For drag: hold the button (finger) at the start first, ms (a long press).'),
  button: z.enum(['left', 'right', 'middle']).optional().describe('For drag. Default left.'),
}, { destructive: true })

const batchStep = z.object({
  action: z.enum(['click', 'doubleclick', 'rightclick', 'type', 'key', 'scroll', 'restore', 'drag', 'sleep', 'wait', 'pixel', 'screenshot', 'act', 'topmost']),
  label: z.string().optional().describe('A name for the step in the result.'),
  hwnd: z.string().optional().describe('Default: the batch\'s hwnd.'),
  mode: z.enum(['post', 'send']).optional(),
  scale: z.number().optional().describe('Default: the batch\'s scale.'),
  x: z.number().optional(),
  y: z.number().optional(),
  x2: z.number().optional(),
  y2: z.number().optional(),
  text: z.string().optional(),
  key: z.string().optional(),
  delta: z.number().int().optional(),
  durationMs: z.number().int().min(0).max(60000).optional(),
  holdMs: z.number().int().min(0).max(10000).optional(),
  button: z.enum(['left', 'right', 'middle']).optional(),
  ms: z.number().min(0).max(600000).optional().describe('sleep: how long.'),
  kind: z.enum(['pixel', 'change', 'stable', 'text', 'window', 'element']).optional().describe('wait: pixel (x, y has color, or not), change (region changes), stable (region still for stableMs), text (OCR), window (title), element (control).'),
  color: z.string().optional().describe('wait pixel: #rrggbb (without: until it changes).'),
  not: z.boolean().optional(),
  tolerance: z.number().int().min(0).max(255).optional(),
  region: region.optional(),
  threshold: z.number().min(0).max(1).optional().describe('change/stable: share of pixels that must differ. Default 0.01.'),
  stableMs: z.number().int().optional(),
  timeoutMs: z.number().int().min(0).max(3600000).optional().describe('wait: default 10000.'),
  intervalMs: z.number().int().min(0).max(10000).optional(),
  title: z.string().optional(),
  gone: z.boolean().optional(),
  points: z.array(z.tuple([z.number(), z.number()])).max(64).optional(),
  expect: z.string().optional().describe('pixel: the colour it must be (within tolerance, default 16), else the step fails.'),
  maxWidth: z.number().int().min(16).max(4096).optional(),
  zoom: z.number().min(1).max(8).optional(),
  do: z.string().optional().describe('act: invoke, click, toggle, set, focus, expand, collapse, select, scrollinto, read.'),
  id: z.string().optional(),
  name: z.string().optional(),
  type: z.string().optional(),
  automationId: z.string().optional(),
  index: z.number().int().min(0).optional(),
  value: z.string().optional(),
  state: z.enum(['on', 'off']).optional(),
  on: z.boolean().optional(),
  front: z.boolean().optional(),
  continueOnFail: z.boolean().optional(),
})
tool('wlink_ui_batch', 'Desktop access: many UI steps in one call, in order, like a macro: click, doubleclick, rightclick, type, key, scroll, drag, restore (as wlink_ui_input), sleep (ms), wait (kind pixel/change/stable on the node\'s screen, timed there; or text/window/element as wlink_wait), pixel (colours; with expect it checks one), screenshot (region, zoom; the images come back after the text), act (a control, as wlink_ui_act, with do), topmost. Stops at the first failed step (an error, a wait that ran out, a pixel that is not the expected colour) unless stopOnFail is false or the step has continueOnFail. Returns each step\'s result and ms (waits: waitedMs, measured on the node).', {
  hwnd: z.string().optional().describe('The window for every step that names none.'),
  scale: z.number().optional().describe('The scale of the screenshot all coordinates come from. Default 1 (real pixels).'),
  mode: z.enum(['post', 'send']).optional().describe('Input mode for every input step that names none.'),
  steps: z.array(batchStep).min(1).max(200),
  stopOnFail: z.boolean().optional().describe('Default true.'),
}, { destructive: true })

const uiControl = {
  hwnd: z.string().describe('The window (hwnd from wlink_windows).'),
  id: z.string().optional().describe('The control\'s id from wlink_ui_tree.'),
  name: z.string().optional().describe('Its name or label (exact, else part of it; any case).'),
  type: z.string().optional().describe('Its type: Button, Edit, CheckBox, ComboBox, ListItem, TabItem, MenuItem, Hyperlink, RadioButton, Text...'),
  automationId: z.string().optional(),
  index: z.number().int().min(0).optional().describe('Which match, from 0, when several match.'),
}
tool('wlink_ui_tree', 'Desktop access without screenshots: a window\'s controls (buttons, fields, check boxes, lists, tabs, text) as an indented list with type, name, value, state, the actions they take, and an id. Use it before wlink_ui_act. Works for Win32, WinForms, WPF, Electron (W-Link\'s own windows), and browsers; for apps that draw everything themselves (games), use wlink_ocr. A minimized window shows little: restore it first (wlink_ui_input action restore).', {
  hwnd: z.string(),
  filter: z.enum(['interactive', 'all']).optional().describe('interactive (default): controls and named text; all: every element.'),
  max: z.number().int().positive().optional().describe('Most elements to list. Default 600.'),
}, { readOnly: true })
tool('wlink_ui_act', 'Desktop access without coordinates: act on one control found by id (from wlink_ui_tree) or by name/type. invoke presses a button or link; toggle (state on/off) sets a check box; set types value into a text field; select picks a list or tab item; expand/collapse; focus; click (a posted click at its middle, for controls without actions); read returns it. The real mouse and keyboard are not used. Returns the control afterwards.', {
  ...uiControl,
  action: z.enum(['invoke', 'click', 'toggle', 'set', 'focus', 'expand', 'collapse', 'select', 'scrollinto', 'read']),
  value: z.string().optional().describe('For set: the text.'),
  state: z.enum(['on', 'off']).optional().describe('For toggle: the state to end in.'),
}, { destructive: true })
tool('wlink_wait', 'Wait on the node (no polling here) until a window with this title appears (kind window), a control appears (kind element, as for wlink_ui_act), a text shows on screen (kind text, read with OCR, in hwnd or the whole desktop), a pixel has a colour (kind pixel: x, y, color; not true until it no longer has it; without color until it changes), a region changes (kind change) or stops changing for stableMs (kind stable). gone true waits until a window/element/text is gone. kind sleep just pauses for seconds (no node, no job). Returns met (false when time ran out), ms, and what was found. Pixel, change and stable are timed on the node: ms is how long the screen took.', {
  kind: z.enum(['window', 'element', 'text', 'pixel', 'change', 'stable', 'sleep']),
  title: z.string().optional().describe('kind window: part of the title.'),
  text: z.string().optional().describe('kind text: part of a line on screen.'),
  hwnd: z.string().optional(),
  id: uiControl.id,
  name: uiControl.name,
  type: uiControl.type,
  gone: z.boolean().optional(),
  timeoutSec: z.number().min(0.1).max(3600).optional().describe('Default 30.'),
  seconds: z.number().min(0).max(3600).optional().describe('kind sleep: how long to pause.'),
  x: z.number().optional().describe('kind pixel: the point (pixels of a screenshot with scale, or real pixels).'),
  y: z.number().optional(),
  scale: z.number().optional(),
  color: z.string().optional().describe('kind pixel: #rrggbb.'),
  not: z.boolean().optional().describe('kind pixel: wait until the pixel is no longer color.'),
  tolerance: z.number().int().min(0).max(255).optional().describe('Largest channel difference that counts as the same colour. Default 16 (pixel), 24 (change/stable).'),
  region: region.optional().describe(`kind change/stable: ${regionDescription} Default: all of it.`),
  threshold: z.number().min(0).max(1).optional().describe('kind change/stable: share of pixels that must differ. Default 0.01.'),
  stableMs: z.number().int().min(1).optional().describe('kind stable: how long nothing may change. Default 500.'),
}, { readOnly: true })
tool('wlink_ocr', 'Desktop access: the text in a window (or on the whole desktop) with each line\'s and word\'s position in screen pixels, from Windows\' text recognition. For games and apps without accessible controls; cheaper than a screenshot when you only need words and where they are. To click a found word: wlink_ui_input mode send with x, y from here and scale 1 relative to the window\'s position, or use the screen position as given.', {
  hwnd: z.string().optional().describe('Leave out for the whole desktop.'),
}, { readOnly: true })

tool('wlink_reverse', 'Reverse forward: programs on the node reach a server on THIS PC at the node\'s own 127.0.0.1:<nodePort> (like adb reverse; for an app on an Android node talking to a dev server here). action: start (default), stop, or list.', {
  action: z.enum(['start', 'stop', 'list']).optional(),
  nodePort: z.number().int().min(1024).max(65535).optional(),
  localPort: z.number().int().min(1).max(65535).optional().describe('Default: the same port.'),
})

// Android nodes (W-Link Node for Android). On an Android node the desktop tools above see its screen: wlink_windows
// lists its windows (hwnd is a window id), wlink_screenshot shows the screen, wlink_ui_input taps, types, and presses
// back, home, recents, enter, or backspace, and wlink_ui_tree / wlink_ui_act read and use apps' controls.
tool('wlink_adb', 'Android node: the device\'s own adb through W-Link\'s pinned encryption, so adb, Gradle installDebug, logcat, and Android Studio work wirelessly. action connect (default; turns Wireless debugging on when the node may, forwards its port, runs adb connect, returns the serial to use with adb -s); pair with code (the first time on a PC: on the device open Wireless debugging > Pair device with pairing code, pass its 6-digit code); disconnect; status.', {
  action: z.enum(['connect', 'pair', 'disconnect', 'status']).optional(),
  code: z.string().optional().describe('For pair: the 6-digit Wi-Fi pairing code shown on the device.'),
})
tool('wlink_android_apps', 'Android node: installed apps (package, label, version, debuggable, launchable, installer). Needs Files & jobs on the node.', {
  query: z.string().optional().describe('Part of a package name or label.'),
  system: z.boolean().optional().describe('Include system apps.'),
}, { readOnly: true })
tool('wlink_android_install', 'Android node: install an APK, from this PC (localPath, uploaded first) or from a node project. The first install from W-Link Node is confirmed by the person at the device; updates of apps it installed go through without asking. For silent installs of anything, use adb through wlink_adb.', {
  localPath: z.string().optional().describe('An APK on this PC.'),
  project: z.string().optional(),
  path: z.string().optional().describe('The APK in the project.'),
  waitSeconds: z.number().int().min(0).max(300).optional().describe('How long to wait for Android\'s answer. Default 25.'),
}, { destructive: true })
tool('wlink_android_uninstall', 'Android node: uninstall an app. Android asks the person at the device to confirm.', {
  package: z.string(),
  waitSeconds: z.number().int().min(0).max(300).optional(),
}, { destructive: true })
tool('wlink_android_launch', 'Android node: start an app (its launcher activity, or the given activity). Then check it with wlink_screenshot or wlink_ui_tree.', {
  package: z.string(),
  activity: z.string().optional().describe('.MainActivity or a full class name.'),
})
tool('wlink_android_logcat', 'Android node: recent logcat lines, for one app or all. Every app\'s lines need READ_LOGS granted to W-Link Node once over USB; otherwise use adb logcat through wlink_adb.', {
  package: z.string().optional(),
  lines: z.number().int().min(1).max(20000).optional().describe('Default 300.'),
  filter: z.string().optional().describe('A logcat filter such as "MyTag:D *:S".'),
}, { readOnly: true })

// The switch was turned off (or the client exited): this server has nothing to talk to any more.
setInterval(() => {
  if (!existsSync(controlPath))
    process.exit(0)
}, 2000).unref()

void server.connect(new StdioServerTransport())
