import { z } from 'zod'
import { COMMAND_SIGNS } from './settings.ts'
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

/**
 * 只驗 `PreToolUse` 與 `Stop`，也就是 helm 唯二會寫進去的兩個事件。
 *
 * `settings.ts` 為 Claude Code 那一側逐字寫過這條教訓：每個事件都驗一遍的
 * 話，一個 helm 沒見過的 hook 形狀（`{ type: 'prompt' }` 今天就存在）會擋掉
 * 所有人的安裝，而那還是一個 helm 根本不會去動的鍵。Codex 這一側的後果更
 * 重：install 被拒、uninstall 也被拒（已經裝上去的 hook 永遠拿不掉），而
 * doctor 會說「沒有安裝，跑 helm install」，跑了又被拒。
 */
const EventSchema = z.array(HookGroupSchema)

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

/**
 * 整份 `hooks.json`。
 *
 * 刻意只到 `Record<string, unknown>` 為止：helm 只認得 `hooks` 底下那兩個
 * 事件，頂層的 `$schema`、`version` 與其他事件都是原樣帶過去的，把它們宣告
 * 成已知形狀會是謊。
 */
export type CodexConfig = Record<string, unknown>

export type AddCodexHookResult =
  | { kind: 'updated'; config: CodexConfig }
  | { kind: 'unchanged'; config: CodexConfig }
  | { kind: 'refused'; reason: string }

/** helm 只裝這兩個。PostToolUse 對狀態判定沒有貢獻，SessionEnd 實測不觸發。 */
const EVENTS = ['PreToolUse', 'Stop'] as const

type HelmEvent = typeof EVENTS[number]

/**
 * 加進去的那一筆長什麼樣。
 *
 * `async: true` 的理由與 Claude Code 那邊相同：這個 hook 跑在每一次工具
 * 呼叫之前，絕不能擋住它。實測每次 15.5 ms（規格 §2.9）。
 *
 * `PreToolUse` 需要 matcher，`.*` 表示每個工具都要。`Stop` 沒有工具可以
 * 配對，帶 matcher 會讓它永遠不匹配。
 *
 * `statusMessage` 是 Codex 執行這個 hook 時顯示的字，helm 寫著它是為了讓
 * 使用者在 Codex 裡看得出這一筆是誰的。它是附加證據，不是身分：認自己那
 * 一筆看的是 `isHelmGroup` 那組指令指紋。
 */
