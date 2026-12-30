# W-Link

Use a stronger PC's GPU, CPU, and tools from a weaker one on your home network. Two small Windows apps: **W-Link Node** on the strong PC, **W-Link Client** on the one you sit at. There are also a node and a companion app for Android.

- **Jobs**: run any command on the node (builds, tests, Blender, FFmpeg, Python) with live output, and bring the results back.
- **Projects**: send, get, or live-sync folders. Only what changed travels, and `.gitignore` counts.
- **AI**: the node's Ollama models at `http://127.0.0.1:11435/v1/` on your PC, routed to whichever node has the model loaded.
- **Screen**: see and use the node's desktop as video, or one of its windows.
- **Ports**: dev servers on the node open on your PC by themselves, and the other way round.
- **AI apps**: with the AI Switch on, Claude Code, Codex, Gemini CLI, Cursor, VS Code, or any other app that can use MCP servers gets tools for all of this.
- **Remote GPU** (experimental): Vulkan apps on your PC use the node's GPU.

Everything goes through mutual TLS 1.3 with keys pinned at pairing. Every switch on a node starts off, except AI sharing. Read [SECURITY.md](SECURITY.md) before you turn them on.

## Screenshots

| | |
| --- | --- |
| ![The client's Overview: the node's name, address and link, with its graphics card, processor and memory use](docs/screenshots/overview.png) | ![The Files page: a place to drop files, and a list of what is on the node](docs/screenshots/files.png) |
| **Overview**: the strong PC at a glance | **Files**: send, browse and get files by hand |
| ![The live view: a window of the node's desktop inside the client](docs/screenshots/live.png) | ![Projects and jobs: a build that ran on the node, with its output](docs/screenshots/jobs.png) |
| **Remote desktop**: see and use the node's screen | **Projects & jobs**: run commands there, with live output |

The companion app on a phone:

![The phone app: the list of nodes, and sending a photo to a PC](docs/screenshots/phone.png)

## Install

Get the apps from this repository's **Releases** page, or build them yourself (below). Then copy one exe to each PC: `W-Link-Node-<version>.exe` or `W-Link-Client-<version>.exe`. There is no installer, and neither needs administrator rights. The exes need 64-bit Windows 10 or 11.

1. **On the strong PC**, start W-Link Node. When Windows asks about the firewall, allow **private networks** only. Press **Pair a device** to get a 6-digit code.
2. **On your PC**, start W-Link Client, pick the node (or type its address), and enter the code.
   If other PCs cannot get through Windows' firewall (often because Windows calls the network "Public"), the node says so and has a button that fixes it.
3. On the node, turn on what you want to use: **CPU/GPU Boost** for projects and jobs, **Share this desktop** for the screen, **AI Access** for AI apps.

| Where | What |
| --- | --- |
| `%APPDATA%\W-Link` | Keys, pairings, settings, the audit log |
| `%APPDATA%\W-Link Client`, `%APPDATA%\W-Link Node` | Window size and Electron's own files |
| Start menu | A shortcut, so Windows shows the app's name and icon |
| `%ProgramFiles%\W-Link\input` | Only with administrator windows on in the live view: the small program that does that input |
| `%ProgramData%\W-Link` | Only with the W-Link account on: its programs and scripts, which only administrators can change |
| `%ProgramFiles%\W-Link` | Only with the Remote GPU driver installed |

### What comes with it, and what does not

Each exe holds everything W-Link itself needs; the rest is part of Windows. These are only for some features, and W-Link says when one is missing:

| For | Install |
| --- | --- |
| Running AI models on the node | [Ollama](https://ollama.com), on the node |
| Git in projects on the node | Git, on the node |
| Building or rendering something | The tools for it (Python, a compiler, Blender, ffmpeg, …), on the node |
| CUDA, video encoding, and Remote GPU | A current graphics driver, on the node |
| AI apps on your PC | The AI app. Node.js there is optional: without it, start a new session in the AI app after each restart of W-Link Client |
| Android development on a node | Android's platform tools (adb), on your PC |

Things on the PC that can get in the way:

- **An unknown publisher.** Windows warns about apps whose certificate it does not know: choose **More info > Run anyway**. New Windows 11 PCs may have **Smart App Control** on, which blocks such apps without a choice, and Windows in **S mode** runs only apps from the Store. Only a certificate bought from a public authority would change that.
- **A clock that is wrong** by more than a minute on either PC: W-Link then refuses messages.
- **A guest network, or a router that keeps Wi-Fi devices apart**: the two PCs cannot see each other there.

## Use

**Files** (client, **Manual > Files**). Send any files or folders to a node by hand: pick them, or drop them on the page.

- Browse the node's project folders, tick files or folders, and get them into any folder on this PC. A file here is never overwritten.
- When a name is already there on the node, W-Link asks: replace, keep both, or cancel.
- **Delete** moves things to `.wlink\trash` in that project. **Cancel** stops a transfer at once.
- Everything you pick goes, also what a `.gitignore` would leave out of a sync; only git's own folder stays behind.
- **From an Android phone** (the companion app): choose **Share > W-Link** in any app, or **Send files…** on a node's page. They go to the project **Files** on that node.
- It needs **CPU/GPU Boost** on the node.

**Projects and jobs** (client, **Manual > Projects & jobs**). Create a project, choose its local folder, press **Send files**, run a job, press **Get files**.

- Files are compared by SHA-256; only changed ones travel. A sync removes only files that an earlier sync brought and that nobody changed on the node since.
- **Files can be any size.** Both apps ask once, when they start, whether you want a limit of your own; you can change it in **Settings > Largest file**. A sync leaves larger files out and says which. A file that the other PC has no room for is refused before it is sent.
- Transfers use what your own network gives; your internet plan does not matter. **Test speed** (client, **Network & GPU**) measures it and names a slow adapter. When the connection breaks, W-Link tries again for two minutes, and large files go on where they stopped.
- **All connections at once**: with a cable and Wi-Fi on the same network, or a phone on USB and Wi-Fi, large files go over both, where W-Link measures that it is faster. When one fails, the other goes on. The switch is in **Network & GPU**.
- A folder that cannot be read is left out, and nothing is removed on the node in that case.
- **Live sync** keeps both sides the same as you save. Deleted files go to `.wlink\trash`. When a file changed on both sides, both versions stay. When most of a project seems to be gone, sync stops and asks.
- A job runs in its own Windows Job Object: cancel, a time limit, **Stop all**, or the app ending ends everything it started.
- **Ask before each job** (on at first) shows the node's owner each command, and as whom it runs.

**AI apps** (client, **AI agent > AI apps**). Turn on the **AI Switch** and tick the apps that may use it, and on the node turn on **AI Access** and **CPU/GPU Boost**. Then start a new session in the AI app, or restart it. Every tool takes the node to use, and what an AI app does is marked in the node's log.

- W-Link knows the settings of Claude Code, Claude's desktop app, Codex, Gemini CLI, Cursor, VS Code, Windsurf, and LM Studio. It adds one entry, `wlink`, and takes only that out again when you turn the switch off or untick the app.
- For any other app with MCP servers (programs that give an AI its tools), press **Copy setup** and paste it into that app's settings. The app must be able to start a server on this PC; one that only takes a web address cannot use it.

**Live view** (client, **Manual > Remote desktop**). H.264 video from the node's screen with mouse, keyboard, and optional sound. The node shows who is watching and can disconnect them.

While a window that runs as administrator is in front, Windows ignores a live view's mouse and keys. Two ways around it:

- **Free the mouse**, in the live view's warning, puts that window in the taskbar and brings the others back.
- **Also windows that run as administrator** (node, **Manual > Desktop**) lets live views use such windows. Windows asks once at that PC. It is off until you turn it on; [SECURITY.md](SECURITY.md) says what it means. AI apps do not get it.

**Remote run and offloaded tools.** `wlink-run.cjs -- <command>` mirrors the current folder, runs the command on the node, and brings back what it made. **Offload to the node** (client Settings) does this for tools you choose: a small stand-in for `ffmpeg`, say, comes first on your PATH and runs the real tool here when the node cannot.

**The W-Link account** (node, **Manual > Jobs**). Jobs can run as WLinkDev, an administrator account of its own, so installers and builds do not touch your account. Windows asks once, to install a helper that manages the account. Turning it off removes the account; Windows often keeps the account's own folder until the PC restarts, and W-Link Node then says which one. The PC can also be handed to that account's desktop, for work with nobody at it. Read what this means for the PC's security in [SECURITY.md](SECURITY.md).

**Node updates.** With **Allow updates** on, **Send Node update…** in the client replaces the node's exe and restarts it. The node takes only builds signed by whoever built the running one, checks them, and goes back by itself when the new one does not start. Keep the `.sig` file next to the exe you send.

**Pre-paired nodes.** **Make a pre-paired Node exe…** writes an exe and a small `.wlink-invite` file. Copy both into one folder on the other PC and start the exe: it pairs with your client by itself.

**Android.** `apps/android/node` makes an Android device a node, for developing apps on it without a cable. `apps/android/app` watches nodes, starts jobs, and sends files from a phone. Both need Android 11.

**Away from home**, use a VPN such as WireGuard, and list its addresses under **Settings > Network > VPN networks** on the node. Do not forward W-Link's port on your router.

## Build

You need Windows 10 or 11 with .NET Framework 4 (part of Windows), Node.js 24, and pnpm (`corepack enable`).

```powershell
pnpm install
pnpm test        # the core tests on Node.js, then inside Electron
pnpm typecheck
pnpm dist        # the exes, in apps/desktop/dist
```

The first `pnpm dist` makes a key for node updates in `%USERPROFILE%\.wlink-signing`. Keep a copy: your nodes take updates only from that key. `node scripts/signing.mjs init` also makes a self-signed code-signing certificate, and the exes are then signed with it. Windows SmartScreen still warns about a self-signed exe the first time.

Optional parts:

- **Remote GPU**: `native\remote-gpu\build.cmd`, with the Visual Studio C++ build tools and the Vulkan SDK. Without it the apps say that the GPU server is not in this build.
- **Android**: `pnpm android` and `pnpm android:node`, with the Android SDK and JDK 17 or later. A release build is signed with the key that `apps/android/keystore.properties` names (`storeFile`, `storePassword`, `keyAlias`, `keyPassword`).

End-to-end tests drive the real apps, with their own data folders and on 127.0.0.1 only. Run `pnpm build` first:

```powershell
node apps/desktop/scripts/e2e.mjs            # pairing, AI, projects, jobs, the tools for AI apps, the log
node apps/desktop/scripts/files-e2e.mjs      # the Files page: sending, getting, canceling, deleting
node apps/desktop/scripts/devtools-e2e.mjs   # live sync, port forwards, notifications
node apps/desktop/scripts/fresh-e2e.mjs      # the exes from pnpm dist, with nothing but Windows: no Node.js, git, or settings
node apps/desktop/scripts/live-e2e.mjs       # the live view; moves this PC's mouse for a few seconds
node apps/desktop/scripts/offload-e2e.mjs    # offloaded tools
node apps/desktop/scripts/invite-e2e.mjs     # a pre-paired node, with the exe from pnpm dist
node apps/desktop/scripts/update-e2e.mjs     # node updates; packages two builds
node apps/desktop/scripts/remote-gpu-e2e.mjs # Remote GPU
node native/remote-gpu/test/malformed.mjs    # bad messages to the GPU server
```

To try the apps without touching your pairings, set `WLINK_DATA_DIR` to another folder. `WLINK_NODE_HOST=127.0.0.1` keeps a test node off the network.

### Command-line tools

They use this PC's client pairing; `--node <name>` picks the node.

```powershell
node apps/desktop/out/wlink-check.cjs                       # the link, telemetry, switches
node apps/desktop/out/wlink-run.cjs -- <command>            # run here, compute there
node apps/desktop/out/wlink-job.cjs <project> "<command>"
node apps/desktop/out/wlink-sync.cjs push <folder> <project>
node apps/desktop/out/wlink-forward.cjs <node port> [local port]
node apps/desktop/out/wlink-kvm.cjs windows | shot <file.png>
node apps/desktop/out/wlink-push-update.cjs <W-Link-Node.exe>
node apps/desktop/out/wlink-wake.cjs
```

## How it works

```
W-Link Client ── mutual TLS 1.3, pinned keys ──▶ W-Link Node (TCP 47900)
  local AI bridge, port forwards                   commands, file streams, tunnels, live view
  the MCP server for AI apps                       jobs ▶ wlink-job.exe, or the WLinkDev agent
```

- **Pairing** follows CPace on X25519, bound to both TLS keys. It is not a byte-exact implementation of the draft.
- **Messages** are also sealed inside TLS with a key per device, with a time and a number that counts once. One message (a file list, a text edit, an AI request) can be 256 MB; files go as streams, of any size.
- **Discovery** is mDNS (`_wlink._tcp`) with a UDP broadcast on port 47901 as a fallback. It only fills in the address: the pinned key decides whom to trust.
- **Helpers**: small C# programs for what Node.js cannot do on Windows (Job Objects, screenshots, input, UI Automation). They are built with the apps.

| Path | What |
| --- | --- |
| `packages/core` | The link, pairing, projects, sync, jobs, desktop access, updates. Its tests are in `test`. |
| `apps/desktop` | The two Electron apps, the MCP server, the command-line tools, and the end-to-end tests |
| `apps/android` | The Android node (`node`), the companion (`app`), and their shared protocol (`link`) |
| `native/helpers` | The Windows helpers |
| `native/remote-gpu` | The Vulkan driver, the GPU server, and their protocol |
| `docs` | The pictures in this file |
| `scripts` | Signing keys, third-party notices, and the export for publishing |

## Limits

- **Remote GPU** is experimental. It offers Vulkan 1.0 with swapchains, and no DirectX, OpenGL, or CUDA. Pictures come back uncompressed: about 25 a second at 500×500 on gigabit Ethernet. It pays off for GPU-heavy work with little data in and out.
- **Windows shows one desktop at a time.** Desktop access works on the desktop the node runs in.
- **Windows' permission prompts and the lock screen** take no input from a live view, also with administrator windows on. Someone has to answer them at that PC. The desktop tools for AI apps cannot use administrator windows at all.
- **Key exchange arithmetic** during pairing is not constant-time. The codes are random and live for two minutes.

## Built with W-Link

Software that was made through W-Link. These are projects of their own, not part of W-Link:

- **ASUS Fan Control**: a small Windows app that shows the temperature and calms the fans of an ASUS ROG G551JM laptop. An AI app on another PC wrote it, built it, and tried it on that laptop through W-Link's tools.

## License

[MIT](LICENSE): use it, change it, and share it, as long as the notice in LICENSE stays with it. Software of others in the apps is listed in [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt).
