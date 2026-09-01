import { z } from 'zod'
import { HOOK_MARKER } from './snippet.ts'

const HookEntry = z.object({ type: z.string(), command: z.string() }).passthrough()
const HookGroup = z.object({
  matcher: z.string().optional(),
  hooks: z.array(HookEntry).default([]),
}).passthrough()

/**
 * Only `PreToolUse` is validated, and only because helm writes into it.
 * Validating every event would let a hook shape helm has never heard of —
 * `{ type: 'prompt' }` exists today, and more will follow — block install for
 * everyone, over a key helm does not touch.
 */
const PreToolUseSchema = z.array(HookGroup)

/**
 * Structural fingerprints of what `buildHookCommand` emits. The interpreter is
 * now an absolute path that varies per machine and changes on a Node upgrade,
 * so it cannot be part of the match — but `record.mjs` and the marker together
 * are specific enough that nothing else is mistaken for helm's own entry.
 *
 * 匯出給 `codex-hooks.ts` 用。兩家的 hook 指令是同一個 `buildHookCommand`
 * 產出來的，所以「哪一筆是 helm 自己的」也必須是同一組指紋：Codex 那一側
 * 曾經改認 `statusMessage`，那是 helm 自己加的裝飾欄位，使用者手動整理
 * hooks.json 時把它拿掉，helm 就認不得自己那一筆了。
 */
export const COMMAND_SIGNS = ['exec ', '--no-warnings ', 'record.mjs'] as const

type Settings = Record<string, unknown>

const DESCRIPTION = 'helm —— 記錄此刻正在執行的工具'

/**
 * What `addHelmHook` did, said out loud.
 *
 * "Nothing changed" has two causes and only one is a problem: an unfamiliar
 * shape (refuse) versus the identical hook already being installed (fine, and
 * the common case for a repeat install). Inferring the difference afterwards
 * from `hasHelmHook` got it wrong in exactly one combination — hook present
 * *and* an unfamiliar neighbour — where install reported success having
 * changed nothing, leaving the command pointing at a moved repo.
 */
export type AddHookResult =
  | { kind: 'updated'; settings: Settings }
  | { kind: 'unchanged'; settings: Settings }
  | { kind: 'refused'; reason: string }

/**
 * Adds exactly one entry, and never rewrites the file wholesale. This is the
 * user's own configuration, already carrying a plugin's worth of setup; the
 * only acceptable footprint is one entry that `removeHelmHook` can take back
 * out again leaving no trace.
 *
 * Refuses when `hooks.PreToolUse` is not the shape we understand — writing
 * into something we cannot parse would destroy configuration the user
 * maintains by hand.
 */
export function addHelmHook(settings: unknown, command: string): AddHookResult {
  const base = asRecord(settings)
  const hooks = base['hooks'] === undefined ? {} : base['hooks']
  if (!isRecord(hooks)) return { kind: 'refused', reason: 'hooks 不是物件' }
  const existing = hooks['PreToolUse'] === undefined ? [] : hooks['PreToolUse']
  if (!PreToolUseSchema.safeParse(existing).success) {
    return { kind: 'refused', reason: 'hooks.PreToolUse 不是預期的形狀' }
  }

  const next: Settings = {
    ...base,
    hooks: {
      ...hooks,
      PreToolUse: [
        // Filtering first makes a repeat install an update rather than a
        // duplicate — the command string changes whenever the repo moves.
        ...(existing as unknown[]).filter((g) => !isHelmGroup(g)),
        {
          matcher: '*',
          // Async because this hook only ever records — it never inspects or
          // vetoes the tool call. Claude Code runs async hooks in the
          // background where they cannot block tool execution, which is what
          // keeps the recorder's ~190 ms spawn off the user's critical path.
          hooks: [{ type: 'command', command, async: true }],
          description: DESCRIPTION,
        },
      ],
    },
  }
  return JSON.stringify(next) === JSON.stringify(base)
    ? { kind: 'unchanged', settings: base }
    : { kind: 'updated', settings: next }
}

/**
 * Leaves the file exactly as it was before install. An empty event array or an
 * empty `hooks` object would be residue, and residue is how "uninstall"
 * quietly becomes "mostly uninstall".
 *
 * Every event is scanned, not just `PreToolUse`: a copy someone moved to
 * `PostToolUse` by hand is still a live hook writing into ~/.helm/live, and
 * leaving it behind is the one thing uninstall must never do.
 */
export function removeHelmHook(settings: unknown): Settings {
  const base = asRecord(settings)
  const hooks = base['hooks']
  if (!isRecord(hooks)) return base
  // Nothing of ours to take out means nothing to tidy up either. The pruning
  // below removes event arrays that end up empty, which is right when helm
  // emptied them and wrong when the user's own `hooks: {}` was already there.
  if (!hasHelmHook(base)) return base

  const nextHooks = Object.fromEntries(
    Object.entries(hooks).flatMap(([event, groups]) => {
      if (!Array.isArray(groups)) return [[event, groups] as const]
      const kept = groups.filter((g) => !isHelmGroup(g))
      return kept.length === 0 ? [] : [[event, kept] as const]
    }),
  )
  if (JSON.stringify(nextHooks) === JSON.stringify(hooks)) return base
  return Object.keys(nextHooks).length > 0
    ? { ...base, hooks: nextHooks }
    : omit(base, 'hooks')
}

/**
 * The command helm actually has installed, so its dependencies can be checked
 * against the machine rather than against what install intended to write.
 */
export function helmHookCommand(settings: unknown): string | null {
  const hooks = asRecord(settings)['hooks']
  if (!isRecord(hooks)) return null
  for (const groups of Object.values(hooks)) {
    if (!Array.isArray(groups)) continue
    const group = groups.find(isHelmGroup)
    if (isRecord(group) && Array.isArray(group['hooks'])) {
      const entry = group['hooks'][0]
      if (isRecord(entry) && typeof entry['command'] === 'string') return entry['command']
    }
  }
  return null
}

export function hasHelmHook(settings: unknown): boolean {
  const hooks = asRecord(settings)['hooks']
  if (!isRecord(hooks)) return false
  return Object.values(hooks).some((groups) => Array.isArray(groups) && groups.some(isHelmGroup))
}

/**
 * Identified by shape, not by a substring of the whole group. Matching on
 * "this JSON mentions HELM_LIVE_MARKER anywhere" would silently delete a
 * third-party hook that merely asks whether helm is installed — a very
 * reasonable thing for an audit script to do, and unrecoverable once
 * uninstall has run.
 *
 * The marker is still required, so a group helm did not write is never
 * touched even if it happens to share the shape.
 */
function isHelmGroup(group: unknown): boolean {
  if (!isRecord(group) || group['matcher'] !== '*') return false
  const hooks = group['hooks']
  if (!Array.isArray(hooks) || hooks.length !== 1) return false
  const entry = hooks[0]
  if (!isRecord(entry) || typeof entry['command'] !== 'string') return false
  const command = entry['command']
  return command.startsWith(COMMAND_SIGNS[0])
    && COMMAND_SIGNS.every((sign) => command.includes(sign))
    && command.includes(HOOK_MARKER)
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function asRecord(v: unknown): Settings {
  return isRecord(v) ? v : {}
}

function omit(obj: Record<string, unknown>, key: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([k]) => k !== key))
}
