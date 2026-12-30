/**
 * Keeps a port forward open, as this PC's W-Link Client: 127.0.0.1:<local port> here reaches 127.0.0.1:<node port> on
 * the node through the pinned link. Runs until stopped (Ctrl+C).
 *
 *   node out/wlink-forward.cjs <node port> [local port] [--node NAME]
 *   node out/wlink-forward.cjs --reverse <node port> [local port] [--node NAME]   (the node's port reaches this PC's)
 */
import process from 'node:process'

import { startForward, startReverse } from '@wlink/core'

import { exitWith, openLink } from './common'

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const { link, node } = await openLink(args)
  const reverse = args.includes('--reverse')
  if (reverse)
    args.splice(args.indexOf('--reverse'), 1)
  const remotePort = Number(args[0])
  const localPort = Number(args[1] ?? args[0])
  if (!Number.isInteger(remotePort) || remotePort <= 0 || remotePort > 65535 || !Number.isInteger(localPort) || localPort < 0 || localPort > 65535)
    throw new Error('Usage: wlink-forward <node port> [local port] [--node NAME]')
  if (reverse) {
    const back = await startReverse(() => link, remotePort, localPort)
    console.info(`${node.name} 127.0.0.1:${remotePort} -> this PC 127.0.0.1:${localPort} (Ctrl+C to stop)`)
    const stop = () => void back.close().finally(() => { link.close(); process.exit(0) })
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
    return
  }
  const forward = await startForward(() => link, remotePort, localPort)
  console.info(`127.0.0.1:${forward.localPort} -> ${node.name} 127.0.0.1:${remotePort} (Ctrl+C to stop)`)
  const stop = () => void forward.close().finally(() => { link.close(); process.exit(0) })
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

main().catch(exitWith)
