import { Buffer } from 'node:buffer'
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import { readFile } from 'node:fs/promises'

/**
 * Who built an update. Whoever builds W-Link has a key of their own (scripts/signing.mjs makes it, outside the
 * repository). Its public half is built into W-Link Node, and each packaged Node exe comes with a seal next to it
 * (`<exe>.sig`): the build, the exe's size and SHA-256, and a signature over them. A node takes only updates with a seal
 * of its own builder, so a paired device, or someone who took one over, cannot make it run another program this way.
 */
export interface UpdateSeal {
  v: 1
  /** The build ID (its local time), which also orders builds. */
  build: string
  size: number
  sha256: string
  /** ECDSA P-256 over `statement`, base64url. */
  signature: string
}

const statement = (seal: Pick<UpdateSeal, 'build' | 'size' | 'sha256'>) => Buffer.from(`W-Link Node update v1|${seal.build}|${seal.size}|${seal.sha256}`, 'utf8')

/** Seals an exe with the builder's private key (PEM). */
export function sealUpdate(privateKey: string, update: { build: string, size: number, sha256: string }): UpdateSeal {
  const signature = sign('sha256', statement(update), { key: createPrivateKey(privateKey), dsaEncoding: 'ieee-p1363' })
  return { v: 1, build: update.build, size: update.size, sha256: update.sha256, signature: signature.toString('base64url') }
}

/** Whether the seal is from the holder of this public key (PEM), for exactly this exe. */
export function isSealedBy(publicKey: string, seal: Pick<UpdateSeal, 'build' | 'size' | 'sha256' | 'signature'>): boolean {
  try {
    return verify('sha256', statement(seal), { key: createPublicKey(publicKey), dsaEncoding: 'ieee-p1363' }, Buffer.from(seal.signature, 'base64url'))
  }
  catch {
    return false
  }
}

/** The seal next to an exe, or undefined when it has none. */
export async function readSeal(exe: string): Promise<UpdateSeal | undefined> {
  try {
    const seal = JSON.parse(await readFile(`${exe}.sig`, 'utf8')) as UpdateSeal
    return seal.v === 1 && typeof seal.signature === 'string' && typeof seal.build === 'string' ? seal : undefined
  }
  catch {
    return undefined
  }
}
