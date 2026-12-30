import type { Server } from 'node:net'

import { errorMessage } from './errors'

/**
 * Starts a local-only server on 127.0.0.1 and checks the address it really got.
 * W-Link rule: every server meant for this PC alone binds to loopback, and refuses to run otherwise.
 */
export async function listenLocal(server: Server, port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      reject(new Error(error.code === 'EADDRINUSE' ? `Port ${port} is in use.` : errorMessage(error)))
    }
    server.once('error', onError)
    server.listen(port, '127.0.0.1', () => {
      server.off('error', onError)
      resolve()
    })
  })
  const address = server.address()
  if (typeof address !== 'object' || address?.address !== '127.0.0.1') {
    server.close()
    throw new Error('A local W-Link server did not bind to 127.0.0.1, so it was stopped.')
  }
}

/** Starts the node's network server on all interfaces. The node server itself refuses non-private senders. */
export async function listenNetwork(server: Server, port: number, host = '0.0.0.0'): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      reject(new Error(error.code === 'EADDRINUSE' ? `Port ${port} is in use. Is another W-Link Node running?` : errorMessage(error)))
    }
    server.once('error', onError)
    server.listen(port, host, () => {
      server.off('error', onError)
      resolve()
    })
  })
}
