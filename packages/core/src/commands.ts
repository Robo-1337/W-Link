import * as v from 'valibot'

/**
 * The commands a paired client can send.
 *
 * - Link commands (`ping`, `status`, `forget-me`) always work.
 * - Boost commands (projects, files, sync, git, jobs, toolchain) work only while the node's **CPU/GPU Boost**
 *   switch is on. They run on the node, inside its workspace folder.
 * - A request with `via: "claude"` comes from an AI app (Claude Code was the first) through the client's AI Switch. It also needs the
 *   node's **AI Access** switch. The tag is attribution from the paired device, recorded in the audit log.
 */

const project = v.pipe(v.string(), v.regex(/^[\w][\w.-]{0,63}$/, 'Project names use letters, digits, dot, dash, and underscore.'))
/** Up to Windows' longest path. */
const path = v.pipe(v.string(), v.maxLength(32_767))
const via = v.optional(v.picklist(['app', 'claude']))
const sha256 = v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/))
/** File chunks travel as base64. 2 MB of file data per chunk. */
export const chunkBytes = 2 * 1024 * 1024
const base64 = v.pipe(v.string(), v.maxLength(Math.ceil(chunkBytes / 3) * 4 + 4))

/**
 * What this build of W-Link Node can do beyond the first release, said in its `ping` answer. Older nodes say nothing,
 * and silently drop request fields they do not know (a screenshot's region, a job's env), so the client checks here
 * before it relies on one.
 *  - screen: kvm-pixel, kvm-wait, kvm-topmost, drag input, screenshot regions and zoom
 *  - job-env, job-top, job-samples: wlink_run's env, keepOnTop, and the job-stats command
 *  - sync-keep: sync-plan's keep globs, and uploads that a later sync leaves alone
 *  - procs: proc-list and proc-kill
 *  - system-files: sys-file-get (read-only system files outside the workspace)
 */
export const nodeFeatures = ['screen', 'job-env', 'job-top', 'job-samples', 'sync-keep', 'procs', 'system-files', 'file-pieces'] as const
export type NodeFeature = typeof nodeFeatures[number]

export const linkRequestSchema = v.variant('cmd', [
  /** A quick check that the link works. */
  v.object({ cmd: v.literal('ping'), via }),
  /** Node telemetry: GPU, VRAM, temperature, CPU, RAM, loaded models, and the node's switches. */
  v.object({ cmd: v.literal('status'), via }),
  /** The client is forgetting this node: the node drops the client's pin and link key too. */
  v.object({ cmd: v.literal('forget-me'), via }),
  /**
   * Wake-on-LAN sent from this node, on its own network: for a device outside it (a phone over a VPN), whose own
   * broadcast cannot reach a sleeping node. At most 8 network addresses (MACs).
   */
  v.object({ cmd: v.literal('wake'), via, macs: v.pipe(v.array(v.pipe(v.string(), v.regex(/^[\da-f]{2}(?:[:-][\da-f]{2}){5}$/i))), v.minLength(1), v.maxLength(8)) }),
])

