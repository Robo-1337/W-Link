/**
 * Sends the GPU server messages that are cut short, lie about their lengths and counts, or name things that do not exist.
 * The server must end that connection and go on serving. Needs a Vulkan GPU.   node test/malformed.mjs
 */
import { spawn } from 'node:child_process'
import { connect, createServer } from 'node:net'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const port = await new Promise((resolve) => {
  const probe = createServer().listen(0, '127.0.0.1', () => {
    const free = probe.address().port
    probe.close(() => resolve(free))
  })
})
const ops = Object.fromEntries((await import('node:fs')).readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'protocol.h'), 'utf8').match(/OP_HELLO = 1[\s\S]*?\};/)[0].replace(/\/\*[\s\S]*?\*\//g, '').match(/OP_\w+/g).map((name, i) => [name, i + 1]))
const server = spawn(join(dirname(fileURLToPath(import.meta.url)), '..', 'build', 'wlink-gpu-server.exe'), [String(port)], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
let died
server.on('exit', code => (died = `exit code ${code}`))
await new Promise((resolve, reject) => {
  server.stderr.on('data', text => /listening on/.test(text) && resolve())
  setTimeout(() => reject(new Error('the server did not start')), 15_000)
  server.on('exit', () => reject(new Error('the server did not start')))
})

const u32 = (...n) => Buffer.concat(n.map((x) => {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(x >>> 0)
  return b
}))
const u64 = (...n) => Buffer.concat(n.map((x) => {
  const b = Buffer.alloc(8)
  b.writeBigUInt64LE(BigInt.asUintN(64, BigInt(x)))
  return b
}))
const blob = bytes => Buffer.concat([u32(bytes.length), bytes])
const message = (op, body = Buffer.alloc(0), reply = false) => Buffer.concat([u32(body.length + 8, op, reply ? 1 : 0), body])

class Client {
  constructor() {
    this.got = Buffer.alloc(0)
    this.socket = connect(port, '127.0.0.1')
    this.closed = new Promise(resolve => this.socket.on('close', resolve))
    this.socket.on('error', () => {})
    this.socket.on('data', (d) => {
      this.got = Buffer.concat([this.got, d])
      this.wake?.()
    })
  }

  async call(op, body) {
    this.socket.write(message(op, body, true))
    const end = Date.now() + 8000
    while (this.got.length < 4 || this.got.length < 4 + this.got.readUInt32LE(0)) {
      if (this.socket.destroyed || Date.now() > end)
        return undefined
      await new Promise((resolve) => {
        this.wake = resolve
        setTimeout(resolve, 100)
      })
    }
    const n = this.got.readUInt32LE(0)
    const answer = this.got.subarray(4, 4 + n)
    this.got = this.got.subarray(4 + n)
    return answer
  }
}

/** A connection with a real instance, GPU, device (id 3), 64 KB of mapped memory (id 4), and a command buffer (id 6). */
async function ready() {
  const c = new Client()
  await c.call(ops.OP_CREATE_INSTANCE, Buffer.concat([u64(1), u32(0x401000)]))
  await c.call(ops.OP_ENUM_PHYSICAL, Buffer.concat([u64(1), ...Array.from({ length: 16 }, (_, i) => u64(100 + i))]))
  const priority = Buffer.alloc(4)
  priority.writeFloatLE(1)
  const device = await c.call(ops.OP_CREATE_DEVICE, Buffer.concat([u64(100, 3), u32(1, 0, 0), blob(priority), u32(0, 0)]))
  if (device?.readUInt32LE(0) !== 0)
    throw new Error('no device to test with')
  const info = await c.call(ops.OP_PHYSICAL_INFO, u64(100))
  void info
  for (let type = 0; type < 16; type++) {
    const r = await c.call(ops.OP_ALLOC_MEMORY, Buffer.concat([u64(3, 4), u64(65536), u32(type, 1, 1), u64(64)]))
    if (r?.readUInt32LE(0) === 0 && (await c.call(ops.OP_READ_PAGES, Buffer.concat([u32(1), u64(4, 0, 65536)])))?.length >= 16)
      break
  }
  c.socket.write(message(ops.OP_CREATE_COMMAND_POOL, Buffer.concat([u64(3, 5), u32(0, 0)])))
  c.socket.write(message(ops.OP_ALLOC_COMMAND_BUFFERS, Buffer.concat([u64(3, 5), u32(0), blob(u64(6))])))
  return c
}

const big = 0xFFFFFFFF
const cases = {
  'a length over the limit': () => u32(big, 1, 1),
  'write pages past the end, with an offset that wraps': () => message(ops.OP_WRITE_PAGES, Buffer.concat([u64(4), u32(1), u64(-8n), blob(Buffer.alloc(64, 0x41))])),
  'write pages with 4 billion entries': () => message(ops.OP_WRITE_PAGES, Buffer.concat([u64(4), u32(big)])),
  'read pages from beyond the memory': () => message(ops.OP_READ_PAGES, Buffer.concat([u32(1), u64(4, 1n << 40n, 4096)]), true),
  'read pages with a size that wraps': () => message(ops.OP_READ_PAGES, Buffer.concat([u32(1), u64(4, 4096, -1n)]), true),
  'a blob longer than its message': () => message(ops.OP_ALLOC_COMMAND_BUFFERS, Buffer.concat([u64(3, 5), u32(0, big), u64(7)])),
  'handles that are not there': () => message(ops.OP_WAIT_FENCES, Buffer.concat([u64(3), u32(0x7FFFFFF8)]), true),
  'a swapchain of 4000 images': () => message(ops.OP_CREATE_SWAPCHAIN, Buffer.concat([u64(3, 9), u32(4000), Buffer.alloc(40_000)]), true),
  'a swapchain of 4 billion pixels a side': () => message(ops.OP_CREATE_SWAPCHAIN, Buffer.concat([u64(3, 9), u32(2), u64(10, 11), u32(44, big, big, 16, 0)]), true),
  'a device with 1000 queues': () => message(ops.OP_CREATE_DEVICE, Buffer.concat([u64(100, 12), u32(1000), Buffer.alloc(12_000)]), true),
  'a device with an extension name that never ends': () => message(ops.OP_CREATE_DEVICE, Buffer.concat([u64(100, 12), u32(0, 1), blob(Buffer.alloc(64, 0x41)), u32(0)]), true),
  'a graphics pipeline with 500 stages': () => message(ops.OP_CREATE_GRAPHICS_PIPELINES, Buffer.concat([u64(3, 0), u32(1), u64(20), u32(0, 500), Buffer.alloc(9000)]), true),
  'descriptor writes by the billion': () => message(ops.OP_UPDATE_DESCRIPTOR_SETS, Buffer.concat([u64(3), u32(1), u64(0), u32(0, 0, big, 6, 2)])),
  'submits by the billion': () => message(ops.OP_QUEUE_SUBMIT, Buffer.concat([u64(3, 0), u32(big)])),
  'recorded barriers by the billion': () => message(ops.OP_RECORD, Buffer.concat([u64(6), u32(0, 0), blob(Buffer.concat([u32(4, 1, 1, 0, 0, big), Buffer.alloc(100)]))])),
  'an unknown device': () => message(ops.OP_CREATE_BUFFER, Buffer.concat([u64(999, 21), Buffer.alloc(100)])),
  'an unknown message': () => message(9999),
}

let failed = 0
const alive = async () => {
  const c = new Client()
  const answer = await c.call(ops.OP_HELLO)
  c.socket.destroy()
  return !!answer
}
for (const [name, make] of Object.entries(cases)) {
  const c = await ready()
  c.socket.write(make())
  await Promise.race([c.closed, new Promise(resolve => setTimeout(resolve, 700))])
  c.socket.destroy()
  const ok = !died && await alive()
  console.info(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `: the server is gone (${died ?? 'no answer'})`}`)
  if (!ok) {
    failed++
    break
  }
}
// And at random: every message with noise in it, repeatable by its seed.
if (!failed) {
  let seed = 12345
  const random = n => (seed = (seed * 1103515245 + 12345) & 0x7FFFFFFF) % n
  const safe = Object.entries(ops).filter(([name]) => !/WAIT|DESTROY_DEVICE|DESTROY_INSTANCE|GET_QUEUE|PRESENT|SIGNAL|SUBMIT/.test(name))
  for (let i = 0; i < 400 && !died; i++) {
    const c = new Client()
    c.socket.write(message(safe[random(safe.length)][1], Buffer.from(Array.from({ length: random(300) }, () => random(256))), true))
    await Promise.race([c.closed, new Promise(resolve => setTimeout(resolve, 5))])
    c.socket.destroy()
  }
  const ok = !died && await alive()
  console.info(`${ok ? 'PASS' : 'FAIL'}  400 messages of noise`)
  failed += ok ? 0 : 1
}
server.kill()
process.exit(failed ? 1 : 0)
