# Codex hook 判定 實作計畫

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 讓裝了 hook 的機器上，Codex 的「此刻在跑什麼」與「跑完了」達到與 Claude Code 相同的信心層級。

**Architecture:** 兩層判定並存，不是取代。既有的 `record.mjs` 擴充成能分辨事件與來源，Codex 的 hook 裝在 user 層級的 `~/.codex/hooks.json`，寫出的 marker 與 Claude Code 共用 `~/.helm/live/`。Codex adapter 讀得到 marker 時給高信心，讀不到時走現在那套 cwd 比對加 mtime 的推論，結果與這次改動之前逐項相同。

**Tech Stack:** Node 24、TypeScript（`.ts` 直接執行，無 build step）、`node --test`、zod。hook 本體是無 import 的 `.mjs`。

**Spec:** `docs/superpowers/specs/2026-08-31-codex-hook-design.md`

## Global Constraints

- 不新增 npm 依賴。
- `npm test` 只做 type stripping，**不檢查型別**。每個 task 的驗證步驟都要跑 `npm run typecheck`，只跑 `npm test` 會讓漏傳參數靜靜通過。
- 測試絕不碰真實資料。`npm test` 已帶 `HELM_NO_REAL_PREFS=1`；需要真實檔案的 fixture 寫到 `/private/var/tmp`，不要用 `/tmp`（`include.ts` 會排除它），更不要寫 `~/.claude` 或 `~/.codex`。
- hook 本體維持無 import 的 `.mjs`。實測：Codex 這邊每次工具呼叫多 15.5 ms（中位），Claude Code 那邊 21 ms，後者高是因為 `.ts` 每次要 type stripping。
- hook 以 `async` 安裝、永遠不擋工具呼叫、任何路徑都 exit 0、寫入用 temp 加 rename。
- 不可變更新：用 spread 產生新物件，不要就地改。
- commit message 用 `<type>: <描述>`，type 為 feat／fix／refactor／test／docs／chore。
- 程式碼註解與 commit message 用繁體中文台灣用語。不要用破折號 `——` 接補充說明，改用冒號、括號或分成兩句。
- 本計畫**不含** app-server 協定、`codex queue` 的送訊息能力、以及 Gemini 等其他 CLI 的 adapter。規格 §3 列為非目標。

---

## 規格已經量過的事實，實作要照著做

以下每一條都有實跑證據（規格 §2），不要重新推測：

| 事實 | 出處 | 對實作的意義 |
|---|---|---|
| Codex hook payload 的 `tool_name` 與 `tool_input` 與 Claude Code 同名同義 | §2.2 | `record.mjs` 的 `summaryOf` 不必改 |
| Codex session id 是 UUIDv7（`01a05aa8-8db6-7b81-…`） | §2.2 | 符合 `record.mjs` 既有的 `SESSION_ID` 正則，不必放寬 |
| `~/.codex/hooks.json` 是 user 層級，裝一次全機器生效 | §2.7 | 安裝只寫這一個檔案 |
| user 層級與專案層級是相加 | §2.7 | 不必處理與使用者既有設定的衝突 |
| `Stop` 是一個 turn 結束，不是 session 結束，帶 `last_assistant_message` | §2.8 | 它判「這一輪跑完了、在等你」，不判「session 收了」 |
| `SessionEnd` 不觸發 | §2.8 | 不要裝這個事件 |
| `codex exec` 不執行 hook | §2.4 | 程式跑的 session 永遠停在低信心，這是已知限制不是 bug |

---

## 檔案結構

新增：

| 檔案 | 負責 |
| --- | --- |
| `src/hook/codex-hooks.ts` | `~/.codex/hooks.json` 的讀取、加入 helm 那幾筆、移除 helm 那幾筆 |
| `src/hook/codex-hooks.test.ts` | 上者的測試 |

修改：

| 檔案 | 改什麼 |
| --- | --- |
| `src/hook/record.mjs` | 加 adapter 參數與事件分支，marker 多三個欄位 |
| `src/reconcile/live.ts` | schema 與回傳型別跟上新欄位 |
| `src/types.ts` | `LiveMarker` 加三個欄位 |
| `src/hook/install.ts` | `apply` 多裝 Codex hook，`uninstallHook` 收回 |
| `src/adapters/codex/discover.ts` | 有 marker 走高信心，沒有走現有推論 |
| `src/hook/health.ts` | 多一項 Codex hook 的檢查 |

---

## Task 1: record.mjs 分辨事件與來源

**Files:**
- Modify: `src/hook/record.mjs`
- Test: `src/reconcile/live.test.ts`（既有檔案，會實跑這個腳本）

**Interfaces:**
- Consumes: 無
- Produces: `record.mjs` 的 argv 變成 `<liveDir> <errorsLog> <adapter>`；marker 的 JSON 多三個欄位 `adapter`、`kind`、`transcriptPath`，`Stop` 事件另外寫 `lastMessage`

- [ ] **Step 1: 讀既有的測試，確認它怎麼實跑這個腳本**

Run: `grep -n "record.mjs\|spawnSync\|execFileSync" src/reconcile/live.test.ts | head -10`

那個檔案的註解說明了它存在的理由：marker 的形狀寫在兩個地方（`record.mjs` 與 `live.ts`），這條測試實跑腳本再餵給真的讀取端，讓兩者不會靜默走岔。你加的欄位要同時通過這條測試。

- [ ] **Step 2: 寫失敗的測試**

在 `src/reconcile/live.test.ts` 末尾加。既有的輔助函式與 import 沿用該檔案原有的，先讀過再動手：

```ts
test('Codex 的 PreToolUse 事件寫出帶 adapter 的 marker', () => {
  const dir = tempLiveDir()
  const payload = JSON.stringify({
    session_id: '01a05aa8-8db6-7b81-92d7-dd7a2d43f8ef',
    hook_event_name: 'PreToolUse',
    cwd: '/Users/someone/work/proj',
    transcript_path: '/Users/someone/.codex/sessions/2026/09/01/rollout-x.jsonl',
    tool_name: 'Bash',
    tool_input: { command: 'echo hello' },
  })
  runRecorder(dir, payload, 'codex')

  const marker = readLiveMarker(dir, '01a05aa8-8db6-7b81-92d7-dd7a2d43f8ef')
  assert.equal(marker?.adapter, 'codex')
  assert.equal(marker?.kind, 'running')
  assert.equal(marker?.toolName, 'Bash')
  assert.equal(marker?.summary, 'echo hello')
  assert.equal(marker?.transcriptPath, '/Users/someone/.codex/sessions/2026/09/01/rollout-x.jsonl')
})

test('Codex 的 Stop 事件寫出 kind 為 stopped 的 marker，帶最後一則回覆', () => {
  const dir = tempLiveDir()
  const payload = JSON.stringify({
    session_id: '01a05aa9-1be1-7350-8fbc-92c270f98de8',
    hook_event_name: 'Stop',
    cwd: '/Users/someone/work/proj',
    transcript_path: '/Users/someone/.codex/sessions/2026/09/01/rollout-y.jsonl',
    stop_hook_active: false,
    last_assistant_message: 'hello',
  })
  runRecorder(dir, payload, 'codex')

  const marker = readLiveMarker(dir, '01a05aa9-1be1-7350-8fbc-92c270f98de8')
  assert.equal(marker?.kind, 'stopped')
  assert.equal(marker?.lastMessage, 'hello')
  assert.equal(marker?.toolName, '')
})

test('沒有傳 adapter 時預設是 claude-code，舊的安裝不會壞', () => {
  const dir = tempLiveDir()
  const payload = JSON.stringify({
    session_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    tool_name: 'Bash',
    tool_input: { command: 'npm test' },
  })
  runRecorder(dir, payload)

  const marker = readLiveMarker(dir, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')
  assert.equal(marker?.adapter, 'claude-code')
  assert.equal(marker?.kind, 'running')
})

test('Claude Code 沒有 hook_event_name 時仍然算 running', () => {
  const dir = tempLiveDir()
  const payload = JSON.stringify({
    session_id: 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee',
    tool_name: 'Read',
    tool_input: { file_path: '/tmp/x.ts' },
  })
  runRecorder(dir, payload, 'claude-code')

  assert.equal(readLiveMarker(dir, 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee')?.kind, 'running')
})

test('lastMessage 有長度上限，一則超長回覆不會把 marker 撐大', () => {
  const dir = tempLiveDir()
  const payload = JSON.stringify({
    session_id: 'cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee',
    hook_event_name: 'Stop',
    last_assistant_message: 'x'.repeat(5000),
  })
  runRecorder(dir, payload, 'codex')

  const marker = readLiveMarker(dir, 'cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee')
  assert.ok((marker?.lastMessage ?? '').length <= 200)
})
```

