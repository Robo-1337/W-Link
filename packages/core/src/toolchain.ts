import { exec, execFile } from 'node:child_process'

import process from 'node:process'

import { windowsDir } from './safe-exec'

/** Where the checks run: Windows looks for a program in the working folder first, so never where files arrive. */
const cwd = process.platform === 'win32' ? windowsDir() : '/'

/**
 * Which compilers, SDKs, and GPU tools the node has, so a client (or an AI app) knows what jobs can run there.
 */

export interface Tool {
  name: string
  /** What the tool is for, to group it on screen. */
  kind: 'build' | 'gpu' | 'vcs' | 'runtime'
  found: boolean
  version?: string
  note?: string
  /** FFmpeg only: whether a test encode with NVENC worked. */
  nvenc?: boolean
}

interface Probe {
  name: string
  kind: Tool['kind']
  command: string
  args: string[]
  /** Picks the version out of the output. Defaults to the first line. */
  parse?: (output: string) => string | undefined
}

const firstLine = (output: string) => output.trim().split(/\r?\n/)[0]?.trim()

const probes: Probe[] = [
  { name: 'Node.js', kind: 'runtime', command: 'node', args: ['--version'] },
  { name: 'npm', kind: 'build', command: 'npm', args: ['--version'] },
  { name: 'pnpm', kind: 'build', command: 'pnpm', args: ['--version'] },
  { name: 'Python', kind: 'runtime', command: 'python', args: ['--version'] },
  { name: 'Git', kind: 'vcs', command: 'git', args: ['--version'] },
  { name: 'Rust (cargo)', kind: 'build', command: 'cargo', args: ['--version'] },
  { name: '.NET', kind: 'build', command: 'dotnet', args: ['--version'] },
  { name: 'CMake', kind: 'build', command: 'cmake', args: ['--version'] },
  { name: 'Ninja', kind: 'build', command: 'ninja', args: ['--version'] },
  { name: 'MSVC (cl)', kind: 'build', command: 'cl', args: [], parse: out => out.match(/Version [\d.]+/)?.[0] },
  { name: 'Clang', kind: 'build', command: 'clang', args: ['--version'] },
  { name: 'Go', kind: 'build', command: 'go', args: ['version'] },
  { name: 'Java', kind: 'runtime', command: 'java', args: ['-version'] },
  { name: 'Docker', kind: 'runtime', command: 'docker', args: ['--version'] },
  { name: 'ripgrep', kind: 'build', command: 'rg', args: ['--version'] },
  { name: 'CUDA (nvcc)', kind: 'gpu', command: 'nvcc', args: ['--version'], parse: out => out.match(/release [\d.]+/)?.[0] },
  { name: 'NVIDIA driver', kind: 'gpu', command: 'nvidia-smi', args: [], parse: out => out.match(/Driver Version:\s*([\d.]+).*CUDA Version:\s*([\d.]+)/)?.slice(1).join(' · CUDA ') },
  { name: 'Blender', kind: 'gpu', command: 'blender', args: ['--version'] },
  { name: 'FFmpeg', kind: 'gpu', command: 'ffmpeg', args: ['-hide_banner', '-version'], parse: out => firstLine(out)?.replace(/^ffmpeg version\s+/, '').split(' ')[0] },
  { name: 'PyTorch', kind: 'gpu', command: 'python', args: ['-c', 'import torch;print(torch.__version__, \'CUDA\' if torch.cuda.is_available() else \'CPU only\')'] },
]

function probe(p: Probe): Promise<Tool> {
  // Through the shell, so .cmd tools (npm, pnpm) are found too. The command lines are fixed above, never user input.
  const line = [p.command, ...p.args.map(arg => (/[\s;']/.test(arg) ? `"${arg}"` : arg))].join(' ')
  return new Promise((resolve) => {
    exec(line, { cwd, timeout: 8000, windowsHide: true }, (error, stdout, stderr) => {
      const output = `${stdout}\n${stderr}`
      const missing = /not recognized|cannot find|No module named|not found/i.test(output) && (!!error || !stdout.trim())
      if (missing || (error && !output.trim()))
        return resolve({ name: p.name, kind: p.kind, found: false })
      // Installed but broken, such as cargo without a Rust toolchain or dotnet without an SDK: not usable for jobs.
      if (error && typeof error.code === 'number')
        return resolve({ name: p.name, kind: p.kind, found: false, note: `installed, but "${line}" fails: ${firstLine(output)?.trim().slice(0, 120) ?? `exit code ${error.code}`}` })
      resolve({ name: p.name, kind: p.kind, found: true, version: (p.parse ?? firstLine)(output)?.slice(0, 80) })
    })
  })
}

/** NVENC encoders that this FFmpeg build has, such as `h264_nvenc`, `hevc_nvenc`, `av1_nvenc`. */
function nvencEncoders(): Promise<string[]> {
  return new Promise((resolve) => {
    execFile('ffmpeg', ['-hide_banner', '-encoders'], { cwd, timeout: 8000, windowsHide: true, maxBuffer: 4 * 2 ** 20 }, (error, stdout) => {
      resolve(error ? [] : [...stdout.matchAll(/\b(\w+_nvenc)\b/g)].map(m => m[1]!).filter((v, i, all) => all.indexOf(v) === i))
    })
  })
}

/**
 * Whether NVENC really works: encodes a tenth of a second of black frames. An FFmpeg build can list NVENC encoders
 * and still fail to open them, for example when the NVIDIA driver is older than that FFmpeg needs.
 */
function nvencTest(encoder: string): Promise<{ ok: boolean, problem?: string }> {
  return new Promise((resolve) => {
    execFile('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=black:s=256x256:d=0.1', '-c:v', encoder, '-f', 'null', '-'], { cwd, timeout: 20_000, windowsHide: true }, (error, _stdout, stderr) => {
      if (!error)
        return resolve({ ok: true })
      const lines = stderr.split(/\r?\n/).map(line => line.replace(/^\[[^\]]*\]\s*/, '').trim()).filter(Boolean)
      const problem = lines.find(line => /driver|minimum required|not supported|No capable devices|CUDA/i.test(line)) ?? lines[0] ?? 'unknown error'
      resolve({ ok: false, problem })
    })
  })
}

let cached: { at: number, tools: Tool[] } | undefined

/** Checks every tool (in parallel). The result is kept for 10 minutes unless `refresh` is set. */
export async function readToolchain(refresh = false): Promise<Tool[]> {
  if (cached && !refresh && Date.now() - cached.at < 10 * 60_000)
    return cached.tools
  const [tools, nvenc] = await Promise.all([Promise.all(probes.map(probe)), nvencEncoders()])
  const ffmpeg = tools.find(tool => tool.name === 'FFmpeg')
  if (ffmpeg?.found) {
    if (!nvenc.length) {
      ffmpeg.note = 'no NVENC encoders in this build'
    }
    else {
      const test = await nvencTest(nvenc.includes('h264_nvenc') ? 'h264_nvenc' : nvenc[0]!)
      ffmpeg.nvenc = test.ok
      ffmpeg.note = test.ok ? `NVENC works: ${nvenc.join(', ')}` : `NVENC is listed but does not work here: ${test.problem}`
    }
  }
  cached = { at: Date.now(), tools }
  return tools
}