export const boostRequestSchema = v.variant('cmd', [
  v.object({ cmd: v.literal('toolchain'), via, refresh: v.optional(v.boolean()) }),
  v.object({ cmd: v.literal('projects'), via }),
  v.object({ cmd: v.literal('project-create'), via, project }),
  v.object({ cmd: v.literal('list'), via, project, path: v.optional(path) }),
  v.object({ cmd: v.literal('read'), via, project, path, offset: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))), limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))) }),
  v.object({ cmd: v.literal('write'), via, project, path, content: v.string() }),
  v.object({ cmd: v.literal('edit'), via, project, path, oldText: v.pipe(v.string(), v.minLength(1)), newText: v.string(), replaceAll: v.optional(v.boolean()) }),
  v.object({ cmd: v.literal('search'), via, project, pattern: v.pipe(v.string(), v.minLength(1), v.maxLength(500)), path: v.optional(path), glob: v.optional(v.pipe(v.string(), v.maxLength(200))), ignoreCase: v.optional(v.boolean()), maxResults: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))) }),
  v.object({ cmd: v.literal('git'), via, project, command: v.picklist(['status', 'diff', 'add', 'commit', 'log', 'init', 'push']), args: v.optional(v.pipe(v.array(v.pipe(v.string(), v.maxLength(2000))), v.maxLength(50))) }),
  /** The node's file list (with hashes) for a project or a folder in it. */
  v.object({ cmd: v.literal('manifest'), via, project, path: v.optional(path) }),
  /** The client's file list: the node answers which files it needs, and removes files a previous sync brought that are gone. */
  /** `keep`: globs of paths it never removes. */
  v.object({ cmd: v.literal('sync-plan'), via, project, removeMissing: v.optional(v.boolean()), keep: v.optional(v.pipe(v.array(v.pipe(v.string(), v.maxLength(300))), v.maxLength(100))), files: v.pipe(v.array(v.object({ path, size: v.pipe(v.number(), v.integer(), v.minValue(0)), hash: sha256 }))) }),
  /** `upload`: put by an upload, not a sync: a later sync leaves the file alone. */
  v.object({ cmd: v.literal('file-put'), via, project, path, offset: v.pipe(v.number(), v.integer(), v.minValue(0)), data: base64, done: v.optional(v.object({ size: v.pipe(v.number(), v.integer(), v.minValue(0)), hash: sha256 })), upload: v.optional(v.boolean()) }),
  /** `expect`: what the whole Get files will fetch, so the node can show its progress. */
  /** Files changed or created since a time (node clock, ms), .gitignore or not: what a remote run produced. */
  v.object({ cmd: v.literal('changed'), via, project, since: v.pipe(v.number(), v.minValue(0)) }),
  /** Live sync: what changed in the project since `cursor`, and the current entries of the paths in `check`. */
  v.object({ cmd: v.literal('live-changes'), via, project, cursor: v.optional(v.pipe(v.string(), v.maxLength(64))), check: v.optional(v.pipe(v.array(path), v.maxLength(100_000))) }),
  /** Live sync: a file deleted on the client goes to the project's .wlink\trash on the node. */
  v.object({ cmd: v.literal('file-delete'), via, project, path, /** The version the client last saw: another one is kept. */ expect: v.optional(sha256), /** `path` is a folder: all of it goes to the trash. */ folder: v.optional(v.boolean()) }),
  v.object({ cmd: v.literal('folder-create'), via, project, path }),
  v.object({ cmd: v.literal('file-get'), via, project, path, offset: v.pipe(v.number(), v.integer(), v.minValue(0)), length: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(chunkBytes))), expect: v.optional(v.object({ bytes: v.pipe(v.number(), v.integer(), v.minValue(0)), files: v.pipe(v.number(), v.integer(), v.minValue(0)) })) }),
  v.object({
    cmd: v.literal('job-run'),
    via,
    project,
    command: v.pipe(v.string(), v.minLength(1), v.maxLength(8000)),
    cwd: v.optional(path),
    profile: v.optional(v.pipe(v.string(), v.maxLength(40))),
    label: v.optional(v.pipe(v.string(), v.maxLength(120))),
    timeoutSec: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
    /** Run on the visible desktop as the node's user, not as WLinkDev: for apps with windows. */
    onDesktop: v.optional(v.boolean()),
    /** Extra environment variables (checked again by the job runner). */
    env: v.optional(v.pipe(v.record(v.pipe(v.string(), v.maxLength(128)), v.pipe(v.string(), v.maxLength(32_767))), v.check(env => Object.keys(env).length <= 100, '100 environment variables at most.'))),
    /** Windows whose title contains this stay on top while the job runs (needs Desktop access). */
    keepOnTop: v.optional(v.pipe(v.string(), v.maxLength(200))),
    /** Resource samples every this many ms (default 1000; 0: none). */
    sampleMs: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(60_000))),
  }),
  v.object({ cmd: v.literal('jobs'), via }),
  /** A job's CPU, memory, and GPU samples from sample `from` on, with peaks and averages. */
  v.object({ cmd: v.literal('job-stats'), via, id: v.pipe(v.string(), v.maxLength(40)), from: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))) }),
  /** Processes on the node, filtered by part of their name. */
  v.object({ cmd: v.literal('proc-list'), via, name: v.optional(v.pipe(v.string(), v.maxLength(200))), max: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(2000))) }),
  /** Ends processes by exact name (with or without .exe) or id, with their descendants when `tree`. */
  /** `project`: where a fallback taskkill runs as WLinkDev for its processes (default: any project). */
  v.object({ cmd: v.literal('proc-kill'), via, name: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(200))), pid: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))), tree: v.optional(v.boolean()), project: v.optional(project) }),
  /** A chunk of a read-only system file outside the workspace (system DLLs and the like; see system-files.ts). */
  v.object({ cmd: v.literal('sys-file-get'), via, path: v.pipe(v.string(), v.minLength(1), v.maxLength(1024)), offset: v.pipe(v.number(), v.integer(), v.minValue(0)), length: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(chunkBytes))) }),
  v.object({ cmd: v.literal('job-logs'), via, id: v.pipe(v.string(), v.maxLength(40)), offset: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))), max: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1024), v.maxValue(2 * 1024 * 1024))) }),
  v.object({ cmd: v.literal('job-cancel'), via, id: v.pipe(v.string(), v.maxLength(40)) }),
])