`runRecorder(dir, payload, adapter?)` 是這個檔案既有的輔助函式，你要把它的簽章加上第三個選用參數並傳給腳本。先讀它現在長什麼樣再改。`tempLiveDir()` 同理。

- [ ] **Step 3: 跑測試確認它失敗**

Run: `node --test src/reconcile/live.test.ts`
Expected: FAIL，新加的幾條會因為 `marker.adapter` 是 undefined 而失敗

- [ ] **Step 4: 改 record.mjs**

三處改動。第一處，檔頭的註解要說明它現在服務兩家：

```js
// PreToolUse 與 Stop hook。跑在使用者機器上每一次工具呼叫之前。
//
// 兩家共用這一份：Claude Code 與 Codex 的 payload 在 `tool_name` 與
// `tool_input` 兩個欄位上同名同義（規格 §2.2 有實測的形狀），差別只在
// Codex 多給 `hook_event_name` 與 `transcript_path`。
```

第二處，`main()` 讀第三個參數並分辨事件：

```js
/** 呼叫端傳進來的來源。舊的安裝沒有這個參數，那時一定是 Claude Code。 */
const ADAPTERS = new Set(['claude-code', 'codex'])
/** 最後一則回覆只是拿來顯示的，與 summary 同一個上限。 */
const MAX_LAST_MESSAGE = 200

function main() {
  const [liveDir, errorsLog, adapterArg] = process.argv.slice(2)
  if (process.env.HELM_OFF === '1' || !liveDir) return

  const payload = parse(readStdin())
  if (payload === null) return

  const sessionId = payload.session_id
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return

  const adapter = ADAPTERS.has(adapterArg) ? adapterArg : 'claude-code'
  // Codex 的 Stop 是一個 turn 結束，不是 session 結束（規格 §2.8）。
  // Claude Code 那邊沒有這個欄位，一律當成 running。
  const stopped = payload.hook_event_name === 'Stop'

  writeAtomic(join(liveDir, `${sessionId}.json`), `${JSON.stringify({
    sessionId,
    ts: 0,
    adapter,
    kind: stopped ? 'stopped' : 'running',
    // Codex 直接給了它，Claude Code 沒有這個欄位。有的話讀取端就不必
    // 從 cwd 反推是哪一個 transcript。
    transcriptPath: trim(payload.transcript_path, MAX_PATH),
    toolName: stopped ? '' : trim(payload.tool_name, MAX_TOOL_NAME),
    summary: stopped ? '' : trim(summaryOf(payload.tool_input), MAX_SUMMARY),
    lastMessage: stopped ? trim(payload.last_assistant_message, MAX_LAST_MESSAGE) : '',
  })}\n`, errorsLog)
}
```

第三處，`MAX_PATH` 加進檔案上方既有那組常數旁邊：

```js
/** 路徑不該無限長，而這個值會被寫進每次工具呼叫都要重寫的檔案。 */
const MAX_PATH = 1024
```

- [ ] **Step 5: 跑測試**

Run: `node --test src/reconcile/live.test.ts`
Expected: 新加的五條會通過到「`marker.adapter` 讀得到」為止，但 `live.ts` 還沒認識新欄位，所以斷言 `kind`／`transcriptPath`／`lastMessage` 的那幾條仍然失敗。這是預期的，Task 2 補上。

- [ ] **Step 6: 型別檢查**

Run: `npm run typecheck`
Expected: 無錯誤（`record.mjs` 不受型別檢查，這一步是確認沒有誤改到 `.ts`）

- [ ] **Step 7: Commit**

```bash
git add src/hook/record.mjs src/reconcile/live.test.ts
git commit -m "feat: hook 分辨來源與事件，marker 帶上 adapter 與 kind"
```

---

## Task 2: live.ts 認識新欄位

**Files:**
- Modify: `src/reconcile/live.ts`
- Modify: `src/types.ts`
- Test: `src/reconcile/live.test.ts`（Task 1 已加的那五條，這一步讓它們全綠）

**Interfaces:**
- Consumes: Task 1 寫出的 marker JSON 形狀
- Produces: `LiveMarker` 多四個欄位 `adapter: 'claude-code' | 'codex'`、`kind: 'running' | 'stopped'`、`transcriptPath: string`、`lastMessage: string`

- [ ] **Step 1: 擴充 LiveMarker 型別**

`src/types.ts` 的 `LiveMarker` 介面加四個欄位，接在 `summary` 之後、`degraded` 之前：

```ts
  /** 哪一家 CLI 寫的。舊的 marker 沒有這個欄位，讀取端補 'claude-code'。 */
  adapter: 'claude-code' | 'codex'
  /**
   * `running` 是工具呼叫前寫的，`stopped` 是一個 turn 結束時寫的。
   *
   * Codex 的 Stop 事件是 turn 結束不是 session 結束（規格 §2.8），所以
   * `stopped` 的意思是「這一輪跑完了、在等你」，不是「這個 session 收了」。
   */
  kind: 'running' | 'stopped'
  /** Codex 直接給的 rollout 路徑。Claude Code 沒有，是空字串。 */
  transcriptPath: string
  /** Stop 事件帶的最後一則回覆。其餘情況是空字串。 */
  lastMessage: string
```

- [ ] **Step 2: 跑測試確認它失敗**

Run: `node --test src/reconcile/live.test.ts`
Expected: FAIL，`live.ts` 的回傳物件缺這四個欄位

- [ ] **Step 3: 改 live.ts 的 schema 與回傳**

schema 加四個欄位，全部有預設值，這樣舊的 marker 讀進來不會失敗：

