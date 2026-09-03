/**
 * The absolute paths a generated artefact depends on at run time.
 *
 * Every script helm writes, such as the hook command and the wrapper, consists
 * of a couple of lines that hand off to something else. Checking that those
 * *files* exist says nothing about whether they can run: a wrapper whose
 * pinned Node was deleted by a version manager, or whose entry point moved,
 * fails at exec time. The hook stops recording, and `helm doctor` reports
 * green checks because it only ever looked at the files helm wrote.
 *
 * Everything helm emits is shell-single-quoted, which is what makes this
 * recoverable: `'…'` has no escape sequences inside except the `'\''`
 * idiom that `shellQuote` produces.
 */
export function referencedPaths(script: string): string[] {
  const found: string[] = []
  for (const raw of singleQuoted(script)) {
    // Arguments like 'status' and '--json' go through the same quoting; only
    // absolute paths name something that has to exist on disk.
    if (!raw.startsWith('/')) continue
    if (!found.includes(raw)) found.push(raw)
  }
  return found
}

/**
 * Walks the string rather than using one regex, because `'\''` — a quote
 * closed, an escaped quote, a quote reopened — has to rejoin into one value.
 */
function singleQuoted(script: string): string[] {
  const out: string[] = []
  let i = 0
  while (i < script.length) {
    if (script[i] !== "'") {
      i++
      continue
    }
    let value = ''
    i++
    while (i < script.length) {
      if (script[i] !== "'") {
        value += script[i]
        i++
        continue
      }
      // Closing quote. `'\''` means the value continues with a literal quote.
      if (script.startsWith(`'\\''`, i)) {
        value += "'"
        i += 4
        continue
      }
      i++
      break
    }
    out.push(value)
  }
  return out
}
