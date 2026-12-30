/**
 * Self-test of CPU/GPU Boost and desktop access on a real paired node, as this PC's W-Link Client. Needs the node's
 * Boost switch on and "Ask before each job" off (or someone to approve each job), and Desktop access on for the KVM part.
 *
 *   node out/wlink-remote-test.cjs [--node <name or ID>] [--dir <local work folder>] [--shots <folder>]
 *
 * It uses one project on the node, `wlink-selftest`, and only builds and runs the small programs it sends there.
 */
import type { JobInfo, NodeLink, Telemetry, Tool, WindowInfo } from '@wlink/core'

import process from 'node:process'

import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { pullPath, pushFolder, startForward } from '@wlink/core'

import { exitWith, openLink, option } from './common'

const project = 'wlink-selftest'
const csc = '%WINDIR%\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'
const formTitle = 'W-Link self-test window'
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const results: Array<{ name: string, ok: boolean }> = []

async function step(name: string, run: () => Promise<string | void>): Promise<void> {
  const started = Date.now()
  try {
    const detail = await run()
    results.push({ name, ok: true })
    console.info(`PASS  ${name}${detail ? `  (${detail})` : ''}  ${Date.now() - started} ms`)
  }
  catch (error) {
    results.push({ name, ok: false })
    console.info(`FAIL  ${name}\n      ${error instanceof Error ? error.message : String(error)}`)
  }
}

function expect(condition: unknown, message: string): asserts condition {
  if (!condition)
    throw new Error(message)
}

/** Runs a job on the node and waits for it; returns its state, exit code, and output. */
async function runJob(link: NodeLink, command: string, label: string, timeoutSec = 300): Promise<{ job: JobInfo, output: string }> {
  const { id } = await link.call<{ id: string }>({ cmd: 'job-run', project, command, label, timeoutSec })
  let offset = 0
  let output = ''
  const deadline = Date.now() + (timeoutSec + 30) * 1000
  while (Date.now() < deadline) {
    const log = await link.call<{ text: string, offset: number, done: boolean }>({ cmd: 'job-logs', id, offset })
    output += log.text
    offset = log.offset
    if (log.done) {
      const { jobs } = await link.call<{ jobs: JobInfo[] }>({ cmd: 'jobs' })
      return { job: jobs.find(j => j.id === id)!, output }
    }
    await sleep(400)
  }
  throw new Error(`${label} did not finish in ${timeoutSec} s`)
}

/** Starts a job and returns its ID without waiting. */
async function startJob(link: NodeLink, command: string, label: string, timeoutSec = 300, onDesktop = false): Promise<string> {
  return (await link.call<{ id: string }>({ cmd: 'job-run', project, command, label, timeoutSec, onDesktop: onDesktop || undefined })).id
}

const bench = `using System; using System.Diagnostics; using System.IO; using System.Threading.Tasks;
class Bench {
  // Counts primes below a limit by trial division, split across all threads. No allocation, so it measures the CPU.
  static long Count(long from, long to) { long n = 0; for (long i = Math.Max(from, 2); i < to; i++) { bool prime = true; for (long d = 2; d * d <= i; d++) if (i % d == 0) { prime = false; break; } if (prime) n++; } return n; }
  static void Main(string[] args) {
    int threads = Environment.ProcessorCount; const long limit = 12000000; const int pieces = 480;
    long total = 0; var watch = Stopwatch.StartNew();
    Parallel.For(0, pieces, new ParallelOptions { MaxDegreeOfParallelism = threads }, () => 0L, (i, s, sum) => sum + Count(limit * i / pieces, limit * (i + 1) / pieces), sum => System.Threading.Interlocked.Add(ref total, sum));
    var seconds = watch.Elapsed.TotalSeconds;
    var line = string.Format("{0} threads, {1:F2} s for {2} primes below {3:N0}: {4:F2} M numbers/s on {5}", threads, seconds, total, limit, limit / seconds / 1e6, Environment.MachineName);
    Console.WriteLine(line);
    if (args.Length > 0) File.WriteAllText(args[0], line);
  }
}
`

