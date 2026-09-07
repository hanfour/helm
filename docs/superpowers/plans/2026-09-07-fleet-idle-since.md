# FleetPayload 補上 idleSince 實作計畫

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 讓 `FleetPayload` 帶上 `idleSince`，並把 `statusOf`／`aggregateStatus` 的參數型別窄化成結構介面，使 P3b 與 P3c 都能對 peer 的 session 算出跟本機一致的「跑完了」狀態。

**Architecture:** 兩個獨立的改動。第一個是資料：`FleetSession` 多一個欄位，`toPayload` 多搬一個值，zod schema 多一行。第二個是型別：`statusOf` 與 `aggregateStatus` 的參數從 `SessionState` 換成只要求三個欄位的 `StatusInput`，讓 `FleetSession` 也能餵進同一組函式，不必複製判斷邏輯。兩者都是加法，沒有行為變更。

**Tech Stack:** Node 24、TypeScript 直接執行（無 build step）、`node --test`、zod

**Spec:** `docs/superpowers/specs/2026-09-07-fleet-idle-since-design.md`

## Global Constraints

- 不新增任何 npm 依賴
- 註解一律用繁體中文
- 測試絕不碰真實家目錄：跑測試時 `HELM_NO_REAL_PREFS=1`
- `src/hook/record.mjs` 必須維持沒有任何 import（這次不碰它）
- 單檔 200 到 400 行為常態、800 行為上限；函式少於 50 行
- 全部測試指令用 `npm test`（等同 `node --test "src/**/*.test.ts"`），型別檢查用 `npm run typecheck`
- **`isUnearnedClaim` 不在這次的窄化範圍內**：它讀的是 `lifecycleConfidence`，而 `FleetSession` 把同一個概念叫 `confidence`，欄位名不同，窄化它會編不過

## File Structure

| 檔案 | 這次的責任 |
|---|---|
| `src/serve/payload.ts` | `FleetSession` 加 `idleSince` 欄位、`toPayload` 搬過去、`SessionSchema` 加一行 |
| `src/serve/payload.test.ts` | 搬運的正確性、schema 的舊版相容、`StatusInput` 的結構契約 |
| `src/session-status.ts` | 新增 `StatusInput` 介面，`statusOf` 與 `aggregateStatus` 改吃它 |
| `src/session-status.test.ts` | 不修改。窄化之後靠它的 27 條既有測試證明行為沒變 |

不用改的（已逐一確認）：`src/serve/merge.ts` 傳的是 `FleetPayload` 的參考，不重建 session 物件；`src/serve/page.ts` 沒有任何型別引用 `FleetSession`；`src/serve/merge.test.ts`、`src/serve/peer-cache.test.ts`、`src/cli/peer.test.ts` 三處手寫的 `FleetPayload` 都用 `projects: []`，沒有 `FleetSession` 字面值。

---

### Task 1: `FleetSession` 帶上 `idleSince`

**Files:**
- Modify: `src/serve/payload.ts`（介面第 8-18 行、`toPayload` 第 58-82 行、`SessionSchema` 第 95-109 行）
- Test: `src/serve/payload.test.ts`

**Interfaces:**
- Consumes: `SessionState.idleSince: number | null`（定義在 `src/types.ts` 的 `DiscoveredSession`，`SessionState` 繼承它）
- Produces: `FleetSession.idleSince: number | null`，Task 2 的型別斷言會用到

- [ ] **Step 1: 寫失敗測試**

在 `src/serve/payload.test.ts` 第 96 行（`test('不外送本機路徑與 pid', ...)` 那條之前）插入兩條測試：

```ts
test('idleSince 原樣搬過來，不重新判定', () => {
  // 手機頁面與終端機都靠這個值算「跑完了」。P2 當初做精簡時把它一起拿掉，
  // 結果頁面在資料層面就無法還原 done 狀態。
  const p = toPayload(board({
    projects: [{
      path: '/Users/someone/work/proj',
      name: 'proj',
      pinned: false,
      lastActivityMs: 2_500,
      aggregateStatus: 'idle',
      sessionCount: 1,
      sessions: [session({ nativeStatus: 'idle', idleSince: 1_234 })],
    }],
  }), 'H4', 0)
  assert.equal(p.projects[0]?.sessions[0]?.idleSince, 1_234)
})

test('沒有 idleSince 時是 null，不是 0 也不是 undefined', () => {
  // 0 是合法的時間戳，undefined 會讓 JSON.stringify 整個欄位消失，
  // 兩者都會讓收到的那一端把「不知道」誤讀成別的意思。
  const p = toPayload(board(), 'H4', 0)
  assert.equal(p.projects[0]?.sessions[0]?.idleSince, null)
})
```

