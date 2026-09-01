import { z } from 'zod'
import { HOOK_MARKER } from './snippet.ts'

/**
 * `~/.codex/hooks.json` 裡我們看得懂的那一部分。
 *
 * 形狀取自實測（規格 §2.2 與使用者既有的設定）：事件名稱是 PascalCase，
 * 每個事件是一個陣列，每個元素有選用的 `matcher` 與一個 `hooks` 陣列。
 * `passthrough` 讓使用者設定裡我們不認識的欄位原樣留著。
 */
const HookEntrySchema = z.object({
  type: z.string(),
  command: z.string(),
}).passthrough()

const HookGroupSchema = z.object({
  matcher: z.string().optional(),
  hooks: z.array(HookEntrySchema),
}).passthrough()

export interface CodexHookEntry {
  type: string
  command: string
  async?: boolean
  statusMessage?: string
}

export interface CodexHookGroup {
  matcher?: string
  hooks: CodexHookEntry[]
}

export interface CodexHooksFile {
  hooks: Record<string, CodexHookGroup[]>
}

export type AddCodexHookResult =
  | { kind: 'updated'; config: CodexHooksFile }
  | { kind: 'unchanged'; config: CodexHooksFile }
  | { kind: 'refused'; reason: string }

/** helm 只裝這兩個。PostToolUse 對狀態判定沒有貢獻，SessionEnd 實測不觸發。 */
const EVENTS = ['PreToolUse', 'Stop'] as const

/**
 * 加進去的那一筆長什麼樣。
 *
 * `async: true` 的理由與 Claude Code 那邊相同：這個 hook 跑在每一次工具
 * 呼叫之前，絕不能擋住它。實測每次 15.5 ms（規格 §2.9）。
 *
 * `PreToolUse` 需要 matcher，`.*` 表示每個工具都要。`Stop` 沒有工具可以
 * 配對，帶 matcher 會讓它永遠不匹配。
 */
function helmGroup(event: string, command: string): CodexHookGroup {
  const entry: CodexHookEntry = {
    type: 'command',
    command,
    async: true,
    statusMessage: 'helm',
  }
  return event === 'PreToolUse' ? { matcher: '.*', hooks: [entry] } : { hooks: [entry] }
}

/**
 * 一個 group 是不是 helm 自己裝的。
 *
 * 只認「結構上是我們寫的那個形狀，而且指令帶著標記」。單看標記字串會把
 * 一個問「helm 在收集嗎」的稽核腳本誤判成我們的然後刪掉它，`snippet.ts`
 * 的註解為 Claude Code 那邊寫過同一件事。
 */
function isHelmGroup(group: CodexHookGroup): boolean {
  return group.hooks.length === 1
    && group.hooks[0]?.type === 'command'
    && group.hooks[0].command.includes(`# ${HOOK_MARKER}`)
    && group.hooks[0].statusMessage === 'helm'
}

export function addHelmCodexHooks(config: unknown, command: string): AddCodexHookResult {
  const parsed = readConfig(config)
  if (parsed.kind === 'refused') return parsed

  const next: Record<string, CodexHookGroup[]> = {}
  let changed = false
  for (const [event, groups] of Object.entries(parsed.hooks)) {
    next[event] = [...groups]
  }

  for (const event of EVENTS) {
    const groups = next[event] ?? []
    const mine = groups.findIndex(isHelmGroup)
    const wanted = helmGroup(event, command)
    if (mine === -1) {
      next[event] = [...groups, wanted]
      changed = true
      continue
    }
    // 已經有一筆是我們的。指令一樣就什麼都不做，不一樣就換掉那一筆，
    // 不要再加一筆：repo 搬過位置或換過 Node 版本時會走到這裡。
    if (groups[mine]?.hooks[0]?.command !== command) {
      next[event] = groups.map((g, i) => (i === mine ? wanted : g))
      changed = true
    }
  }

  const result = { hooks: next }
  return changed ? { kind: 'updated', config: result } : { kind: 'unchanged', config: result }
}

export type RemoveCodexHookResult =
  | { kind: 'ok'; config: CodexHooksFile }
  | { kind: 'refused'; reason: string }

export function removeHelmCodexHooks(config: unknown): RemoveCodexHookResult {
  const parsed = readConfig(config)
  // 看不懂的設定不動它，而且要讓呼叫端分辨得出「不動」跟「動完之後是空的」
  // 這兩件事不一樣：回傳型別帶上 refused，不能只回一份看起來正常的空設定，
  // 否則未來接上磁碟寫入的呼叫端會把使用者原本的內容整份覆寫掉。
  if (parsed.kind === 'refused') return parsed

  const next: Record<string, CodexHookGroup[]> = {}
  for (const [event, groups] of Object.entries(parsed.hooks)) {
    const kept = groups.filter((g) => !isHelmGroup(g))
    // 空掉的事件鍵一起收掉，否則移除之後會留下 `"Stop": []` 這種殘骸。
    if (kept.length > 0) next[event] = kept
  }
  return { kind: 'ok', config: { hooks: next } }
}

export function hasHelmCodexHook(config: unknown): boolean {
  const parsed = readConfig(config)
  if (parsed.kind === 'refused') return false
  return Object.values(parsed.hooks).some((groups) => groups.some(isHelmGroup))
}

type ReadResult =
  | { kind: 'ok'; hooks: Record<string, CodexHookGroup[]> }
  | { kind: 'refused'; reason: string }

function readConfig(config: unknown): ReadResult {
  if (config === undefined || config === null) return { kind: 'ok', hooks: {} }
  if (typeof config !== 'object' || Array.isArray(config)) {
    return { kind: 'refused', reason: 'hooks.json 的頂層不是物件' }
  }
  const raw = (config as Record<string, unknown>)['hooks']
  if (raw === undefined) return { kind: 'ok', hooks: {} }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { kind: 'refused', reason: 'hooks 不是物件' }
  }

  const hooks: Record<string, CodexHookGroup[]> = {}
  for (const [event, value] of Object.entries(raw as Record<string, unknown>)) {
    const parsed = z.array(HookGroupSchema).safeParse(value)
    if (!parsed.success) {
      return { kind: 'refused', reason: `${event} 不是我們認得的形狀` }
    }
    hooks[event] = parsed.data as CodexHookGroup[]
  }
  return { kind: 'ok', hooks }
}