const hwnd = v.pipe(v.string(), v.regex(/^(?:0x[0-9a-f]{1,16}|\d{1,20})$/i, 'A window handle, such as 0x1A2B3C.'))

/** Which control: an `id` from ui-tree, or its name (exact, else contained), type, automation ID, and which match. */
const uiTarget = {
  id: v.optional(v.pipe(v.string(), v.regex(/^-?\d+(?:\.-?\d+)*$/))),
  name: v.optional(v.string()),
  type: v.optional(v.pipe(v.string(), v.regex(/^\w{1,40}$/))),
  automationId: v.optional(v.string()),
  index: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
}

const pixel = v.pipe(v.number(), v.minValue(-100_000), v.maxValue(100_000))
/** A part of a window (or of the desktop), in screen pixels from its visible top-left corner. */
const region = v.object({ x: v.pipe(v.number(), v.minValue(0), v.maxValue(100_000)), y: v.pipe(v.number(), v.minValue(0), v.maxValue(100_000)), width: v.pipe(v.number(), v.minValue(1), v.maxValue(100_000)), height: v.pipe(v.number(), v.minValue(1), v.maxValue(100_000)) })
const color = v.pipe(v.string(), v.regex(/^#?(?:[\da-f]{3}|[\da-f]{6})$/i, 'A colour is #RRGGBB.'))

/** Desktop access (KVM): needs the node's Desktop access switch, which starts off. */
export const desktopRequestSchema = v.variant('cmd', [
  v.object({ cmd: v.literal('kvm-windows'), via }),
  /** `region` (screen pixels from the window's top-left) cuts a part; `zoom` enlarges it with sharp pixels. */
  v.object({ cmd: v.literal('kvm-screenshot'), via, hwnd: v.optional(hwnd), maxWidth: v.optional(v.pipe(v.number(), v.integer(), v.minValue(16), v.maxValue(4096))), region: v.optional(region), zoom: v.optional(v.pipe(v.number(), v.minValue(1), v.maxValue(8))) }),
  /** Colours of up to 64 points, in screen pixels from the window's (or desktop's) top-left: no image. */
  v.object({ cmd: v.literal('kvm-pixel'), via, hwnd: v.optional(hwnd), points: v.pipe(v.array(v.object({ x: pixel, y: pixel })), v.minLength(1), v.maxLength(64)) }),
  /** Waits on the node until a pixel has (or loses) a colour, a region changes, or a region is still. */
  v.object({
    cmd: v.literal('kvm-wait'),
    via,
    hwnd: v.optional(hwnd),
    kind: v.picklist(['pixel', 'change', 'stable']),
    x: v.optional(pixel),
    y: v.optional(pixel),
    color: v.optional(color),
    not: v.optional(v.boolean()),
    tolerance: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(255))),
    region: v.optional(region),
    threshold: v.optional(v.pipe(v.number(), v.minValue(0), v.maxValue(1))),
    stableMs: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(600_000))),
    timeoutMs: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(3_600_000))),
    intervalMs: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(10_000))),
  }),
  /** A window always on top (on), or ordinary again. `front` also brings it to the front. */
  v.object({ cmd: v.literal('kvm-topmost'), via, hwnd, on: v.boolean(), front: v.optional(v.boolean()) }),
  v.object({
    cmd: v.literal('kvm-input'),
    via,
    hwnd: v.optional(hwnd),
    action: v.picklist(['click', 'doubleclick', 'rightclick', 'type', 'key', 'scroll', 'restore', 'drag']),
    mode: v.optional(v.picklist(['post', 'send'])),
    x: v.optional(v.number()),
    y: v.optional(v.number()),
    scale: v.optional(v.pipe(v.number(), v.minValue(0.01), v.maxValue(10))),
    text: v.optional(v.pipe(v.string(), v.maxLength(10_000))),
    key: v.optional(v.pipe(v.string(), v.regex(/^[\w+\-=,.;'/\\[\]`]{1,40}$/))),
    delta: v.optional(v.pipe(v.number(), v.integer(), v.minValue(-50), v.maxValue(50))),
    /** drag: the end point, in the same pixels and scale as x, y. */
    x2: v.optional(v.number()),
    y2: v.optional(v.number()),
    durationMs: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(60_000))),
    holdMs: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(10_000))),
    button: v.optional(v.picklist(['left', 'right', 'middle'])),
  }),
  /** UI Automation: a window's controls as a list (names, types, values, actions), without a screenshot. */
  v.object({ cmd: v.literal('ui-tree'), via, hwnd, depth: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))), max: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))), filter: v.optional(v.picklist(['interactive', 'all'])), view: v.optional(v.picklist(['control', 'raw'])) }),
  /** Acts on one control found by id (from ui-tree), name, type, or automationId: no coordinates. */
  v.object({ cmd: v.literal('ui-act'), via, hwnd, ...uiTarget, action: v.picklist(['invoke', 'click', 'toggle', 'set', 'focus', 'expand', 'collapse', 'select', 'scrollinto', 'read']), value: v.optional(v.string()), state: v.optional(v.picklist(['on', 'off'])) }),
  /** Waits on the node until a window, a control, or a text on screen is there (or gone). */
  v.object({ cmd: v.literal('ui-wait'), via, kind: v.picklist(['window', 'element', 'text']), hwnd: v.optional(hwnd), ...uiTarget, title: v.optional(v.string()), text: v.optional(v.string()), gone: v.optional(v.boolean()), timeoutSec: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(3600))) }),
  /** The text in a window or on the whole screen, with positions (Windows' own text recognition). */
  v.object({ cmd: v.literal('ocr'), via, hwnd: v.optional(hwnd) }),
  /** Windows Remote Desktop for a person at the client: on (with a one-session password for WLinkDev), or off again. */
  v.object({ cmd: v.literal('rdp-open'), via }),
  v.object({ cmd: v.literal('rdp-close'), via }),
])