在同一個檔案最後（`test('schema 與手寫的介面沒有走岔', ...)` 之後）插入 schema 相容測試：

```ts
test('舊版 peer 少了 idleSince 時給 null，不是整份拒絕', () => {
  // mac-mini 上的 helm 是另一次 clone，升級時間差裡它送來的 payload 不會有
  // 這個欄位。整份拒絕的話那台會整個從畫面上消失，比少一個欄位嚴重得多。
  const old = {
    host: 'mac-mini',
    generatedAt: 1,
    projects: [{
      name: 'proj',
      pinned: false,
      lastActivityMs: 0,
      sessions: [{
        id: 'abc-123',
        lifecycle: 'running',
        confidence: 'high',
        name: 'proj-01',
        nativeStatus: 'idle',
        origin: 'interactive',
        updatedAt: 2_000,
        live: null,
        taskStatus: null,
      }],
    }],
    adapterFailures: [],
    invalid: 0,
    prefsHealth: 'ok',
  }
  // assert.ok 會讓 TypeScript 收窄 safeParse 回的聯集，assert.equal(x, true)
  // 不會（實測過）。收窄之後 parsed.data 才不用加問號。
  const parsed = FleetPayloadSchema.safeParse(old)
  assert.ok(parsed.success)
  assert.equal(parsed.data.projects[0]?.sessions[0]?.idleSince, null)
})
```

- [ ] **Step 2: 跑測試確認失敗**

```bash
HELM_NO_REAL_PREFS=1 node --test src/serve/payload.test.ts
```

預期：三條都失敗。前兩條因為 `idleSince` 是 `undefined`（`toPayload` 還沒搬），第三條因為 schema 還沒有這個欄位，`parsed.data.projects[0].sessions[0].idleSince` 是 `undefined` 而不是 `null`。

- [ ] **Step 3: 介面加欄位**

`src/serve/payload.ts` 的 `FleetSession`，在 `updatedAt` 下面加一行（兩個都是時間戳，放一起）：

```ts
export interface FleetSession {
  id: string
  name: string
  lifecycle: Lifecycle
  confidence: Confidence
  nativeStatus: NativeStatus | null
  origin: SessionOrigin
  updatedAt: number
  /**
   * 進入閒置的時刻，不是「已經閒置多久」。
   *
   * 傳絕對時間戳而不是算好的 done／idle，是因為 peer 資料會被快取（P2 的
   * stale-while-revalidate），算好的離散值在快取撐住的那段時間裡可能已經
   * 過期，而收到的那一端看不出來。
   *
   * 這是寫它那台機器的牆鐘。消費端不能拿自己的 `Date.now()` 去減，那是跨
   * 兩台鐘相減，P2 §3.4 明文禁止。要傳的「現在」是
   * `payload.generatedAt + machine.ageMs`，理由見
   * `docs/superpowers/specs/2026-09-07-fleet-idle-since-design.md` §4。
   */
  idleSince: number | null
  live: { toolName: string; summary: string; ts: number } | null
  taskStatus: TaskStatus | null
}
```

- [ ] **Step 4: `toPayload` 搬過去**

同檔 `toPayload` 裡 `sessions: p.sessions.map(...)` 那段，在 `updatedAt` 下面加一行：

```ts
      sessions: p.sessions.map((s) => ({
        id: s.sessionId,
        name: s.name,
        lifecycle: s.lifecycle,
        confidence: s.lifecycleConfidence,
        nativeStatus: s.nativeStatus,
        origin: s.origin,
        updatedAt: s.updatedAt,
        idleSince: s.idleSince,
        live: s.live === null ? null : { toolName: s.live.toolName, summary: s.live.summary, ts: s.live.ts },
        taskStatus: s.taskStatus,
      })),
```

