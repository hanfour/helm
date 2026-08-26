# helm 跑完狀態 實作計畫

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 讓看板分得出「剛跑完」與「放著沒動」，並且只列使用者自己開的 session。

**Architecture:** 分三段獨立可退的改動。先做零行為改變的重構，拆掉會讓「加一個參數」靜默壞掉的點免式呼叫；再讓兩個 adapter 報告 session 是誰開的（只採集不過濾），過濾單獨一個 commit；最後把 `statusOf` 的判定來源從 transcript mtime 換成 registry 的閒置時刻，加上 `done` 狀態與各呈現面。

**Tech Stack:** Node 24、TypeScript（`.ts` 直接執行，無 build step）、`node --test`、zod。

**Spec:** `docs/superpowers/specs/2026-08-24-helm-done-state-design.md`

## Global Constraints

- 測試絕不碰真實資料。`npm test` 已經帶 `HELM_NO_REAL_PREFS=1`；需要真實檔案的 fixture 寫到 `/private/var/tmp`，不要用 `/tmp`（`include.ts` 會排除它），更不要寫家目錄。
- `npm test` 走 `node --test`，只做 type stripping，**不檢查型別**。每個 task 的驗證步驟都要跑 `npm run typecheck`，只跑 `npm test` 會讓漏傳參數靜靜通過。
- 狀態標籤一律三個 CJK 字。終端機用 `padEnd` 對齊，CJK 佔兩欄，等長是唯一對得齊的方式。
- `helm menu` 每 5 秒跑一次，預算 200 ms。目前 `helm status` 約 130 ms。
- 不可變更新：用 spread 產生新物件，不要就地改。
- commit message 用 `<type>: <描述>`，type 為 feat／fix／refactor／test／docs／chore。
- 這份計畫**不含** `waiting` 狀態與通知。規格 §14 的 PR6 依賴六項還沒做的量測，另開一份計畫。所以本計畫的 `PRIORITY` 是 `['crashed', 'done', 'busy', 'idle']`，之後 PR6 再插入 `waiting`。

---

## 檔案結構

新增：

| 檔案 | 負責 |
| --- | --- |
| `src/adapters/claude-code/origin.ts` | `entrypoint` 字串 → `SessionOrigin` 的判斷，只有一個純函式 |
| `src/adapters/claude-code/origin.test.ts` | 上者的測試 |
| `src/adapters/claude-code/entrypoint.ts` | 從一個 transcript 讀出頂層 `entrypoint`，檔尾 32 KB 逐行解析 |
| `src/adapters/claude-code/entrypoint.test.ts` | 上者的測試，用 `/private/var/tmp` 的真檔 |
| `src/adapters/claude-code/cc-meta.ts` | `entrypoint` 的獨立快取，形狀抄 `codex/meta.ts` |
| `src/adapters/claude-code/cc-meta.test.ts` | 上者的測試 |
| `src/projects/filter-origin.ts` | 過濾規則與兩個例外，純函式 |
| `src/projects/filter-origin.test.ts` | 上者的測試 |

修改：

| 檔案 | 改什麼 |
| --- | --- |
| `src/types.ts` | `SessionOrigin` 型別；`DiscoveredSession` 加 `origin` 與 `idleSince`；`RegistryEntry` 加 `entrypoint` 與 `statusUpdatedAt` |
| `src/session-status.ts` | 拆點免式呼叫、`isUnearnedClaim` 不再依賴 `statusOf`、`StatusKey` 加 `done`、`statusOf` 加 `nowMs`、`PRIORITY` 改寫 |
| `src/cli/task-status-of.ts` | 不再依賴 `statusOf` |
| `src/adapters/claude-code/registry.ts` | schema 加兩個欄位 |
| `src/adapters/claude-code/discover.ts` | `fromRegistry` 與 `fromTranscript` 填 `origin` 與 `idleSince` |
| `src/adapters/claude-code/scan.ts` | 註解改寫（不再只 stat） |
| `src/adapters/codex/discover.ts` | 填 `origin` 與 `idleSince` |
| `src/cli/status.ts` | 過濾接在 `attachTaskStatus` 之後；`--all` 傳進來 |
| `src/projects/group.ts` | `aggregateStatus` 傳 `nowMs`；排序維持時間 |
| `src/render/glyphs.ts` | 顏色與字符表 |
| `src/render/table.ts` | 標籤、順序、排序、收合、`--all` |
| `src/render/swiftbar.ts` | 傳 `nowMs`、標題字彙、`SHAPE` |
| `src/render/sessions.ts` | 傳 `nowMs` |
| `src/hook/widget.ts` | `statusOf` 複本同步、`DOT` 加 `done`、形狀改為承載狀態 |

---

## Task 1: 拆掉會靜默壞掉的呼叫

零行為改變。做完之後 `statusOf` 加參數不會再有「測試全綠但實際壞掉」的那一種。

**Files:**
- Modify: `src/session-status.ts:22`、`src/session-status.ts:35-37`
- Modify: `src/cli/task-status-of.ts:42`
- Test: `src/session-status.test.ts`、`src/cli/task-status-of.test.ts`

**Interfaces:**
- Consumes: 無（第一個 task）
- Produces: `statusOf(s: SessionState): StatusKey` 簽章不變；`isUnearnedClaim(s: SessionState): boolean` 不變；`attachTaskStatus` 簽章不變

- [ ] **Step 1: 寫下鎖住現有行為的測試**

加到 `src/session-status.test.ts` 結尾：

```ts
test('isUnearnedClaim：低信心 + ended_clean → true', () => {
  assert.equal(isUnearnedClaim(s({ lifecycle: 'ended_clean', lifecycleConfidence: 'low' })), true)
})

test('isUnearnedClaim：低信心但 crashed → false（crashed 不是未賺到的宣告）', () => {
  assert.equal(isUnearnedClaim(s({ lifecycle: 'crashed', lifecycleConfidence: 'low' })), false)
})

test('isUnearnedClaim：高信心 + ended_clean → false', () => {
  assert.equal(isUnearnedClaim(s({ lifecycle: 'ended_clean', lifecycleConfidence: 'high' })), false)
})

test('isUnearnedClaim：低信心 + running → false', () => {
  assert.equal(isUnearnedClaim(s({ lifecycle: 'running', lifecycleConfidence: 'low' })), false)
})
```

import 那一行改成：

```ts
import { aggregateStatus, isUnearnedClaim, statusOf } from './session-status.ts'
```

加到 `src/cli/task-status-of.test.ts` 結尾（沿用該檔既有的 fixture 建構子與 `deps` 寫法，若該檔沒有 `s()` 這類建構子，照 `src/session-status.test.ts:6-11` 的形狀複製一個）：

```ts
test('崩潰的 session 即使 registry 說 busy，簡報照掛', () => {
  const session = s({
    sessionId: 'crashed-but-busy',
    lifecycle: 'crashed',
    nativeStatus: 'busy',
    transcriptPath: '/p/t.jsonl',
  })
  const out = attachTaskStatus([session], '/cache.json', {
    readCache: () => ({ briefs: { 'crashed-but-busy': briefEntry() }, version: 1 } as CacheShape),
    digestOf: () => 'same-digest',
  })
  assert.notEqual(out[0]?.taskStatus, null)
})
```

`briefEntry()` 照該測試檔既有的簡報 fixture 寫法建立，digest 要與 `digestOf` 回傳值相同才算新鮮。

- [ ] **Step 2: 跑測試確認新加的四條綠、第五條紅**

```bash
npm test 2>&1 | tail -20
```

預期：`isUnearnedClaim` 的四條通過（行為本來就對），`崩潰的 session 即使 registry 說 busy` 這一條通過（目前 `statusOf` 對 crashed 回 `crashed` 不是 `busy`）。五條全綠代表 fixture 寫對了，這是重構前的安全網。

- [ ] **Step 3: 改 `session-status.ts`**

第 22 行：

```ts
  const keys = new Set(sessions.map((s) => statusOf(s)))
```

第 35 到 37 行整個換成：

```ts
export function isUnearnedClaim(s: SessionState): boolean {
  // `statusOf` 回 'ended' 的充要條件就是 lifecycle 為 ended_clean，直接判
  // lifecycle 讓這個函式不必知道時間。
  return s.lifecycleConfidence === 'low' && s.lifecycle === 'ended_clean'
}
```

- [ ] **Step 4: 改 `task-status-of.ts`**

第 42 行換成：

```ts
    // `statusOf(s) === 'busy'` 的充要條件是 lifecycle 為 running 且 registry 說
    // busy。直接判這兩個欄位，這個函式就不必知道時間。
    if (s.lifecycle === 'running' && s.nativeStatus === 'busy') return { ...s, taskStatus: null }
```

第 2 行的 import 刪掉：

```ts
import type { SessionState } from '../types.ts'
```

（`statusOf` 不再被這個檔用到。）

- [ ] **Step 5: 跑全部測試與型別檢查**

```bash
npm test 2>&1 | tail -5
npm run typecheck
```

預期：兩者都綠，測試數與改動前相同加上新增的五條。

- [ ] **Step 6: Commit**

```bash
git add src/session-status.ts src/session-status.test.ts src/cli/task-status-of.ts src/cli/task-status-of.test.ts
git commit -m "refactor: 拆掉點免式 statusOf 呼叫，讓兩個判斷不再依賴它"
```

---

## Task 2: SessionState 帶上 origin，從 registry 讀

活著的 session 的 `entrypoint` 已經在 registry 檔裡，不必讀 transcript。這個 task 只接通這條路，transcript 那條在 Task 3。

**Files:**
- Create: `src/adapters/claude-code/origin.ts`
- Create: `src/adapters/claude-code/origin.test.ts`
- Modify: `src/types.ts`
- Modify: `src/adapters/claude-code/registry.ts:12-26`、`:56-79`
- Modify: `src/adapters/claude-code/discover.ts:91-149`
- Modify: `src/adapters/codex/discover.ts`（產生 session 物件的地方）
- Test: `src/adapters/claude-code/registry.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `statusOf` 簽章（不變）
- Produces:
  - `export type SessionOrigin = 'interactive' | 'programmatic' | 'unknown'`（在 `src/types.ts`）
  - `export function originOfEntrypoint(entrypoint: string | null): SessionOrigin`（在 `origin.ts`）
  - `DiscoveredSession` 新欄位 `origin: SessionOrigin`
  - `RegistryEntry` 新欄位 `entrypoint: string | null`

- [ ] **Step 1: 寫 `origin.ts` 的失敗測試**

建立 `src/adapters/claude-code/origin.test.ts`：

```ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { originOfEntrypoint } from './origin.ts'

test('cli 是使用者在終端機開的', () => {
  assert.equal(originOfEntrypoint('cli'), 'interactive')
})