/**
 * Node updates (see update.ts): need the node's **Allow updates** switch, which starts off.
 */
export const updateRequestSchema = v.variant('cmd', [
  /** One chunk of the new exe. Offset 0 starts a new upload; the rest must follow in order. */
  v.object({ cmd: v.literal('update-put'), via, offset: v.pipe(v.number(), v.integer(), v.minValue(0)), data: base64, total: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))) }),
  /** The whole exe arrived: check it, then replace the node's exe and restart. */
  v.object({ cmd: v.literal('update-apply'), via, size: v.pipe(v.number(), v.integer(), v.minValue(1)), hash: sha256, label: v.optional(v.pipe(v.string(), v.maxLength(80))), /** The seal next to the exe (update-seal.ts). */ build: v.optional(v.pipe(v.string(), v.maxLength(40))), signature: v.optional(v.pipe(v.string(), v.regex(/^[\w-]{80,100}$/))) }),
  /** Go back to the exe that ran before the last update. */
  v.object({ cmd: v.literal('update-rollback'), via }),
  /** Hand the node PC to the WLinkDev account: sign the owner out, sign in to WLinkDev, run the node there. */
  v.object({ cmd: v.literal('session-switch'), via }),
  /** Give the PC back to its owner: no more automatic WLinkDev sign-in, then sign WLinkDev out. */
  v.object({ cmd: v.literal('session-return'), via, signOut: v.optional(v.boolean()) }),
  /** Undo a return that waits for the next restart: the PC stays in WLinkDev's hands. */
  v.object({ cmd: v.literal('session-rearm'), via }),
  /** Create (on) or remove (off) the WLinkDev account on the node. */
  v.object({ cmd: v.literal('account-set'), via, on: v.boolean() }),
  /** Opens pairing on the node and returns its code, so a new device (a phone) can pair without anyone at the node. */
  v.object({ cmd: v.literal('pair-open'), via }),
])

/** A streamed file transfer (BoostHost.stream), sealed in the upgrade request of /v1/stream. */
export const streamRequestSchema = v.object({
  op: v.picklist(['put', 'get']),
  project,
  path,
  size: v.pipe(v.number(), v.integer(), v.minValue(0)),
  hash: v.optional(sha256),
  expect: v.optional(v.object({ bytes: v.pipe(v.number(), v.integer(), v.minValue(0)), files: v.pipe(v.number(), v.integer(), v.minValue(0)) })),
  /** put by an upload, not a sync (see file-put). */
  upload: v.optional(v.boolean()),
  /** get: where to start, after a connection broke. The node says `offset` in its first line when it does. */
  offset: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  /** put: a name for this transfer. When its connection breaks, the node keeps what came, and says where to go on. */
  resume: v.optional(v.pipe(v.string(), v.regex(/^[\w-]{8,64}$/))),
  /** put: the client gives this transfer up: the node drops what it kept. */
  cancel: v.optional(v.boolean()),
  via,
})

