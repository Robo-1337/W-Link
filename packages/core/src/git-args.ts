import { isAbsolute } from 'node:path'

/**
 * Which git options a paired device may use, per command. An allowlist, not a list of bad ones: git accepts any
 * unambiguous beginning of an option (`--outp` for `--output`), and many options run other programs or reach other
 * folders (`init --template` brings hooks, `diff --no-index` reads any file).
 */
export type GitCommand = 'status' | 'diff' | 'add' | 'commit' | 'log' | 'init' | 'push'

interface Rule {
  /** Options that stand alone (with their `=value`, where the pattern has one). */
  flags: RegExp
  /** Options whose value is the next argument: plain text, never a path. */
  values?: RegExp
}

const revisions = /^(?:-n\d+|-\d+|--(?:oneline|graph|all|reverse|merges|no-merges|first-parent|follow|abbrev-commit|topo-order|date-order)|--(?:max-count|skip|since|after|until|before|author|committer|grep|date|format|pretty|decorate|branches|tags|remotes)(?:=.*)?|-[SGi]\S*)$/s
const patches = /^(?:-[puswbR]|-U\d+|-M\d*%?|--(?:patch|no-patch|raw|stat|numstat|shortstat|summary|name-only|name-status|minimal|patience|histogram|full-index|binary|check|no-color|no-renames|find-renames|ignore-space-change|ignore-all-space|ignore-blank-lines|ignore-space-at-eol|ignore-cr-at-eol|function-context|cached|staged|merge-base|exit-code|quiet|relative)|--(?:unified|stat|color|word-diff|diff-filter|find-renames|diff-algorithm)=[\w,%-]*)$/

const rules: Record<GitCommand, Rule> = {
  status: { flags: /^(?:-[sbvz]|-vv|-sb|-u(?:no|normal|all)?|--(?:short|branch|long|verbose|show-stash|renames|no-renames|ahead-behind|no-ahead-behind)|--porcelain(?:=v?[12])?|--untracked-files(?:=(?:no|normal|all))?|--ignored(?:=(?:traditional|no|matching))?)$/ },
  diff: { flags: patches },
  log: { flags: new RegExp(`${revisions.source}|${patches.source}`, 's'), values: /^-n$|^--(?:max-count|skip|since|after|until|before|author|committer|grep)$/ },
  add: { flags: /^(?:-[AunfNv]|--(?:all|no-all|update|dry-run|force|intent-to-add|verbose|ignore-errors))$/ },
  commit: {
    flags: /^(?:-[aqvsn]+|-[aqvsn]*m.+|--(?:all|amend|no-edit|allow-empty|allow-empty-message|quiet|verbose|signoff|no-signoff|no-verify|no-gpg-sign|dry-run|reset-author)|--(?:message|author|date|trailer)=.*)$/s,
    values: /^-[aqvsn]*m$|^--(?:message|author|date|trailer)$/,
  },
  init: { flags: /^(?:-q|--quiet|--initial-branch=[\w./-]+)$/, values: /^(?:-b|--initial-branch)$/ },
  push: { flags: /^(?:-[ufnvqd]|--(?:set-upstream|force|force-with-lease|dry-run|verbose|quiet|all|tags|follow-tags|delete|atomic|porcelain|no-verify)|--force-with-lease=[\w./:@^~-]+)$/ },
}

/** Whether a plain argument (a path, a revision, a remote) reaches outside the project or runs something. */
function reachesOut(arg: string): boolean {
  return isAbsolute(arg) || /^[a-z]:/i.test(arg) || /^[\\/]/.test(arg) || arg.split(/[\\/]/).includes('..')
}

/** Why these arguments may not be used with `command`, or undefined. */
export function gitArgsRefusal(command: GitCommand, args: string[]): string | undefined {
  const rule = rules[command]
  let onlyPaths = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg.includes('\0'))
      return 'A git argument is not text.'
    if (!onlyPaths && arg === '--') {
      onlyPaths = true
    }
    else if (!onlyPaths && arg.startsWith('-')) {
      if (rule.values?.test(arg)) {
        if (++i >= args.length)
          return `The git option "${arg}" needs a value.`
      }
      else if (!rule.flags.test(arg)) {
        return `The git option "${arg}" is not allowed.`
      }
    }
    else if (command === 'push' && !onlyPaths) {
      // A remote's name or address, or what to push. `ext::` runs a program, and a path is another folder.
      if (/^\w+::/.test(arg) || (reachesOut(arg) && !/^[a-z][a-z+]*:\/\//i.test(arg)))
        return `The git argument "${arg}" is not allowed.`
    }
    else if (reachesOut(arg)) {
      return `Path "${arg}" must stay inside the project.`
    }
  }
  return undefined
}