const serve = `using System; using System.Net; using System.Net.Sockets; using System.Text; using System.Threading;
class Serve {
  static void Main(string[] args) {
    var listener = new TcpListener(IPAddress.Loopback, int.Parse(args[0])); listener.Start();
    Console.WriteLine("listening on 127.0.0.1:" + args[0]);
    var stop = DateTime.Now.AddSeconds(90);
    while (DateTime.Now < stop) {
      if (!listener.Pending()) { Thread.Sleep(50); continue; }
      using (var client = listener.AcceptTcpClient()) {
        var stream = client.GetStream(); var buffer = new byte[4096]; stream.Read(buffer, 0, buffer.Length);
        var body = Encoding.UTF8.GetBytes("hello from " + Environment.MachineName);
        var head = Encoding.ASCII.GetBytes("HTTP/1.1 200 OK\\r\\nContent-Type: text/plain\\r\\nContent-Length: " + body.Length + "\\r\\nConnection: close\\r\\n\\r\\n");
        stream.Write(head, 0, head.Length); stream.Write(body, 0, body.Length);
      }
    }
  }
}
`

/** A small WinForms window for the KVM test: writes its text, clicks, client origin, and handles to state.txt; closes after 3 minutes. */
const form = `Add-Type -AssemblyName System.Windows.Forms
Add-Type -Name Dpi -Namespace WLinkSelfTest -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();'
[void][WLinkSelfTest.Dpi]::SetProcessDPIAware()
$state = Join-Path $PSScriptRoot 'state.txt'
$f = New-Object Windows.Forms.Form
$f.Text = '${formTitle}'; $f.Width = 420; $f.Height = 220; $f.StartPosition = 'Manual'; $f.Left = 60; $f.Top = 60; $f.TopMost = $true
$t = New-Object Windows.Forms.TextBox; $t.Left = 20; $t.Top = 20; $t.Width = 360
$b = New-Object Windows.Forms.Button; $b.Left = 20; $b.Top = 70; $b.Width = 160; $b.Height = 40; $b.Text = 'Press me'
$script:clicks = 0
$b.Add_Click({ $script:clicks++ })
$f.Controls.Add($t); $f.Controls.Add($b)
$timer = New-Object Windows.Forms.Timer; $timer.Interval = 100
$timer.Add_Tick({ $p = $f.PointToScreen([Drawing.Point]::Empty); [IO.File]::WriteAllText($state, "$($t.Text)|$($script:clicks)|$($p.X),$($p.Y)|$($t.Handle)|$($f.Handle)", [Text.Encoding]::UTF8) })
$timer.Start()
$close = New-Object Windows.Forms.Timer; $close.Interval = 180000; $close.Add_Tick({ $f.Close() }); $close.Start()
[Windows.Forms.Application]::Run($f)
`

async function readState(link: NodeLink): Promise<{ text: string, clicks: number, originX: number, originY: number, box: string }> {
  const { content } = await link.call<{ content: string }>({ cmd: 'read', project, path: 'state.txt' })
  // The workspace read numbers lines like `cat -n`; the state is one line.
  const line = content.replace(/^\s*\d+\t/, '').replace(/^\uFEFF/, '').trimEnd()
  const [text, clicks, origin, box] = line.split('|')
  const [originX, originY] = (origin ?? '0,0').split(',').map(Number)
  return { text: text ?? '', clicks: Number(clicks), originX: originX!, originY: originY!, box: `0x${Number(box).toString(16)}` }
}

