/**
 * Checks the link to a paired node from the command line, as this PC's W-Link Client: round trips, telemetry, the
 * node's switches, and (where its switches allow) upload speed, a Boost job, and desktop access.
 *
 *   node out/wlink-check.cjs [--node <name or ID>] [--mb 32]
 */
import type { Telemetry } from '@wlink/core'

import process from 'node:process'

import { Buffer } from 'node:buffer'
import { randomBytes } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'

import { chunkBytes, DeviceRegistry, errorMessage, findDevice, JsonStore, loadOrCreateIdentity, NetworkPaths, NodeLink, shortFingerprint, testSpeed } from '@wlink/core'

const args = process.argv.slice(2)
const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
const ms = (start: bigint) => Number(process.hrtime.bigint() - start) / 1e6
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!

async function main(): Promise<void> {
  const store = new JsonStore()
  if (!existsSync(store.path('client-identity.json')))
    throw new Error(`No W-Link Client pairing in ${store.dir}.`)
  const identity = await loadOrCreateIdentity(store, undefined, 'client-identity.json')
  const nodes = (await new DeviceRegistry(store, 'nodes.json').load()).list()
  const selected = (await store.read<{ selected?: string }>('client-settings.json'))?.selected
  const wanted = option('--node')
  const node = wanted ? findDevice(nodes, wanted) : nodes.find(n => n.fingerprint === selected) ?? nodes[0]
  if (!node?.url)
    throw new Error('No paired node.')
  const link = new NodeLink({ ...node, url: node.url }, identity)
  link.paths = new NetworkPaths(link)
  try {
    console.info(`Node ${node.name} at ${node.url} (${shortFingerprint(node.fingerprint)})`)

    // Round trips: the first one includes the TLS handshake.
    let start = process.hrtime.bigint()
    await link.call({ cmd: 'ping' })
    const first = ms(start)
    const trips: number[] = []
    for (let i = 0; i < 30; i++) {
      start = process.hrtime.bigint()
      await link.call({ cmd: 'ping' })
      trips.push(ms(start))
    }
    console.info(`ping: first ${first.toFixed(0)} ms (with handshake), then median ${median(trips).toFixed(1)} ms, min ${Math.min(...trips).toFixed(1)}, max ${Math.max(...trips).toFixed(1)} (30 sealed round trips)`)

    const t = await link.call<Telemetry>({ cmd: 'status' })
    for (const gpu of t.gpus ?? [])
      console.info(`gpu: ${JSON.stringify(gpu)}`)
    console.info(`cpu/ram: ${JSON.stringify({ cpu: (t as { cpu?: unknown }).cpu, memory: (t as { memory?: unknown }).memory })}`)
    console.info(`ollama: ${JSON.stringify(t.ollama)}`)
    console.info(`node: ${JSON.stringify(t.node)}`)
    const sw = t.node ?? ({} as NonNullable<Telemetry['node']>)

    // Upload speed: random data through the update upload, which is never applied (the node drops it at its next start).
    if (sw.allowUpdates && sw.canUpdate && !args.includes('--no-upload')) {
      const total = Number(option('--mb') ?? 32) * 1024 * 1024
      const data = randomBytes(chunkBytes)
      data.write('MZ', 0, 'latin1')
      start = process.hrtime.bigint()
      for (let offset = 0; offset < total; offset += chunkBytes)
        await link.call({ cmd: 'update-put', offset, data: data.toString('base64') })
      const seconds = ms(start) / 1000
      console.info(`upload: ${(total / 1024 / 1024).toFixed(0)} MB in ${seconds.toFixed(1)} s = ${(total / 1024 / 1024 / seconds).toFixed(1)} MB/s (${(total * 8 / 1e6 / seconds).toFixed(0)} Mbit/s), sealed and base64, 2 MB chunks`)
    }
    else {
      console.info(args.includes('--no-upload') ? 'upload: skipped (--no-upload)' : 'upload: skipped (updates not allowed on the node)')
    }

    if (sw.boost) {
      await testSpeed(link).then((s) => {
        console.info(`speed: ${s.downMbps} Mbit/s from the node, ${s.upMbps} Mbit/s to it (this PC: ${s.here?.description ?? '?'} ${s.here?.linkMbps ?? '?'}; node: ${s.node?.description ?? '?'} ${s.node?.linkMbps ?? '?'})${(s.connections ?? []).map(c => `\n  ${c.name}: ${c.downMbps} from it, ${c.upMbps} to it`).join('')}${s.together ? `\n  all at once: ${s.together.downMbps} from it, ${s.together.upMbps} to it` : ''}${s.hint ? `\n  ${s.hint}` : ''}`)
      }, error => console.info(`speed: ${(error as Error).message}`))
      const project = 'wlink-check'
      const projects = await link.call<{ projects: Array<{ name: string }> }>({ cmd: 'projects' })
      if (!projects.projects.some(p => p.name === project))
        await link.call({ cmd: 'project-create', project })
      console.info(`boost: on, ${projects.projects.length} projects, approvals ${sw.askBeforeJobs ? 'on (answer the dialog on the node)' : 'off'}`)
      const command = t.android
        ? 'echo CPU cores: $(nproc); getprop ro.product.model; getprop ro.build.version.release'
        : 'nvidia-smi --query-gpu=name,driver_version,memory.total,temperature.gpu,utilization.gpu --format=csv,noheader & echo CPU cores: %NUMBER_OF_PROCESSORS% & ver'
      const job = await link.call<{ id: string }>({ cmd: 'job-run', project, command, label: 'link check', timeoutSec: 120 })
      let offset = 0
      let text = ''
      for (let i = 0; i < 300; i++) {
        const log = await link.call<{ text: string, offset: number, done: boolean, state: string, exitCode?: number | null }>({ cmd: 'job-logs', id: job.id, offset })
        text += log.text
        offset = log.offset
        if (log.done) {
          console.info(`boost job: ${log.state}, exit ${log.exitCode}\n${text.trim().split('\n').map(l => `  | ${l}`).join('\n')}`)
          break
        }
        await new Promise(resolve => setTimeout(resolve, 500))
      }
    }
    else {
      console.info('boost: off on the node (skipped)')
    }

    if (sw.claudeAccess !== undefined)
      console.info(`claude access: ${sw.claudeAccess ? 'on' : 'off'}`)

    try {
      const windows = await link.call<{ windows: unknown[] }>({ cmd: 'kvm-windows' })
      start = process.hrtime.bigint()
      const shot = await link.call<{ width: number, height: number, png: string }>({ cmd: 'kvm-screenshot', maxWidth: 1280 })
      const png = Buffer.from(shot.png, 'base64')
      const save = option('--screenshot')
      if (save)
        writeFileSync(save, png)
      console.info(`desktop access: on, ${windows.windows.length} windows, screenshot ${shot.width}x${shot.height} (${Math.round(png.length / 1024)} KB) in ${ms(start).toFixed(0)} ms${save ? `, saved to ${save}` : ''}`)
    }
    catch (error) {
      console.info(`desktop access: ${errorMessage(error)}`)
    }
  }
  finally {
    link.close()
  }
}

main().catch((error) => {
  console.error(errorMessage(error))
  process.exitCode = 1
})
