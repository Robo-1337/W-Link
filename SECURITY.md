# Security

W-Link lets one PC run programs, read files, and use the screen of another. Please read this before you turn its switches on.

## Reporting a problem

Report a vulnerability privately, through **Security > Report a vulnerability** on the repository's GitHub page. Please do not open a public issue for it. Say which version (**Settings** shows the build), what you did, and what happened.

## What W-Link protects against

| Against | How |
| --- | --- |
| Other devices on the network | Nothing is answered before mutual TLS 1.3 with a key pinned at pairing. Only private addresses, listed VPN networks, or one address may connect. |
| Someone in the middle, or guessing the code, while pairing | A CPace-style key exchange, bound to both TLS keys. A 6-digit code allows 3 attempts in 2 minutes and cannot be tested offline. |
| Replayed or altered messages | Every message is sealed (AES-256-GCM) with the device's link key, a time, and a number that counts once. |
| A paired device reaching outside its projects | Paths are checked after links and junctions. Nothing is ever written into `.git` or `.wlink`. git takes only a list of allowed options. |
| A paired device running programs while **Ask before each job** is on | Every job is asked about. git runs no hooks then, and W-Link starts its own tools by full path, never from a project folder. |
| A paired device replacing W-Link Node | Updates over the link must carry the signature of whoever built the running node. |
| A node writing where it should not on your PC | Files arrive only in the folder you chose, never in `.git`. |

## What it does not protect against

- **A paired device you gave the switches to.** With **CPU/GPU Boost** on and **Ask before each job** off, a paired device can run any program as the node's user. With **Desktop access** on, it sees the screen and can click and type. That is what they are for. Every switch starts off, everything is in the audit log, and **Stop all** ends it.
- **A paired device filling the disk.** Files have no size limit unless you set one under **Settings > Largest file** on the node. A file that does not fit is refused, but many files together can use up the drive.
- **Programs running as the node's own user, once the W-Link account is on.** The W-Link account (WLinkDev) is an administrator that runs jobs without a Windows prompt. Any program that runs as the node's owner can use it the same way, and can turn it on again while the W-Link helper stays installed. Do not turn it on where programs of that user are not trusted with the whole PC. **Remove the W-Link helper** undoes it.
- **Paired devices, and programs running as the node's own user, once "Also windows that run as administrator" is on.** Whoever uses a live view can then click and type in administrator windows, so they have administrator control of that PC. A small program (`wlink-input.exe`) does that input with administrator rights. It lives in Program Files, only does the live view's input, and only starts through a scheduled task that administrators alone can change. But any program that runs as the node's owner can start that task too, and use it to get around Windows' administrator prompt. Turning the switch off removes the program and the task.
- **Other people at the PC during a WLinkDev session.** The PC is then signed in to an administrator by itself.
- **An AI app you let in.** With the **AI Switch** on, the AI apps you ticked can do on the node what its switches allow, and what they read (a web page, a file) may try to talk them into something else. Leave **Ask before each job** on when nobody watches. The ticks decide which apps W-Link connects; they do not keep out another program of your own Windows user, which can read the same key.
- **The Remote GPU server** (experimental) checks what clients send, but GPU drivers were not made for hostile input. Share the GPU only with devices you trust.
- **Keys at rest.** Identities and link keys are files that only your Windows user can read; they are not encrypted further.

Do not forward W-Link's port on your router. From outside, use a VPN such as WireGuard.

## Antivirus

W-Link's Windows programs are built with it, say what they are in their properties, and are signed when the builder has a certificate. Nothing is compiled or downloaded on the PCs it runs on. If a scanner reports one anyway, check that its SHA-256 matches your own build, and report it as a false positive to the scanner's maker rather than excluding the folder.
