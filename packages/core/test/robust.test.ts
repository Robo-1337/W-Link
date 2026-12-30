import { Buffer } from 'node:buffer'
import { createSocket } from 'node:dgram'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createPipeServer } from 'node:net'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { AgentClient } from '../src/agent'
import { AuditLog } from '../src/audit'
import { startAdvertising } from '../src/discovery'
import { JobRunner } from '../src/jobs'
import { plainRequest } from '../src/plain-http'
import { JsonStore } from '../src/store'
import { Workspace } from '../src/workspace'
import { helpersDir } from '../src/helper-programs'
import { cleanup, tempStore } from './helpers'

afterEach(cleanup)

describe('settings files', () => {
  it('survive many writes at once, and end with the last one', async () => {
    const store = tempStore()
    const again = new JsonStore(store.dir)
    const value = { n: 0 }
    const writes = []
    for (let i = 1; i <= 40; i++) {
      value.n = i
      writes.push((i % 2 ? store : again).write('settings.json', value))
    }
    await Promise.all(writes)
    expect(await store.read('settings.json')).toEqual({ n: 40 })
  })

  it('the audit log starts a new file when it is full, and keeps the older part', async () => {
    const store = tempStore()
    const audit = new AuditLog(store, 'audit.log', 2000)
    for (let i = 0; i < 40; i++)
      audit.record({ action: 'test', detail: `entry ${i} ${'x'.repeat(50)}` })
    await audit.flush()
    expect(existsSync(store.path('audit.log.1'))).toBe(true)
    expect(readFileSync(store.path('audit.log'), 'utf8').length).toBeLessThan(2300)
    expect(readFileSync(store.path('audit.log'), 'utf8')).toContain('entry 39')
  })
})

describe('starting', () => {
  it('discovery does not wait for ever when its broadcast port cannot be opened', async () => {
    // Held without sharing, as a port another program (or Windows) keeps for itself.
    const holder = createSocket({ type: 'udp4', exclusive: true } as never)
    await new Promise<void>(resolve => holder.bind(0, () => resolve()))
    const port = holder.address().port
    try {
      const outcome = await Promise.race([
        startAdvertising(() => undefined, undefined, { broadcastPort: port }).then((a) => {
          a.stop()
          return 'started'
        }, () => 'no mDNS here'),
        new Promise(resolve => setTimeout(() => resolve('hung'), 5000)),
      ])
      expect(outcome).not.toBe('hung')
    }
    finally {
      holder.close()
    }
  }, 15_000)
})

describe('jobs', () => {
  it('end as failed when their log folder cannot be made, and later jobs still run', async () => {
    const store = tempStore()
    const workspace = new Workspace(store.path('projects'))
    await workspace.createProject('broken')
    await workspace.createProject('fine')
    // A file where the log folder belongs.
    mkdirSync(join(store.path('projects'), 'broken', '.wlink'), { recursive: true })
    writeFileSync(join(store.path('projects'), 'broken', '.wlink', 'jobs'), 'in the way')
    const jobs = new JobRunner({ workspace, binDir: helpersDir(), maxConcurrent: 1 })
    const bad = await jobs.start({ project: 'broken', command: 'echo hi' })
    const good = await jobs.start({ project: 'fine', command: 'echo hi' })
    expect((await jobs.wait(bad.id, 20_000)).state).toBe('failed')
    expect((await jobs.wait(good.id, 40_000)).state).toBe('done')
  }, 60_000)

  it('go on when their log file cannot be written', async () => {
    const store = tempStore()
    const workspace = new Workspace(store.path('projects'))
    await workspace.createProject('p')
    const jobs = new JobRunner({ workspace, binDir: helpersDir() })
    const job = await jobs.start({ project: 'p', command: 'echo still here' })
    // A folder where its log file belongs, made before the job gets there: writing the file fails.
    mkdirSync(join(store.path('projects'), 'p', '.wlink', 'jobs', `${job.id}.log`), { recursive: true })
    const end = await jobs.wait(job.id, 40_000)
    expect(end.state).toBe('done')
    expect(jobs.logs(job.id).text).toContain('still here')
    expect(jobs.logs(job.id).text).toContain('The log file cannot be written')
  }, 60_000)
})

describe('the WLinkDev agent', () => {
  it('answers everyone who asked at the same time', async () => {
    const name = `wlink-test-${process.pid}-${Date.now()}`
    const server = createPipeServer((socket) => {
      socket.on('data', () => setTimeout(() => socket.write(`${JSON.stringify({ op: 'pong', user: 'WLinkDev', domain: 'X', elevated: true, pid: 1 })}\n`), 50))
    })
    await new Promise<void>(resolve => server.listen(`\\\\.\\pipe\\${name}`, resolve))
    const agent = new AgentClient(name)
    try {
      const answers = await Promise.all([agent.ping(2000), agent.ping(2000), agent.ping(2000)])
      expect(answers.map(a => a.user)).toEqual(['WLinkDev', 'WLinkDev', 'WLinkDev'])
    }
    finally {
      agent.close()
      server.close()
    }
  })
})

describe('plain requests', () => {
  it('stream a reply, and stop when told to', async () => {
    const server = createServer((request, response) => {
      if (request.url === '/slow')
        return
      response.writeHead(201, { 'content-type': 'text/plain' })
      request.pipe(response)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    try {
      const reply = await plainRequest(`${base}/echo`, { method: 'POST', body: 'héllo' })
      const chunks: Buffer[] = []
      for await (const chunk of reply.body)
        chunks.push(chunk as Buffer)
      expect([reply.status, reply.headers['content-type'], Buffer.concat(chunks).toString()]).toEqual([201, 'text/plain', 'héllo'])
      await expect(plainRequest(`${base}/slow`, { signal: AbortSignal.timeout(100) })).rejects.toThrow()
    }
    finally {
      server.closeAllConnections()
      server.close()
    }
  })
})