```ts
const MAX_LAST_MESSAGE = 200
const MAX_PATH = 1024

const LiveSchema = z.object({
  sessionId: z.string().min(1),
  ts: z.number().default(0),
  toolName: z.string().default(''),
  summary: z.string().default(''),
  // 以下四個都有預設值：這次改動之前寫下的 marker 還躺在 ~/.helm/live 裡，
  // 它們沒有這些欄位，而那不該讓一個原本讀得到的 marker 變成 degraded。
  adapter: z.enum(['claude-code', 'codex']).default('claude-code'),
  kind: z.enum(['running', 'stopped']).default('running'),
  transcriptPath: z.string().default(''),
  lastMessage: z.string().default(''),
}).passthrough()
```

`parseBody` 的回傳型別與 `readLiveMarker` 的兩處回傳都要跟上。degraded 那條路徑（body 讀不到或 sessionId 對不上）要補上四個欄位的安全值：

```ts
  if (body === null || body.sessionId !== sessionId) {
    return {
      sessionId, ts, toolName: '', summary: '', degraded: true,
      // 讀不到 body 就不知道是哪一家寫的。'claude-code' 是這個欄位存在
      // 之前的唯一可能，猜它比猜 'codex' 安全：把 Codex 誤標成 Claude Code
      // 只是少一格資訊，反過來會讓一個沒有 hook 的 session 被當成有。
      adapter: 'claude-code', kind: 'running', transcriptPath: '', lastMessage: '',
    }
  }
  return {
    sessionId,
    ts,
    toolName: body.toolName,
    summary: body.summary.slice(0, MAX_SUMMARY),
    adapter: body.adapter,
    kind: body.kind,
    transcriptPath: body.transcriptPath.slice(0, MAX_PATH),
    lastMessage: body.lastMessage.slice(0, MAX_LAST_MESSAGE),
    degraded: false,
  }
```

- [ ] **Step 4: 跑測試**

Run: `node --test src/reconcile/live.test.ts && npm run typecheck`
Expected: PASS。型別檢查這一步會抓出所有建構 `LiveMarker` 的地方（測試的 fixture、`reconcile/lifecycle.ts` 的呼叫端），逐一補上新欄位。

- [ ] **Step 5: 跑全部測試確認沒有波及**

Run: `npm test`
Expected: 全綠。有失敗的話多半是某個測試 fixture 自己組了 `LiveMarker`，補欄位即可。

- [ ] **Step 6: Commit**

```bash
git add src/types.ts src/reconcile/live.ts src/reconcile/live.test.ts
git commit -m "feat: LiveMarker 帶上 adapter、kind 與 Codex 的 transcript 路徑"
```

---

## Task 3: `~/.codex/hooks.json` 的讀寫

**Files:**
- Create: `src/hook/codex-hooks.ts`
- Create: `src/hook/codex-hooks.test.ts`
- Modify: `src/hook/snippet.ts`（`buildHookCommand` 多一個 adapter 參數）

**Interfaces:**
- Consumes: `HOOK_MARKER`、`recorderPath()`、`shellQuote()`（`src/hook/snippet.ts`）
- Produces: `addHelmCodexHooks(config: unknown, command: string): AddCodexHookResult`、`removeHelmCodexHooks(config: unknown): CodexHooksFile`、`hasHelmCodexHook(config: unknown): boolean`、`type AddCodexHookResult = { kind: 'updated' | 'unchanged'; config: CodexHooksFile } | { kind: 'refused'; reason: string }`

- [ ] **Step 1: 先讓 `buildHookCommand` 能帶 adapter**

`src/hook/snippet.ts` 的 `buildHookCommand` 加第五個參數。**放在最後而且要有預設值**：這個專案踩過「加必填參數，`npm test` 全綠通過而型別錯誤沒被發現」的坑，預設值讓既有三個呼叫端不必同時改。

```ts
export function buildHookCommand(
  liveDir: string,
  errorsLog: string,
  recorder: string = recorderPath(),
  nodeBin: string = process.execPath,
  adapter: 'claude-code' | 'codex' = 'claude-code',
): string {
  return [
    `exec ${shellQuote(nodeBin)} --no-warnings ${shellQuote(recorder)}`,
    shellQuote(liveDir),
    shellQuote(errorsLog),
    shellQuote(adapter),
    `# ${HOOK_MARKER}`,
  ].join(' ')
}
```

在 `src/hook/snippet.test.ts` 加兩條：

```ts
test('預設不帶 adapter 時產生的指令以 claude-code 結尾', () => {
  const cmd = buildHookCommand('/live', '/err.log', '/rec.mjs', '/bin/node')
  assert.match(cmd, /'claude-code' # HELM_LIVE_MARKER$/)
})

test('指定 codex 時 adapter 參數傳得下去', () => {
  const cmd = buildHookCommand('/live', '/err.log', '/rec.mjs', '/bin/node', 'codex')
  assert.match(cmd, /'codex' # HELM_LIVE_MARKER$/)
})
```

- [ ] **Step 2: 跑測試確認它失敗**

Run: `node --test src/hook/snippet.test.ts`
Expected: FAIL，指令結尾沒有 adapter

- [ ] **Step 3: 改 snippet.ts 讓那兩條通過**

照 Step 1 的程式碼改。

Run: `node --test src/hook/snippet.test.ts && npm run typecheck`
Expected: PASS

- [ ] **Step 4: 寫 codex-hooks 的失敗測試**

建立 `src/hook/codex-hooks.test.ts`：

```ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { addHelmCodexHooks, hasHelmCodexHook, removeHelmCodexHooks } from './codex-hooks.ts'

const CMD = "exec '/bin/node' --no-warnings '/r.mjs' '/live' '/err.log' 'codex' # HELM_LIVE_MARKER"

test('空設定加進兩個事件', () => {
  const r = addHelmCodexHooks({}, CMD)
  assert.equal(r.kind, 'updated')
  if (r.kind !== 'updated') return
  assert.deepEqual(Object.keys(r.config.hooks).sort(), ['PreToolUse', 'Stop'])
})

test('PreToolUse 帶 matcher 與 async，Stop 不帶 matcher', () => {
  const r = addHelmCodexHooks({}, CMD)
  assert.equal(r.kind, 'updated')
  if (r.kind !== 'updated') return
  const pre = r.config.hooks.PreToolUse?.[0]
  assert.equal(pre?.matcher, '.*')
  assert.equal(pre?.hooks[0]?.async, true)
  assert.equal(pre?.hooks[0]?.type, 'command')
  assert.equal(pre?.hooks[0]?.command, CMD)
  // Stop 沒有工具可以配對，帶 matcher 會被 Codex 當成永遠不匹配。
  assert.equal('matcher' in (r.config.hooks.Stop?.[0] ?? {}), false)
})

test('使用者既有的 hook 一個都不動', () => {
  const mine = {
    hooks: {
      PreToolUse: [{ matcher: '^Bash$', hooks: [{ type: 'command', command: 'my-guard.sh' }] }],
      PostToolUse: [{ matcher: 'apply_patch', hooks: [{ type: 'command', command: 'my-lint.sh' }] }],
    },
  }
  const r = addHelmCodexHooks(mine, CMD)
  assert.equal(r.kind, 'updated')
  if (r.kind !== 'updated') return
  assert.equal(r.config.hooks.PreToolUse?.length, 2)
  assert.equal(r.config.hooks.PreToolUse?.[0]?.hooks[0]?.command, 'my-guard.sh')
  assert.deepEqual(r.config.hooks.PostToolUse, mine.hooks.PostToolUse)
})

test('已經裝過就回 unchanged，不會裝第二份', () => {
  const once = addHelmCodexHooks({}, CMD)
  assert.equal(once.kind, 'updated')
  if (once.kind !== 'updated') return
  const twice = addHelmCodexHooks(once.config, CMD)
  assert.equal(twice.kind, 'unchanged')
  if (twice.kind !== 'unchanged') return
  assert.equal(twice.config.hooks.PreToolUse?.length, 1)
})

test('指令變了就更新那一筆，不是再加一筆', () => {
  const once = addHelmCodexHooks({}, CMD)
  assert.equal(once.kind, 'updated')
  if (once.kind !== 'updated') return
  const newCmd = CMD.replace('/bin/node', '/opt/node')
  const again = addHelmCodexHooks(once.config, newCmd)
  assert.equal(again.kind, 'updated')
  if (again.kind !== 'updated') return
  assert.equal(again.config.hooks.PreToolUse?.length, 1)
  assert.equal(again.config.hooks.PreToolUse?.[0]?.hooks[0]?.command, newCmd)
})

test('hooks 不是物件時拒絕，不覆寫看不懂的設定', () => {
  const r = addHelmCodexHooks({ hooks: 'not an object' }, CMD)
  assert.equal(r.kind, 'refused')
  if (r.kind !== 'refused') return
  assert.match(r.reason, /hooks/)
})

test('PreToolUse 不是陣列時拒絕', () => {
  const r = addHelmCodexHooks({ hooks: { PreToolUse: { bad: true } } }, CMD)
  assert.equal(r.kind, 'refused')
})

test('hasHelmCodexHook 認得自己裝的，也認得沒裝', () => {
  assert.equal(hasHelmCodexHook({}), false)
  const r = addHelmCodexHooks({}, CMD)
  assert.equal(r.kind, 'updated')
  if (r.kind !== 'updated') return
  assert.equal(hasHelmCodexHook(r.config), true)
})

test('只提到 HELM_LIVE_MARKER 的第三方 hook 不算是我們的', () => {
  // 一個問「helm 在收集嗎」的稽核腳本不該被當成 helm 自己的而被刪掉。
  const other = {
    hooks: {
      PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: 'grep HELM_LIVE_MARKER /etc/x' }] }],
    },
  }
  assert.equal(hasHelmCodexHook(other), false)
})

