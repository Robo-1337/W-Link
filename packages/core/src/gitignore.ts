/**
 * A small .gitignore matcher, enough for sync to skip what git would skip: comments, blank lines, `!` negation,
 * trailing `/` for folders only, leading or inner `/` for anchored patterns, `*`, `?`, `**`, and `[...]` classes.
 * The last rule that matches decides, as in git.
 */

interface Rule {
  regex: RegExp
  negate: boolean
  dirOnly: boolean
}

function patternToRegex(pattern: string, anchored: boolean): RegExp {
  let out = ''
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        i++
        if (pattern[i + 1] === '/') {
          i++
          out += '(?:.*/)?'
        }
        else {
          out += '.*'
        }
      }
      else {
        out += '[^/]*'
      }
    }
    else if (c === '?') {
      out += '[^/]'
    }
    else if (c === '[') {
      const end = pattern.indexOf(']', i + 1)
      if (end < 0) {
        out += '\\['
      }
      else {
        out += `[${pattern.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`
        i = end
      }
    }
    else if (c === '\\' && i + 1 < pattern.length) {
      out += pattern[++i]!.replace(/[.+^${}()|[\]\\*?]/g, '\\$&')
    }
    else {
      out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  // A pattern also matches everything inside a matching folder.
  return new RegExp(`${anchored ? '^' : '(?:^|/)'}${out}(?:/.*)?$`)
}

/**
 * Makes a matcher for one .gitignore file. `base` is the folder of that file, relative to the walk root
 * (empty for the root). The matcher takes paths relative to the walk root.
 */
export function createIgnoreMatcher(text: string, base = ''): (path: string, isDir: boolean) => boolean {
  const rules: Rule[] = []
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.replace(/(?<!\\)\s+$/, '')
    if (!line || line.startsWith('#'))
      continue
    const negate = line.startsWith('!')
    if (negate)
      line = line.slice(1)
    const dirOnly = line.endsWith('/')
    if (dirOnly)
      line = line.slice(0, -1)
    const anchored = line.includes('/')
    line = line.replace(/^\//, '')
    if (line)
      rules.push({ regex: patternToRegex(line, anchored), negate, dirOnly })
  }
  const prefix = base ? `${base}/` : ''
  return (path, isDir) => {
    if (prefix && !path.startsWith(prefix))
      return false
    const rel = path.slice(prefix.length)
    let ignored = false
    for (const rule of rules) {
      if (rule.dirOnly && !isDir && !rule.regex.test(rel.split('/').slice(0, -1).join('/')))
        continue
      if (rule.regex.test(rel))
        ignored = !rule.negate
    }
    return ignored
  }
}
