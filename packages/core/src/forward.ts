import type { Server, Socket } from 'node:net'
import type { Duplex } from 'node:stream'

import type { NodeLink } from './node-link'

import { Buffer } from 'node:buffer'
import { connect, createServer } from 'node:net'

import { listenLocal } from './listen'

export interface Forward {
  remotePort: number
  localPort: number
  via: 'app' | 'claude'
  connections: number
  server: Server
  close: () => Promise<void>
}

/**
 * Port forwarding: a dev server on the node listens on its own 127.0.0.1:<remotePort>; this opens
 * 127.0.0.1:<localPort> on this PC, and each connection to it runs through a tunnel inside the pinned link.
 * Like every local W-Link server, it binds to 127.0.0.1 only.
 */
export async function startForward(link: () => NodeLink | undefined, remotePort: number, localPort = remotePort, via: 'app' | 'claude' = 'app'): Promise<Forward> {
  const sockets = new Set<Socket>()
  const forward: Forward = {
    remotePort,
    localPort,
    via,
    connections: 0,
    server: createServer((local) => {
      sockets.add(local)
      local.once('close', () => sockets.delete(local))
      // The program here can leave (or reset) before the tunnel is open.
      local.on('error', () => {})
      local.pause()
      const node = link()
      if (!node)
        return void local.destroy()
      forward.connections++
      node.openTunnel(remotePort, via).then((tunnel) => {
        tunnel.on('error', () => local.destroy())
        if (local.destroyed)
          return void tunnel.destroy()
        local.pipe(tunnel)
        tunnel.pipe(local)
        local.resume()
        local.once('close', () => tunnel.destroy())
        tunnel.once('close', () => local.destroy())
      }, () => local.destroy())
    }),
    async close() {
      for (const socket of sockets)
        socket.destroy()
      await new Promise(resolve => forward.server.close(resolve))
    },
  }
  await listenLocal(forward.server, localPort)
  forward.localPort = (forward.server.address() as { port: number }).port
  return forward
}

export interface ReverseForward {
  /** The port programs on the node connect to (its 127.0.0.1). */
  nodePort: number
  /** Where their connections go on this PC (127.0.0.1). */
  localPort: number
  via: 'app' | 'claude'
  connections: number
  /** `open`, or `retrying` after the link dropped (it comes back by itself). */
  state: 'open' | 'retrying'
  error?: string
  close: () => Promise<void>
}

/**
 * Reverse forwarding: the node's 127.0.0.1:<nodePort> reaches this PC's 127.0.0.1:<localPort>, so a program on the
 * node can use a service that runs here (a database, an API, a license server). Each connection the node accepts
 * comes back through its own tunnel inside the pinned link. If the link drops, the forward opens again by itself.
 */
export async function startReverse(link: () => NodeLink | undefined, nodePort: number, localPort = nodePort, via: 'app' | 'claude' = 'app'): Promise<ReverseForward> {
  const sockets = new Set<Socket | Duplex>()
  let control: Duplex | undefined
  let closed = false
  let retry: ReturnType<typeof setTimeout> | undefined
  const reverse: ReverseForward = {
    nodePort,
    localPort,
    via,
    connections: 0,
    state: 'open',
    async close() {
      closed = true
      clearTimeout(retry)
      control?.destroy()
      for (const socket of sockets)
        socket.destroy()
    },
  }
  const track = (socket: Socket | Duplex) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  }
  const carry = (id: string, node: NodeLink) => {
    reverse.connections++
    const local = connect({ host: '127.0.0.1', port: localPort })
    track(local)
    local.setNoDelay(true)
    local.once('connect', () => {
      node.acceptReverse(id, via).then((tunnel) => {
        tunnel.on('error', () => local.destroy())
        if (local.destroyed || closed)
          return void tunnel.destroy()
        track(tunnel)
        local.pipe(tunnel)
        tunnel.pipe(local)
        local.once('close', () => tunnel.destroy())
        tunnel.once('close', () => local.destroy())
      }, () => local.destroy())
    })
    // Nothing answers here: take the connection anyway and close it, so the program on the node sees it refused.
    let connected = false
    local.once('connect', () => (connected = true))
    local.on('error', () => {
      if (!connected)
        void node.acceptReverse(id, via).then(tunnel => tunnel.on('error', () => {}).destroy(), () => {})
    })
  }
  const open = async (): Promise<void> => {
    const node = link()
    if (!node)
      throw new Error('No node is connected.')
    const socket = await node.openReverse(nodePort, via)
    socket.on('error', () => {})
    // Closed while this was opening: the node must not keep its port open for it.
    if (closed)
      return void socket.destroy()
    control = socket
    reverse.state = 'open'
    reverse.error = undefined
    let text = ''
    socket.on('data', (chunk: Buffer) => {
      text += chunk.toString('utf8')
      let at: number
      while ((at = text.indexOf('\n')) >= 0) {
        const line = text.slice(0, at)
        text = text.slice(at + 1)
        try {
          const { id } = JSON.parse(line) as { id?: unknown }
          if (typeof id === 'string')
            carry(id, node)
        }
        catch {}
      }
    })
    const lost = () => {
      if (closed || control !== socket)
        return
      control = undefined
      reverse.state = 'retrying'
      const again = () => {
        retry = undefined
        if (closed)
          return
        open().catch((error) => {
          reverse.error = error instanceof Error ? error.message : String(error)
          retry = setTimeout(again, 3000)
        })
      }
      retry = setTimeout(again, 1000)
    }
    socket.once('close', lost)
    socket.once('error', lost)
  }
  await open()
  return reverse
}