/** One file over several connections at once (file-pieces.ts): each of them opens one of these. */
export const piecesRequestSchema = v.object({
  op: v.literal('pieces'),
  direction: v.picklist(['get', 'put']),
  project,
  path,
  size: v.pipe(v.number(), v.integer(), v.minValue(0)),
  hash: v.optional(sha256),
  expect: v.optional(v.object({ bytes: v.pipe(v.number(), v.integer(), v.minValue(0)), files: v.pipe(v.number(), v.integer(), v.minValue(0)) })),
  upload: v.optional(v.boolean()),
  /** put: the transfer that this connection belongs to. */
  resume: v.optional(v.pipe(v.string(), v.regex(/^[\w-]{8,64}$/))),
  cancel: v.optional(v.boolean()),
  via,
})

/** A test of the connection's speed, on /v1/stream too: only memory, no files. */
export const speedRequestSchema = v.object({ op: v.literal('speed'), direction: v.picklist(['get', 'put']), ms: v.pipe(v.number(), v.integer(), v.minValue(100), v.maxValue(10_000)), via })

export const requestSchema = v.union([linkRequestSchema, boostRequestSchema, desktopRequestSchema, updateRequestSchema])

const packageName = v.pipe(v.string(), v.regex(/^[A-Za-z]\w*(?:\.\w+)+$/, 'An Android package name, such as com.example.app.'))

/**
 * Android nodes only (W-Link Node for Android, apps/android/node): apps on the device. Windows nodes answer them as
 * unknown commands. `android-wireless` needs the node's port forwarding (the ADB bridge); the rest Files & jobs.
 */
export const androidRequestSchema = v.variant('cmd', [
  /** Installed apps (not system ones unless `system`), filtered by package or label. */
  v.object({ cmd: v.literal('android-apps'), via, query: v.optional(v.pipe(v.string(), v.maxLength(100))), system: v.optional(v.boolean()) }),
  /** Installs an APK from a project. Android asks the person at the device the first time; updates of apps the node installed do not ask. */
  v.object({ cmd: v.literal('android-install'), via, project, path, waitSeconds: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(300))) }),
  /** Uninstalls an app: Android always asks the person at the device. */
  v.object({ cmd: v.literal('android-uninstall'), via, package: packageName, waitSeconds: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(300))) }),
  /** Starts an app's launcher activity, or the given one (`.MainActivity` or a full class name). */
  v.object({ cmd: v.literal('android-launch'), via, package: packageName, activity: v.optional(v.pipe(v.string(), v.maxLength(300))) }),
  /** Recent logcat lines, for one app (by its user id) or all; every app's only with READ_LOGS granted. */
  v.object({ cmd: v.literal('android-logcat'), via, package: v.optional(packageName), lines: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(20_000))), filter: v.optional(v.pipe(v.string(), v.maxLength(200))) }),
  /** Wireless debugging on or off (the node needs WRITE_SECURE_SETTINGS, granted once over USB). */
  v.object({ cmd: v.literal('android-wireless'), via, on: v.boolean() }),
])

export type AndroidRequest = v.InferOutput<typeof androidRequestSchema>
export const androidCommands: ReadonlySet<string> = new Set(androidRequestSchema.options.map(option => option.entries.cmd.literal))

/** Every request a client can send: what any node answers, and the Android nodes' own. */
export type LinkRequest = v.InferOutput<typeof requestSchema> | AndroidRequest
export type BoostRequest = v.InferOutput<typeof boostRequestSchema>
export type DesktopRequest = v.InferOutput<typeof desktopRequestSchema>
export type UpdateRequest = v.InferOutput<typeof updateRequestSchema>
export type LinkCommand = LinkRequest['cmd']

export const boostCommands: ReadonlySet<string> = new Set(boostRequestSchema.options.map(option => option.entries.cmd.literal))
export const desktopCommands: ReadonlySet<string> = new Set(desktopRequestSchema.options.map(option => option.entries.cmd.literal))
export const updateCommands: ReadonlySet<string> = new Set(updateRequestSchema.options.map(option => option.entries.cmd.literal))

/** The node's reply, sealed like the request. */
export type LinkReply
  = | { ok: true, result: unknown }
    | { ok: false, error: string }