- [ ] **Step 5: schema 加一行**

同檔 `SessionSchema`，在 `updatedAt` 下面加一行。用 `.catch(null)` 的理由與 `nativeStatus`、`live`、`taskStatus` 相同：舊版 peer 沒有這個欄位時給預設值，不整份拒絕。

```ts
const SessionSchema = z.object({
  id: z.string().min(1),
  lifecycle: z.enum(['running', 'ended_clean', 'crashed']),
  confidence: z.enum(['high', 'low']),
  name: z.string().catch(''),
  nativeStatus: z.enum(['busy', 'idle']).nullable().catch(null),
  origin: z.enum(['interactive', 'programmatic', 'unknown']).catch('unknown'),
  updatedAt: z.number().catch(0),
  idleSince: z.number().nullable().catch(null),
  live: z.object({
    toolName: z.string().catch(''),
    summary: z.string().catch(''),
    ts: z.number().catch(0),
  }).nullable().catch(null),
  taskStatus: z.enum(TASK_STATUSES).nullable().catch(null),
})
```

- [ ] **Step 6: 跑測試確認通過**

```bash
HELM_NO_REAL_PREFS=1 node --test src/serve/payload.test.ts
npm run typecheck
```

預期：payload.test.ts 全綠，typecheck exit 0。

- [ ] **Step 7: 跑全部測試確認沒有連帶壞掉**

```bash
npm test 2>&1 | tail -8
```

預期：全綠。特別留意 `src/cli/serve.test.ts` 那條比對 `/api/fleet` 與 `/api/sessions` 的測試（第 398、401 行）：兩邊都會拿到新欄位，應該仍然相等。

- [ ] **Step 8: Commit**

```bash
git add src/serve/payload.ts src/serve/payload.test.ts
git commit -m "feat: FleetSession 帶上 idleSince

手機頁面與終端機都靠這個值算「跑完了」，P2 精簡 payload 時把它一起拿掉，
造成頁面在資料層面無法還原 done 狀態。傳絕對時間戳不傳算好的狀態，理由
與 P2 的年齡處理同一條原則。

schema 用 .catch(null)：舊版 peer 少這個欄位時給 null，不整份拒絕。"
```

---

### Task 2: 窄化 `statusOf` 與 `aggregateStatus` 的參數型別

**Files:**
- Modify: `src/session-status.ts`（第 1 行 import、第 19 行 `statusOf`、第 52-55 行 `aggregateStatus`）
- Test: `src/serve/payload.test.ts`（結構契約的型別斷言）

**Interfaces:**
- Consumes: Task 1 產出的 `FleetSession.idleSince: number | null`
- Produces: `export interface StatusInput { lifecycle: Lifecycle; nativeStatus: NativeStatus | null; idleSince: number | null }`，`statusOf(s: StatusInput, nowMs: number): StatusKey`，`aggregateStatus(sessions: readonly StatusInput[], nowMs: number): StatusKey | null`

- [ ] **Step 1: 寫失敗測試**

在 `src/serve/payload.test.ts` 最後加一條型別層級的斷言。放這個檔案而不是 `session-status.test.ts`：依賴方向是 serve 指向核心，反過來會讓核心模組的測試知道 serve 的存在。

先改檔案頂端的 import，加入 `FleetSession` 與 `StatusInput`：

```ts
import { toPayload, FleetPayloadSchema, type FleetPayload, type FleetSession } from './payload.ts'
import type { StatusInput } from '../session-status.ts'
```

然後在檔案最後加測試：

```ts
test('SessionState 與 FleetSession 都滿足 StatusInput', () => {
  // 型別層級的契約。哪天有人改了其中一邊的欄位名而另一邊沒跟上，
  // npm run typecheck 會在這裡失敗，而不是等 P3b 接線時才發現。
  // 兩個方向都要：少一邊的話那一邊的漂移就沒有人守。
  const fromSession: StatusInput = {} as SessionState
  const fromFleet: StatusInput = {} as FleetSession
  assert.ok(fromSession !== undefined || fromFleet !== undefined)
})
```

