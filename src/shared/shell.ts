/** Splits shell command lines for the policy engine. Pure text analysis: nothing is executed. */

// ---------------------------------------------------------------- shell splitting
export interface ShellParts {
  /** Commands separated by `;` `&&` `||` `|` (quotes respected). */
  segments: string[]
  /** Shell features a text policy cannot verify (command substitution, redirects, background jobs, ...). */
  complex: string[]
  hasPipe: boolean
  hasChain: boolean
  unbalancedQuotes: boolean
}

const SAFE_REDIRECTS = /\s(2>&1|1>&2|>\/dev\/null|2>\/dev\/null|&>\/dev\/null|<\/dev\/null)(?=[\s;|&)]|$)/g

/** Splits a command line into segments while watching for constructs that make it unverifiable. */
export function splitShell(input: string): ShellParts {
  // harmless redirections are removed first so `cmd 2>&1` is not flagged
  const cmd = ` ${input.trim()} `.replace(SAFE_REDIRECTS, ' ').trim()
  const complex = new Set<string>()
  const segments: string[] = []
  let cur = ''
  let quote: '' | "'" | '"' = ''
  let hasPipe = false
  let hasChain = false
  const push = (): void => {
    if (cur.trim()) segments.push(cur.trim())
    cur = ''
  }

  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]
    const n = cmd[i + 1]
    if (quote === "'") {
      if (c === "'") quote = ''
      cur += c
      continue
    }
    if (quote === '"') {
      if (c === '\\' && n !== undefined) {
        cur += c + n
        i++
        continue
      }
      if (c === '"') quote = ''
      else if (c === '`' || (c === '$' && (n === '(' || n === '{'))) complex.add('command substitution')
      cur += c
      continue
    }
    // ---- outside quotes
    if (c === '\\') {
      if (n === '\n') complex.add('line continuation')
      cur += c + (n ?? '')
      i++
      continue
    }
    if (c === "'" || c === '"') {
      quote = c
      cur += c
      continue
    }
    // A comment hides quotes from the shell but not from this parser (`ls # '` + newline + `reboot`), so never trust one.
    if (c === '#' && (i === 0 || /[\s;|&()]/.test(cmd[i - 1]))) complex.add('comment')
    if (c === '`') complex.add('command substitution')
    if (c === '$' && (n === '(' || n === '{' || n === "'" || n === '"'))
      complex.add(n === '(' || n === '{' ? 'command substitution' : 'ANSI-C quoting')
    if ((c === '<' || c === '>') && n === '(') complex.add('process substitution')
    if (c === '>' || c === '<') complex.add('redirection')
    if (c === '\n' || c === '\r') {
      complex.add('multiple lines')
      hasChain = true
      push()
      continue
    }
    if (c === ';') {
      hasChain = true
      push()
      continue
    }
    if (c === '&') {
      if (n === '&') {
        hasChain = true
        i++
        push()
      } else {
        complex.add('background job')
        push()
      }
      continue
    }
    if (c === '|') {
      if (n === '|') {
        hasChain = true
        i++
      } else hasPipe = true
      push()
      continue
    }
    cur += c
  }
  push()
  return { segments, complex: [...complex], hasPipe, hasChain, unbalancedQuotes: quote !== '' }
}

/** Makes any text one literal shell word. */
export const quoteWord = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`