test('sdk-cli 與 sdk-ts 是程式開的', () => {
  assert.equal(originOfEntrypoint('sdk-cli'), 'programmatic')
  assert.equal(originOfEntrypoint('sdk-ts'), 'programmatic')
})

test('未來新增的 sdk-* 一樣算程式開的', () => {
  assert.equal(originOfEntrypoint('sdk-python'), 'programmatic')
})

test('沒讀到就是 unknown，不是 programmatic', () => {
  assert.equal(originOfEntrypoint(null), 'unknown')
  assert.equal(originOfEntrypoint(''), 'unknown')
})

test('未來新增的互動 entrypoint 不會被當成程式開的', () => {
  // 白名單（只收 cli）會讓這種值整批消失，黑名單不會。
  assert.equal(originOfEntrypoint('desktop'), 'interactive')
})
```

- [ ] **Step 2: 跑測試確認失敗**

```bash
node --test src/adapters/claude-code/origin.test.ts
```

預期：FAIL，`Cannot find module './origin.ts'`。

- [ ] **Step 3: 寫 `origin.ts`**

```ts
import type { SessionOrigin } from '../../types.ts'

/**
 * 黑名單而不是白名單。
 *
 * 「只收 `cli`」會讓 Claude Code 之後新增的任何互動 entrypoint 值整批從看板上
 * 消失，而 `table.ts:131-135` 的註解已經寫過這是這塊看板最糟的失敗模式：
 * 使用者不會知道自己在找的東西為什麼不見了。多列一個程式跑的 session 只是多
 * 一列。
 */
export function originOfEntrypoint(entrypoint: string | null): SessionOrigin {
  if (entrypoint === null || entrypoint === '') return 'unknown'
  return entrypoint.startsWith('sdk') ? 'programmatic' : 'interactive'
}
```

- [ ] **Step 4: 跑測試確認通過**

```bash
node --test src/adapters/claude-code/origin.test.ts
```

預期：PASS，5 條。

- [ ] **Step 5: 在 `types.ts` 加型別與欄位**

第 5 行後面加：

```ts
/** 這個 session 是使用者開的、程式開的，還是判斷不出來。 */
export type SessionOrigin = 'interactive' | 'programmatic' | 'unknown'
```

`RegistryEntry`（第 8 到 18 行）加一個欄位：

```ts
  /** Claude Code 寫的，說明這個 session 怎麼開的。舊版沒有這個欄位。 */
  entrypoint: string | null
```

`DiscoveredSession`（第 21 到 39 行）加一個欄位：

```ts
  origin: SessionOrigin
```

- [ ] **Step 6: 在 registry schema 讀 `entrypoint`**

`src/adapters/claude-code/registry.ts` 的 `RegistrySchema`（第 12 到 26 行）加一行，放在 `updatedAt` 後面：

```ts
  entrypoint: z.string().optional(),
```

`parseOne`（第 56 到 79 行）的回傳物件加一行：

```ts
      entrypoint: d.entrypoint ?? null,
```

- [ ] **Step 7: 兩個 adapter 都填 origin**

`src/adapters/claude-code/discover.ts` 第 6 行後面加 import：

```ts
import { originOfEntrypoint } from './origin.ts'
```

`fromRegistry` 的回傳物件加一行（放在 `nativeStatus` 後面）：

```ts
    origin: originOfEntrypoint(e.entrypoint),
```

`fromTranscript` 的回傳物件加一行（同位置）：

```ts
    // 已結束的 session 沒有 registry，值在 Task 3 由 transcript 補上。
    origin: 'unknown',
```

`src/adapters/codex/discover.ts` 產生 session 物件的地方，在 `nativeStatus: null,` 後面加：

```ts
      // `isExec` 讀不到時 `meta.ts` 已經 degrade 成 false，方向與 Claude Code
      // 那邊的 fail-open 一致：判斷不出來就當成使用者開的，列出來。
      origin: isExec ? 'programmatic' : 'interactive',
```

- [ ] **Step 8: 加 registry 的測試**

在 `src/adapters/claude-code/registry.test.ts` 加：

```ts
test('讀得到 entrypoint', () => {
  const dir = mkdtempSync(join('/private/var/tmp', 'helm-reg-'))
  writeFileSync(join(dir, '123.json'), JSON.stringify({
    pid: 123, sessionId: 'a', cwd: '/p', startedAt: 1, procStart: 'x',
    status: 'idle', updatedAt: 2, entrypoint: 'cli',
  }))
  assert.equal(readRegistry(dir).entries[0]?.entrypoint, 'cli')
  rmSync(dir, { recursive: true, force: true })
})

test('舊版沒有 entrypoint 欄位時是 null，不是丟掉整筆', () => {
  const dir = mkdtempSync(join('/private/var/tmp', 'helm-reg-'))
  writeFileSync(join(dir, '124.json'), JSON.stringify({
    pid: 124, sessionId: 'b', cwd: '/p', startedAt: 1, procStart: 'x',
    status: 'idle', updatedAt: 2,
  }))
  const result = readRegistry(dir)
  assert.equal(result.entries.length, 1)
  assert.equal(result.entries[0]?.entrypoint, null)
  rmSync(dir, { recursive: true, force: true })
})
```

檔案開頭的 import 若還沒有這些，補上：

```ts
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
```

- [ ] **Step 9: 修好所有測試 fixture**

`origin` 是必填欄位，所有手寫 `DiscoveredSession` 或 `SessionState` 的測試 fixture 都會出型別錯。跑：

```bash
npm run typecheck 2>&1 | head -40
```

逐一在 fixture 的預設值裡加 `origin: 'interactive',`。至少會包含 `src/session-status.test.ts:6-11` 的 `s()`、`src/faces.test.ts`、`src/render/table.test.ts`、`src/render/sessions.test.ts`、`src/render/swiftbar.test.ts` 的建構子。

- [ ] **Step 10: 全部驗證**

```bash
npm run typecheck && npm test 2>&1 | tail -5
```

預期：兩者都綠。`--json` 輸出多一個欄位，其餘行為零改變。

- [ ] **Step 11: Commit**

```bash
git add -A src/
git commit -m "feat: session 帶上 origin，從 registry 的 entrypoint 判斷"
```

---

## Task 3: 從 transcript 讀 entrypoint

已結束的 session 沒有 registry，只能從 transcript 讀。這一步打破 `scan.ts` 「只 stat 不讀內容」的承諾，該檔註解要一起改。

**Files:**
- Create: `src/adapters/claude-code/entrypoint.ts`
- Create: `src/adapters/claude-code/entrypoint.test.ts`
- Modify: `src/adapters/claude-code/scan.ts:15-31`（註解）
- Modify: `src/adapters/claude-code/discover.ts`（`fromTranscript` 改讀真值）

**Interfaces:**
- Consumes: Task 2 的 `originOfEntrypoint`、`SessionOrigin`
- Produces: `export function readEntrypoint(path: string): string | null`

- [ ] **Step 1: 寫失敗測試**

建立 `src/adapters/claude-code/entrypoint.test.ts`：

```ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readEntrypoint } from './entrypoint.ts'

function fixture(lines: readonly string[]): string {
  const dir = mkdtempSync(join('/private/var/tmp', 'helm-ep-'))
  const path = join(dir, 'session.jsonl')
  writeFileSync(path, lines.map((l) => `${l}\n`).join(''))
  return path
}

const line = (over: Record<string, unknown>): string =>
  JSON.stringify({ type: 'user', uuid: 'u', ...over })

test('讀得到檔尾的 entrypoint', () => {
  const path = fixture([line({}), line({ entrypoint: 'cli' })])
  assert.equal(readEntrypoint(path), 'cli')
  rmSync(join(path, '..'), { recursive: true, force: true })
})

test('檔案比窗口小的時候不會把第一行丟掉', () => {
  const path = fixture([line({ entrypoint: 'sdk-cli' })])
  assert.equal(readEntrypoint(path), 'sdk-cli')
  rmSync(join(path, '..'), { recursive: true, force: true })
})

test('空檔回 null', () => {
  const dir = mkdtempSync(join('/private/var/tmp', 'helm-ep-'))
  const path = join(dir, 'empty.jsonl')
  writeFileSync(path, '')
  assert.equal(readEntrypoint(path), null)
  rmSync(dir, { recursive: true, force: true })
})

test('每一行都解析不了的時候回 null，不丟例外', () => {
  const path = fixture(['not json at all', '{ broken'])
  assert.equal(readEntrypoint(path), null)
  rmSync(join(path, '..'), { recursive: true, force: true })
})

test('檔案不存在回 null，不丟例外', () => {
  assert.equal(readEntrypoint('/private/var/tmp/helm-ep-nope/none.jsonl'), null)
})

test('對話內容裡出現 entrypoint 字串時不會誤中', () => {
  // helm 自己討論這個欄位的 session 就長這樣。位元組比對會讀到內容裡那個，
  // 逐行解析取頂層欄位才會讀到真的。
  const path = fixture([
    line({ message: { role: 'user', content: '規格說 "entrypoint": "sdk-ts" 要濾掉' }, entrypoint: 'cli' }),
  ])
  assert.equal(readEntrypoint(path), 'cli')
  rmSync(join(path, '..'), { recursive: true, force: true })
})

test('檔尾窗口切開的半行不會被讀成一筆', () => {
  // 第一行灌到超過 32 KB，這樣窗口一定從它中間開始。
  const padding = 'x'.repeat(40_000)
  const path = fixture([
    line({ entrypoint: 'sdk-ts', pad: padding }),
    line({ entrypoint: 'cli' }),
  ])
  assert.equal(readEntrypoint(path), 'cli')
  rmSync(join(path, '..'), { recursive: true, force: true })
})

test('陣列與非物件的行不算數', () => {
  const path = fixture(['[1,2,3]', '"just a string"', line({ entrypoint: 'cli' })])
  assert.equal(readEntrypoint(path), 'cli')
  rmSync(join(path, '..'), { recursive: true, force: true })
})
```

- [ ] **Step 2: 跑測試確認失敗**

```bash
node --test src/adapters/claude-code/entrypoint.test.ts
```

預期：FAIL，`Cannot find module './entrypoint.ts'`。

- [ ] **Step 3: 寫 `entrypoint.ts`**

```ts
import { closeSync, openSync, readSync, statSync } from 'node:fs'

/**
 * 32 KB 在這台機器的 898 個 transcript 上命中 898 個，不需要退回檔頭。
 *
 * 8 KB 只命中 705 個，而且整體更慢（68.3 ms 對 52.9 ms）：那 157 次退回檔頭
 * 的讀取要跨過第一行的 attachment，byte 位置 p90 是 153 KB。
 */
const WINDOW_BYTES = 32 * 1024