test('移除之後回到原樣，使用者的東西一個不少', () => {
  const mine = {
    hooks: { PreToolUse: [{ matcher: '^Bash$', hooks: [{ type: 'command', command: 'my-guard.sh' }] }] },
  }
  const added = addHelmCodexHooks(mine, CMD)
  assert.equal(added.kind, 'updated')
  if (added.kind !== 'updated') return
  const removed = removeHelmCodexHooks(added.config)
  assert.deepEqual(removed, mine)
})

test('移除一個沒裝過的設定不會壞，也不會憑空生出欄位', () => {
  const mine = { hooks: { PostToolUse: [{ matcher: 'x', hooks: [{ type: 'command', command: 'y' }] }] } }
  assert.deepEqual(removeHelmCodexHooks(mine), mine)
})

test('移除後空掉的事件鍵要一起收掉，不留空陣列', () => {
  const added = addHelmCodexHooks({}, CMD)
  assert.equal(added.kind, 'updated')
  if (added.kind !== 'updated') return
  assert.deepEqual(removeHelmCodexHooks(added.config), { hooks: {} })
})

test('不就地改動傳進來的設定', () => {
  const mine = { hooks: { PreToolUse: [{ matcher: '^Bash$', hooks: [{ type: 'command', command: 'g.sh' }] }] } }
  const before = JSON.stringify(mine)
  addHelmCodexHooks(mine, CMD)
  removeHelmCodexHooks(mine)
  assert.equal(JSON.stringify(mine), before)
})
```

- [ ] **Step 5: 跑測試確認它失敗**

Run: `node --test src/hook/codex-hooks.test.ts`
Expected: FAIL，`Cannot find module './codex-hooks.ts'`

- [ ] **Step 6: 寫 codex-hooks.ts**

建立 `src/hook/codex-hooks.ts`：

```ts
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

