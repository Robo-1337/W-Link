import type { Socket } from 'node:net'

import { createConnection, createServer } from 'node:net'

import { describe, expect, it } from 'vitest'

import { hello } from '../src/admin-input'

const secret = 'a'.repeat(64)

async function pair(run: (node: Socket, program: Socket) => Promise<void>) {
  const server = createServer()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const arrived = new Promise<Socket>(resolve => server.once('connection', resolve))
  const program = createConnection((server.address() as { port: number }).port, '127.0.0.1')
  const node = await arrived
  try {
    await run(node, program)
  }
  finally {
    node.destroy()
    program.destroy()
    server.close()
  }
}

describe('the input program for administrator windows', () => {
  it('counts only with the secret, and says whether it has administrator rights', async () => {
    await pair(async (node, program) => {
      program.write(`{"hello":"${secret}","ad`)
      setTimeout(() => program.write('min":true}\n{"locked":false}\n'), 50)
      expect(await hello(node, secret)).toBe(true)
      // What came right behind it is not lost.
      const next = await new Promise<string>(resolve => node.once('data', chunk => resolve(chunk.toString())).resume())
      expect(next).toBe('{"locked":false}\n')
    })
    await pair(async (node, program) => {
      program.write(`{"hello":"${secret}","admin":false}\n`)
      expect(await hello(node, secret)).toBe(false)
    })
  })

  it('is refused with a wrong secret, with anything else, or when it hangs up', async () => {
    for (const words of [`{"hello":"${'b'.repeat(64)}","admin":true}\n`, '{"admin":true}\n', 'null\n', 'x'.repeat(5000)]) {
      await pair(async (node, program) => {
        program.write(words)
        await expect(hello(node, secret)).rejects.toThrow()
      })
    }
    await pair(async (node, program) => {
      program.end()
      await expect(hello(node, secret)).rejects.toThrow()
    })
  })
})
