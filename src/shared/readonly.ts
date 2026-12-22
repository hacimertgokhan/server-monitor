import { splitShell } from './shell'

/**
 * Recognises commands that only read. It is an allow list of programs *and* of their options: anything unknown is "not
 * read-only", which merely means the user is asked. Used by the "Ask me" mode only.
 */

interface Token {
  text: string
  /** Contains an unquoted wildcard. */
  glob: boolean
}

/** Splits one segment into words like the shell would. Null when expansion could change what the words are. */
export function tokenize(segment: string): Token[] | null {
  const out: Token[] = []
  let text = ''
  let glob = false
  let started = false
  let quote: '' | "'" | '"' = ''
  const push = (): void => {
    if (started) out.push({ text, glob })
    text = ''
    glob = false
    started = false
  }
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i]
    const n = segment[i + 1] ?? ''
    if (quote === "'") {
      if (c === "'") quote = ''
      else text += c
      continue
    }
    // `$?` and a trailing `$` (as in grep "x$") are harmless; variables and substitutions are not predictable
    if (c === '`' || (c === '$' && /[\w@*{([!#$'-]/.test(n))) return null
    if (quote === '"') {
      if (c === '\\' && /[$`"\\]/.test(n)) {
        text += n
        i++
      } else if (c === '"') quote = ''
      else text += c
      continue
    }
    if (/\s/.test(c)) {
      push()
      continue
    }
    started = true
    if (c === "'" || c === '"') quote = c
    else if (c === '\\') {
      if (!n) return null
      text += n
      i++
    } else if ('{}()<>&;|'.includes(c)) return null
    else {
      if ('*?['.includes(c)) glob = true
      text += c
    }
  }
  if (quote) return null
  push()
  return out
}

type Check = (args: string[]) => boolean

const any: Check = () => true
const none: Check = (a) => a.length === 0
const matches =
  (re: RegExp): Check =>
  (a) =>
    re.test(a.join(' '))
/** Everything except the listed options. */
const without =
  (re: RegExp): Check =>
  (a) =>
    !a.some((x) => re.test(x))
const firstIs =
  (...subs: string[]): Check =>
  (a) =>
    subs.includes(a[0])

const SED_PRINT = /^(\d+|\$)(,(\d+|\$))?p$/
const SED_SUBST = /^s([/|#,])(?:(?!\1)[^\\\n]|\\[^\n])*\1(?:(?!\1)[^\\\n]|\\[^\n])*\1[gIp\d]*$/

/** Only printing line ranges and plain substitutions: sed scripts can also write files and run commands. */
const sed: Check = (args) => {
  let i = 0
  while (/^-[nEr]+$/.test(args[i] ?? '')) i++
  const script = args[i]
  if (script === undefined || !(SED_PRINT.test(script) || SED_SUBST.test(script))) return false
  return args.slice(i + 1).every((a) => !a.startsWith('-'))
}

/** awk can run commands, write files and read the environment; programs that mention any way to do so are not accepted. */
const awk: Check = (args) => {
  let i = 0
  while (args[i]?.startsWith('-')) {
    if (args[i] === '-F') i += 2
    else if (/^-F./.test(args[i])) i++
    else return false
  }
  const program = args[i]
  if (program === undefined || /system|getline|environ|[>|@]/i.test(program)) return false
  return args.slice(i + 1).every((a) => !a.startsWith('-'))
}

const jq: Check = (args) => {
  let i = 0
  while (/^-[rcsneSMCaj]+$/.test(args[i] ?? '')) i++
  const program = args[i]
  if (program === undefined || program.startsWith('-') || /\benv\b|\$ENV|\b(import|include)\b/.test(program)) return false
  return args.slice(i + 1).every((a) => !a.startsWith('-'))
}

const COMPOSE_READ = ['ps', 'logs', 'ls', 'images', 'top', 'version']

const docker =
  (depth: number): Check =>
  (args) => {
    const [sub, next] = args
    if (['ps', 'images', 'logs', 'inspect', 'top', 'version', 'info', 'port', 'diff', 'history'].includes(sub)) return true
    if (sub === 'stats') return args.includes('--no-stream')
    if (['network', 'volume', 'image', 'container', 'context'].includes(sub)) return next === 'ls' || next === 'inspect'
    if (sub === 'system') return next === 'df'
    if (sub === 'compose') return COMPOSE_READ.includes(next)
    if (sub !== 'exec') return false
    let i = 1
    while (args[i]?.startsWith('-')) {
      if (/^-[it]+$/.test(args[i])) i++
      else if (['-u', '--user', '-w', '--workdir'].includes(args[i])) i += 2
      else return false
    }
    // args[i] is the container; the rest runs inside it and must be read-only itself
    return isReadOnlyArgv(args.slice(i + 1), depth + 1)
  }

/** `sh -c '...'`: the script is analysed like a command line of its own. */
const shellC =
  (depth: number): Check =>
  (args) =>
    args.length === 2 && args[0] === '-c' && isReadOnlyScript(args[1], depth + 1)

const PROGRAMS: Record<string, Check> = {
  // text filters and file readers
  cat: any,
  head: any,
  tail: any,
  cut: any,
  tr: any,
  wc: any,
  nl: any,
  tac: any,
  rev: any,
  column: any,
  strings: any,
  comm: any,
  diff: without(/^--?(o|output)/),
  // recursive searches can sweep up secrets from anywhere, so those still ask
  grep: without(/^(-[a-zA-Z]*[rR]|--(r|dere|dir))/),
  egrep: without(/^(-[a-zA-Z]*[rR]|--(r|dere|dir))/),
  fgrep: without(/^(-[a-zA-Z]*[rR]|--(r|dere|dir))/),
  sort: without(/^(-[^-]*[oTS]|--(o|c|t|f|b))/),
  // a second operand is the output file
  uniq: (a) => a.every((x) => /^-[cdiu]+$/.test(x)),
  sed,
  awk,
  jq,
  base64: any,
  md5sum: any,
  sha1sum: any,
  sha256sum: any,
  // files and directories
  ls: any,
  stat: any,
  readlink: any,
  realpath: any,
  basename: any,
  dirname: any,
  pwd: none,
  cd: (a) => a.length === 1 && !a[0].startsWith('-'),
  du: any,
  df: any,
  find: without(/^-(exec|ok|delete|fprint|fls|files0)/),
  // output helpers
  echo: any,
  printf: without(/^-v/),
  true: none,
  sleep: matches(/^\d{1,2}$/),
  seq: any,
  // system state
  uptime: any,
  whoami: none,
  id: any,
  uname: any,
  free: any,
  nproc: any,
  lscpu: any,
  lsblk: any,
  vmstat: any,
  ps: without(/^[^-]*e|^-?[a-z]*E/),
  pgrep: any,
  ss: without(/^(-[a-zA-Z]*[KD]|--(k|d))/),
  netstat: any,
  date: (a) => a.length === 0 || (a.length === 1 && (a[0].startsWith('+') || a[0] === '-u')),
  hostname: (a) => a.length === 0 || (a.length === 1 && /^-[fIsdiA]$/.test(a[0])),
  dig: without(/^-[fk]/),
  nslookup: any,
  which: any,
  journalctl: without(/^--(vac|rot|fl|sy|setup|rel|upd|sm|curs)/),
  systemctl: firstIs(
    'status',
    'is-active',
    'is-enabled',
    'is-failed',
    'list-units',
    'list-timers',
    'list-unit-files',
    'list-sockets',
    'list-dependencies',
    'cat'
  ),
  pm2: (a) => ['list', 'ls', 'status', 'describe', 'show'].includes(a[0]) || (a[0] === 'logs' && a.includes('--nostream')),
  nginx: matches(/^-[tvV]$/)
}

/** Programs that print file contents: here a path that usually holds credentials needs the user's eyes. */
const SENSITIVE =
  /(^|[/=:])(g?shadow-?|\.env[^/]*|environ|id_(rsa|dsa|ecdsa|ed25519)|authorized_keys|\.ssh|\.aws|\.kube|\.gnupg|\.docker|\.pgpass|\.netrc|\.npmrc|\.my\.cnf|\.git-credentials|\.[a-z_]*history|[^/]*(secret|credential|password|passwd|token)[^/]*)(\/|$)|\.(pem|key|p12|pfx|jks|kdbx|sqlite3?|db)$/i
/** Their words are text to match or print, not paths. */
const TEXT_ONLY = new Set(['echo', 'printf', 'tr', 'cut', 'seq'])
const PATTERN_FIRST = new Set(['grep', 'egrep', 'fgrep', 'sed', 'awk', 'jq'])
/** These list names or state, never contents. */
const NAMES_ONLY = new Set(['ls', 'stat', 'du', 'df', 'find', 'docker', 'systemctl', 'pm2', 'readlink', 'realpath', 'basename', 'dirname'])

function touchesSecrets(program: string, args: string[]): boolean {
  if (TEXT_ONLY.has(program) || NAMES_ONLY.has(program)) return false
  let rest = args
  if (PATTERN_FIRST.has(program) && !args.some((a) => /^(-[a-zA-Z]*[ef]|--(regexp|file))/.test(a))) {
    const at = args.findIndex((a) => !a.startsWith('-'))
    rest = args.filter((_, i) => i !== at)
  }
  return rest.some((a) => SENSITIVE.test(a))
}

const MAX_DEPTH = 3

function isReadOnlyArgv(argv: string[], depth: number): boolean {
  if (!argv.length || depth > MAX_DEPTH) return false
  const program = argv[0].replace(/^\/(usr\/)?s?bin\//, '')
  const args = argv.slice(1)
  if (program === 'docker') return docker(depth)(args)
  if (program === 'sh' || program === 'bash') return shellC(depth)(args)
  const check = Object.hasOwn(PROGRAMS, program) ? PROGRAMS[program] : undefined
  return !!check && check(args) && !touchesSecrets(program, args)
}

function isReadOnlyScript(script: string, depth: number): boolean {
  const parts = splitShell(script)
  if (parts.unbalancedQuotes || parts.complex.some((c) => c !== 'multiple lines') || !parts.segments.length) return false
  return parts.segments.every((s) => isReadOnlySegment(s, depth))
}

/** True when this single command (no `;`, `|`, `&&`) certainly only reads. */
export function isReadOnlySegment(segment: string, depth = 0): boolean {
  const tokens = tokenize(segment)
  if (!tokens?.length) return false
  // A wildcard can expand to a file called "-delete", or hide which file is read: allow it only for *.log style names.
  if (tokens.some((t) => t.glob && !/^[\w./][\w./-]*\*?[\w.-]*\.(log|conf)(\.?\*)?$/.test(t.text))) return false
  return isReadOnlyArgv(
    tokens.map((t) => t.text),
    depth
  )
}