- [ ] **Step 2: 跑型別檢查確認失敗**

```bash
npm run typecheck
```

預期：失敗，`Module '"../session-status.ts"' has no exported member 'StatusInput'`。

- [ ] **Step 3: 新增 `StatusInput` 並改兩個簽章**

`src/session-status.ts` 頂端，把 import 改成同時帶進三個型別，並在 `StatusKey` 下面加介面：

```ts
import type { Lifecycle, NativeStatus, SessionState } from './types.ts'

export type StatusKey = 'busy' | 'idle' | 'done' | 'ended' | 'crashed'

/**
 * `statusOf` 真正需要的三個欄位。
 *
 * 不用 `SessionState` 是為了讓 `FleetSession`（另一台機器回報的形狀，沒有
 * cwd 與 pid）也能餵進同一組函式。判斷邏輯只有這一份，跨機器與本機共用，
 * 不必手抄第二份。`SessionState` 與 `FleetSession` 都結構化地滿足它。
 */
export interface StatusInput {
  lifecycle: Lifecycle
  nativeStatus: NativeStatus | null
  idleSince: number | null
}
```

`statusOf` 的簽章（第 19 行）改成：

```ts
export function statusOf(s: StatusInput, nowMs: number): StatusKey {
```

`aggregateStatus` 的簽章（第 52-55 行）改成：

```ts
export function aggregateStatus(
  sessions: readonly StatusInput[],
  nowMs: number,
): StatusKey | null {
```

函式本體一行都不動。`isUnearnedClaim(s: SessionState)` 也不動，它讀的是 `lifecycleConfidence`，`FleetSession` 沒有同名欄位，所以 `SessionState` 的 import 要留著。

- [ ] **Step 4: 跑型別檢查與測試確認通過**

```bash
npm run typecheck
HELM_NO_REAL_PREFS=1 node --test src/serve/payload.test.ts src/session-status.test.ts
```

預期：typecheck exit 0，兩個測試檔全綠。四個 production 呼叫端（`src/render/table.ts` 第 169、177、246 行，`src/render/sessions.ts` 第 36 行，`src/cli/open.ts` 第 106 行，`src/projects/group.ts` 第 51 行）傳的都是 `SessionState`，結構化滿足 `StatusInput`，不用改。

- [ ] **Step 5: 跑全部測試確認行為沒變**

```bash
npm test 2>&1 | tail -8
```

預期：全綠。這次改的是型別不是行為，`src/session-status.test.ts` 那 27 條既有測試全部應該原樣通過，任何一條變紅都代表改到了不該改的東西。

- [ ] **Step 6: 跑完整檢查**

```bash
npm run check 2>&1 | tail -12
```

預期：typecheck 與測試都通過。

- [ ] **Step 7: Commit**

```bash
git add src/session-status.ts src/serve/payload.test.ts
git commit -m "refactor: statusOf 與 aggregateStatus 改吃結構介面

參數型別從 SessionState 窄化成只要求 lifecycle、nativeStatus、idleSince
三個欄位的 StatusInput。SessionState 與 FleetSession 都結構化地滿足它，
所以 P3b 那端可以直接 import 真正的函式對 peer 的 session 現算，不必手抄
第二份判斷邏輯。

函式本體沒有變動。isUnearnedClaim 不在窄化範圍內：它讀 lifecycleConfidence，
FleetSession 把同一個概念叫 confidence，欄位名不同。"
```

---

## 完成之後

規格 §11 的四條判準對應：

1. 第 1 條由 Task 1 完成
2. 第 2 條由 Task 2 完成。**規格把呼叫端數字寫錯了**：它說兩個（`render/table.ts`、`render/sessions.ts`），實際有四個，另外兩個是 `src/cli/open.ts` 與 `src/projects/group.ts`，四個都不用改，結論不變。規格 §11.2 已經在最終審查後改成四個
3. 第 3 條由 Task 2 Step 6 驗證
4. 第 4 條是給 P3b 與 P3c 動工時讀的，這次不做

這兩個 task 都不碰 `src/serve/page.ts`。手機頁面實際用上 `idleSince` 畫出「跑完了」是 P3c 的範圍，含規格 §6 訂的那條交叉比對測試。