function helmGroup(event: HelmEvent, command: string): CodexHookGroup {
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
 * 指紋與 Claude Code 那一側共用同一組 `COMMAND_SIGNS` 加 `HOOK_MARKER`，
 * 全是 `buildHookCommand` 寫出來的指令本來就有的東西。曾經改認
 * `statusMessage === 'helm'`，那是 helm 自己發明的裝飾欄位：使用者手動整理
 * hooks.json 時把它拿掉，uninstall 就會留下一個還在寫 `~/.helm/live` 的活
 * hook，而下一次 install 會再加一筆重複的。
 *
 * 只看標記字串也不行：一個問「helm 在收集嗎」的稽核腳本會被當成我們的然後
 * 被刪掉，所以指令的開頭與每一段指紋都要對得上。
 *
 * 這裡不要求 `matcher`：`PreToolUse` 是 `.*` 而 `Stop` 根本不帶。
 */
function isHelmGroup(group: unknown): boolean {
  if (!isRecord(group)) return false
  const hooks = group['hooks']
  if (!Array.isArray(hooks) || hooks.length !== 1) return false
  const entry = hooks[0]
  if (!isRecord(entry) || entry['type'] !== 'command') return false
  const command = entry['command']
  if (typeof command !== 'string') return false
  return command.startsWith(COMMAND_SIGNS[0])
    && COMMAND_SIGNS.every((sign) => command.includes(sign))
    && command.includes(HOOK_MARKER)
}

/**
 * 加進去 helm 自己那兩筆，其餘一個位元組都不動。
 *
 * 合併是從原物件 spread 出來的，換掉的只有 `hooks` 底下那兩個事件鍵。
 * 這個檔案是使用者的，而 `install` 對使用者說的是「其餘設定未動」：曾經整
 * 份重建成 `{ hooks: next }`，頂層的 `$schema` 與 `version` 就這樣靜默消失，
 * 而且那時連備份都沒有。`settings.ts` 的 `addHelmHook` 為 Claude Code 那一
 * 側寫過同一句話：never rewrites the file wholesale。
 */
export function addHelmCodexHooks(config: unknown, command: string): AddCodexHookResult {
  const read = readConfig(config)
  if (read.kind === 'refused') return read

  const nextHooks: Record<string, unknown> = { ...read.hooks }
  let changed = false
  for (const event of EVENTS) {
    const groups: CodexHookGroup[] = read.known[event]
    const mine = groups.findIndex(isHelmGroup)
    const wanted = helmGroup(event, command)
    if (mine === -1) {
      nextHooks[event] = [...groups, wanted]
      changed = true
      continue
    }
    // 已經有一筆是我們的。指令一樣就什麼都不做，不一樣就換掉原地那一筆，
    // 不要再加一筆，也不要把它搬到陣列尾巴去動到使用者那幾筆的順序：
    // repo 搬過位置或換過 Node 版本時會走到這裡。
    if (groups[mine]?.hooks[0]?.command !== command) {
      nextHooks[event] = groups.map((g, i) => (i === mine ? wanted : g))
      changed = true
    }
  }

  const next: CodexConfig = { ...read.base, hooks: nextHooks }
  return changed ? { kind: 'updated', config: next } : { kind: 'unchanged', config: next }
}

export type RemoveCodexHookResult =
  | { kind: 'ok'; config: CodexConfig }
  | { kind: 'refused'; reason: string }

/**
 * 拿掉 helm 自己那幾筆，其餘原樣送回去。
 *
 * 每個事件都掃，不只那兩個：一份被使用者搬到 `PostToolUse` 的複本仍然是一個
 * 還在寫 `~/.helm/live` 的活 hook，留著它是 uninstall 唯一不能犯的錯。但掃描
 * 不等於驗證，看不懂的事件原樣帶過（`settings.ts` 的 `removeHelmHook` 同樣
 * 這麼做），因為在這裡拒絕等於讓使用者永遠拿不掉已經裝上去的 hook。
 *
 * 看不懂整份設定（頂層或 `hooks` 不是物件）時回 `refused` 而不是一份看起來
 * 正常的空設定：呼叫端拿到手上會分辨不出「不動」與「動完是空的」，接上磁碟
 * 寫入之後就是把使用者原本的內容整份覆寫掉。
 */
export function removeHelmCodexHooks(config: unknown): RemoveCodexHookResult {
  const read = readBase(config)
  if (read.kind === 'refused') return read
  // 沒有我們的東西就什麼都不要動。下面會把空掉的事件鍵收掉，那在「helm 把
  // 它清空的」時候是對的，在「使用者本來就寫著一個空陣列」的時候是錯的。
  if (!hasHelmCodexHook(config)) return { kind: 'ok', config: read.base }

  const nextHooks = Object.fromEntries(
    Object.entries(read.hooks).flatMap(([event, groups]) => {
      if (!Array.isArray(groups)) return [[event, groups] as const]
      const kept = groups.filter((g) => !isHelmGroup(g))
      // 空掉的事件鍵一起收掉，否則移除之後會留下 `"Stop": []` 這種殘骸。
      return kept.length === 0 ? [] : [[event, kept] as const]
    }),
  )
  // 這裡刻意不比照 `settings.ts` 把空掉的 `hooks` 一起拿掉。那一項（uninstall
  // 留下 `{ "hooks": {} }`）在這一輪的審查裡被列為之後再處理，改掉會超出範圍。
  return { kind: 'ok', config: { ...read.base, hooks: nextHooks } }
}

/** 每個事件都看，理由與 `removeHelmCodexHooks` 相同：搬過位置的複本也算。 */
export function hasHelmCodexHook(config: unknown): boolean {
  if (!isRecord(config)) return false
  const hooks = config['hooks']
  if (!isRecord(hooks)) return false
  return Object.values(hooks).some((groups) => Array.isArray(groups) && groups.some(isHelmGroup))
}

type BaseResult =
  | { kind: 'ok'; base: CodexConfig; hooks: Record<string, unknown> }
  | { kind: 'refused'; reason: string }

/**
 * 整份設定拆成「頂層」與「hooks 那一層」，兩層都保留原物件。
 *
 * 這裡只擋合不進去的形狀，不看任何一個事件的內容。
 */
function readBase(config: unknown): BaseResult {
  if (config === undefined || config === null) return { kind: 'ok', base: {}, hooks: {} }
  if (!isRecord(config)) return { kind: 'refused', reason: 'hooks.json 的頂層不是物件' }
  const raw = config['hooks']
  if (raw === undefined) return { kind: 'ok', base: config, hooks: {} }
  if (!isRecord(raw)) return { kind: 'refused', reason: 'hooks 不是物件' }
  return { kind: 'ok', base: config, hooks: raw }
}

type ReadResult =
  | {
    kind: 'ok'
    base: CodexConfig
    hooks: Record<string, unknown>
    known: Record<HelmEvent, CodexHookGroup[]>
  }
  | { kind: 'refused'; reason: string }

/** `readBase` 再加上 helm 會寫進去那兩個事件的驗證，寫入路徑專用。 */
function readConfig(config: unknown): ReadResult {
  const read = readBase(config)
  if (read.kind === 'refused') return read

  const known: Record<HelmEvent, CodexHookGroup[]> = { PreToolUse: [], Stop: [] }
  for (const event of EVENTS) {
    const value = read.hooks[event]
    if (value === undefined) continue
    const parsed = EventSchema.safeParse(value)
    if (!parsed.success) return { kind: 'refused', reason: `${event} 不是我們認得的形狀` }
    known[event] = parsed.data as CodexHookGroup[]
  }
  return { kind: 'ok', base: read.base, hooks: read.hooks, known }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}