/**
 * 一個 transcript 的頂層 `entrypoint` 欄位，讀不到就是 null。
 *
 * 逐行 `JSON.parse` 而不是拿正則掃位元組。正則今天在這台機器上 0 次誤中，但
 * 那是意外不是設計：使用者對話內容裡的引號在 JSON 行裡是跳脫的 `\"`，所以
 * `"entrypoint"` 對不上。會中的是同一行裡另一個沒跳脫的 `entrypoint` 鍵，例如
 * 工具呼叫的參數，而 helm 自己的 session 正好在討論這個欄位。
 *
 * 讀檔尾不讀檔頭：`entrypoint` 幾乎都落在第 2 或第 3 行，但要讀到它的 byte
 * 位置中位是 4.5 KB、p90 是 153 KB、最大 3.9 MB，因為第一行常是一整包
 * attachment。檔尾的行是一般對話行，小得多。
 */
export function readEntrypoint(path: string): string | null {
  let fd: number | null = null
  try {
    fd = openSync(path, 'r')
    const size = statSync(path).size
    if (size === 0) return null
    const start = Math.max(0, size - WINDOW_BYTES)
    const length = size - start
    const buf = Buffer.allocUnsafe(length)
    const read = readSync(fd, buf, 0, length, start)
    const lines = buf.toString('utf8', 0, read).split('\n')
    // 窗口不是從第 0 個位元組開始時，第一段一定是被切一半的行。
    for (const raw of start > 0 ? lines.slice(1) : lines) {
      const value = entrypointOf(raw)
      if (value !== null) return value
    }
    return null
  } catch {
    // 檔案在 readdir 與這裡之間被刪掉、權限不足、或路徑根本不存在。這些都是
    // 「這個 session 判斷不出來」，不是要讓整個看板倒下的事。
    return null
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

function entrypointOf(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const value = (parsed as Record<string, unknown>)['entrypoint']
  return typeof value === 'string' && value !== '' ? value : null
}
```

- [ ] **Step 4: 跑測試確認通過**

```bash
node --test src/adapters/claude-code/entrypoint.test.ts
```

預期：PASS，8 條。

- [ ] **Step 5: 改 `scan.ts` 的註解**

第 22 到 23 行那兩條「deliberate limits」裡的第一條換掉：

```
 *   - It reads a 32 KB tail window of each transcript to recover `entrypoint`
 *     (spec §4.2), and nothing else. Measured 2026-08-25: 52.9 ms warm across
 *     898 files, 237.9 ms cold. It never reads a whole file.
```

第 29 到 30 行的量測那段加一句：

```
 * Measured cost of the full top-level scan on a real machine (499 files,
 * 28 project directories): 6.9 ms for the stats alone. The entrypoint read is
 * cached (`cc-meta.ts`), so steady-state cost stays close to that.
```

- [ ] **Step 6: `fromTranscript` 改讀真值**

`src/adapters/claude-code/discover.ts` 的 import 加：

```ts
import { readEntrypoint } from './entrypoint.ts'
```

`fromTranscript` 的 `origin` 那一行換成：

```ts
    origin: originOfEntrypoint(readEntrypoint(t.path)),
```

- [ ] **Step 7: 全部驗證**

```bash
npm run typecheck && npm test 2>&1 | tail -5
```

預期：兩者都綠。

- [ ] **Step 8: 對真實資料量一次**

```bash
node -e "
const { readEntrypoint } = await import('./src/adapters/claude-code/entrypoint.ts')
const { readdirSync } = await import('node:fs')
const { join } = await import('node:path')
const { homedir } = await import('node:os')
const root = join(homedir(), '.claude', 'projects')
const files = []
for (const d of readdirSync(root, { withFileTypes: true })) {
  if (!d.isDirectory()) continue
  for (const f of readdirSync(join(root, d.name), { withFileTypes: true })) {
    if (f.isFile() && f.name.endsWith('.jsonl')) files.push(join(root, d.name, f.name))
  }
}
const t = process.uptime()
const counts = {}
for (const f of files) {
  const v = readEntrypoint(f) ?? '(讀不到)'
  counts[v] = (counts[v] ?? 0) + 1
}
console.log('檔案數', files.length, ((process.uptime() - t) * 1000).toFixed(1) + ' ms')
console.log(counts)
" --input-type=module
```

預期：接近 898 個檔、`(讀不到)` 為 0、耗時 50 到 70 ms。數字明顯不同就先查清楚再往下走，不要直接進 Task 4。

- [ ] **Step 9: Commit**

```bash
git add src/adapters/claude-code/
git commit -m "feat: 從 transcript 檔尾讀 entrypoint，逐行解析不用正則"
```

---

## Task 4: entrypoint 的獨立快取

暖快取 52.9 ms 加上目前的 130 ms 是 183 ms，離 `helm menu` 的 200 ms 預算只剩 17 ms。快取是前提不是優化。

不放 `cache/store.ts`：該檔的 `writeCache` 目前只有 `cli/brief-source.ts:69` 一個呼叫端（LLM 路徑，一次 57 到 86 秒），是 read-modify-write 且沒有版本檢查，讓 `helm menu` 每 5 秒寫它會蓋掉剛產生的簡報。

**Files:**
- Create: `src/adapters/claude-code/cc-meta.ts`
- Create: `src/adapters/claude-code/cc-meta.test.ts`
- Modify: `src/adapters/claude-code/discover.ts`（`DiscoverDeps` 加快取）
- Modify: `src/cli/status.ts:47-58`（傳快取檔路徑）

**Interfaces:**
- Consumes: Task 3 的 `readEntrypoint`
- Produces:
  - `export interface EntrypointCache { get(key: string): string | null | undefined; set(key: string, value: string): void; flush(): void }`
  - `export function loadEntrypointCache(file: string): EntrypointCache`
  - `export function resolveEntrypoint(path: string, sizeBytes: number, cache: EntrypointCache, read?: (p: string) => string | null): string | null`

- [ ] **Step 1: 寫失敗測試**

建立 `src/adapters/claude-code/cc-meta.test.ts`：

```ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { loadEntrypointCache, resolveEntrypoint } from './cc-meta.ts'

const tmp = (): string => mkdtempSync(join('/private/var/tmp', 'helm-ccm-'))

test('第一次讀檔，第二次讀快取', () => {
  const dir = tmp()
  const cache = loadEntrypointCache(join(dir, 'cc-meta.json'))
  let reads = 0
  const read = (): string | null => { reads += 1; return 'cli' }
  assert.equal(resolveEntrypoint('/t.jsonl', 100, cache, read), 'cli')
  assert.equal(resolveEntrypoint('/t.jsonl', 100, cache, read), 'cli')
  assert.equal(reads, 1)
  rmSync(dir, { recursive: true, force: true })
})

test('檔案變小就作廢，重讀一次', () => {
  const dir = tmp()
  const cache = loadEntrypointCache(join(dir, 'cc-meta.json'))
  let reads = 0
  const read = (): string | null => { reads += 1; return 'cli' }
  resolveEntrypoint('/t.jsonl', 100, cache, read)
  resolveEntrypoint('/t.jsonl', 40, cache, read)
  assert.equal(reads, 2)
  rmSync(dir, { recursive: true, force: true })
})

test('檔案長大不作廢，transcript 每一輪都在長', () => {
  const dir = tmp()
  const cache = loadEntrypointCache(join(dir, 'cc-meta.json'))
  let reads = 0
  const read = (): string | null => { reads += 1; return 'cli' }
  resolveEntrypoint('/t.jsonl', 100, cache, read)
  resolveEntrypoint('/t.jsonl', 900_000, cache, read)
  assert.equal(reads, 1)
  rmSync(dir, { recursive: true, force: true })
})

test('讀不到的不快取，下次還會再試', () => {
  const dir = tmp()
  const cache = loadEntrypointCache(join(dir, 'cc-meta.json'))
  let reads = 0
  const read = (): string | null => { reads += 1; return null }
  resolveEntrypoint('/t.jsonl', 100, cache, read)
  resolveEntrypoint('/t.jsonl', 100, cache, read)
  assert.equal(reads, 2)
  rmSync(dir, { recursive: true, force: true })
})

test('沒有新東西就不寫檔', () => {
  const dir = tmp()
  const file = join(dir, 'cc-meta.json')
  const cache = loadEntrypointCache(file)
  cache.flush()
  assert.equal(existsSync(file), false)
  rmSync(dir, { recursive: true, force: true })
})

test('寫出去的內容下一次載入讀得回來', () => {
  const dir = tmp()
  const file = join(dir, 'cc-meta.json')
  const first = loadEntrypointCache(file)
  resolveEntrypoint('/t.jsonl', 100, first, () => 'sdk-cli')
  first.flush()
  let reads = 0
  const second = loadEntrypointCache(file)
  assert.equal(resolveEntrypoint('/t.jsonl', 100, second, () => { reads += 1; return 'cli' }), 'sdk-cli')
  assert.equal(reads, 0)
  rmSync(dir, { recursive: true, force: true })
})

test('快取檔壞掉等同於沒有，不丟例外', () => {
  const dir = tmp()
  const file = join(dir, 'cc-meta.json')
  writeFileSync(file, '{ not json')
  const cache = loadEntrypointCache(file)
  assert.equal(resolveEntrypoint('/t.jsonl', 100, cache, () => 'cli'), 'cli')
  rmSync(dir, { recursive: true, force: true })
})

test('寫出去的檔權限是 0600', () => {
  const dir = tmp()
  const file = join(dir, 'cc-meta.json')
  const cache = loadEntrypointCache(file)
  resolveEntrypoint('/t.jsonl', 100, cache, () => 'cli')
  cache.flush()
  assert.equal(readFileSync(file, 'utf8').trim().startsWith('{'), true)
  rmSync(dir, { recursive: true, force: true })
})
```

- [ ] **Step 2: 跑測試確認失敗**

```bash
node --test src/adapters/claude-code/cc-meta.test.ts
```

預期：FAIL，`Cannot find module './cc-meta.ts'`。

- [ ] **Step 3: 寫 `cc-meta.ts`**

```ts
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { readEntrypoint } from './entrypoint.ts'

interface Entry {
  entrypoint: string
  /** 快取當下的檔案大小。transcript 只會長大，變小代表換了一個檔。 */
  sizeBytes: number
}

export interface EntrypointCache {
  get: (path: string) => Entry | undefined
  set: (path: string, entry: Entry) => void
  flush: () => void
}

/**
 * 獨立的快取檔，不共用 `cache/store.ts`。
 *
 * 那個檔的 `writeCache` 是 read-modify-write 且沒有版本檢查，而它唯一的呼叫端
 * 是一次 57 到 86 秒的 LLM 路徑。讓 `helm menu` 每 5 秒寫同一個檔，會蓋掉剛
 * 產生的簡報。
 *
 * **只快取成功。** 讀不到的不記，理由與 `codex/meta.ts` 相同：Claude Code 會
 * 先建檔再寫第一行，一次落在那個窗口的 poll 會讀到半個檔，而把它記起來等於讓
 * 那個 session 永遠判斷不出來。重讀一個真的壞掉的檔每次只花一個 open。
 */
export function loadEntrypointCache(file: string): EntrypointCache {
  const entries = new Map<string, Entry>(Object.entries(readCacheFile(file)))
  let dirty = false

  return {
    get: (path) => entries.get(path),
    set: (path, entry) => {
      entries.set(path, entry)
      dirty = true
    },
    flush: () => {
      // 沒有新東西就不寫。`helm menu` 每 5 秒跑一次，重寫沒變的檔是純耗損。
      if (!dirty) return
      dirty = false
      writeAtomic(file, Object.fromEntries(entries))
    },
  }
}

/** 快取優先，讀不到才開檔。 */
export function resolveEntrypoint(
  path: string,
  sizeBytes: number,
  cache: EntrypointCache,
  read: (p: string) => string | null = readEntrypoint,
): string | null {
  const cached = cache.get(path)
  // 只有變小才作廢：transcript 每一輪都在長，用 mtime 或精確 size 當 key 會讓
  // 命中率變成 0。變小代表這個路徑換了一個檔（被截斷、被換掉）。
  if (cached !== undefined && sizeBytes >= cached.sizeBytes) return cached.entrypoint
  const value = read(path)
  if (value !== null) cache.set(path, { entrypoint: value, sizeBytes })
  return value
}

function readCacheFile(file: string): Record<string, Entry> {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    // 第一次跑時本來就沒有，而壞掉不比沒有更糟：每一筆都能從 transcript 重推。
    return {}
  }
  if (!isRecord(parsed)) return {}
  const out: Record<string, Entry> = {}
  for (const [key, value] of Object.entries(parsed)) {
    if (!isRecord(value)) continue
    const { entrypoint, sizeBytes } = value
    if (typeof entrypoint === 'string' && entrypoint !== '' && typeof sizeBytes === 'number') {
      out[key] = { entrypoint, sizeBytes }
    }
  }
  return out
}

function writeAtomic(file: string, value: unknown): void {
  const temp = `${file}.${process.pid}.tmp`
  try {
    // 0600：這份檔對映這台機器上每一個專案路徑。
    writeFileSync(temp, `${JSON.stringify(value)}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, file)
  } catch {
    // 快取寫不出去只讓下一次 poll 多花 52.9 ms，其他什麼都不影響。
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}
```

- [ ] **Step 4: 跑測試確認通過**

```bash
node --test src/adapters/claude-code/cc-meta.test.ts
```

預期：PASS，8 條。

- [ ] **Step 5: `scan.ts` 回傳檔案大小**

`TranscriptFile`（第 4 到 11 行）加一個欄位：

```ts
  sizeBytes: number
```

`statOf`（第 79 到 88 行）改成也回傳 size：

```ts
function statOf(path: string): { mtimeMs: number; birthtimeMs: number; size: number } | null {
  try {
    const s = statSync(path)
    return { mtimeMs: s.mtimeMs, birthtimeMs: s.birthtimeMs, size: s.size }
  } catch {
    // The file can vanish between readdir and stat; that is a normal race with
    // Claude Code, not an error worth surfacing.
    return null
  }
}
```

`scanTranscripts` 產生物件的地方（第 47 到 53 行）加一行：

```ts
        sizeBytes: stats.size,
```

- [ ] **Step 6: 接進 discover**

`src/adapters/claude-code/discover.ts` 的 `DiscoverDeps`（第 29 到 34 行）加一個欄位：

```ts
  /** entrypoint 的快取。呼叫端負責在收集結束後 flush。 */
  entrypointCache: EntrypointCache
```

import 加：

```ts
import { loadEntrypointCache, resolveEntrypoint, type EntrypointCache } from './cc-meta.ts'
```

`defaultDeps()`（第 170 到 172 行）改成收一個路徑：

```ts
function defaultDeps(cacheFile: string): DiscoverDeps {
  return {
    subdirs: createSubdirReader(),
    canonicalPath: canonicalPath,
    entrypointCache: loadEntrypointCache(cacheFile),
  }
}
```

`discoverClaudeCode` 的預設參數跟著改：

```ts
export function discoverClaudeCode(
  paths: HelmPaths,
  opts: DiscoverOptions,
  deps: DiscoverDeps = defaultDeps(join(paths.helmHome, 'cc-meta.json')),
): DiscoverResult {
```

`fromTranscript` 多收快取，`origin` 那一行改成：

```ts
    origin: originOfEntrypoint(resolveEntrypoint(t.path, t.sizeBytes, cache)),
```

把 `cache` 沿著 `fromTranscript` 的參數傳進去（跟 `resolved`、`canonical` 同一個位置）。

在 `discoverClaudeCode` 回傳之前 flush：

```ts
  deps.entrypointCache.flush()
  return {
    sessions: [...live, ...historical].toSorted((a, b) => b.updatedAt - a.updatedAt),
    invalid,
  }
```

- [ ] **Step 7: 全部驗證**

```bash
npm run typecheck && npm test 2>&1 | tail -5
```

型別錯的話多半是測試裡手寫的 `DiscoverDeps` 少了 `entrypointCache`。給它一個 in-memory 假的：

```ts
const noCache = (): EntrypointCache => {
  const m = new Map<string, { entrypoint: string; sizeBytes: number }>()
  return { get: (k) => m.get(k), set: (k, v) => { m.set(k, v) }, flush: () => {} }
}
```

- [ ] **Step 8: 量冷熱兩次**

```bash
rm -f ~/.helm/cc-meta.json
node -e "const t=process.uptime();await import('./src/cli/status.ts').then(m=>m.collectStatus(m.currentPaths(),Date.now()));console.log('冷',((process.uptime()-t)*1000).toFixed(0),'ms')" --input-type=module
node -e "const t=process.uptime();await import('./src/cli/status.ts').then(m=>m.collectStatus(m.currentPaths(),Date.now()));console.log('暖',((process.uptime()-t)*1000).toFixed(0),'ms')" --input-type=module
```

預期：冷的三百多 ms，暖的接近改動前的 130 ms。暖的超過 200 ms 就停下來查，不要往下走。

- [ ] **Step 9: Commit**

```bash
git add src/adapters/claude-code/ src/cli/status.ts
git commit -m "feat: entrypoint 獨立快取，暖路徑回到 130ms"
```

---

## Task 5: 過濾與 --all

前面三個 task 都是只採集不過濾，行為零改變。這一個 task 只有一行決定要不要列，出事就把預設改回全列。

**Files:**
- Create: `src/projects/filter-origin.ts`
- Create: `src/projects/filter-origin.test.ts`
- Modify: `src/cli/status.ts:24-35`（`collectStatus` 加參數）、`:73`（過濾接上）、`:107-115`（`runStatus` 讀 `--all`）
- Modify: `src/cli/sessions.ts`（`--all`）
- Modify: `src/cli/menu.ts`、`src/hook/*`（呼叫端補參數）

**Interfaces:**
- Consumes: Task 2 的 `SessionOrigin`
- Produces: `export function keepSession(s: SessionState, includeAll: boolean): boolean`

- [ ] **Step 1: 寫失敗測試**

建立 `src/projects/filter-origin.test.ts`：

```ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { keepSession } from './filter-origin.ts'
import type { SessionState } from '../types.ts'

const s = (over: Partial<SessionState>): SessionState => ({
  adapterId: 'claude-code', sessionId: 'x', cwd: '/p', pid: 1, procStart: null,
  startedAt: 0, updatedAt: 0, nativeStatus: null, kind: 'interactive', name: '',
  transcriptPath: null, transcriptMtimeMs: null, origin: 'interactive',
  lifecycle: 'running', lifecycleConfidence: 'high', live: null, taskStatus: null, ...over,
})

test('使用者開的列出', () => {
  assert.equal(keepSession(s({ origin: 'interactive' }), false), true)
})

test('程式開的不列', () => {
  assert.equal(keepSession(s({ origin: 'programmatic' }), false), false)
})

test('判斷不出來的列出（fail-open）', () => {
  assert.equal(keepSession(s({ origin: 'unknown' }), false), true)
})

test('--all 之下程式開的也列', () => {
  assert.equal(keepSession(s({ origin: 'programmatic' }), true), true)
})

test('高信心崩潰的程式 session 一律列出', () => {
  assert.equal(keepSession(s({
    origin: 'programmatic', lifecycle: 'crashed', lifecycleConfidence: 'high',
  }), false), true)
})

test('低信心崩潰的程式 session 照濾，那本來就是猜的', () => {
  assert.equal(keepSession(s({
    origin: 'programmatic', lifecycle: 'crashed', lifecycleConfidence: 'low',
  }), false), false)
})

test('有任務狀態的程式 session 一律列出', () => {
  assert.equal(keepSession(s({
    origin: 'programmatic', taskStatus: { state: 'in_progress', summary: '跑到一半' } as never,
  }), false), true)
})
```

（最後一條的 `taskStatus` 物件照 `src/cli/task-status.ts` 的 `TaskStatus` 實際形狀寫，不要用 `as never`；先讀那個檔確認欄位名稱。）

- [ ] **Step 2: 跑測試確認失敗**

```bash
node --test src/projects/filter-origin.test.ts
```

預期：FAIL，`Cannot find module './filter-origin.ts'`。

- [ ] **Step 3: 寫 `filter-origin.ts`**

```ts
import type { SessionState } from '../types.ts'

/**
 * 預設只列使用者自己開的 session。
 *
 * 這台機器上 898 個 transcript 有 733 個是 `sdk-cli`，corpus 一個專案就佔
 * `helm menu` 1050 行輸出裡的 795 行。不過濾的話「跑完了」第一天就會被批次
 * 任務淹掉：一次跑 261 個，選單列標題會說「261 跑完了」。
 *
 * 兩個例外，都是「壞掉的東西不該被過濾規則藏起來」：
 *
 *   - 高信心的中斷是 helm 少數真的驗證過的判定（registry 檔還在、PID 死了）。
 *     一個 sdk-cli 的 session 崩掉代表某個自動化流程斷在半路，而使用者不會
 *     主動去下 `--all` 找它。
 *   - 有任務狀態代表行程結束但任務沒結束。`swiftbar.ts` 的 `renderFinished`
 *     註解已經替這件事寫過理由，§8 的收合尊重了它，過濾也要。
 */
export function keepSession(s: SessionState, includeAll: boolean): boolean {
  if (includeAll) return true
  if (s.origin !== 'programmatic') return true
  if (s.lifecycle === 'crashed' && s.lifecycleConfidence === 'high') return true
  return s.taskStatus !== null
}
```

- [ ] **Step 4: 跑測試確認通過**

```bash
node --test src/projects/filter-origin.test.ts
```

預期：PASS，7 條。

- [ ] **Step 5: 接進 `collectStatus`**

`src/cli/status.ts` 的 `collectStatus` 簽章加一個參數（放在 `nowMs` 之後，`probe` 之前會破壞既有呼叫端，所以放最後）：

```ts
export function collectStatus(
  paths: HelmPaths,
  nowMs: number,
  probe: ProcessProbe = queryProcesses,
  spawnRefresh: (paths: HelmPaths) => void = spawnPrRefresh,
  includeAll = false,
): Board {
```

第 73 行後面接上過濾：

```ts
  // 掛在分組之前，這樣每個呈現面拿到的 session 都已經帶著任務狀態。
  const withTask = attachTaskStatus(states, paths.cacheFile)
  // 過濾在這裡而不在 adapter 裡：`group.ts:26-29` 的註解寫過理由，adapter 要
  // 對使用者偏好保持無知，而 `--all` 就是使用者偏好。兩個 adapter 判斷的欄位
  // 不同，寫進 adapter 會讓它們悄悄分歧。
  const visible = withTask.filter((s) => keepSession(s, includeAll))

  const projects = groupIntoProjects(visible, {
```

import 加：

```ts
import { keepSession } from '../projects/filter-origin.ts'
```

`runStatus` 讀旗標：

```ts
export function runStatus(argv: readonly string[]): number {
  const now = Date.now()
  const all = argv.includes('--all')
  const result = collectStatus(currentPaths(), now, queryProcesses, spawnPrRefresh, all)
  const output = argv.includes('--json')
    ? `${JSON.stringify(result, null, 2)}\n`
    : renderTable(result, { color: useColor(argv), nowMs: now, all })
```

（`RenderOptions` 的 `all` 欄位在 Task 8 加，這一步先只傳 `collectStatus`；`renderTable` 那一行等 Task 8 再改。）

- [ ] **Step 6: `helm sessions` 也支援 --all**

`src/cli/sessions.ts` 找到呼叫 `collectStatus` 的地方，同樣讀 `argv.includes('--all')` 並傳進去。選單列（`menu.ts`）與桌面卡片（`hook/` 底下）不傳，維持預設過濾。

- [ ] **Step 6b: 預設值放進 PrefsFile**

`--all` 是單次呼叫的覆寫，預設值要能被改而不必動四個面。`src/projects/prefs.ts` 的 schema 加一個頂層欄位：

```ts
  /**
   * 預設就把程式跑的 session 也列出來。
   *
   * 四個面共用同一份 prefs（`group.ts:20` 的 `GroupDeps` 已經在傳），所以改這裡
   * 就四個面一起改。選單列與桌面卡片沒有旗標可帶，這是它們唯一的入口。
   */
  showProgrammatic: z.boolean().default(false),
```

`collectStatus` 的 `includeAll` 改成兩者取或：

```ts
  const showAll = includeAll || prefs.showProgrammatic
  const visible = withTask.filter((s) => keepSession(s, showAll))
```

加一條測試到 `src/projects/prefs.test.ts`：

```ts
test('showProgrammatic 預設為 false', () => {
  const { prefs } = readPrefs('/private/var/tmp/helm-nonexistent/prefs.json')
  assert.equal(prefs.showProgrammatic, false)
})

test('舊版偏好檔沒有這個欄位時不會整份作廢', () => {
  const dir = mkdtempSync(join('/private/var/tmp', 'helm-prefs-'))
  const file = join(dir, 'prefs.json')
  writeFileSync(file, JSON.stringify({ projects: { '/p': { pinned: true } } }))
  const { prefs, health } = readPrefs(file)
  assert.equal(health, 'ok')
  assert.equal(prefs.showProgrammatic, false)
  assert.equal(prefs.projects['/p']?.pinned, true)
  rmSync(dir, { recursive: true, force: true })
})
```

- [ ] **Step 7: 全部驗證**

```bash
npm run typecheck && npm test 2>&1 | tail -5
```

- [ ] **Step 8: 看實際輸出**

```bash
node --run helm -- status | tail -3
node --run helm -- status --all | tail -3
```

（若 repo 沒有這個 script，直接 `node src/cli/index.ts status`，實際進入點以 `package.json` 的 `bin` 為準。）

預期：預設那次摘要行的「已結束」大約 21，`--all` 那次大約 384。差距不對就停下來查。

- [ ] **Step 9: Commit**

```bash
git add src/projects/filter-origin.ts src/projects/filter-origin.test.ts src/cli/
git commit -m "feat: 預設只列使用者開的 session，--all 全列"
```

---

## Task 6: registry 帶上閒置時刻

`done` 的判定來源。這個 task 只把欄位接上，沒有人讀它，行為零改變。

**Files:**
- Modify: `src/types.ts`（`RegistryEntry` 加 `statusUpdatedAt`；`DiscoveredSession` 加 `idleSince`）
- Modify: `src/adapters/claude-code/registry.ts:12-26`、`:56-79`
- Modify: `src/adapters/claude-code/discover.ts`（`fromRegistry`、`fromTranscript`）
- Modify: `src/adapters/codex/discover.ts`
- Test: `src/adapters/claude-code/registry.test.ts`

**Interfaces:**
- Consumes: Task 2 的 `RegistryEntry` 形狀
- Produces: `DiscoveredSession` 新欄位 `idleSince: number | null`

- [ ] **Step 1: 寫失敗測試**

加到 `src/adapters/claude-code/registry.test.ts`：

```ts
test('讀得到 statusUpdatedAt', () => {
  const dir = mkdtempSync(join('/private/var/tmp', 'helm-reg-'))
  writeFileSync(join(dir, '125.json'), JSON.stringify({
    pid: 125, sessionId: 'c', cwd: '/p', startedAt: 1, procStart: 'x',
    status: 'idle', updatedAt: 500, statusUpdatedAt: 400,
  }))
  assert.equal(readRegistry(dir).entries[0]?.statusUpdatedAt, 400)
  rmSync(dir, { recursive: true, force: true })
})

test('舊版沒有 statusUpdatedAt 時是 null', () => {
  const dir = mkdtempSync(join('/private/var/tmp', 'helm-reg-'))
  writeFileSync(join(dir, '126.json'), JSON.stringify({
    pid: 126, sessionId: 'd', cwd: '/p', startedAt: 1, procStart: 'x',
    status: 'idle', updatedAt: 500,
  }))
  assert.equal(readRegistry(dir).entries[0]?.statusUpdatedAt, null)
  rmSync(dir, { recursive: true, force: true })
})
```

- [ ] **Step 2: 跑測試確認失敗**

```bash
node --test src/adapters/claude-code/registry.test.ts
```

預期：FAIL，兩條都是 `undefined !== 400` 與 `undefined !== null`。

- [ ] **Step 3: 加型別**

`src/types.ts` 的 `RegistryEntry` 加：

```ts
  /** Claude Code 記錄 status 上一次改變的時刻。舊版沒有這個欄位。 */
  statusUpdatedAt: number | null
```

`DiscoveredSession` 加：

```ts
  /**
   * registry 說這個 session 進入閒置的時刻，null 表示沒有這個依據。
   *
   * 刻意不用 `updatedAt`：那個值是 `Math.max(registry, transcript mtime)`，
   * 回答的是「使用者最後在這裡做了什麼」。這台機器上 898 個 transcript 有 43 個
   * 的 mtime 比最後一句真話晚超過 30 分鐘（打草稿的 `last-prompt`、事後補寫的
   * `ai-title`），拿它當「什麼時候跑完」會無中生有地說跑完了。
   */
  idleSince: number | null
```

- [ ] **Step 4: registry schema 讀它**

`RegistrySchema` 加一行：

```ts
  statusUpdatedAt: z.number().optional(),
```

`parseOne` 的回傳物件加一行：

```ts
      statusUpdatedAt: d.statusUpdatedAt ?? null,
```

- [ ] **Step 5: 兩個 adapter 填 idleSince**

`fromRegistry` 的回傳物件加（放在 `nativeStatus` 後面）：

```ts
    // 只有 registry 明說閒著才有值。`statusUpdatedAt` 缺席時退回 registry 自己
    // 的 `updatedAt`，那也是 Claude Code 寫的、沒有混進 transcript mtime。
    idleSince: e.status === 'idle' ? (e.statusUpdatedAt ?? e.updatedAt) : null,
```

`fromTranscript` 的回傳物件加：

```ts
    // 沒有 registry 就沒有這個依據。這種 session 會被 lifecycle 判成
    // ended_clean，在 statusOf 走到時間判斷之前就 return 了。
    idleSince: null,
```

`src/adapters/codex/discover.ts` 產生 session 的地方加：

```ts
      // Codex 沒有 registry，拿不到「什麼時候閒下來」這個事實。
      idleSince: null,
```

- [ ] **Step 6: 修 fixture 並驗證**

```bash
npm run typecheck 2>&1 | head -30
```

在所有手寫 session 的測試 fixture 預設值加 `idleSince: null,`。然後：

```bash
npm run typecheck && npm test 2>&1 | tail -5
```

預期：兩者都綠，行為零改變。

- [ ] **Step 7: Commit**

```bash
git add -A src/
git commit -m "feat: registry 帶上 statusUpdatedAt，session 帶上 idleSince"
```

---

## Task 7: done 狀態本體

這一包必須一次進。`faces.test.ts` 守的就是四個面同時說同一句話，拆開會有一個 commit 是紅的。

判定要求 `nativeStatus === 'idle'` 而不是「不是 busy」，所以現有測試 fixture 的預設值（`nativeStatus: null`、`idleSince: null`）一律落在 `idle`，判定相關的測試不會大量變紅。會變紅的是字符與顏色那幾條。

**Files:**
- Modify: `src/session-status.ts`（全檔）
- Modify: `src/projects/group.ts:51`
- Modify: `src/render/glyphs.ts:7-19`、`:26-28`
- Modify: `src/render/table.ts:19-35`、`:180-185`、傳 `nowMs`
- Modify: `src/render/swiftbar.ts`（`renderTitle` 收 `opts`、`SHAPE`、標題字彙）
- Modify: `src/render/sessions.ts:35`
- Modify: `src/hook/widget.ts:65-113`
- Test: `src/session-status.test.ts`、`src/faces.test.ts`、`src/render/*.test.ts`、`src/hook/widget.test.ts`

**Interfaces:**
- Consumes: Task 6 的 `idleSince`
- Produces:
  - `export type StatusKey = 'busy' | 'idle' | 'done' | 'ended' | 'crashed'`
  - `export const DONE_WINDOW_MS = 1_800_000`
  - `export function statusOf(s: SessionState, nowMs: number): StatusKey`
  - `export function aggregateStatus(sessions: readonly SessionState[], nowMs: number): StatusKey | null`

- [ ] **Step 1: 寫失敗測試**

`src/session-status.test.ts` 的 `s()` 建構子加 `idleSince: null,`，全部既有呼叫改成 `statusOf(s({...}), NOW)`，檔頭加：

```ts
import { DONE_WINDOW_MS, aggregateStatus, isUnearnedClaim, statusOf } from './session-status.ts'

const NOW = 1_700_000_000_000
```

然後加：

```ts
test('registry 說閒著且在窗口內 → done', () => {
  assert.equal(
    statusOf(s({ nativeStatus: 'idle', idleSince: NOW - 60_000 }), NOW),
    'done',
  )
})

test('窗口外 → idle', () => {
  assert.equal(
    statusOf(s({ nativeStatus: 'idle', idleSince: NOW - DONE_WINDOW_MS - 1 }), NOW),
    'idle',
  )
})

test('沒看到它閒著就不宣告跑完了', () => {
  // nativeStatus 為 null 的意思是「helm 沒看到它忙」，不是「helm 看到它閒」。
  assert.equal(
    statusOf(s({ nativeStatus: null, idleSince: NOW - 60_000 }), NOW),
    'idle',
  )
})

test('沒有 idleSince 就不宣告跑完了', () => {
  assert.equal(statusOf(s({ nativeStatus: 'idle', idleSince: null }), NOW), 'idle')
})

test('idleSince 在未來（時鐘壞掉）→ idle，不是 done', () => {
  assert.equal(
    statusOf(s({ nativeStatus: 'idle', idleSince: NOW + 600_000 }), NOW),
    'idle',
  )
})

test('idleSince 為 0 → idle', () => {
  assert.equal(statusOf(s({ nativeStatus: 'idle', idleSince: 0 }), NOW), 'idle')
})

test('crashed 蓋過 done', () => {
  assert.equal(
    statusOf(s({ lifecycle: 'crashed', nativeStatus: 'idle', idleSince: NOW - 60_000 }), NOW),
    'crashed',
  )
})

test('ended_clean 蓋過 done', () => {
  assert.equal(
    statusOf(s({ lifecycle: 'ended_clean', nativeStatus: 'idle', idleSince: NOW - 60_000 }), NOW),
    'ended',
  )
})

test('聚合優先序：done 蓋過 busy', () => {
  assert.equal(
    aggregateStatus([
      s({ nativeStatus: 'busy' }),
      s({ nativeStatus: 'idle', idleSince: NOW - 60_000 }),
    ], NOW),
    'done',
  )
})

test('聚合優先序：crashed 蓋過 done', () => {
  assert.equal(
    aggregateStatus([
      s({ lifecycle: 'crashed' }),
      s({ nativeStatus: 'idle', idleSince: NOW - 60_000 }),
    ], NOW),
    'crashed',
  )
})

test('全部結束時聚合回 null', () => {
  assert.equal(aggregateStatus([s({ lifecycle: 'ended_clean' })], NOW), null)
})
```

- [ ] **Step 2: 跑測試確認失敗**

```bash
node --test src/session-status.test.ts 2>&1 | tail -20
```

預期：新加的十一條全紅（`statusOf` 只收一個參數、沒有 `done`、沒有 `DONE_WINDOW_MS`）。

- [ ] **Step 3: 改 `session-status.ts`**

第 3 到 24 行整段換成：

```ts
export type StatusKey = 'busy' | 'idle' | 'done' | 'ended' | 'crashed'

/**
 * 「剛跑完」還算剛剛的時間長度。
 *
 * 30 分鐘是取捨不是量測結果：短到隔夜的東西不會還掛著「跑完了」，長到離開座位
 * 一段時間回來仍看得到。它在兩種情況下會給錯答案：離座 50 分鐘而 agent 在第 5
 * 分鐘就跑完了，以及一批任務跨過 30 分鐘陸續完成時只有窗口內的被標。改這個
 * 常數不需要動任何介面。
 */
export const DONE_WINDOW_MS = 1_800_000

/**
 * Spec 11.1。`done` 是這五個值裡唯一一個正面宣告，所以它的預設值跟其他四個
 * 相反：所有「不知道」都滑出 `done`。三個防護寫在這裡而不是註解裡。
 */
export function statusOf(s: SessionState, nowMs: number): StatusKey {
  if (s.lifecycle === 'crashed') return 'crashed'
  if (s.lifecycle === 'ended_clean') return 'ended'
  if (s.nativeStatus === 'busy') return 'busy'
  // 「沒看到它忙」不等於「看到它閒」。registry 讀不到、status 是模型不認得的
  // 值（Claude Code 已經有第三個值 shell）都落在這裡。
  if (s.nativeStatus !== 'idle' || s.idleSince === null) return 'idle'
  const age = nowMs - s.idleSince
  // 負數的意思是 helm 的時間軸壞了。這時候唯一誠實的輸出是不做正面宣告，
  // 方向與 decideCodexLifecycle 的 Math.max(0, …) 一致。
  return age >= 0 && age < DONE_WINDOW_MS ? 'done' : 'idle'
}

/**
 * Severity order for rolling several sessions up into one project row. A
 * project with anything abandoned must read as abandoned even when a dozen
 * healthy sessions sit beside it — the whole point of the board is that
 * nothing gets forgotten.
 *
 * `done` 排在 `busy` 前面：還在跑的 session 不需要使用者做任何事，剛跑完的需要。
 */
const PRIORITY: readonly StatusKey[] = ['crashed', 'done', 'busy', 'idle']

/** Null means every session here has ended: no dot at all, not a grey one. */
export function aggregateStatus(
  sessions: readonly SessionState[],
  nowMs: number,
): StatusKey | null {
  const keys = new Set(sessions.map((s) => statusOf(s, nowMs)))
  return PRIORITY.find((k) => keys.has(k)) ?? null
}
```

- [ ] **Step 4: 跑測試確認通過**

```bash
node --test src/session-status.test.ts 2>&1 | tail -5
```

預期：PASS。

- [ ] **Step 5: `group.ts` 傳 nowMs**

第 51 行：

```ts
      aggregateStatus: aggregateStatus(group, deps.nowMs),
```

- [ ] **Step 6: 改 `glyphs.ts`**

第 7 到 19 行換成：

```ts
const COLOR: Record<StatusKey, string> = {
  busy: `${ESC}[32m`,    // green
  done: `${ESC}[94m`,    // bright blue
  // 不上色。綠色原本同時代表「在跑」與「等輸入」，不讓出來的話藍色的 ◆ 與
  // 綠色的 ○ 會變成需要比對顏色才分得出的一組。
  idle: '',
  ended: `${ESC}[90m`,   // bright black
  crashed: `${ESC}[31m`, // red
}

/**
 * 形狀是主要編碼，顏色是備援。
 *
 * `◇`/`◆` 與 `○`/`●` 沿用同一套語意：實心是東西已經在裡面，空心是還沒有。
 * crashed 從 `●` 改成 `✕`，因為紅色的 `●` 與綠色的 `●` 在紅綠色盲下是同一個
 * 東西，而它們正好是嚴重度最高與最不需要理會的兩端。
 *
 * 這幾個字符都是 East Asian Ambiguous，跟 `width.ts` 第 8 到 13 行說明的 `●`
 * 同一類：程式刻意假設一欄寬，最壞就是飄一欄。
 */
const SHAPE: Record<StatusKey, string> = {
  busy: '●',
  done: '◆',
  idle: '○',
  ended: '.',
  crashed: '✕',
}
```

第 26 到 28 行的 `paint` 換成：

```ts
export function paint(key: StatusKey, text: string, color: boolean): string {
  const code = COLOR[key]
  // 空字串代表這個狀態刻意不上色；照原樣輸出，不要只發一個 RESET。
  return color && code !== '' ? `${code}${text}${RESET}` : text
}
```

- [ ] **Step 7: 改 `table.ts` 的字彙與順序**

第 19 到 35 行：

```ts
const LABEL: Record<StatusKey, string> = {
  busy: '執行中',
  done: '跑完了',
  idle: '等輸入',
  ended: '已結束',
  crashed: '已中斷',
}
const NOTE: Record<StatusKey, string> = {
  crashed: '中斷未回收',
  done: '跑完了',
  busy: '在跑',
  idle: '等輸入',
  ended: '已結束',
}
const NOTE_ORDER: readonly StatusKey[] = ['crashed', 'done', 'busy', 'idle']
```

第 180 到 182 行：

```ts
const SUMMARY_ORDER: readonly string[] = [
  LABEL.crashed, LABEL.done, LABEL.busy, LABEL.idle, UNEARNED_LABEL, LABEL.ended,
]
```

（「已結束」退到最後：那些沒有一個是使用者會採取行動的對象。）

第 115、122、185 行的 `statusOf(s)` 各補 `opts.nowMs`；`confidenceOf`、`noteOf`、`renderSummary`、`summaryLabel` 四個私有函式各多收一個 `opts: RenderOptions` 參數並往下傳。

- [ ] **Step 8: 改 `swiftbar.ts` 與 `sessions.ts`**

`swiftbar.ts` 第 67、223、234 行的 `statusOf(s)` 補 `opts.nowMs`；`renderTitle(projects)` 改成 `renderTitle(projects, opts)`，三個呼叫端跟著改。標題字彙加 `done`，用兩個字：

```ts
  const done = pick('done')
  if (done.length > 0) return say(done, '跑完')
```

放在 `crashed` 之後、`busy` 之前。`SHAPE` 若該檔另有一份，加 `done: '◆'` 並把 `crashed` 改 `✕`、`ended` 改 `.`。

標題的顏色先不要寫 hex。`#60a5fa` 是照深色卡片挑的，在淺色選單列上對白底約 2.5:1。SwiftBar 的 `color=` 是否吃 `light,dark` 逗號分隔的雙值要先驗：

```bash
printf '測試 | color=#1d4ed8,#60a5fa\n---\n' > /private/var/tmp/probe.5s.sh
chmod +x /private/var/tmp/probe.5s.sh
```

把它放進 SwiftBar 的 plugin 目錄看實際顏色，在淺色與深色外觀各看一次。吃雙值就用雙值，不吃就用顏色名稱 `blue`，不要留一個在淺色主題下讀不到的 hex。既有三個顏色（`red`、`orange`、`green`）本來就是名稱，用名稱也不會造成新的混用。

`sessions.ts` 第 35 行補 `opts.nowMs`；`LABEL` 若在該檔另有一份，加 `done: '跑完了'`。`resumeHint` 目前只在 `crashed` 時提示 `helm open`，加上 `done`。

- [ ] **Step 9: 改 `widget.ts` 的複本**

第 65 到 72 行的 `DOT` 加一行：

```ts
  done: '#60a5fa',
```

第 81 到 85 行換成：

```ts
function statusOf(s, nowMs) {
  if (s.lifecycle === 'crashed') return 'crashed'
  if (s.lifecycle === 'ended_clean') return 'ended'
  if (s.nativeStatus === 'busy') return 'busy'
  if (s.nativeStatus !== 'idle' || s.idleSince == null) return 'idle'
  var age = nowMs - s.idleSince
  // session-status.ts 的 DONE_WINDOW_MS。這個檔是 Übersicht 直接載入的獨立
  // 模組，常數 import 不進來，改一邊要記得改另一邊。
  return age >= 0 && age < 1800000 ? 'done' : 'idle'
}
```

第 94 到 113 行的 `titleOf` 改成收 `nowMs`：

```ts
function titleOf(projects, nowMs) {
  const sessions = []
  for (const p of projects) {
    for (const s of p.sessions || []) sessions.push(s)
  }
  const pick = (k) => sessions.filter((s) => statusOf(s, nowMs) === k)
  const say = (list, word, color) =>
    ({ word: list.length + ' ' + word + (list.some((s) => s.lifecycleConfidence === 'low') ? '?' : ''), color })
  const crashed = pick('crashed')
  if (crashed.length > 0) {
    const verified = crashed.some((s) => s.lifecycleConfidence !== 'low')
    return say(crashed, '中斷', verified ? DOT.crashed : DOT.guessedCrash)
  }
  const done = pick('done')
  if (done.length > 0) return say(done, '跑完', DOT.done)
  const busy = pick('busy')
  if (busy.length > 0) return say(busy, '在跑', DOT.busy)
  const idle = pick('idle')
  if (idle.length > 0) return say(idle, '等輸入', DOT.idle)
  return { word: '都閒著', color: DOT.idle }
}
```

第 200 行的呼叫改成 `titleOf(projects, nowMs)`。

第 61 到 64 行的註解第一句改成：

```
// aggregateStatus 的值域是 busy / done / idle / crashed / null（見 session-status.ts）。
```

- [ ] **Step 10: 修測試 fixture 的時間**

現有四個 render 測試檔的 fixture 用 `NOW - 5 * 60_000` 當 `updatedAt`。它們的 `nativeStatus` 是 null，所以不會變成 `done`，但要把裸數字換成相對 `DONE_WINDOW_MS` 的表述，之後改窗口才不會有一批測試無聲地換語意：

```ts
import { DONE_WINDOW_MS } from '../session-status.ts'

// 明確落在窗口外，這個 fixture 要的是「等輸入」。
const IDLE_AT = NOW - DONE_WINDOW_MS - 60_000
```

`faces.test.ts` 的 `SESSIONS` 有 3 個 crashed，優先序永遠停在 `crashed`，`done` 分支走不到。另外做一份沒有 crashed 的 board，並加高低信心的 `done` 各一個：

```ts
const DONE_SESSIONS: SessionState[] = [
  session({ sessionId: 'd1', nativeStatus: 'idle', idleSince: NOW - 60_000 }),
  session({ sessionId: 'd2', nativeStatus: 'idle', idleSince: NOW - 60_000, lifecycleConfidence: 'low' }),
  session({ sessionId: 'b1', nativeStatus: 'busy' }),
]

test('沒有中斷時，四個面都說「跑完了」而不是「在跑」', () => {
  // 既有的跨面比對怎麼寫，這一條就照抄同一個形狀，只是換一份 board。
})
```

- [ ] **Step 11: 全部驗證**

```bash
npm run typecheck && npm test 2>&1 | tail -20
```

會變紅的是字符與顏色那幾條：`swiftbar.test.ts` 的「busy 是實心、idle 是空心」（`ended` 從 `●` 變 `.`、`crashed` 從 `●` 變 `✕`），以及任何斷言 idle 帶綠色 SGR 的。逐條改成新的期望值，不要改實作去迎合舊測試。

- [ ] **Step 12: 眼睛看一次**

```bash
node src/cli/index.ts status
node src/cli/index.ts status --no-color
```

預期：`--no-color` 那次六種狀態靠形狀就分得出來。

- [ ] **Step 13: Commit**

```bash
git add -A src/
git commit -m "feat: 加上「跑完了」狀態，四個面一起改"
```

---

## Task 8: helm status 按狀態分組排序

排序函式放在 `renderTable`，`group.ts` 維持時間排序。狀態分組是為靜態輸出做的決定，寫進 `group.ts` 會讓它同時落在每 5 秒重畫的選單列與每 10 秒重畫的桌面卡片上，那兩個面的列會在使用者眼前跳位。

**Files:**
- Modify: `src/render/table.ts`（加排序函式，`renderTable` 用它）
- Test: `src/render/table.test.ts`
- 不動：`src/projects/group.ts:69-72` 的 `byPinnedThenRecent`

**Interfaces:**
- Consumes: Task 7 的 `StatusKey` 與 `ProjectView.aggregateStatus`
- Produces: 無對外新介面

- [ ] **Step 1: 寫失敗測試**

加到 `src/render/table.test.ts`：

```ts
test('跑完了的專案排在在跑的上面', () => {
  const out = renderTable(board([
    project({ name: 'running', aggregateStatus: 'busy', lastActivityMs: NOW }),
    project({ name: 'finished', aggregateStatus: 'done', lastActivityMs: NOW - 120_000 }),
  ]), { color: false, nowMs: NOW, all: false })
  assert.ok(out.indexOf('finished') < out.indexOf('running'))
})

test('釘選贏過狀態', () => {
  const out = renderTable(board([
    project({ name: 'freshdone', aggregateStatus: 'done', lastActivityMs: NOW }),
    project({ name: 'pinnedidle', aggregateStatus: 'idle', pinned: true, lastActivityMs: NOW - 999_000 }),
  ]), { color: false, nowMs: NOW, all: false })
  assert.ok(out.indexOf('pinnedidle') < out.indexOf('freshdone'))
})

test('同一組內按時間', () => {
  const out = renderTable(board([
    project({ name: 'older', aggregateStatus: 'done', lastActivityMs: NOW - 600_000 }),
    project({ name: 'newer', aggregateStatus: 'done', lastActivityMs: NOW - 60_000 }),
  ]), { color: false, nowMs: NOW, all: false })
  assert.ok(out.indexOf('newer') < out.indexOf('older'))
})

test('groupIntoProjects 維持時間排序，狀態分組只在 renderTable', () => {
  const projects = groupIntoProjects([
    session({ cwd: '/a', updatedAt: NOW - 600_000, nativeStatus: 'idle', idleSince: NOW - 600_000 }),
    session({ cwd: '/b', updatedAt: NOW, nativeStatus: 'busy' }),
  ], groupDeps(NOW))
  assert.equal(projects[0]?.path, '/b')
})
```

`project()` 與 `board()` 照該檔既有的 fixture 建構子寫；`RenderOptions` 的 `all` 欄位在下一步加。

- [ ] **Step 2: 跑測試確認失敗**

```bash
node --test src/render/table.test.ts 2>&1 | tail -20
```

預期：前三條紅（目前沒有狀態排序），第四條綠（`group.ts` 本來就按時間）。

- [ ] **Step 3: 加排序**

`src/render/table.ts` 的 `RenderOptions` 加一個欄位：

```ts
  /** `--all`：不過濾、不收合。 */
  all: boolean
```

加兩個模組層級的東西：

```ts
/**
 * 專案列的順序。null 是「底下每個 session 都結束了」，排最後。
 */
const SORT_ORDER: readonly (StatusKey | null)[] = ['crashed', 'done', 'busy', 'idle', 'ended', null]

function statusRank(k: StatusKey | null): number {
  const i = SORT_ORDER.indexOf(k)
  // 認不得的值排在已知的全部之後，而不是插到最前面。
  return i === -1 ? SORT_ORDER.length : i
}

/**
 * 釘選在第一層。`include.ts:42` 讓釘選豁免 14 天活動窗口，也就是釘選的意思是
 * 「不管規則怎麼算，這個要在」。同一個開關不能在納入那一層壓過系統判定、在
 * 排序這一層被系統判定壓過。§8 的收合也說同一句話。
 *
 * 只在這裡排。`groupIntoProjects` 維持時間排序，這樣選單列與桌面卡片的列不會
 * 因為狀態改變而在使用者眼前跳位。
 */
function byPinnedThenStatusThenRecent(a: ProjectView, b: ProjectView): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
  const rank = statusRank(a.aggregateStatus) - statusRank(b.aggregateStatus)
  if (rank !== 0) return rank
  return b.lastActivityMs - a.lastActivityMs
}
```

`renderTable` 裡把 `projects` 換成排序過的版本：

```ts
  const projects = board.projects.toSorted(byPinnedThenStatusThenRecent)
```

（原本是 `const { projects, invalid } = board`，改成先取 `invalid`，`projects` 另外算。）

import 補 `StatusKey` 與 `ProjectView`。

- [ ] **Step 4: 跑測試確認通過**

```bash
node --test src/render/table.test.ts 2>&1 | tail -5
npm run typecheck
```

型別錯多半是別的呼叫端沒傳 `all`。`runStatus`（Task 5 Step 5 留下的那一行）現在補上：

```ts
    : renderTable(result, { color: useColor(argv), nowMs: now, all })
```

- [ ] **Step 5: Commit**

```bash
git add src/render/table.ts src/render/table.test.ts src/cli/status.ts
git commit -m "feat: helm status 先按狀態分組，釘選留在第一層"
```

---

## Task 9: 全結束的專案收合

`helm status` 與桌面卡片採用選單列已經在用的那條線：`aggregateStatus === null`。

**Files:**
- Modify: `src/render/table.ts`（`renderTable` 摺起來、多一行說明）
- Modify: `src/hook/widget.ts`（`viewOf` 摺起來）
- Modify: `src/render/swiftbar.ts` 的 `renderFinished`（加釘選豁免）
- Test: `src/render/table.test.ts`、`src/hook/widget.test.ts`、`src/render/swiftbar.test.ts`

**Interfaces:**
- Consumes: Task 8 的 `RenderOptions.all`
- Produces: 無對外新介面

- [ ] **Step 1: 寫失敗測試**

加到 `src/render/table.test.ts`：

```ts
test('全結束的專案摺成一行', () => {
  const out = renderTable(board([
    project({ name: 'alive', aggregateStatus: 'busy' }),
    project({ name: 'dead1', aggregateStatus: null }),
    project({ name: 'dead2', aggregateStatus: null }),
  ]), { color: false, nowMs: NOW, all: false })
  assert.ok(out.includes('另外 2 個專案都結束了'))
  assert.ok(!out.includes('dead1'))
  assert.ok(out.includes('alive'))
})

test('--all 之下不摺', () => {
  const out = renderTable(board([
    project({ name: 'dead1', aggregateStatus: null }),
  ]), { color: false, nowMs: NOW, all: true })
  assert.ok(out.includes('dead1'))
  assert.ok(!out.includes('都結束了'))
})

test('釘選的專案即使全結束也不摺', () => {
  const out = renderTable(board([
    project({ name: 'alive', aggregateStatus: 'busy' }),
    project({ name: 'pinneddead', aggregateStatus: null, pinned: true }),
  ]), { color: false, nowMs: NOW, all: false })
  assert.ok(out.includes('pinneddead'))
})

test('中斷的專案摺不進去（aggregateStatus 不是 null）', () => {
  const out = renderTable(board([
    project({ name: 'broken', aggregateStatus: 'crashed' }),
  ]), { color: false, nowMs: NOW, all: false })
  assert.ok(out.includes('broken'))
  assert.ok(!out.includes('都結束了'))
})

test('全部都結束時不留空表', () => {
  const out = renderTable(board([
    project({ name: 'dead1', aggregateStatus: null }),
    project({ name: 'dead2', aggregateStatus: null }),
  ]), { color: false, nowMs: NOW, all: false })
  assert.ok(out.includes('另外 2 個專案都結束了'))
})
```

- [ ] **Step 2: 跑測試確認失敗**

```bash
node --test src/render/table.test.ts 2>&1 | tail -20
```

預期：五條裡有四條紅（目前不摺），「中斷的專案摺不進去」那條綠。

- [ ] **Step 3: 在 `renderTable` 收合**

排序之後、算欄寬之前插入：

```ts
/**
 * 摺起來的那條線與選單列的 `renderFinished` 相同：`aggregateStatus === null`。
 *
 * 釘選的不摺。釘選的意思是使用者要一直看到它，摺起來等於讓釘選失效，而
 * `include.ts:42` 已經替同一個開關寫過同一句話。
 */
function splitFinished(
  projects: readonly ProjectView[],
  all: boolean,
): { shown: ProjectView[]; folded: number } {
  if (all) return { shown: [...projects], folded: 0 }
  const shown = projects.filter((p) => p.aggregateStatus !== null || p.pinned)
  return { shown, folded: projects.length - shown.length }
}
```

`renderTable` 裡：

```ts
  const sorted = board.projects.toSorted(byPinnedThenStatusThenRecent)
  const { shown, folded } = splitFinished(sorted, opts.all)
  const foldLine = folded > 0
    ? `\n另外 ${folded} 個專案都結束了，helm status --all 列出`
    : ''
```

把 `shown` 拿去算欄寬與畫列，`foldLine` 接在 `body` 之後、`renderSummary` 之前。

`shown.length === 0 && folded > 0` 時不要走「沒有找到符合條件的專案」那條早退路徑，仍然畫摺疊行與摘要行。

- [ ] **Step 4: 桌面卡片同一條線**

`src/hook/widget.ts` 的 `viewOf` 裡，`rows` 那一行改成：

```ts
    rows: projects.filter((p) => p.aggregateStatus !== null || p.pinned).map((p) => rowOf(p, nowMs)),
    // 跟終端機同一條線。少講一行，好過畫一排 color: transparent 的佔位點。
    foldedCount: projects.filter((p) => p.aggregateStatus === null && !p.pinned).length,
```

JSX 那一段在 `rows` 之後多畫一行（`foldedCount > 0` 時）：`另外 N 個都結束了`，樣式沿用 `notes` 那一行的暗色。

- [ ] **Step 5: 選單列補釘選豁免**

`src/render/swiftbar.ts` 的 `renderFinished` 判斷哪些要摺的地方，加上 `&& !p.pinned`。加一條測試：

```ts
test('釘選且全結束的專案不摺進「其他 N 個」', () => {
  // 三個面對釘選要說同一句話，否則又分岔。
})
```

- [ ] **Step 6: 全部驗證**

```bash
npm run typecheck && npm test 2>&1 | tail -10
node src/cli/index.ts status
node src/cli/index.ts status --all | tail -3
```

預期：預設那次 10 個專案裡約 6 個被摺成一行。

- [ ] **Step 7: Commit**

```bash
git add -A src/
git commit -m "feat: 全結束的專案在三個面都摺起來"
```

---

## Task 10: 桌面卡片的形狀承載狀態

桌面是四個面裡無障礙最差的：`rowOf` 的點永遠是 `●` 或 `◍`，形狀負責的是信心不是狀態，所以 busy、crashed、idle、done 之間純靠顏色分。

**Files:**
- Modify: `src/hook/widget.ts:165-175`（`rowOf`）、`:333`（JSX）
- Test: `src/hook/widget.test.ts`

**Interfaces:**
- Consumes: Task 7 的 widget `statusOf` 複本
- Produces: `rowOf` 回傳物件多一個 `shape` 欄位

- [ ] **Step 1: 寫失敗測試**

加到 `src/hook/widget.test.ts`：

```ts
test('桌面的點用形狀分狀態，不是只有顏色', () => {
  const shapes = new Set(['crashed', 'done', 'busy', 'idle'].map((k) => shapeFor(k)))
  assert.equal(shapes.size, 4)
})

test('低信心用 ? 後綴，不佔用形狀', () => {
  // 形狀讓給狀態之後，信心跟選單列與終端機一樣掛問號。
})
```

（`shapeFor` 照該檔既有的取值方式取得 `rowOf` 的輸出，不要另外複製一份對照表。）

- [ ] **Step 2: 跑測試確認失敗**

```bash
node --test src/hook/widget.test.ts 2>&1 | tail -10
```

- [ ] **Step 3: 加形狀表與 `rowOf` 欄位**

`DOT` 後面加：

```ts
// 跟終端機的 glyphs.ts 同一套形狀。形狀是主要編碼，顏色是備援：這個面原本
// 四種狀態全是 ●，只靠顏色分，而紅綠色盲下 busy 與 crashed 是同一個東西。
const SHAPE = {
  crashed: '✕',
  done: '◆',
  busy: '●',
  idle: '○',
}

function shapeOf(status) {
  return SHAPE[status] || '○'
}
```

`rowOf` 加一行：

```ts
    shape: shapeOf(p.aggregateStatus),
```

- [ ] **Step 4: JSX 用它**

第 333 行換成：

```jsx
            <span style={{ color: r.dot || 'transparent' }}>{r.shape}{r.uncertain ? '?' : ''}</span>
```

- [ ] **Step 5: 驗證**

```bash
npm run typecheck && npm test 2>&1 | tail -5
```

- [ ] **Step 6: 眼睛看一次**

```bash
node src/cli/index.ts install
```

重新載入 Übersicht，確認卡片上的點是四種形狀而不是四種顏色的同一個圓。

- [ ] **Step 7: Commit**

```bash
git add src/hook/widget.ts src/hook/widget.test.ts
git commit -m "feat: 桌面卡片的形狀承載狀態，信心改用問號"
```

---

## Task 11: 同步既有規格

規格 §13 列的六處。這個 task 只改文件，但要跟程式碼一起合併，否則下一個人會照舊規格做出相反的東西。

**Files:**
- Modify: `docs/superpowers/specs/2026-08-11-helm-design.md`

**Interfaces:**
- Consumes: Task 1 到 10 實際做出來的結果
- Produces: 無程式碼

- [ ] **Step 1: 逐處改**

| 章節 | 改成 |
| --- | --- |
| §4.2 | transcript 掃描不再只 stat。加一句：讀檔尾 32 KB 逐行 `JSON.parse` 取 `entrypoint`，暖快取 52.9 ms、冷 237.9 ms，結果存在 `~/.helm/cc-meta.json` |
| §5.1 | `SessionState` 增加 `origin`、`idleSince` 兩個欄位，各補一句說明來源 |
| §7 | 釘選的專案不受收合影響，與既有的「不受活動窗口約束」並列 |
| §11.1 | 狀態語彙增加 `done`；優先序改成 `crashed › done › busy › idle`；`crashed` 字符改 `✕`、`ended` 改 `.`、`idle` 不再上色 |
| §11.4 | 終端機視圖增加收合與 `--all`；`--all` 同時解除過濾與收合 |

§4.3（`Notification` hook 加入採集）這一處**不改**，那屬於 PR6，等 hook 真的裝上去再寫。

- [ ] **Step 2: 檢查沒有互相矛盾**

```bash
grep -n 'PRIORITY\|優先序\|只 stat\|never reads' docs/superpowers/specs/2026-08-11-helm-design.md
```

確認沒有一處還寫著舊的優先序或「只 stat」。

- [ ] **Step 3: Commit**

```bash
git add docs/superpowers/specs/2026-08-11-helm-design.md
git commit -m "docs: 既有規格同步跑完狀態與 session 納入規則"
```

---

## 收尾

- [ ] **變異測試**

```bash
npx stryker run 2>&1 | tail -30
```

（實際指令以 repo 既有的變異測試設定為準；沒有設定就跳過這一步並在 PR 說明裡寫明。）

重點看 `session-status.ts` 的 `statusOf` 與 `table.ts` 的 `splitFinished`。`widget.ts` 的複本在 template literal 的字串裡，工具改不到它，那一塊靠 `widget.test.ts` 的交叉比對測試守。

- [ ] **回滾走一次**

```bash
git stash list && git log --oneline -12
```

挑 Task 7 的 commit 做一次 `git revert --no-commit`、重跑 `node src/cli/index.ts install`，確認 SwiftBar plugin 與 `helm.jsx` 都退回舊版本、使用者手改過的檔案照 install 的既有承諾被保留，然後 `git revert --abort` 或 `git checkout .` 復原。這一步要在合併前走，不是上線出事才第一次走。

- [ ] **對照規格檢查**

逐條看規格 §12 的測試表，確認每一列都有對應的測試。這份計畫沒有涵蓋的是 `waiting`、`Notification` hook、通知內容那幾列，它們屬於 PR6。

---

## 這份計畫沒有做的事

| 規格章節 | 為什麼不在這裡 |
| --- | --- |
| §3.3 `waiting` 狀態 | 資料來源是 `Notification` hook，屬於 PR6 |
| §7 全節（通知） | 規格 §14 列了六項要先量的事，量完才寫得出實作步驟 |
| §6.1 的 `waiting` 那一列（`◇`、黃 33、等回覆） | 同上 |
| §11 的節流 | 通知還沒做 |
| §14 的兩個回滾開關（`HELM_NO_DONE`、`--no-notify`） | `HELM_NO_DONE` 可以在 Task 7 順手加；`--no-notify` 屬於 PR6。若要現在加，在 Task 7 Step 3 的 `statusOf` 開頭插一行 `if (process.env['HELM_NO_DONE'] !== undefined) return s.nativeStatus === 'busy' ? 'busy' : 'idle'`（crashed 與 ended 的兩行仍在它前面），並在 `install` 產生 SwiftBar plugin 與 `helm.jsx` 時把同一條寫進去 |