async function waitState(link: NodeLink, check: (s: Awaited<ReturnType<typeof readState>>) => boolean, what: string, ms = 10_000) {
  const deadline = Date.now() + ms
  let last: Awaited<ReturnType<typeof readState>> | undefined
  while (Date.now() < deadline) {
    try {
      last = await readState(link)
      if (check(last))
        return last
    }
    catch {}
    await sleep(300)
  }
  throw new Error(`${what}: the window shows ${JSON.stringify(last)}`)
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const { link, node } = await openLink(args)
  const dir = option(args, '--dir') ?? join(process.env.TEMP ?? '.', 'wlink-selftest')
  const shots = option(args, '--shots')
  const local = join(dir, project)
  const pulled = join(dir, 'pulled')
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(join(local, 'data', 'nested'), { recursive: true })
  writeFileSync(join(local, 'bench.cs'), bench)
  writeFileSync(join(local, 'serve.cs'), serve)
  writeFileSync(join(local, 'form.ps1'), `\uFEFF${form}`)
  writeFileSync(join(local, 'data', 'nested', 'notes.txt'), 'nested file ✓\n')
  writeFileSync(join(local, '.gitignore'), '*.tmp\nout/\n')
  writeFileSync(join(local, 'ignored.tmp'), 'must not be sent')
  console.info(`Self-test on ${node.name} (${node.url})`)

  let tools: Tool[] = []
  try {
    const status = await link.call<Telemetry>({ cmd: 'status' })
    expect(status.node?.boost, 'CPU/GPU Boost is off on the node.')

    await step('toolchain', async () => {
      tools = (await link.call<{ tools: Tool[] }>({ cmd: 'toolchain', refresh: true })).tools
      const broken = tools.filter(t => !t.found && t.note).map(t => `${t.name}: ${t.note}`)
      if (broken.length)
        console.info(`      not usable: ${broken.join('; ')}`)
      return tools.filter(t => t.found).map(t => `${t.name}${t.version ? ` ${t.version.split(' ')[0]}` : ''}${t.nvenc !== undefined ? ` (NVENC ${t.nvenc ? 'works' : 'fails'})` : ''}`).join(', ')
    })

    await step('send files (sync), honoring .gitignore', async () => {
      const projects = await link.call<{ projects: Array<{ name: string }> }>({ cmd: 'projects' })
      if (!projects.projects.some(p => p.name === project))
        await link.call({ cmd: 'project-create', project })
      const first = await pushFolder(link, local, project, { removeMissing: true })
      expect(!first.sent.includes('ignored.tmp'), 'ignored.tmp was sent')
      expect(first.sent.includes('data/nested/notes.txt') || first.unchanged > 0, `sent ${first.sent.join(', ')}`)
      const again = await pushFolder(link, local, project, { removeMissing: true })
      expect(again.sent.length === 0, `a second send sent ${again.sent.join(', ')}`)
      writeFileSync(join(local, 'data', 'nested', 'notes.txt'), 'nested file ✓ changed\n')
      const changed = await pushFolder(link, local, project, { removeMissing: true })
      expect(changed.sent.length === 1 && changed.sent[0] === 'data/nested/notes.txt', `after one edit it sent ${changed.sent.join(', ')}`)
      return `${first.files} files; resend 0; one edit sent 1`
    })

    let remoteCpu = ''
    await step('CPU job: build and run a parallel prime-counting benchmark', async () => {
      const { job, output } = await runJob(link, `(if not exist out mkdir out) & "${csc}" /nologo /optimize /out:out\\bench.exe bench.cs && out\\bench.exe out\\cpu.txt`, 'self-test: CPU benchmark')
      expect(job.state === 'done' && job.exitCode === 0, `job ${job.state}, exit ${job.exitCode}:\n${output}`)
      remoteCpu = output.split('\n').find(line => line.includes('M numbers/s'))?.trim() ?? ''
      expect(remoteCpu, `no benchmark line in:\n${output}`)
      return remoteCpu
    })

    await step('the same benchmark on this PC, for comparison', async () => {
      const work = join(dir, 'local-bench')
      mkdirSync(work, { recursive: true })
      const compiler = csc.replace('%WINDIR%', process.env.WINDIR ?? 'C:\\Windows')
      const built = spawnSync(compiler, ['/nologo', '/optimize', `/out:${join(work, 'bench.exe')}`, join(local, 'bench.cs')], { encoding: 'utf8' })
      expect(built.status === 0, built.stdout)
      const ran = spawnSync(join(work, 'bench.exe'), [], { encoding: 'utf8' })
      const here = ran.stdout.trim()
      const rate = (line: string) => Number(/([\d.]+) M numbers/.exec(line)?.[1])
      return `${here}; the node is ${(rate(remoteCpu) / rate(here)).toFixed(1)}x faster`
    })

    await step('GPU job: nvidia-smi and a CUDA/NVENC encode', async () => {
      const smi = await runJob(link, 'nvidia-smi --query-gpu=name,driver_version,memory.total,temperature.gpu --format=csv,noheader', 'self-test: nvidia-smi', 60)
      expect(smi.job.exitCode === 0, smi.output)
      const ffmpeg = tools.find(t => t.name === 'FFmpeg')
      if (!ffmpeg?.found)
        return `${smi.output.trim()}; no FFmpeg on the node, so no encode`
      const codec = ffmpeg.nvenc ? 'h264_nvenc -preset p4' : 'libx264 -preset veryfast'
      const enc = await runJob(link, `(if not exist out mkdir out) & ffmpeg -hide_banner -y -f lavfi -i testsrc2=size=1920x1080:rate=60 -t 10 -c:v ${codec} out\\gpu.mp4`, 'self-test: encode', 300)
      expect(enc.job.exitCode === 0, enc.output.slice(-800))
      const speed = /speed=\s*([\d.]+x)/.exec(enc.output.split('speed=').length > 1 ? `speed=${enc.output.split('speed=').at(-1)}` : '')?.[1]
      return `${smi.output.trim()}; 10 s of 1080p60 with ${codec.split(' ')[0]} at ${speed ?? '?'}`
    })

    await step('get files back', async () => {
      const result = await pullPath(link, project, 'out', pulled)
      const cpu = join(pulled, 'out', 'cpu.txt')
      const cpuAlt = join(pulled, 'cpu.txt')
      const file = existsSync(cpu) ? cpu : cpuAlt
      expect(existsSync(file), `cpu.txt not received: ${result.received.join(', ')}`)
      expect(readFileSync(file, 'utf8').includes('primes'), 'cpu.txt has the wrong content')
      return `${result.received.length} files, ${(result.bytes / 1024 / 1024).toFixed(1)} MB: ${result.received.join(', ')}`
    })

    await step('cancel a running job', async () => {
      const id = await startJob(link, 'ping -n 120 127.0.0.1', 'self-test: cancel me', 300)
      await sleep(1500)
      await link.call({ cmd: 'job-cancel', id })
      for (let i = 0; i < 40; i++) {
        const { jobs } = await link.call<{ jobs: JobInfo[] }>({ cmd: 'jobs' })
        const job = jobs.find(j => j.id === id)!
        if (job.state !== 'running' && job.state !== 'queued')
          return `state ${job.state}`
        await sleep(250)
      }
      throw new Error('the job still runs')
    })

    await step('port forwarding to a server on the node\'s 127.0.0.1', async () => {
      const port = 18_090
      const id = await startJob(link, `(if not exist out mkdir out) & "${csc}" /nologo /out:out\\serve.exe serve.cs && out\\serve.exe ${port}`, 'self-test: local server', 120)
      let offset = 0
      let log = ''
      for (let i = 0; i < 60 && !log.includes('listening'); i++) {
        const part = await link.call<{ text: string, offset: number }>({ cmd: 'job-logs', id, offset })
        log += part.text
        offset = part.offset
        await sleep(250)
      }
      expect(log.includes('listening'), `the server did not start:\n${log}`)
      const forward = await startForward(() => link, port, 0)
      try {
        const text = await (await fetch(`http://127.0.0.1:${forward.localPort}/`)).text()
        expect(text.includes(node.name) || text.startsWith('hello from'), `got ${text}`)
        return `http://127.0.0.1:${forward.localPort}/ on this PC answered "${text}"`
      }
      finally {
        await forward.close()
        await link.call({ cmd: 'job-cancel', id }).catch(() => {})
      }
    })

    let formJob: string | undefined
    let shown: WindowInfo | undefined
    await step('KVM: a test window appears in the window list', async () => {
      // On the visible desktop: as WLinkDev (in the background) the window would not be on the screen at all.
      // A state file from an earlier run would hold that window's handles.
      await link.call({ cmd: 'write', project, path: 'state.txt', content: '' })
      formJob = await startJob(link, 'powershell -NoProfile -ExecutionPolicy Bypass -File form.ps1', 'self-test: KVM window', 240, true)
      for (let i = 0; i < 60 && !shown; i++) {
        await sleep(500)
        shown = (await link.call<{ windows: WindowInfo[] }>({ cmd: 'kvm-windows' })).windows.find(w => w.title === formTitle)
      }
      expect(shown, 'the test window never showed')
      await waitState(link, s => !Number.isNaN(s.clicks) && s.box !== '0x0', 'state file')
      return `${shown.hwnd} at ${shown.x},${shown.y}, ${shown.width}x${shown.height}`
    })

    if (shown) {
      const win = shown
      await step('KVM: typed text (posted, Unicode) arrives', async () => {
        const state = await readState(link)
        const text = 'héllo ✓ W-Link'
        await link.call({ cmd: 'kvm-input', hwnd: state.box, action: 'type', mode: 'post', text })
        const after = await waitState(link, s => s.text === text, 'posted text')
        return `"${after.text}"`
      })

      await step('KVM: a posted click presses the button', async () => {
        const state = await readState(link)
        const shot = await link.call<{ scale: number, originX: number, originY: number }>({ cmd: 'kvm-screenshot', hwnd: win.hwnd, maxWidth: 4096 })
        // The button's middle: client (100, 90), from the window screenshot's top-left.
        const x = (state.originX - shot.originX + 100) * shot.scale
        const y = (state.originY - shot.originY + 90) * shot.scale
        await link.call({ cmd: 'kvm-input', hwnd: win.hwnd, action: 'click', mode: 'post', x, y, scale: shot.scale })
        const after = await waitState(link, s => s.clicks === state.clicks + 1, 'posted click')
        return `clicks ${state.clicks} → ${after.clicks}`
      })

      await step('KVM: send mode brings the window to the front and types', async () => {
        const state = await readState(link)
        // Real typing goes to the focused control (the button, after the click): name the text box to focus it first.
        await link.call({ cmd: 'kvm-input', hwnd: state.box, action: 'type', mode: 'send', text: ' SENT' })
        const after = await waitState(link, s => s.text === `${state.text} SENT`, 'sent text')
        return `"${after.text}"`
      })

      await step('KVM: screenshots of the window and the whole desktop', async () => {
        const window = await link.call<{ png: string, width: number, height: number }>({ cmd: 'kvm-screenshot', hwnd: win.hwnd })
        const desktop = await link.call<{ png: string, width: number, height: number }>({ cmd: 'kvm-screenshot', maxWidth: 1600 })
        if (shots) {
          mkdirSync(shots, { recursive: true })
          writeFileSync(join(shots, 'selftest-window.png'), Buffer.from(window.png, 'base64'))
          writeFileSync(join(shots, 'selftest-desktop.png'), Buffer.from(desktop.png, 'base64'))
        }
        return `window ${window.width}x${window.height}, desktop ${desktop.width}x${desktop.height}`
      })
    }
    if (formJob)
      await link.call({ cmd: 'job-cancel', id: formJob }).catch(() => {})
  }
  finally {
    link.close()
  }
  const passed = results.filter(r => r.ok).length
  console.info(`\n${passed}/${results.length} passed`)
  if (passed !== results.length)
    process.exitCode = 1
}

main().catch(exitWith)
