/**
 * Copies W-Link's files (what git tracks, as they are now) into an empty folder, without this repository's history, and
 * stops if something personal or secret is among them. Publish from that folder:
 *
 *   node scripts/export-public.mjs <empty folder>
 *   node scripts/export-public.mjs --check          only looks, copies nothing
 *
 * It knows this PC's names by itself: the user, the computer, its network addresses, git's author, the PCs W-Link Client is
 * paired with. More words to look for, one per line, can be in notes.local/private-words.txt.
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir, hostname, networkInterfaces, userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const target = process.argv.slice(2).find(arg => !arg.startsWith('--'))
const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 2 ** 20 }).stdout ?? ''
const files = git('ls-files', '-z').split('\0').filter(file => file && existsSync(join(root, file)))
// No files means that git did not answer (or this is a copy without a repository), not that all is well.
if (!files.length)
  throw new Error(`Git lists no files in ${root}. Run this in W-Link's own repository, with git installed.`)
const untracked = git('ls-files', '-z', '--others', '--exclude-standard').split('\0').filter(Boolean)
if (untracked.length)
  console.warn(`Not in git yet, so left out: ${untracked.join(', ')}`)

const words = new Map()
const add = (what, word) => word && String(word).trim().length >= 4 && words.set(String(word).trim().toLowerCase(), what)
add('this user\'s name', userInfo().username)
add('this user\'s folder', homedir())
add('this computer\'s name', hostname())
add('an e-mail address of a commit', git('log', '-1', '--format=%ae'))
for (const info of Object.values(networkInterfaces()).flat()) {
  if (info?.family === 'IPv4' && !info.internal)
    add('an address of this PC', info.address)
}
try {
  for (const node of JSON.parse(readFileSync(join(process.env.APPDATA ?? '', 'W-Link', 'nodes.json'), 'utf8')).devices) {
    // A model name such as "Galaxy S22" says nothing about anyone.
    if (/^DESKTOP-|^LAPTOP-/i.test(node.name))
      add('a paired PC\'s name', node.name)
    add('a paired device\'s key', node.fingerprint?.slice(0, 16))
    add('a paired device\'s address', node.url && new URL(node.url).hostname)
  }
}
catch {}
const own = join(root, 'notes.local', 'private-words.txt')
if (existsSync(own))
  readFileSync(own, 'utf8').split(/\r?\n/).forEach(word => add('a word from private-words.txt', word))

const secrets = [
  [/-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----\s*[A-Za-z0-9+/]/, 'a private key'],
  [/\b(?:ghp|gho|ghs|github_pat)_\w{20,}/, 'a GitHub token'],
  [/\bsk-[\w-]{20,}/, 'an API key'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'an AWS key'],
  [/[A-Z]:\\+Users\\+(?!(?:Public|you|someone|name|user)\b)[a-z]\w*/i, 'a path in a user\'s folder'],
]
const forbidden = /(?:^|\/)(?:notes\.local|\.wlink-signing|keystore\.properties|local\.properties)|\.(?:pem|pfx|p12|jks|key|sig|exe|dll|apk|wlink-invite)$/i
const found = []
for (const file of files) {
  if (forbidden.test(file))
    found.push(`${file}: this file does not belong in a public repository`)
  if (statSync(join(root, file)).size > 5 * 2 ** 20)
    found.push(`${file}: larger than 5 MB`)
  const text = readFileSync(join(root, file), 'latin1')
  const lines = text.split('\n')
  const lower = lines.map(line => line.toLowerCase())
  for (const [word, what] of words) {
    // As a word of its own: a user called "anna" is not in "annals".
    const pattern = new RegExp(`(?<![\\w])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w])`)
    const at = lower.findIndex(line => line.includes(word) && pattern.test(line))
    if (at >= 0)
      found.push(`${file}:${at + 1}: ${what}`)
  }
  for (const [pattern, what] of secrets) {
    const at = lines.findIndex(line => pattern.test(line))
    if (at >= 0 || pattern.test(text))
      found.push(`${file}:${at + 1}: ${what}`)
  }
}
if (found.length) {
  console.error(`Not copied. ${found.length} thing${found.length === 1 ? '' : 's'} to look at first:\n  ${found.join('\n  ')}`)
  process.exit(1)
}
if (process.argv.includes('--check')) {
  console.info(`${files.length} files checked: nothing personal or secret found.`)
}
else {
  if (!target)
    throw new Error('Name an empty folder to copy to: node scripts/export-public.mjs <folder>')
  const to = resolve(target)
  if (to.startsWith(`${resolve(root)}\\`) || to === resolve(root))
    throw new Error('The folder must be outside this repository.')
  mkdirSync(to, { recursive: true })
  if (readdirSync(to).length)
    throw new Error(`${to} is not empty.`)
  for (const file of files) {
    mkdirSync(dirname(join(to, file)), { recursive: true })
    copyFileSync(join(root, file), join(to, file))
  }
  console.info(`${files.length} files are in ${to}, without this repository's history. To publish them:`)
  console.info('  1. there: git init -b main, then set the name and e-mail address to publish under (git config user.name / user.email;')
  console.info('     GitHub offers a no-reply address under Settings > Emails);')
  console.info('  2. git add -A, git commit, and push to a new, empty repository on GitHub.')
}