export function removeHelmCodexHooks(config: unknown): CodexHooksFile {
  const parsed = readConfig(config)
  if (parsed.kind === 'refused') {
    // 看不懂的設定不動它。呼叫端會把這件事說出來。
    return { hooks: {} }
  }
  const next: Record<string, CodexHookGroup[]> = {}
  for (const [event, groups] of Object.entries(parsed.hooks)) {
    const kept = groups.filter((g) => !isHelmGroup(g))
    // 空掉的事件鍵一起收掉，否則移除之後會留下 `"Stop": []` 這種殘骸。
    if (kept.length > 0) next[event] = kept
  }
  return { hooks: next }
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
```

- [ ] **Step 7: 跑測試**

Run: `node --test src/hook/codex-hooks.test.ts && npm run typecheck`
Expected: PASS，13 條

- [ ] **Step 8: Commit**

```bash
git add src/hook/codex-hooks.ts src/hook/codex-hooks.test.ts src/hook/snippet.ts src/hook/snippet.test.ts
git commit -m "feat: ~/.codex/hooks.json 的讀寫，只動 helm 自己那一筆"
```

---

## Task 4: install 與 uninstall 接上 Codex hook

**Files:**
- Modify: `src/paths.ts`（加 `codexHome` 與 `codexHooksFile`）
- Modify: `src/hook/install.ts`（`apply` 多裝一項，`uninstallHook` 收回）
- Test: `src/hook/install.test.ts`

**Interfaces:**
- Consumes: `addHelmCodexHooks`、`removeHelmCodexHooks`、`hasHelmCodexHook`（Task 3）、`buildHookCommand(…, 'codex')`（Task 3）
- Produces: `HelmPaths` 多兩個欄位 `codexHome: string`、`codexHooksFile: string`；`InstallDeps` 多一個可注入的 `codexInstalled?: boolean`

- [ ] **Step 1: 加 paths 欄位**

`src/paths.ts` 的 `HelmPaths` 介面加兩個欄位（接在 `backupsDir` 之後）：

```ts
  /** ~/.codex，用來判斷這台機器有沒有裝 Codex。 */
  codexHome: string
  /** ~/.codex/hooks.json，user 層級，裝一次全機器生效（規格 §2.7）。 */
  codexHooksFile: string
```

`resolvePaths` 的回傳物件加對應兩行：

```ts
    codexHome: join(home, '.codex'),
    codexHooksFile: join(home, '.codex', 'hooks.json'),
```

Run: `node --test src/paths.test.ts && npm run typecheck`
Expected: PASS

- [ ] **Step 2: 寫失敗的測試**

在 `src/hook/install.test.ts` 末尾加。`home()`、`DEPS`、`resolvePaths`、`existsSync`、`writeFileSync`、`join`、`readFileSync` 都是該檔案既有的，先讀過再動手：

```ts
const CODEX_HOOKS = ['.codex', 'hooks.json']

test('有裝 Codex 時寫進 ~/.codex/hooks.json', () => {
  const h = home()
  mkdirSync(join(h, '.codex'), { recursive: true })
  const report = installHook(resolvePaths({ home: h }), { ...DEPS, codexInstalled: true })
  const written = JSON.parse(readFileSync(join(h, ...CODEX_HOOKS), 'utf8'))
  assert.deepEqual(Object.keys(written.hooks).sort(), ['PreToolUse', 'Stop'])
  assert.match(written.hooks.PreToolUse[0].hooks[0].command, /'codex' # HELM_LIVE_MARKER/)
  assert.match(report.steps.join('\n'), /hooks\.json/)
})

test('沒裝 Codex 時不寫，而且說得出為什麼', () => {
  const h = home()
  const report = installHook(resolvePaths({ home: h }), { ...DEPS, codexInstalled: false })
  assert.equal(existsSync(join(h, ...CODEX_HOOKS)), false)
  assert.match(report.warnings.join('\n'), /Codex/)
})

test('使用者既有的 hooks.json 只被加一筆，其餘原樣', () => {
  const h = home()
  mkdirSync(join(h, '.codex'), { recursive: true })
  const mine = {
    hooks: {
      PreToolUse: [{ matcher: '^Bash$', hooks: [{ type: 'command', command: 'my-guard.sh' }] }],
    },
  }
  writeFileSync(join(h, ...CODEX_HOOKS), JSON.stringify(mine, null, 2))
  installHook(resolvePaths({ home: h }), { ...DEPS, codexInstalled: true })
  const after = JSON.parse(readFileSync(join(h, ...CODEX_HOOKS), 'utf8'))
  assert.equal(after.hooks.PreToolUse.length, 2)
  assert.equal(after.hooks.PreToolUse[0].hooks[0].command, 'my-guard.sh')
})

test('hooks.json 看不懂時不覆寫，改成警告', () => {
  const h = home()
  mkdirSync(join(h, '.codex'), { recursive: true })
  writeFileSync(join(h, ...CODEX_HOOKS), '{ 這不是 JSON')
  const report = installHook(resolvePaths({ home: h }), { ...DEPS, codexInstalled: true })
  assert.equal(readFileSync(join(h, ...CODEX_HOOKS), 'utf8'), '{ 這不是 JSON')
  assert.match(report.warnings.join('\n'), /hooks\.json/)
})

test('uninstall 只移除 helm 那一筆，使用者的留著', () => {
  const h = home()
  mkdirSync(join(h, '.codex'), { recursive: true })
  const mine = {
    hooks: { PreToolUse: [{ matcher: '^Bash$', hooks: [{ type: 'command', command: 'my-guard.sh' }] }] },
  }
  writeFileSync(join(h, ...CODEX_HOOKS), JSON.stringify(mine, null, 2))
  const paths = resolvePaths({ home: h })
  installHook(paths, { ...DEPS, codexInstalled: true })
  uninstallHook(paths, { ...DEPS, codexInstalled: true })
  const after = JSON.parse(readFileSync(join(h, ...CODEX_HOOKS), 'utf8'))
  assert.deepEqual(after, mine)
})

test('uninstall 在 helm 是唯一一筆時，留下一個空的 hooks 物件而不是刪檔', () => {
  const h = home()
  mkdirSync(join(h, '.codex'), { recursive: true })
  const paths = resolvePaths({ home: h })
  installHook(paths, { ...DEPS, codexInstalled: true })
  uninstallHook(paths, { ...DEPS, codexInstalled: true })
  // 那個檔案是使用者的，helm 沒有建立它的所有權，不刪。
  assert.equal(existsSync(join(h, ...CODEX_HOOKS)), true)
  assert.deepEqual(JSON.parse(readFileSync(join(h, ...CODEX_HOOKS), 'utf8')), { hooks: {} })
})
```

註：`mkdirSync` 如果不在該檔案既有的 import 裡就加上。

- [ ] **Step 3: 跑測試確認它失敗**

Run: `node --test src/hook/install.test.ts`
Expected: FAIL，hooks.json 沒有被寫出來

- [ ] **Step 4: 改 install.ts**

import 區加：

```ts
import { addHelmCodexHooks, hasHelmCodexHook, removeHelmCodexHooks } from './codex-hooks.ts'
```

`InstallDeps` 加一個欄位（接在 `ubersichtInstalled` 之後）：

```ts
  /** 與兩個 GUI app 同一個理由：探測真實機器會讓測試隨機器狀態時綠時紅。 */
  codexInstalled?: boolean
```

在 `apply` 裡，兩個 `isolate` 之後加：

```ts
  // 與兩個 GUI app 一樣獨立處理：~/.codex 不可寫時，不能連帶讓前面已經
  // 完成的步驟變成沒回報。
  isolate('Codex hook', () => {
    if (!(deps.codexInstalled ?? existsSync(paths.codexHome))) {
      warnings.push('沒有偵測到 Codex（找不到 ~/.codex），Codex 的 hook 沒有安裝。裝了 Codex 之後重跑 helm install 即可。')
      return
    }
    const existing = readJsonFile(paths.codexHooksFile)
    if (existing === UNREADABLE) {
      warnings.push(`${paths.codexHooksFile} 無法解析，未改動它。Codex 的 hook 沒有安裝，請先修好那個檔案再重跑 helm install。`)
      return
    }
    const command = buildHookCommand(paths.helmLive, paths.hookErrorsLog, undefined, nodeBin, 'codex')
    const result = addHelmCodexHooks(existing, command)
    if (result.kind === 'refused') {
      warnings.push(`${paths.codexHooksFile} 的 ${result.reason}，未改動它。Codex 的 hook 沒有安裝。`)
      return
    }
    if (result.kind === 'unchanged') {
      steps.push(`${paths.codexHooksFile} 的 hook 已經是最新的，未改動`)
      return
    }
    mkdirSync(dirname(paths.codexHooksFile), { recursive: true })
    writeJsonAtomic(paths.codexHooksFile, result.config)
    steps.push(`已把 hook 加進 ${paths.codexHooksFile}（其餘設定未動）`)
    warnings.push('Codex 的 hook 要等下一個 Codex session 啟動才會生效。第一次在某個專案跑時，Codex 會問你是否信任這個目錄。')
  }, warnings)
```

`readJsonFile` 的處理方式：先讀 `src/hook/settings.ts` 的 `readSettings`。它如果只是「讀檔、`JSON.parse`、失敗回 `UNREADABLE`」而沒有夾帶 Claude Code 專屬的邏輯，就直接用它，不要複製第二份；它如果綁死了 settings 的形狀，就在 `install.ts` 裡加一個同樣形狀的小函式，並讓兩者共用 `UNREADABLE` 這個哨兵值（從 `settings.ts` 匯出）。不要讓 `readSettings` 為了通用而改變它對 Claude Code 那一側的行為。

在 `uninstallHook` 的檔案清單迴圈之前加：

```ts
  // Codex 的 hooks.json 是使用者的檔案，helm 只拿掉自己那一筆，不刪檔。
  if (existsSync(paths.codexHooksFile)) {
    const existing = readJsonFile(paths.codexHooksFile)
    if (existing === UNREADABLE) {
      warnings.push(`${paths.codexHooksFile} 無法解析，未改動它。Codex 的 hook 可能還留著，請自行檢查。`)
    } else if (hasHelmCodexHook(existing)) {
      writeJsonAtomic(paths.codexHooksFile, removeHelmCodexHooks(existing))
      steps.push(`已從 ${paths.codexHooksFile} 移除 hook`)
    }
  }
```

- [ ] **Step 5: 跑測試**

Run: `node --test src/hook/install.test.ts && npm run typecheck`
Expected: PASS

- [ ] **Step 6: 確認 cli/install.ts 的 deps 有把新旗標傳下去**

Run: `grep -n "codexInstalled" src/cli/install.ts src/cli/status.ts`

`currentPrefs()` 在 `HELM_FAKE_HOME` 設定時要給 `codexInstalled: false` 的安全預設，理由與那個函式裡既有的四個 serve 欄位相同：探測真實機器會讓端對端測試隨機器狀態時綠時紅。在 `src/cli/status.ts` 的沙箱分支補上，並在 `src/cli/status-cli.test.ts` 加一條正反測試。

- [ ] **Step 7: 跑全部測試**

Run: `npm run check`
Expected: 全綠

- [ ] **Step 8: Commit**

```bash
git add src/paths.ts src/hook/install.ts src/hook/install.test.ts src/cli/status.ts src/cli/status-cli.test.ts
git commit -m "feat: install 裝 Codex hook，uninstall 只拿回自己那一筆"
```

---

## Task 5: 兩層判定接進 Codex adapter

**Files:**
- Modify: `src/adapters/codex/discover.ts`
- Test: `src/adapters/codex/discover.test.ts`

**Interfaces:**
- Consumes: `readLiveMarker(liveDir, sessionId)`（Task 2 擴充過的）、`LiveMarker` 的新欄位
- Produces: `CodexOptions` 多一個必填欄位 `liveDir: string`；`CodexDeps` 多一個 `readLive: (sessionId: string) => LiveMarker | null`

- [ ] **Step 1: 先確認現有判定的每一條路，因為「不退步」是這個 task 唯一的硬要求**

Run: `node --test src/adapters/codex/discover.test.ts 2>&1 | tail -5`

記下現在的測試條數。這個 task 結束時那些測試必須一條不改地全過：沒有 marker 時的行為要與這次改動之前逐項相同，那是規格 §3 的第二個目標。

- [ ] **Step 2: 寫失敗的測試**

在 `src/adapters/codex/discover.test.ts` 末尾加。`opts()`、`deps()`、`NOW` 這幾個輔助沿用該檔案原有的，先讀過確認它們的實際名稱與簽章再動手；`deps()` 要能接受 `readLive` 的覆寫。另外要 import `CODEX_ABANDON_MS`（來自 `../../reconcile/lifecycle.ts`）與 `LiveMarker` 型別（來自 `../../types.ts`）。

```ts
/** 造一個 marker，欄位比照 Task 2 之後的 LiveMarker。 */
function marker(over: Partial<LiveMarker> = {}): LiveMarker {
  return {
    sessionId: 'aaaa', ts: 0, toolName: '', summary: '',
    adapter: 'codex', kind: 'running', transcriptPath: '', lastMessage: '',
    degraded: false, ...over,
  }
}

test('有 running 的 marker 時是高信心的執行中，而且 nativeStatus 是 busy', () => {
  const r = discoverCodex(opts(), deps({
    readLive: () => marker({ kind: 'running', toolName: 'Bash', summary: 'npm test', ts: NOW - 1_000 }),
  }))
  const s = r.sessions[0]
  assert.equal(s?.lifecycle, 'running')
  assert.equal(s?.lifecycleConfidence, 'high')
  assert.equal(s?.nativeStatus, 'busy')
  assert.equal(s?.live?.summary, 'npm test')
})

test('有 stopped 的 marker 時仍然是執行中，但 nativeStatus 是 idle', () => {
  // Codex 的 Stop 是一個 turn 結束不是 session 結束（規格 §2.8）：
  // 那個 session 還開著，只是在等使用者。
  const r = discoverCodex(opts(), deps({
    readLive: () => marker({ kind: 'stopped', lastMessage: '做完了', ts: NOW - 1_000 }),
  }))
  const s = r.sessions[0]
  assert.equal(s?.lifecycle, 'running')
  assert.equal(s?.lifecycleConfidence, 'high')
  assert.equal(s?.nativeStatus, 'idle')
})

test('stopped 的 marker 填得出 idleSince，那是 done 狀態的依據', () => {
  const stoppedAt = NOW - 5_000
  const r = discoverCodex(opts(), deps({
    readLive: () => marker({ kind: 'stopped', ts: stoppedAt }),
  }))
  assert.equal(r.sessions[0]?.idleSince, stoppedAt)
})

test('running 的 marker 不填 idleSince，它還沒閒下來', () => {
  const r = discoverCodex(opts(), deps({
    readLive: () => marker({ kind: 'running', ts: NOW - 1_000 }),
  }))
  assert.equal(r.sessions[0]?.idleSince, null)
})

test('marker 太舊時不採信，退回原本的推論', () => {
  // SessionEnd 不觸發（規格 §2.8），所以一個被 kill 掉的 session 會留下
  // 一個永遠不再更新的 running marker。超過窗口就不能再拿它當證據。
  const r = discoverCodex(opts(), deps({
    readLive: () => marker({ kind: 'running', ts: NOW - CODEX_ABANDON_MS - 1 }),
  }))
  assert.equal(r.sessions[0]?.lifecycleConfidence, 'low')
})

test('degraded 的 marker 不採信，退回原本的推論', () => {
  const r = discoverCodex(opts(), deps({
    readLive: () => marker({ degraded: true, ts: NOW - 1_000 }),
  }))
  assert.equal(r.sessions[0]?.lifecycleConfidence, 'low')
})

test('別家寫的 marker 不採信', () => {
  // session id 空間不會撞，但這是免費的防線：一個 adapter 欄位對不上的
  // marker 表示某個假設壞了，那時候閉嘴比猜測好。
  const r = discoverCodex(opts(), deps({
    readLive: () => marker({ adapter: 'claude-code', ts: NOW - 1_000 }),
  }))
  assert.equal(r.sessions[0]?.lifecycleConfidence, 'low')
})

test('沒有 marker 時每一個欄位都與這次改動之前相同', () => {
  const r = discoverCodex(opts(), deps({ readLive: () => null }))
  const s = r.sessions[0]
  assert.equal(s?.live, null)
  assert.equal(s?.nativeStatus, null)
  assert.equal(s?.idleSince, null)
  assert.equal(s?.lifecycleConfidence, 'low')
})
```

- [ ] **Step 3: 跑測試確認它失敗**

Run: `node --test src/adapters/codex/discover.test.ts`
Expected: FAIL，`deps` 不接受 `readLive`

- [ ] **Step 4: 改 discover.ts**

`CodexOptions` 加一個欄位：

```ts
  /** ~/.helm/live，marker 就放在這裡，與 Claude Code 共用。 */
  liveDir: string
```

`CodexDeps` 加一個：

```ts
  /**
   * 這個 session 的 live marker，沒有就是 null。注入的理由與其他幾個相同：
   * 測試不該碰真實的 ~/.helm。
   */
  readLive: (sessionId: string) => LiveMarker | null
```

`defaultCodexDeps` 的簽章跟著改，因為它要知道 liveDir：

```ts
export function defaultCodexDeps(cacheFile: string, liveDir: string): CodexDeps {
  const cache = loadMetaCache(cacheFile)
  return {
    scan: scanRolloutsDetailed,
    meta: (file) => resolveMeta(file, cache),
    liveCwds: () => liveCodexCwds(),
    ending: readEnding,
    readLive: (sessionId) => readLiveMarker(liveDir, sessionId),
    flush: () => cache.flush(),
  }
}
```

在組 `SessionState` 的那個 `flatMap` 裡，`const cwdHasProcess = …` 之前加：

```ts
    // 兩層判定的第一層。marker 是被告知的事實，推論是猜的，能問就不要猜。
    const live = usableMarker(deps.readLive(sessionId), opts.nowMs)
```

然後把三個欄位改成看 marker：

```ts
      // marker 說它此刻在跑哪個工具，那比從行程表比對 cwd 準：後者只知道
      // 「這個目錄底下有一個 codex」，不知道是不是這一個 session。
      nativeStatus: live === null ? null : (live.kind === 'running' ? 'busy' : 'idle'),
      // Stop 是一個 turn 結束，那個時刻就是它閒下來的時刻。這是 done 狀態
      // 唯一誠實的依據，Claude Code 那邊是從 registry 的 statusUpdatedAt 來的。
      idleSince: live?.kind === 'stopped' ? live.ts : null,
      live,
```

`verdict` 的計算改成兩層：

```ts
    const verdict = live === null
      ? decideCodexLifecycle({
          cwdHasProcess,
          lastEventMs: updatedAt,
          nowMs: opts.nowMs,
          endedWith: cwdHasProcess ? 'unknown' : deps.ending(newest.path),
          isExec,
        })
      // 有 marker 就是有 hook 在回報，而 hook 只在 session 活著時寫得出東西。
      // running 與 stopped 都表示這個 session 還在，差別在它此刻忙不忙。
      : { lifecycle: 'running' as const, confidence: 'high' as const }
```

檔案末尾加：

```ts
/**
 * 這個 marker 現在還能不能當證據。
 *
 * 三種情況不能：讀壞了（degraded）、不是這一家寫的、以及太舊。太舊那一條
 * 是必要的，因為 Codex 的 `SessionEnd` 不觸發（規格 §2.8）：一個被 kill 掉
 * 的 session 會留下一個永遠不再更新的 running marker，而那份 marker 會讓
 * helm 一直說它在跑。窗口沿用 `CODEX_ABANDON_MS`，與推論那一層同一個尺度。
 */
function usableMarker(marker: LiveMarker | null, nowMs: number): LiveMarker | null {
  if (marker === null || marker.degraded) return null
  if (marker.adapter !== 'codex') return null
  return Math.max(0, nowMs - marker.ts) <= CODEX_ABANDON_MS ? marker : null
}
```

import 區補上 `readLiveMarker`、`LiveMarker` 型別。

- [ ] **Step 5: 跑測試**

Run: `node --test src/adapters/codex/discover.test.ts && npm run typecheck`
Expected: PASS。型別檢查會抓出 `defaultCodexDeps` 與 `CodexOptions` 的呼叫端（在 `src/cli/status.ts`），補上 `liveDir` 即可。

- [ ] **Step 6: 確認舊測試一條都沒改就全過**

Run: `git diff --stat src/adapters/codex/discover.test.ts`
Expected: 只有新增行，沒有刪除行。有刪除行表示你改了既有測試的期望值，那就是退步，回頭看是哪裡壞了。

- [ ] **Step 7: 跑全部測試**

Run: `npm run check`
Expected: 全綠

- [ ] **Step 8: Commit**

```bash
git add src/adapters/codex/discover.ts src/adapters/codex/discover.test.ts src/cli/status.ts
git commit -m "feat: Codex 有 marker 時走高信心判定，沒有時完全不變"
```

---

## Task 6: doctor 說得出 hook 有沒有真的跑過

**Files:**
- Modify: `src/hook/health.ts`
- Test: `src/hook/health.test.ts`

**Interfaces:**
- Consumes: `hasHelmCodexHook`（Task 3）、`LiveMarker` 的 `adapter` 欄位（Task 2）
- Produces: `CheckDeps` 多兩個可注入欄位 `codexHooksFile?: unknown`、`codexMarkerSeen?: boolean`

- [ ] **Step 1: 寫失敗的測試**

在 `src/hook/health.test.ts` 末尾加：

```ts
test('hooks.json 在而且看得到 Codex marker 時是綠的', () => {
  const c = checksOf({
    codexHooksFile: HELM_CODEX_CONFIG,
    codexMarkerSeen: true,
  }).find((x) => x.name.includes('Codex hook'))
  assert.equal(c?.ok, true)
})

test('hooks.json 在但沒有任何 Codex marker 時是紅的，而且列出三種可能', () => {
  const c = checksOf({
    codexHooksFile: HELM_CODEX_CONFIG,
    codexMarkerSeen: false,
  }).find((x) => x.name.includes('Codex hook'))
  assert.equal(c?.ok, false)
  // 這一項的價值全在於它說得出下一步。裝在 Codex 不讀的位置、信任沒完成、
  // 只用 codex exec，三種情況在檔案層面完全看不出差別。
  assert.match(c?.detail ?? '', /Codex session/)
})

test('hooks.json 不在時說沒裝，下一步是 helm install', () => {
  const c = checksOf({ codexHooksFile: {}, codexMarkerSeen: false })
    .find((x) => x.name.includes('Codex hook'))
  assert.equal(c?.ok, false)
  assert.match(c?.detail ?? '', /helm install/)
})

test('沒裝 Codex 的機器上不報紅，那不是故障', () => {
  const c = checksOf({ codexHooksFile: null, codexMarkerSeen: false })
    .find((x) => x.name.includes('Codex hook'))
  assert.equal(c?.ok, true)
  assert.match(c?.detail ?? '', /沒有偵測到 Codex/)
})
```

`HELM_CODEX_CONFIG` 是這個測試檔要新增的常數，用 Task 3 的 `addHelmCodexHooks({}, cmd)` 產生，不要手寫一份可能走樣的假設定。`checksOf` 是該檔案既有的輔助函式，先讀過再擴充。

- [ ] **Step 2: 跑測試確認它失敗**

Run: `node --test src/hook/health.test.ts`
Expected: FAIL，找不到名稱含「Codex hook」的檢查

- [ ] **Step 3: 加檢查**

`CheckDeps` 加兩個欄位：

```ts
  /**
   * `~/.codex/hooks.json` 的內容，`null` 表示這台沒有 Codex。注入的理由與
   * `*Installed` 相同：讀真實家目錄會讓這條檢查隨機器狀態時綠時紅。
   */
  codexHooksFile?: unknown
  /** ~/.helm/live 裡有沒有任何一個 adapter 是 codex 的 marker。 */
  codexMarkerSeen?: boolean
```

新增檢查函式：

```ts
/**
 * Codex 的 hook 有沒有在運作。
 *
 * 判準是「有沒有 marker」而不是「檔案在不在」，因為那兩件事會分開：裝在
 * Codex 不讀的位置、信任流程沒走完、使用者只用 `codex exec`（實測不執行
 * hook，規格 §2.4），這三種在檔案層面完全看不出差別，而它們的後果都是
 * 「helm 對 Codex 的判定悄悄退回低信心」。
 */
function codexHook(config: unknown, markerSeen: boolean): Check {
  const name = 'Codex hook'
  if (config === null) {
    return { name, ok: true, detail: '沒有偵測到 Codex，這一項不適用' }
  }
  if (!hasHelmCodexHook(config)) {
    return { name, ok: false, detail: '沒有安裝。跑 helm install 之後，Codex 的判定才會從低信心變成高信心。' }
  }
  if (!markerSeen) {
    return {
      name,
      ok: false,
      detail: '已安裝，但沒有任何 Codex session 回報過。開一個 Codex session 做一件事，再跑一次 doctor。'
        + '仍然沒有的話，可能是 Codex 沒讀到那份設定、信任流程還沒完成、或你用的是 codex exec（那個模式不執行 hook）。',
    }
  }
  return { name, ok: true, detail: 'Codex session 有回報' }
}
```

在 `runChecks` 的回傳陣列末尾加：

```ts
    codexHook(
      'codexHooksFile' in deps ? deps.codexHooksFile : readCodexHooks(paths),
      deps.codexMarkerSeen ?? anyCodexMarker(paths),
    ),
```

兩個預設探測函式：

```ts
/** 讀不到就回 null，那與「沒裝 Codex」在這一項的處理上是同一件事。 */
function readCodexHooks(paths: HelmPaths): unknown {
  if (!existsSync(paths.codexHome)) return null
  try {
    return JSON.parse(readFileSync(paths.codexHooksFile, 'utf8'))
  } catch {
    return {}
  }
}

/** ~/.helm/live 裡有沒有任何一個 Codex 寫的 marker。 */
function anyCodexMarker(paths: HelmPaths): boolean {
  try {
    return readdirSync(paths.helmLive)
      .filter((f) => f.endsWith('.json'))
      .some((f) => {
        try {
          return JSON.parse(readFileSync(join(paths.helmLive, f), 'utf8'))?.adapter === 'codex'
        } catch {
          return false
        }
      })
  } catch {
    return false
  }
}
```

註：`'codexHooksFile' in deps` 而不是 `??`，理由與這個檔案既有的 `serveRecord` 相同：注入的 `null` 有意義（表示沒裝 Codex），用 `??` 會讓它落回真實讀取。

- [ ] **Step 4: 跑測試**

Run: `node --test src/hook/health.test.ts && npm run typecheck`
Expected: PASS

- [ ] **Step 5: 補上 doctor 測試的注入**

`src/cli/doctor.test.ts` 的 `CHECK_DEPS` 加 `codexHooksFile: null` 與 `codexMarkerSeen: false`，否則那些測試會去讀真實的 `~/.codex` 與 `~/.helm/live`。同理 `src/cli/status.ts` 的 `currentPrefs()` 沙箱分支。

- [ ] **Step 6: 跑全部測試**

Run: `npm run check`
Expected: 全綠

- [ ] **Step 7: Commit**

```bash
git add src/hook/health.ts src/hook/health.test.ts src/cli/doctor.test.ts src/cli/status.ts src/cli/status-cli.test.ts
git commit -m "feat: doctor 檢查 Codex hook 有沒有真的回報過"
```

---

## 收尾：對真實環境驗收

規格 §14 的五項判準。每一項都要實際跑過看到結果，不能推論。

- [ ] **1. 裝起來**

```bash
node src/cli/main.ts install
cat ~/.codex/hooks.json
```

Expected: `hooks.PreToolUse` 與 `hooks.Stop` 各多一筆帶 `# HELM_LIVE_MARKER` 的指令，使用者原有的內容不變。

- [ ] **2. 開一個 Codex session，判定是高信心**

在任一專案開互動 `codex`（不要用 `codex exec`，實測那個模式不執行 hook），做一件會用到工具的事。趁它還在跑時另開終端機：

```bash
node src/cli/main.ts sessions <那個專案>
```

Expected: 那個 session 顯示執行中，而且不是低信心的字符。

- [ ] **3. 那個 turn 結束後，「跑完了」的時刻來自 Stop**

等它回答完，再跑一次 `helm status`。

Expected: 狀態轉為「跑完了」，而且 `~/.helm/live/<session-id>.json` 的 `kind` 是 `stopped`、`lastMessage` 是它最後說的那句話。

- [ ] **4. 沒有 hook 時判定與改動前相同**

```bash
HELM_OFF=1 node src/cli/main.ts status --all
```

Expected: 與這次改動之前的輸出逐項相同。`HELM_OFF=1` 讓 hook 不寫 marker，但既有的 marker 還在，所以更嚴謹的做法是把 `~/.helm/live` 裡 `adapter` 為 `codex` 的檔案移到別處再跑一次，比對完再移回來。

- [ ] **5. doctor 三種狀態都說得出下一步**

```bash
node src/cli/main.ts doctor
```

Expected: 「Codex hook」那一項是綠的，說有回報過。把 `~/.helm/live` 裡的 Codex marker 移走再跑一次，它要變紅並列出三種可能。

- [ ] **6. 收得回去**

```bash
node src/cli/main.ts uninstall
cat ~/.codex/hooks.json
```

Expected: helm 那兩筆不見了，使用者原有的內容一個不少。

- [ ] **7. 更新 README**

「它怎麼知道發生了什麼」那節的這段要改：

> **Codex 的判定一律標為低信心。** 它沒有 hook 也沒有 PID 註冊表，所以「還在跑嗎」只能從行程表比對 cwd、加上檔案的 mtime 推出來。

改成描述兩層判定：裝了 hook 的機器上 Codex 與 Claude Code 同一個信心層級，沒裝時退回原本的推論，以及 `codex exec` 不執行 hook 所以程式跑的 session 永遠是低信心。

`install` 會做幾件事那個清單也要跟著改（現在是五件）。

- [ ] **8. Commit**

```bash
git add README.md
git commit -m "docs: README 補上 Codex 的兩層判定"
```

---

## 這份計畫沒有做的事

- app-server 協定（`ThreadList`、`ThreadRead`）。它能給比 rollout 掃描更可信的 session 清單，但需要 daemon 在跑，而這台機器的 `~/.codex/ipc/ipc.sock` 目前沒有 listener。規格 §13。
- `codex queue` 的送訊息能力。它把 helm 從唯讀推向可寫，安全要與互動一起設計。規格 §3 非目標。
- Gemini 與其他 CLI 的 adapter。
- 「中斷」的判定。`SessionEnd` 不觸發（規格 §2.8），所以 Codex 這邊拿不到 session 被關掉的事件，沿用六小時規則。
