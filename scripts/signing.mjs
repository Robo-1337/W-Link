/**
 * The keys of whoever builds W-Link. They live outside the repository, in %USERPROFILE%\.wlink-signing (WLINK_SIGNING_DIR
 * names another folder), and only this Windows user may read them:
 *
 * - `update-key.pem`: signs node updates. Its public half is built into W-Link Node, which then takes updates over the link
 *   only from the same builder (packages/core/src/update-seal.ts). `pnpm dist` makes one when there is none.
 * - a code-signing certificate: every exe and DLL carries its signature. `node scripts/signing.mjs init` makes a
 *   self-signed one; or put the thumbprint of a bought one, installed for this user, into `certificate.json`. Without a
 *   certificate the build works too, unsigned.
 *
 * Keep a copy of the folder. With another update key, nodes refuse the new builds until they are installed by hand once.
 *
 *   node scripts/signing.mjs init | status
 */
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

export const signingDir = process.env.WLINK_SIGNING_DIR || join(homedir(), '.wlink-signing')
const keyFile = join(signingDir, 'update-key.pem')
const certificateFile = join(signingDir, 'certificate.json')
const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')

function makeDir() {
  if (existsSync(signingDir))
    return
  mkdirSync(signingDir, { recursive: true })
  if (process.platform === 'win32')
    spawnSync(join(system32, 'icacls.exe'), [signingDir, '/inheritance:r', '/grant:r', `${userInfo().username}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F'], { windowsHide: true })
}

/** Runs a PowerShell script; values come in as environment variables, so none can change the script. */
function powershell(script, env = {}) {
  const result = spawnSync(join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference = 'Stop'; ${script}`], { encoding: 'utf8', windowsHide: true, env: { ...process.env, ...env }, maxBuffer: 16 * 2 ** 20 })
  if (result.status !== 0)
    throw new Error(`${result.stderr || result.stdout}`.trim().slice(0, 1500))
  return result.stdout.trim()
}

/** Makes the update key if there is none. */
export function ensureUpdateKey() {
  if (existsSync(keyFile))
    return false
  makeDir()
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' })
  return true
}

/** The update key's public half (PEM), or an empty text without a key. */
export function publicUpdateKey() {
  return existsSync(keyFile) ? createPublicKey(createPrivateKey(readFileSync(keyFile, 'utf8'))).export({ type: 'spki', format: 'pem' }).toString() : ''
}

/** The seal of a Node exe, as packages/core/src/update-seal.ts checks it. */
export function sealUpdate({ build, size, sha256 }) {
  const signature = sign('sha256', Buffer.from(`W-Link Node update v1|${build}|${size}|${sha256}`, 'utf8'), { key: createPrivateKey(readFileSync(keyFile, 'utf8')), dsaEncoding: 'ieee-p1363' })
  return { v: 1, build, size, sha256, signature: signature.toString('base64url') }
}

function certificate() {
  try {
    return JSON.parse(readFileSync(certificateFile, 'utf8')).thumbprint?.replace(/[^\da-f]/gi, '').toUpperCase()
  }
  catch {
    return undefined
  }
}

/** Makes a self-signed code-signing certificate for this Windows user, with a copy of it in the folder. */
function makeCertificate() {
  if (certificate())
    return certificate()
  makeDir()
  const password = randomBytes(24).toString('base64url')
  const thumbprint = powershell(`
    $c = New-SelfSignedCertificate -Type CodeSigningCert -Subject 'CN=W-Link, O=W-Link' -FriendlyName 'W-Link code signing' -KeyAlgorithm RSA -KeyLength 3072 -HashAlgorithm SHA256 -CertStoreLocation Cert:\\CurrentUser\\My -NotAfter (Get-Date).AddYears(10)
    Export-PfxCertificate -Cert $c -FilePath (Join-Path $env:WLINK_DIR 'code-signing.pfx') -Password (ConvertTo-SecureString $env:WLINK_PASSWORD -AsPlainText -Force) | Out-Null
    Export-Certificate -Cert $c -FilePath (Join-Path $env:WLINK_DIR 'code-signing.cer') | Out-Null
    $c.Thumbprint`, { WLINK_DIR: signingDir, WLINK_PASSWORD: password })
  writeFileSync(join(signingDir, 'code-signing.password.txt'), password, { mode: 0o600 })
  writeFileSync(certificateFile, `${JSON.stringify({ thumbprint, made: new Date().toISOString() }, null, 2)}\n`)
  return thumbprint
}

/**
 * Signs files that are not signed yet (or by an older W-Link certificate); others' signatures stay. Returns how many, or
 * undefined without a certificate.
 */
export function signFiles(files) {
  const thumbprint = certificate()
  if (process.platform !== 'win32' || !thumbprint || !files.length)
    return undefined
  const count = powershell(`
    $c = Get-Item "Cert:\\CurrentUser\\My\\$env:WLINK_THUMBPRINT" -ErrorAction SilentlyContinue
    if (-not $c) {
      $p = Join-Path $env:WLINK_DIR 'code-signing.pfx'
      $c = Import-PfxCertificate -FilePath $p -CertStoreLocation Cert:\\CurrentUser\\My -Password (ConvertTo-SecureString (Get-Content (Join-Path $env:WLINK_DIR 'code-signing.password.txt') -Raw).Trim() -AsPlainText -Force)
    }
    $n = 0
    foreach ($f in ($env:WLINK_FILES -split '\\|')) {
      $s = Get-AuthenticodeSignature -LiteralPath $f
      if ($s.SignerCertificate -and $s.Status -ne 'HashMismatch' -and ($s.SignerCertificate.Thumbprint -eq $c.Thumbprint -or $s.Status -eq 'Valid')) { continue }
      Set-AuthenticodeSignature -LiteralPath $f -Certificate $c -HashAlgorithm SHA256 | Out-Null
      $s = Get-AuthenticodeSignature -LiteralPath $f
      if (-not $s.SignerCertificate -or $s.SignerCertificate.Thumbprint -ne $c.Thumbprint -or $s.Status -eq 'HashMismatch') { throw "Signing $f failed: $($s.StatusMessage)" }
      $n++
    }
    $n`, { WLINK_THUMBPRINT: thumbprint, WLINK_DIR: signingDir, WLINK_FILES: files.join('|') })
  return Number(count.split(/\s+/).at(-1))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === 'init') {
    console.info(ensureUpdateKey() ? 'Made an update key.' : 'The update key is there already.')
    console.info(`Code-signing certificate: ${makeCertificate()}`)
    console.info(`Both are in ${signingDir}. Keep a copy of that folder, and never publish it.`)
  }
  else {
    console.info(`${signingDir}: update key ${existsSync(keyFile) ? 'yes' : 'no'}, certificate ${certificate() ?? 'none'}`)
  }
}
