/**
 * The first positional argument, with `--` honoured as the end-of-flags
 * marker. Without it a project literally named `--evil` — legal on APFS — can
 * never be passed to a command: it is skipped as a flag, the command prints
 * usage, and the caller gets no useful result.
 */
export function firstPositional(argv: readonly string[]): string | undefined {
  const end = argv.indexOf('--')
  if (end !== -1) return argv[end + 1]
  return argv.find((a) => !a.startsWith('--'))
}
