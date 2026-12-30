import { Buffer } from 'node:buffer'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, X509Certificate } from 'node:crypto'
import { hostname } from 'node:os'

import type { JsonStore } from './store'
import type { SelfSignedOptions } from './x509'

import { createSelfSignedCertificate, derToPem } from './x509'

/**
 * A device identity: a persistent ECDSA P-256 key pair and a self-signed certificate around it.
 * (The plan named Ed25519; Electron's BoringSSL rejects Ed25519 certificates in TLS, so W-Link uses P-256.)
 * Each W-Link app makes one on first start and keeps it in `%APPDATA%\W-Link\identity.json`.
 * Peers recognize a device by the fingerprint of its public key, never by its name or address.
 */
export interface Identity {
  /** A friendly name for the other side's device list, such as the PC name. Not used for security. */
  name: string
  keyPem: string
  certPem: string
  /** SHA-256 of the public key (SubjectPublicKeyInfo DER), hex. */
  fingerprint: string
}

interface IdentityFile {
  version: 1
  name: string
  keyPem: string
  certPem: string
}

/** The SHA-256 fingerprint of a certificate's public key, hex. Takes DER or PEM. */
export function certificateFingerprint(cert: Buffer | string): string {
  const spki = new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' })
  return createHash('sha256').update(spki).digest('hex')
}

/** A short, readable form of a fingerprint for screens: `3F2A 91C0 7B44 E1D9`. */
export function shortFingerprint(fingerprint: string): string {
  return (fingerprint.slice(0, 16).toUpperCase().match(/.{4}/g) ?? []).join(' ')
}

/** Makes a new identity. `extensions` is for tests that stand in for other devices' certificates (see x509.ts). */
export function createIdentity(name = hostname(), extensions?: SelfSignedOptions['extensions']): Identity {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const der = createSelfSignedCertificate({ privateKey, publicKey, commonName: `W-Link ${name}`, extensions })
  return {
    name,
    keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    certPem: derToPem(der),
    fingerprint: certificateFingerprint(der),
  }
}

function fromFile(file: IdentityFile): Identity {
  // The certificate must belong to the key, or TLS would fail later with a far less clear error.
  const cert = new X509Certificate(file.certPem)
  const key = createPrivateKey(file.keyPem)
  const own = createPublicKey(key).export({ type: 'spki', format: 'der' })
  if (!Buffer.from(own).equals(cert.publicKey.export({ type: 'spki', format: 'der' })))
    throw new Error('The identity file is damaged: its certificate does not match its key.')
  return { name: file.name, keyPem: file.keyPem, certPem: file.certPem, fingerprint: certificateFingerprint(file.certPem) }
}

/**
 * Loads this device's identity from the store, or makes and saves one on first start.
 * The node and the client app keep separate files, so one PC can run both with two identities.
 */
export async function loadOrCreateIdentity(store: JsonStore, name = hostname(), file = 'identity.json'): Promise<Identity> {
  const saved = await store.read<IdentityFile>(file)
  if (saved)
    return fromFile(saved)
  const identity = createIdentity(name)
  await store.write(file, { version: 1, name: identity.name, keyPem: identity.keyPem, certPem: identity.certPem } satisfies IdentityFile)
  return identity
}
