/**
 * Job profiles: ready-made CPU Boost and GPU Boost commands. A profile only fills in a command line; the job
 * runs like any other, in the project folder, under its Job Object. `{name}` fields come from the user.
 */

export interface ProfileField {
  name: string
  label: string
  placeholder?: string
  default?: string
}

export interface JobProfile {
  id: string
  title: string
  kind: 'cpu' | 'gpu'
  description: string
  fields: ProfileField[]
  /** The command template. */
  template: string
}

export const jobProfiles: JobProfile[] = [
  {
    id: 'custom',
    title: 'Command',
    kind: 'cpu',
    description: 'Any command line, run with cmd.exe in the project folder.',
    fields: [{ name: 'command', label: 'Command', placeholder: 'pnpm install && pnpm build' }],
    template: '{command}',
  },
  {
    id: 'build',
    title: 'Build',
    kind: 'cpu',
    description: 'Install dependencies and build, using all cores of the node.',
    fields: [{ name: 'command', label: 'Build command', default: 'npm install && npm run build' }],
    template: '{command}',
  },
  {
    id: 'test',
    title: 'Tests',
    kind: 'cpu',
    description: 'Run the test suite on the node.',
    fields: [{ name: 'command', label: 'Test command', default: 'npm test' }],
    template: '{command}',
  },
  {
    id: 'blender',
    title: 'Blender render (OptiX)',
    kind: 'gpu',
    description: 'Renders every frame of a scene with Cycles on the node\'s RTX GPU into out/.',
    fields: [{ name: 'scene', label: 'Scene file', placeholder: 'scene.blend' }],
    template: 'blender -b "{scene}" -E CYCLES -o //out/frame_#### -a -- --cycles-device OPTIX',
  },
  {
    id: 'ffmpeg-nvenc',
    title: 'Transcode (NVENC)',
    kind: 'gpu',
    description: 'Decodes on the GPU and encodes HEVC with NVENC into out/.',
    fields: [
      { name: 'input', label: 'Input video', placeholder: 'input.mp4' },
      { name: 'output', label: 'Output name', default: 'out.mp4' },
      { name: 'quality', label: 'Quality (CQ, lower is better)', default: '23' },
    ],
    // The parentheses matter: without them, cmd.exe makes everything after `&` part of the IF.
    template: '(if not exist out mkdir out) & ffmpeg -y -hide_banner -hwaccel cuda -i "{input}" -c:v hevc_nvenc -preset p5 -cq {quality} -c:a copy "out/{output}"',
  },
  {
    id: 'python-gpu',
    title: 'Python / PyTorch / CUDA',
    kind: 'gpu',
    description: 'Runs a Python script with the node\'s GPU visible.',
    fields: [
      { name: 'script', label: 'Script', placeholder: 'train.py' },
      { name: 'args', label: 'Arguments', default: '' },
    ],
    template: 'python "{script}" {args}',
  },
]

/** Fills a profile's template. Quote characters are refused in fields that sit inside quotes. */
export function renderProfile(id: string, values: Record<string, string>): { command: string, profile: string } {
  const profile = jobProfiles.find(p => p.id === id)
  if (!profile)
    throw new Error(`Unknown job profile "${id}".`)
  const command = profile.template.replace(/\{(\w+)\}/g, (_, name: string) => {
    const field = profile.fields.find(f => f.name === name)
    const value = (values[name] ?? field?.default ?? '').trim()
    if (!value && name !== 'args')
      throw new Error(`${field?.label ?? name} is empty.`)
    const quoted = profile.template.includes(`"{${name}}"`)
    if (quoted && /["\r\n]/.test(value))
      throw new Error(`${field?.label ?? name} cannot contain quotes or line breaks.`)
    if (name === 'quality' && !/^\d{1,2}$/.test(value))
      throw new Error('Quality is a number from 0 to 51.')
    return value
  })
  return { command, profile: profile.id }
}
