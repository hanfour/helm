# helm serve 實作計畫

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 讓 iPhone 開一個網址就看得到這台機器的 session，狀態與終端機 `helm status` 一致。

**Architecture:** 新增 `helm serve`，用 `node:http` 起一個唯讀服務，綁在 Tailscale 位址上。六個 task 由內而外：先做兩個純函式（解析綁定位址、把 `Board` 轉成頁面吃的形狀），再做頁面與 server，然後接上 CLI，最後裝 LaunchAgent 並讓 `doctor` 實際打一次確認它活著。每個 task 結束時都有可以單獨跑起來驗證的東西。

**Tech Stack:** Node 24、TypeScript（`.ts` 直接執行，無 build step）、`node --test`。不新增任何 npm 依賴。

**Spec:** `docs/superpowers/specs/2026-08-31-helm-serve-design.md`

## Global Constraints

- 不新增 npm 依賴。HTTP 用 `node:http`，測試用 `node --test`，這是整個專案沒有 build step 的前提。
- 測試絕不碰真實資料。`npm test` 已帶 `HELM_NO_REAL_PREFS=1`；需要真實檔案的 fixture 寫到 `/private/var/tmp`，不要用 `/tmp`（`include.ts` 會排除它），更不要寫家目錄。
- `npm test` 只做 type stripping，**不檢查型別**。每個 task 的驗證步驟都要跑 `npm run typecheck`，只跑 `npm test` 會讓漏傳參數靜靜通過。
- 測試裡起的 server 一律 `listen(0, '127.0.0.1')`，並在 `t.after` 關掉。留著的 port 會讓後續測試隨機失敗。
- Port 常數 7391，定義在 `src/serve/config.ts`，`serve`、`install`、`doctor` 都從那裡讀，不各自寫死。
- 拿不到 Tailscale 位址時一律失敗退出，**不退回綁 `0.0.0.0`**。
- 不可變更新：用 spread 產生新物件，不要就地改。
- commit message 用 `<type>: <描述>`，type 為 feat／fix／refactor／test／docs／chore。
- 本計畫不含跨機器合併（P2）與卡片式版面（P3）。`FleetPayload` 的形狀要為 P2 預留，但這份計畫只產生一台機器的 payload。

---

## 檔案結構

新增：

| 檔案 | 負責 |
| --- | --- |
| `src/serve/config.ts` | Port 與路由路徑常數，一處定義 |
| `src/serve/bind.ts` | 從 `tailscale status --json` 解析出要綁的位址 |
| `src/serve/bind.test.ts` | 上者的測試 |
| `src/serve/payload.ts` | `Board` → `FleetPayload` |
| `src/serve/payload.test.ts` | 上者的測試 |
| `src/serve/page.ts` | 頁面 HTML 與輪詢腳本 |
| `src/serve/page.test.ts` | 上者的測試 |
| `src/serve/server.ts` | 建立 server 與三條路由 |
| `src/serve/server.test.ts` | 上者的測試，起在 127.0.0.1 隨機 port |
| `src/serve/record.ts` | 讀寫 `~/.helm/serve.json` |
| `src/serve/record.test.ts` | 上者的測試 |
| `src/serve/agent.ts` | LaunchAgent plist 的產生、安裝與移除 |
| `src/serve/agent.test.ts` | 上者的測試 |
| `src/cli/serve.ts` | `helm serve` 的進入點 |
| `src/cli/serve.test.ts` | 上者的測試 |

修改：

| 檔案 | 改什麼 |
| --- | --- |
| `src/paths.ts` | 加 `serveFile`（`~/.helm/serve.json`）與 `launchAgentsDir` |
| `src/cli/main.ts` | 註冊 `serve` 指令，USAGE 加一行 |
| `src/hook/install.ts` | `apply` 裡多裝 LaunchAgent，`uninstallHook` 收回 |
| `src/hook/health.ts` | `runChecks` 多四項 serve 檢查 |

---

## Task 1: 解析 Tailscale 綁定位址

> **這個 Task 底下的 `bind.ts` 原始碼與 `parseBindAddress`／`TailscaleExec`／`TAILSCALE_BINS` 介面已被取代，不是實際實作。** 原因記錄在規格 §14「已知限制」：`tailscale status --json` 在 launchd 環境下拿不到狀態、卻用 exit code 0 回報這個失敗，導致原本的實作在 LaunchAgent 底下 100% 起不來。實際實作改讀 `os.networkInterfaces()`，見 `src/serve/bind.ts`。這裡保留原文作為當時的規劃紀錄，不代表現在的行為。

**Files:**
- Create: `src/serve/config.ts`
- Create: `src/serve/bind.ts`
- Test: `src/serve/bind.test.ts`

**Interfaces:**
- Consumes: 無
- Produces: `HELM_SERVE_PORT: number`、`API_PATH: string`、`parseBindAddress(raw: string): BindResult`、`resolveBindAddress(exec?: TailscaleExec): BindResult`、`type BindResult`、`type TailscaleExec = () => string`

- [ ] **Step 1: 寫失敗的測試**

建立 `src/serve/bind.test.ts`：

```ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseBindAddress, resolveBindAddress } from './bind.ts'

const OK_JSON = JSON.stringify({
  Self: {
    HostName: 'H4',
    TailscaleIPs: ['100.119.248.33', 'fd7a:115c:a1e0::1'],
  },
})

test('取出第一個 IPv4 與機器名', () => {
  const r = parseBindAddress(OK_JSON)
  assert.equal(r.kind, 'ok')
  if (r.kind !== 'ok') return
  assert.equal(r.address, '100.119.248.33')
  assert.equal(r.hostName, 'H4')
})

test('IPv6 排在前面時仍然取 IPv4', () => {
  const raw = JSON.stringify({ Self: { HostName: 'H4', TailscaleIPs: ['fd7a:115c:a1e0::1', '100.119.248.33'] } })
  const r = parseBindAddress(raw)
  assert.equal(r.kind, 'ok')
  if (r.kind !== 'ok') return
  assert.equal(r.address, '100.119.248.33')
})

test('沒登入時 TailscaleIPs 是空的，要說出下一步', () => {
  const r = parseBindAddress(JSON.stringify({ Self: { HostName: 'H4', TailscaleIPs: [] } }))
  assert.equal(r.kind, 'failed')
  if (r.kind !== 'failed') return
  assert.match(r.nextStep, /tailscale/)
})

test('只有 IPv6 也算失敗，不能拿去綁', () => {
  const r = parseBindAddress(JSON.stringify({ Self: { HostName: 'H4', TailscaleIPs: ['fd7a:115c:a1e0::1'] } }))
  assert.equal(r.kind, 'failed')
})

test('輸出不是 JSON 時失敗，不丟例外', () => {
  const r = parseBindAddress('command not found')
  assert.equal(r.kind, 'failed')
  if (r.kind !== 'failed') return
  assert.match(r.reason, /JSON/)
})

test('沒有 Self 欄位時失敗', () => {
  assert.equal(parseBindAddress(JSON.stringify({ Peer: {} })).kind, 'failed')
})

test('HostName 是空字串時退回位址本身，不回空名字', () => {
  const r = parseBindAddress(JSON.stringify({ Self: { HostName: '', TailscaleIPs: ['100.1.2.3'] } }))
  assert.equal(r.kind, 'ok')
  if (r.kind !== 'ok') return
  assert.equal(r.hostName, '100.1.2.3')
})

test('exec 丟例外時是失敗，不是崩潰', () => {
  const r = resolveBindAddress(() => { throw new Error('ENOENT') })
  assert.equal(r.kind, 'failed')
  if (r.kind !== 'failed') return
  assert.match(r.nextStep, /Tailscale/)
})

test('exec 正常時走 parseBindAddress', () => {
  const r = resolveBindAddress(() => OK_JSON)
  assert.equal(r.kind, 'ok')
})
```

- [ ] **Step 2: 跑測試確認它失敗**

Run: `node --test src/serve/bind.test.ts`
Expected: FAIL，`Cannot find module './bind.ts'`

- [ ] **Step 3: 寫 config.ts**

建立 `src/serve/config.ts`：

```ts
/**
 * `helm serve` 聽的 port。
 *
 * 沒有特別理由選 7391，只是確認過不與本機既有服務衝突。定義在這裡是為了讓
 * serve、install 與 doctor 讀同一個值：三處各自寫死的話，改 port 會產生一個
 * 「服務在跑、檢查全綠、手機連不上」的狀態，而那是這個專案最熟悉的失敗方式。
 */
export const HELM_SERVE_PORT = 7391

export const API_PATH = '/api/sessions'
```

- [ ] **Step 4: 寫 bind.ts**

建立 `src/serve/bind.ts`：

```ts
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'

export type BindResult =
  | { kind: 'ok'; address: string; hostName: string }
  | { kind: 'failed'; reason: string; nextStep: string }

/** 跑 `tailscale status --json` 並回傳 stdout。注入讓測試不碰真的 CLI。 */
export type TailscaleExec = () => string

/**
 * Tailscale CLI 可能的位置，依序試。
 *
 * App Store 版與官網版都把它放在 app bundle 裡，brew 與 MacPorts 各有各的
 * 位置。這裡不靠 PATH：`serve` 由 launchd 啟動，那裡的 PATH 只有
 * `/usr/bin:/bin:/usr/sbin:/sbin`，四個目錄裡沒有任何一個放得下它。
 * `remote/spawn.ts` 為 `gh` 解過同一題。
 */
const TAILSCALE_BINS = [
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
  '/opt/homebrew/bin/tailscale',
  '/usr/local/bin/tailscale',
  '/opt/local/bin/tailscale',
]

export function defaultTailscaleExec(): TailscaleExec {
  return () => {
    const bin = TAILSCALE_BINS.find((p) => existsSync(p))
    if (bin === undefined) throw new Error(`找不到 Tailscale CLI，試過：${TAILSCALE_BINS.join('、')}`)
    return execFileSync(bin, ['status', '--json'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10_000,
      maxBuffer: 8 * 1024 * 1024,
    })
  }
}

export function resolveBindAddress(exec: TailscaleExec = defaultTailscaleExec()): BindResult {
  let raw: string
  try {
    raw = exec()
  } catch (err) {
    return {
      kind: 'failed',
      reason: `執行 Tailscale CLI 失敗：${err instanceof Error ? err.message : String(err)}`,
      nextStep: '確認 Tailscale 已安裝並在執行，然後手動跑一次 tailscale status --json',
    }
  }
  return parseBindAddress(raw)
}

/**
 * 從 `tailscale status --json` 的輸出取出要綁的位址。
 *
 * 只收 IPv4。IPv6 位址在網址列要用方括號包起來，而這個位址是要唸給人在手機上
 * 輸入的；同一個節點兩種位址都有，取 IPv4 沒有損失。
 */
export function parseBindAddress(raw: string): BindResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {
      kind: 'failed',
      reason: 'tailscale status --json 的輸出不是 JSON',
      nextStep: '手動跑一次 tailscale status --json，看它實際印了什麼',
    }
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return { kind: 'failed', reason: 'tailscale 的回應頂層不是物件', nextStep: '手動跑一次 tailscale status --json' }
  }
  const self = (parsed as Record<string, unknown>)['Self']
  if (typeof self !== 'object' || self === null) {
    return {
      kind: 'failed',
      reason: 'tailscale 的回應裡沒有 Self',
      nextStep: '確認 Tailscale 已登入：tailscale status 應該列出你的節點',
    }
  }
  const ips = (self as Record<string, unknown>)['TailscaleIPs']
  const v4 = Array.isArray(ips)
    ? ips.find((ip): ip is string => typeof ip === 'string' && ip !== '' && !ip.includes(':'))
    : undefined
  if (v4 === undefined) {
    return {
      kind: 'failed',
      reason: '這個節點沒有 Tailscale IPv4 位址',
      nextStep: '確認 Tailscale 已登入且這台機器已加入 tailnet：tailscale status',
    }
  }
  const name = (self as Record<string, unknown>)['HostName']
  // 名字只是拿來顯示的。沒有的話用位址頂替，不要讓頁面標題是一片空白。
  const hostName = typeof name === 'string' && name !== '' ? name : v4
  return { kind: 'ok', address: v4, hostName }
}
```

- [ ] **Step 5: 跑測試確認通過**

Run: `node --test src/serve/bind.test.ts`
Expected: PASS，9 條

- [ ] **Step 6: 型別檢查**

Run: `npm run typecheck`
Expected: 無錯誤

- [ ] **Step 7: 對真實環境跑一次**

Run: `node -e "import('./src/serve/bind.ts').then(m => console.log(m.resolveBindAddress()))"`
Expected: `{ kind: 'ok', address: '100.x.x.x', hostName: '...' }`。這台機器裝著 Tailscale，拿不到位址表示上面某一步錯了。

- [ ] **Step 8: Commit**

```bash
git add src/serve/config.ts src/serve/bind.ts src/serve/bind.test.ts
git commit -m "feat: 從 tailscale status 解析 helm serve 要綁的位址"
```

---

## Task 2: Board 轉成頁面吃的形狀

**Files:**
- Create: `src/serve/payload.ts`
- Test: `src/serve/payload.test.ts`

**Interfaces:**
- Consumes: `Board`（`src/board.ts`）、`SessionState`（`src/types.ts`）
- Produces: `toPayload(board: Board, hostName: string, generatedAt: number): FleetPayload`、`interface FleetPayload`、`interface FleetProject`、`interface FleetSession`

- [ ] **Step 1: 寫失敗的測試**

建立 `src/serve/payload.test.ts`：

```ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { toPayload } from './payload.ts'
import type { Board } from '../board.ts'
import type { SessionState } from '../types.ts'

function session(over: Partial<SessionState> = {}): SessionState {
  return {
    adapterId: 'claude-code',
    sessionId: 'abc-123',
    cwd: '/Users/someone/work/proj',
    pid: 4242,
    procStart: 'Mon Aug 31 10:00:00 2026',
    startedAt: 1_000,
    updatedAt: 2_000,
    nativeStatus: 'busy',
    kind: 'interactive',
    name: 'proj-01',
    origin: 'interactive',
    transcriptPath: '/Users/someone/.claude/projects/x/abc-123.jsonl',
    transcriptMtimeMs: 2_000,
    idleSince: null,
    lifecycle: 'running',
    lifecycleConfidence: 'high',
    live: { sessionId: 'abc-123', ts: 1_900, toolName: 'Bash', summary: 'npm test', degraded: false },
    taskStatus: null,
    ...over,
  }
}

function board(over: Partial<Board> = {}): Board {
  return {
    projects: [{
      path: '/Users/someone/work/proj',
      name: 'proj',
      pinned: false,
      lastActivityMs: 2_000,
      aggregateStatus: 'busy',
      sessionCount: 1,
      sessions: [session()],
    }],
    invalid: 0,
    prefsHealth: 'ok',
    adapterFailures: [],
    prs: [],
    prDegraded: null,
    ...over,
  }
}

test('帶上機器名與產生時刻', () => {
  const p = toPayload(board(), 'H4', 5_000)
  assert.equal(p.host, 'H4')
  assert.equal(p.generatedAt, 5_000)
})

test('lifecycle 原樣搬過來，不重新判定', () => {
  for (const lc of ['running', 'ended_clean', 'crashed'] as const) {
    const b = board({ projects: [{ ...board().projects[0]!, sessions: [session({ lifecycle: lc })] }] })
    assert.equal(toPayload(b, 'H4', 0).projects[0]?.sessions[0]?.lifecycle, lc)
  }
})

test('nativeStatus 與信心度原樣搬過來', () => {
  const b = board({
    projects: [{ ...board().projects[0]!, sessions: [session({ nativeStatus: 'idle', lifecycleConfidence: 'low' })] }],
  })
  const s = toPayload(b, 'H4', 0).projects[0]?.sessions[0]
  assert.equal(s?.nativeStatus, 'idle')
  assert.equal(s?.confidence, 'low')
})

test('不外送本機路徑與 pid', () => {
  const s = toPayload(board(), 'H4', 0).projects[0]?.sessions[0] as Record<string, unknown>
  for (const key of ['cwd', 'pid', 'transcriptPath', 'procStart', 'transcriptMtimeMs']) {
    assert.equal(key in s, false, `${key} 不該出現在 payload 裡`)
  }
})

test('live 只留頁面要畫的三個欄位', () => {
  const s = toPayload(board(), 'H4', 0).projects[0]?.sessions[0]
  assert.deepEqual(s?.live, { toolName: 'Bash', summary: 'npm test', ts: 1_900 })
})

test('沒有 live 時是 null，不是空物件', () => {
  const b = board({ projects: [{ ...board().projects[0]!, sessions: [session({ live: null })] }] })
  assert.equal(toPayload(b, 'H4', 0).projects[0]?.sessions[0]?.live, null)
})

test('session 數量與 board 一致，不在這一層再過濾一次', () => {
  const b = board({
    projects: [{
      ...board().projects[0]!,
      sessions: [session({ sessionId: 'a' }), session({ sessionId: 'b' }), session({ sessionId: 'c' })],
    }],
  })
  assert.equal(toPayload(b, 'H4', 0).projects[0]?.sessions.length, 3)
})

test('adapter 的失敗要帶出去，不吞掉', () => {
  const p = toPayload(board({ adapterFailures: ['codex: EACCES'], invalid: 2 }), 'H4', 0)
  assert.deepEqual(p.adapterFailures, ['codex: EACCES'])
  assert.equal(p.invalid, 2)
})

test('沒有專案時是空陣列，仍然帶著機器名與時刻', () => {
  const p = toPayload(board({ projects: [] }), 'H4', 7_000)
  assert.deepEqual(p.projects, [])
  assert.equal(p.host, 'H4')
  assert.equal(p.generatedAt, 7_000)
})

test('不就地改動傳進來的 board', () => {
  const b = board()
  const before = JSON.stringify(b)
  toPayload(b, 'H4', 0)
  assert.equal(JSON.stringify(b), before)
})
```

- [ ] **Step 2: 跑測試確認它失敗**

Run: `node --test src/serve/payload.test.ts`
Expected: FAIL，`Cannot find module './payload.ts'`

- [ ] **Step 3: 寫 payload.ts**

建立 `src/serve/payload.ts`：

```ts
import type { Board } from '../board.ts'
import type { Confidence, Lifecycle, NativeStatus, SessionOrigin } from '../types.ts'
import type { TaskStatus } from '../task-status.ts'

/** 頁面要畫的一個 session。刻意不含本機路徑與 pid。 */
export interface FleetSession {
  id: string
  name: string
  lifecycle: Lifecycle
  confidence: Confidence
  nativeStatus: NativeStatus | null
  origin: SessionOrigin
  updatedAt: number
  live: { toolName: string; summary: string; ts: number } | null
  taskStatus: TaskStatus | null
}

export interface FleetProject {
  name: string
  pinned: boolean
  lastActivityMs: number
  sessions: FleetSession[]
}

/**
 * 一台機器回報的全部內容。
 *
 * P2 合併多台時，合併的單位就是這個型別，所以 `host` 與 `generatedAt` 現在
 * 就要有：在本機看起來多餘，但過期程度的標示完全靠 `generatedAt`。
 */
export interface FleetPayload {
  host: string
  generatedAt: number
  projects: FleetProject[]
  /** 沿用 `Board` 的同名欄位。一個 adapter 整個失敗時，頁面要說得出來。 */
  adapterFailures: string[]
  invalid: number
}

/**
 * 把一份 `Board` 轉成頁面吃的形狀。
 *
 * 這裡不做任何判定。`lifecycle`、`nativeStatus`、`confidence` 全部原樣搬過來，
 * 由 `reconcileSessions` 算好。`widget.ts` 已經有一份手抄的 `statusOf` 複本，
 * 那份複本的存在就是為什麼這裡只搬不算。
 */
export function toPayload(board: Board, hostName: string, generatedAt: number): FleetPayload {
  return {
    host: hostName,
    generatedAt,
    projects: board.projects.map((p) => ({
      name: p.name,
      pinned: p.pinned,
      lastActivityMs: p.lastActivityMs,
      sessions: p.sessions.map((s) => ({
        id: s.sessionId,
        name: s.name,
        lifecycle: s.lifecycle,
        confidence: s.lifecycleConfidence,
        nativeStatus: s.nativeStatus,
        origin: s.origin,
        updatedAt: s.updatedAt,
        live: s.live === null ? null : { toolName: s.live.toolName, summary: s.live.summary, ts: s.live.ts },
        taskStatus: s.taskStatus,
      })),
    })),
    adapterFailures: [...board.adapterFailures],
    invalid: board.invalid,
  }
}
```

- [ ] **Step 4: 跑測試確認通過**

Run: `node --test src/serve/payload.test.ts`
Expected: PASS，10 條

- [ ] **Step 5: 型別檢查**

Run: `npm run typecheck`
Expected: 無錯誤

- [ ] **Step 6: Commit**

```bash
git add src/serve/payload.ts src/serve/payload.test.ts
git commit -m "feat: 把 Board 轉成 serve 要送出去的 FleetPayload"
```

---

## Task 3: 頁面

**Files:**
- Create: `src/serve/page.ts`
- Test: `src/serve/page.test.ts`

**Interfaces:**
- Consumes: `API_PATH`、`HELM_SERVE_PORT`（`src/serve/config.ts`）
- Produces: `renderPage(): string`、`POLL_MS: number`、`STALE_MS: number`

- [ ] **Step 1: 寫失敗的測試**

建立 `src/serve/page.test.ts`：

```ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderPage, POLL_MS, STALE_MS } from './page.ts'
import { API_PATH } from './config.ts'

test('過期門檻是兩個輪詢週期', () => {
  assert.equal(STALE_MS, POLL_MS * 2)
})

test('頁面打的是 config 定義的 API 路徑', () => {
  assert.ok(renderPage().includes(API_PATH))
})

test('頁面帶 viewport，手機上不會被縮成桌面寬度', () => {
  assert.match(renderPage(), /name=["']?viewport/)
})

test('頁面宣告 UTF-8，中文專案名不會變亂碼', () => {
  assert.match(renderPage(), /charset=["']?utf-8/i)
})

test('頁面含斷線時要顯示的字', () => {
  assert.ok(renderPage().includes('連不上'))
})

test('頁面把過期門檻寫進腳本，不是另外寫死一個數字', () => {
  assert.ok(renderPage().includes(String(STALE_MS)))
})

test('頁面沒有外部資源，離線也能畫', () => {
  const html = renderPage()
  assert.equal(/<script[^>]+src=/.test(html), false)
  assert.equal(/<link[^>]+href=/.test(html), false)
})

test('每次呼叫產生一樣的字串，沒有夾帶時間或亂數', () => {
  assert.equal(renderPage(), renderPage())
})
```

- [ ] **Step 2: 跑測試確認它失敗**

Run: `node --test src/serve/page.test.ts`
Expected: FAIL，`Cannot find module './page.ts'`

- [ ] **Step 3: 寫 page.ts**

建立 `src/serve/page.ts`：

```ts
import { API_PATH } from './config.ts'

/** 與看板的重畫頻率一致。 */
export const POLL_MS = 5_000

/**
 * 多久沒收到 200 就算連不上。
 *
 * 兩個輪詢週期。一次逾時可能只是機器忙，兩次就不是了；而繼續畫上一份快照
 * 假裝一切正常，是這個專案不能犯的那種錯。
 */
export const STALE_MS = POLL_MS * 2

/**
 * 整個頁面，單一字串，沒有外部資源。
 *
 * P1 只求可用，版面留給 P3。這裡唯一不能省的是斷線顯示：手機離開 tailnet、
 * Mac 睡著、服務掛掉，三種情況都要說出來。
 */
export function renderPage(): string {
  return `<!doctype html>
<html lang="zh-Hant">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>helm</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif;
         margin: 0; padding: 16px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  .meta { color: #888; font-size: 13px; margin-bottom: 16px; }
  .banner { padding: 10px 12px; border-radius: 8px; margin-bottom: 16px;
            background: #ffe8e0; color: #8a2b00; display: none; }
  .banner.on { display: block; }
  .proj { margin-bottom: 20px; }
  .proj h2 { font-size: 15px; margin: 0 0 6px; }
  .s { padding: 8px 0; border-top: 1px solid rgba(128,128,128,.25); }
  .s .name { font-weight: 600; }
  .s .sub { color: #888; font-size: 13px; }
  .dot { display: inline-block; width: 9px; height: 9px; border-radius: 50%;
         margin-right: 6px; vertical-align: middle; background: #bbb; }
  .running .dot { background: #2e9e4f; }
  .crashed .dot { background: #d2402a; }
  .low { opacity: .65; }
</style>
<h1 id="host">helm</h1>
<div class="meta" id="meta"></div>
<div class="banner" id="banner"></div>
<div id="body"></div>
<script>
const POLL_MS = ${POLL_MS}
const STALE_MS = ${STALE_MS}
let lastOk = 0

function ago(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000))
  if (s < 60) return s + ' 秒前'
  const m = Math.round(s / 60)
  if (m < 60) return m + ' 分鐘前'
  const h = Math.round(m / 60)
  return h < 24 ? h + ' 小時前' : Math.round(h / 24) + ' 天前'
}

function render(p) {
  document.getElementById('host').textContent = p.host
  const total = p.projects.reduce((n, x) => n + x.sessions.length, 0)
  document.getElementById('meta').textContent =
    p.projects.length + ' 個專案・' + total + ' 個 session'
  const parts = []
  if (p.adapterFailures.length > 0) {
    parts.push('<div class="banner on">有資料來源失敗了，下面列的不完整：' +
      p.adapterFailures.map(esc).join('；') + '</div>')
  }
  if (p.invalid > 0) {
    parts.push('<div class="banner on">' + p.invalid + ' 個 registry 檔讀不動，那些 session 判斷不出來。</div>')
  }
  for (const proj of p.projects) {
    const rows = proj.sessions.map(function (s) {
      const cls = s.lifecycle === 'running' ? 'running' : s.lifecycle === 'crashed' ? 'crashed' : ''
      const low = s.confidence === 'low' ? ' low' : ''
      const what = s.live ? esc(s.live.toolName) + ': ' + esc(s.live.summary) : ''
      return '<div class="s ' + cls + low + '">' +
        '<span class="dot"></span><span class="name">' + esc(s.name) + '</span>' +
        '<div class="sub">' + ago(s.updatedAt) + (what ? '　' + what : '') + '</div></div>'
    }).join('')
    parts.push('<div class="proj"><h2>' + esc(proj.name) + '</h2>' + rows + '</div>')
  }
  document.getElementById('body').innerHTML = parts.join('')
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]
  })
}

function paintStaleness() {
  const b = document.getElementById('banner')
  if (lastOk !== 0 && Date.now() - lastOk <= STALE_MS) { b.classList.remove('on'); return }
  b.textContent = lastOk === 0
    ? '連不上 helm。確認那台 Mac 醒著、在 tailnet 上，而且 helm serve 在跑。'
    : '連不上 helm，最後一次收到資料是 ' + ago(lastOk) + '。畫面上的內容從那時起就沒更新過。'
  b.classList.add('on')
}

async function tick() {
  try {
    const r = await fetch('${API_PATH}', { cache: 'no-store' })
    if (!r.ok) throw new Error(String(r.status))
    render(await r.json())
    lastOk = Date.now()
  } catch (e) {
    // 逾時、連線被拒、回非 200，三者都算沒收到。畫面留著舊內容，
    // 由 paintStaleness 負責說清楚那是舊的。
  }
  paintStaleness()
}

tick()
setInterval(tick, POLL_MS)
</script>
</html>
`
}
```

- [ ] **Step 4: 跑測試確認通過**

Run: `node --test src/serve/page.test.ts`
Expected: PASS，8 條

- [ ] **Step 5: 型別檢查**

Run: `npm run typecheck`
Expected: 無錯誤

- [ ] **Step 6: Commit**

```bash
git add src/serve/page.ts src/serve/page.test.ts
git commit -m "feat: helm serve 的頁面，含斷線顯示"
```

---

## Task 4: server 與三條路由

**Files:**
- Create: `src/serve/server.ts`
- Test: `src/serve/server.test.ts`

**Interfaces:**
- Consumes: `toPayload`（Task 2）、`renderPage`（Task 3）、`API_PATH`（Task 1）
- Produces: `createHelmServer(deps: ServerDeps): Server`、`interface ServerDeps { board: () => Board; hostName: string; now: () => number }`

- [ ] **Step 1: 寫失敗的測試**

建立 `src/serve/server.test.ts`：

```ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { createHelmServer } from './server.ts'
import { API_PATH } from './config.ts'
import type { Board } from '../board.ts'

function emptyBoard(over: Partial<Board> = {}): Board {
  return { projects: [], invalid: 0, prefsHealth: 'ok', adapterFailures: [], prs: [], prDegraded: null, ...over }
}

/** 起在 127.0.0.1 的隨機 port，回傳 base URL 與關閉函式。 */
async function start(t: { after: (fn: () => void | Promise<void>) => void }, deps: Parameters<typeof createHelmServer>[0]) {
  const server = createHelmServer(deps)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>((resolve) => { server.close(() => resolve()) }))
  const { port } = server.address() as AddressInfo
  return `http://127.0.0.1:${port}`
}

test('GET /api/sessions 回 JSON payload', async (t) => {
  const base = await start(t, { board: () => emptyBoard(), hostName: 'H4', now: () => 5_000 })
  const r = await fetch(`${base}${API_PATH}`)
  assert.equal(r.status, 200)
  assert.match(r.headers.get('content-type') ?? '', /application\/json/)
  const body = await r.json() as { host: string; generatedAt: number }
  assert.equal(body.host, 'H4')
  assert.equal(body.generatedAt, 5_000)
})

test('GET / 回 HTML', async (t) => {
  const base = await start(t, { board: () => emptyBoard(), hostName: 'H4', now: () => 0 })
  const r = await fetch(base)
  assert.equal(r.status, 200)
  assert.match(r.headers.get('content-type') ?? '', /text\/html/)
  assert.ok((await r.text()).includes('<!doctype html>'))
})

test('其他路徑回 404', async (t) => {
  const base = await start(t, { board: () => emptyBoard(), hostName: 'H4', now: () => 0 })
  assert.equal((await fetch(`${base}/nope`)).status, 404)
})

test('帶 query string 的 API 路徑仍然命中', async (t) => {
  const base = await start(t, { board: () => emptyBoard(), hostName: 'H4', now: () => 0 })
  assert.equal((await fetch(`${base}${API_PATH}?t=1`)).status, 200)
})

test('POST 回 405，不是 404', async (t) => {
  const base = await start(t, { board: () => emptyBoard(), hostName: 'H4', now: () => 0 })
  assert.equal((await fetch(base, { method: 'POST' })).status, 405)
})

test('每次請求都重新問 board，不是啟動時算一次就固定', async (t) => {
  let calls = 0
  const base = await start(t, { board: () => { calls++; return emptyBoard() }, hostName: 'H4', now: () => 0 })
  await fetch(`${base}${API_PATH}`)
  await fetch(`${base}${API_PATH}`)
  assert.equal(calls, 2)
})

test('board 丟例外時回 500 與原因，不是空清單', async (t) => {
  const base = await start(t, {
    board: () => { throw new Error('磁碟壞了') },
    hostName: 'H4',
    now: () => 0,
  })
  const r = await fetch(`${base}${API_PATH}`)
  assert.equal(r.status, 500)
  assert.match(await r.text(), /磁碟壞了/)
})

test('頁面路徑不呼叫 board，靜態頁不該被資料錯誤拖垮', async (t) => {
  let calls = 0
  const base = await start(t, {
    board: () => { calls++; throw new Error('壞了') },
    hostName: 'H4',
    now: () => 0,
  })
  assert.equal((await fetch(base)).status, 200)
  assert.equal(calls, 0)
})

test('回應不快取，手機不會拿到舊的一份', async (t) => {
  const base = await start(t, { board: () => emptyBoard(), hostName: 'H4', now: () => 0 })
  const r = await fetch(`${base}${API_PATH}`)
  assert.match(r.headers.get('cache-control') ?? '', /no-store/)
})
```

- [ ] **Step 2: 跑測試確認它失敗**

Run: `node --test src/serve/server.test.ts`
Expected: FAIL，`Cannot find module './server.ts'`

- [ ] **Step 3: 寫 server.ts**

建立 `src/serve/server.ts`：

```ts
import { createServer, type Server } from 'node:http'
import type { Board } from '../board.ts'
import { API_PATH } from './config.ts'
import { renderPage } from './page.ts'
import { toPayload } from './payload.ts'

export interface ServerDeps {
  /** 每次請求呼叫一次。注入讓測試不必碰真實家目錄。 */
  board: () => Board
  hostName: string
  now: () => number
}

/**
 * 唯讀的服務，三條路由。
 *
 * 每次請求即時算，不存快取：一次 `collectStatus` 量到 21 到 46 ms，而頁面
 * 每 5 秒問一次，多疊一層快取只會多一個會過期的東西。
 */
export function createHelmServer(deps: ServerDeps): Server {
  return createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET, HEAD' })
      res.end('只接受 GET\n')
      return
    }
    // query string 要切掉再比對，否則頁面加上 cache-busting 參數就會掉進 404。
    const path = (req.url ?? '/').split('?')[0]

    if (path === API_PATH) {
      let body: string
      try {
        body = JSON.stringify(toPayload(deps.board(), deps.hostName, deps.now()))
      } catch (err) {
        // 空清單會被讀成「這台沒有 session」，那跟「helm 算不出來」是兩件事。
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        res.end(`helm 算不出這台機器的狀態：${err instanceof Error ? err.message : String(err)}\n`)
        return
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(body)
      return
    }

    if (path === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(renderPage())
      return
    }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('沒有這個路徑\n')
  })
}
```

- [ ] **Step 4: 跑測試確認通過**

Run: `node --test src/serve/server.test.ts`
Expected: PASS，9 條

- [ ] **Step 5: 確認沒有留下 port**

Run: `node --test src/serve/server.test.ts && lsof -nP -iTCP -sTCP:LISTEN | grep -c node || echo "沒有殘留"`
Expected: 測試跑完後沒有新增的 node listener

- [ ] **Step 6: 型別檢查**

Run: `npm run typecheck`
Expected: 無錯誤

- [ ] **Step 7: Commit**

```bash
git add src/serve/server.ts src/serve/server.test.ts
git commit -m "feat: helm serve 的 HTTP 路由"
```

---

## Task 5: helm serve 指令

**Files:**
- Create: `src/serve/record.ts`
- Create: `src/serve/record.test.ts`
- Create: `src/cli/serve.ts`
- Create: `src/cli/serve.test.ts`
- Modify: `src/paths.ts`（加 `serveFile` 與 `launchAgentsDir`）
- Modify: `src/cli/main.ts`（註冊 `serve`，USAGE 加一行）

**Interfaces:**
- Consumes: `resolveBindAddress`（Task 1）、`createHelmServer`（Task 4）、`HELM_SERVE_PORT`（Task 1）
- Produces: `writeServeRecord(file: string, r: ServeRecord): void`、`readServeRecord(file: string): ServeRecord | null`、`interface ServeRecord { address: string; port: number; pid: number; startedAt: number; host: string }`、`runServe(argv: readonly string[], overrides?: Partial<ServeOverrides>): Promise<number>`、`interface ServeOverrides { home: string; port: number; bind: () => BindResult; board: () => Board; write: (s: string) => void; writeErr: (s: string) => void; onListening: (stop: () => Promise<void>) => void }`

- [ ] **Step 1: 寫 record 的失敗測試**

建立 `src/serve/record.test.ts`：

```ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readServeRecord, writeServeRecord } from './record.ts'

function tmp(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync('/private/var/tmp/helm-record-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const REC = { address: '100.1.2.3', port: 7391, pid: 999, startedAt: 1_000, host: 'H4' }

test('寫進去讀得回來', (t) => {
  const file = join(tmp(t), 'serve.json')
  writeServeRecord(file, REC)
  assert.deepEqual(readServeRecord(file), REC)
})

test('目錄不存在時自己建', (t) => {
  const file = join(tmp(t), 'nested', 'serve.json')
  writeServeRecord(file, REC)
  assert.deepEqual(readServeRecord(file), REC)
})

test('檔案不存在時回 null，不丟例外', (t) => {
  assert.equal(readServeRecord(join(tmp(t), 'nope.json')), null)
})

test('內容壞掉時回 null，不丟例外', (t) => {
  const file = join(tmp(t), 'serve.json')
  writeFileSync(file, '{ 不是 JSON')
  assert.equal(readServeRecord(file), null)
})

test('欄位缺一個就當作讀不到，不回半份紀錄', (t) => {
  const file = join(tmp(t), 'serve.json')
  writeFileSync(file, JSON.stringify({ address: '100.1.2.3', port: 7391 }))
  assert.equal(readServeRecord(file), null)
})
```

- [ ] **Step 2: 跑測試確認它失敗**

Run: `node --test src/serve/record.test.ts`
Expected: FAIL，`Cannot find module './record.ts'`

- [ ] **Step 3: 寫 record.ts**

建立 `src/serve/record.ts`：

```ts
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * 正在跑的服務宣稱自己綁在哪裡。
 *
 * `doctor` 拿它跟 Tailscale 目前的位址比對。這只是宣稱，不是證據：檔案還在
 * 而服務已經死掉是常態，所以 `doctor` 另外會實際打一次。
 */
export interface ServeRecord {
  address: string
  port: number
  pid: number
  startedAt: number
  host: string
}

export function writeServeRecord(file: string, record: ServeRecord): void {
  mkdirSync(dirname(file), { recursive: true })
  // temp + rename，與 hook 寫 live 檔同一套：讀的人不會看到寫到一半的檔案。
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, file)
}

export function readServeRecord(file: string): ServeRecord | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const r = parsed as Record<string, unknown>
  // 半份紀錄比沒有紀錄更糟：doctor 會拿一個 undefined 去比對位址並宣告一致。
  if (typeof r['address'] !== 'string' || typeof r['host'] !== 'string') return null
  if (typeof r['port'] !== 'number' || typeof r['pid'] !== 'number' || typeof r['startedAt'] !== 'number') return null
  return {
    address: r['address'],
    port: r['port'],
    pid: r['pid'],
    startedAt: r['startedAt'],
    host: r['host'],
  }
}
```

- [ ] **Step 4: 跑測試確認通過**

Run: `node --test src/serve/record.test.ts`
Expected: PASS，5 條

- [ ] **Step 5: 加 paths 欄位**

修改 `src/paths.ts`。在 `HelmPaths` 介面裡加兩個欄位（位置接在 `backupsDir` 後面）：

```ts
  /** ~/.helm/serve.json，helm serve 啟動時寫，doctor 讀。 */
  serveFile: string
  /** ~/Library/LaunchAgents，helm serve 的 plist 放這裡。 */
  launchAgentsDir: string
```

在 `resolvePaths` 的回傳物件裡加對應兩行（接在 `backupsDir` 後面）：

```ts
    serveFile: join(helmHome, 'serve.json'),
    launchAgentsDir: join(home, 'Library', 'LaunchAgents'),
```

- [ ] **Step 6: 確認 paths 的既有測試仍然通過**

Run: `node --test src/paths.test.ts && npm run typecheck`
Expected: PASS，型別無錯誤

- [ ] **Step 7: 寫 serve 指令的失敗測試**

建立 `src/cli/serve.test.ts`：

```ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { runServe } from './serve.ts'
import { readServeRecord } from '../serve/record.ts'
import { API_PATH } from '../serve/config.ts'
import type { Board } from '../board.ts'

function tmp(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync('/private/var/tmp/helm-serve-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const BOARD: Board = {
  projects: [], invalid: 0, prefsHealth: 'ok', adapterFailures: [], prs: [], prDegraded: null,
}

function capture(): { out: string[]; err: string[] } {
  return { out: [], err: [] }
}

test('拿不到 Tailscale 位址時回 1 並說出下一步', async (t) => {
  const home = tmp(t)
  const io = capture()
  const code = await runServe([], {
    home,
    bind: () => ({ kind: 'failed', reason: '沒登入', nextStep: '跑 tailscale status' }),
    board: () => BOARD,
    write: (s) => io.out.push(s),
    writeErr: (s) => io.err.push(s),
  })
  assert.equal(code, 1)
  const err = io.err.join('')
  assert.match(err, /沒登入/)
  assert.match(err, /tailscale status/)
})

test('拿不到位址時不寫 serve.json', async (t) => {
  const home = tmp(t)
  await runServe([], {
    home,
    bind: () => ({ kind: 'failed', reason: 'x', nextStep: 'y' }),
    board: () => BOARD,
    write: () => {},
    writeErr: () => {},
  })
  assert.equal(readServeRecord(join(home, '.helm', 'serve.json')), null)
})

test('綁定成功時寫 serve.json 並印出手機要開的網址', async (t) => {
  const home = tmp(t)
  const io = capture()
  const stop = await runServeForTest(home, io)
  t.after(stop)
  const rec = readServeRecord(join(home, '.helm', 'serve.json'))
  assert.notEqual(rec, null)
  assert.equal(rec?.address, '127.0.0.1')
  assert.equal(rec?.host, 'TESTBOX')
  assert.equal(rec?.pid, process.pid)
  assert.match(io.out.join(''), /http:\/\/127\.0\.0\.1:/)
})

test('起起來之後真的回得了 API', async (t) => {
  const home = tmp(t)
  const io = capture()
  const stop = await runServeForTest(home, io)
  t.after(stop)
  const rec = readServeRecord(join(home, '.helm', 'serve.json'))
  const r = await fetch(`http://127.0.0.1:${rec?.port}${API_PATH}`)
  assert.equal(r.status, 200)
  assert.equal((await r.json() as { host: string }).host, 'TESTBOX')
})

/**
 * 起一個真的在聽的 serve，綁 127.0.0.1 與隨機 port，回傳關閉函式。
 *
 * port 傳 0 讓作業系統挑：測試固定用 7391 的話，本機真的跑著 helm serve 時
 * 整組測試會失敗，而失敗原因看起來會像程式壞了。
 */
async function runServeForTest(home: string, io: { out: string[]; err: string[] }) {
  // 用陣列而不是 `let stop: Fn | null`：TypeScript 不會為 callback 裡的賦值
  // 做 narrowing，之後的 `stop !== null` 會被判成永遠為 false 而報錯。
  const stops: Array<() => Promise<void>> = []
  await runServe([], {
    home,
    port: 0,
    bind: () => ({ kind: 'ok', address: '127.0.0.1', hostName: 'TESTBOX' }),
    board: () => BOARD,
    write: (s) => io.out.push(s),
    writeErr: (s) => io.err.push(s),
    onListening: (stop) => { stops.push(stop) },
  })
  return async () => { for (const stop of stops) await stop() }
}
```

- [ ] **Step 8: 跑測試確認它失敗**

Run: `node --test src/cli/serve.test.ts`
Expected: FAIL，`Cannot find module './serve.ts'`

- [ ] **Step 9: 寫 cli/serve.ts**

建立 `src/cli/serve.ts`：

```ts
import { createHelmServer } from '../serve/server.ts'
import { resolveBindAddress, type BindResult } from '../serve/bind.ts'
import { HELM_SERVE_PORT } from '../serve/config.ts'
import { writeServeRecord } from '../serve/record.ts'
import { resolvePaths } from '../paths.ts'
import { collectStatus } from './status.ts'
import type { Board } from '../board.ts'

export interface ServeOverrides {
  home: string
  port: number
  bind: () => BindResult
  board: () => Board
  write: (s: string) => void
  writeErr: (s: string) => void
  /**
   * 只有測試會傳。給了就代表呼叫端要自己決定何時關掉，`runServe` 立刻返回；
   * 沒給的話這個行程就一直聽下去，那是 LaunchAgent 底下的正常樣子。
   */
  onListening: (stop: () => Promise<void>) => void
}

/**
 * `helm serve`：起一個唯讀服務，綁在這台機器的 Tailscale 位址上。
 *
 * 拿不到位址就退出。退回綁 `0.0.0.0` 會把看板開在整個區網上，那是使用者
 * 沒有要求的事。
 */
export async function runServe(
  _argv: readonly string[],
  overrides: Partial<ServeOverrides> = {},
): Promise<number> {
  const write = overrides.write ?? ((s: string) => { process.stdout.write(s) })
  const writeErr = overrides.writeErr ?? ((s: string) => { process.stderr.write(s) })
  const paths = resolvePaths(overrides.home === undefined ? {} : { home: overrides.home })
  const port = overrides.port ?? HELM_SERVE_PORT

  const bound = (overrides.bind ?? (() => resolveBindAddress()))()
  if (bound.kind === 'failed') {
    writeErr(`helm serve 起不來：${bound.reason}\n下一步：${bound.nextStep}\n`)
    return 1
  }

  const board = overrides.board ?? (() => collectStatus(paths, Date.now()))
  const server = createHelmServer({ board, hostName: bound.hostName, now: () => Date.now() })

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, bound.address, resolve)
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const busy = /EADDRINUSE/.test(msg)
    writeErr(`helm serve 起不來：無法在 ${bound.address}:${port} 聽（${msg}）\n`)
    writeErr(busy
      ? `下一步：那個 port 已經有人在用。lsof -nP -iTCP:${port} -sTCP:LISTEN 看是誰。\n`
      : '下一步：確認那個位址仍然屬於這台機器，tailscale status 會列出來。\n')
    return 1
  }

  const actual = server.address()
  const listeningPort = typeof actual === 'object' && actual !== null ? actual.port : port
  writeServeRecord(paths.serveFile, {
    address: bound.address,
    port: listeningPort,
    pid: process.pid,
    startedAt: Date.now(),
    host: bound.hostName,
  })

  write(`helm serve 起來了，手機開這個網址：http://${bound.address}:${listeningPort}\n`)
  write(`按 Ctrl-C 停止。狀態記在 ${paths.serveFile}。\n`)

  const stop = () => new Promise<void>((resolve) => { server.close(() => resolve()) })
  if (overrides.onListening !== undefined) {
    overrides.onListening(stop)
    return 0
  }
  // 沒有測試接手時就一直聽下去。這個 Promise 永遠不 resolve，行程由
  // LaunchAgent 或 Ctrl-C 結束。
  await new Promise<never>(() => {})
  return 0
}
```

- [ ] **Step 10: 跑測試確認通過**

Run: `node --test src/cli/serve.test.ts`
Expected: PASS，4 條

- [ ] **Step 11: 註冊指令**

修改 `src/cli/main.ts`。在 `switch` 裡 `case 'doctor'` 之前加：

```ts
    case 'serve':
      return (await import('./serve.ts')).runServe(rest)
```

在 USAGE 字串裡，`helm pr-refresh` 那一行之後加：

```
  helm serve                          起一個唯讀服務，讓手機看得到這台的 session
```

- [ ] **Step 12: 跑完整測試與型別檢查**

Run: `npm test && npm run typecheck`
Expected: 全部通過

- [ ] **Step 13: 對真實環境跑一次**

Run: `node src/cli/main.ts serve`
Expected: 印出 `helm serve 起來了，手機開這個網址：http://100.x.x.x:7391`。用另一個終端機 `curl -s http://100.x.x.x:7391/api/sessions | head -c 200` 應該回 JSON，`host` 是這台的機器名。確認後 Ctrl-C 停掉。

- [ ] **Step 14: Commit**

```bash
git add src/serve/record.ts src/serve/record.test.ts src/cli/serve.ts src/cli/serve.test.ts src/paths.ts src/cli/main.ts
git commit -m "feat: 加上 helm serve 指令"
```

---

## Task 6: LaunchAgent 與 doctor 檢查

**Files:**
- Create: `src/serve/agent.ts`
- Create: `src/serve/agent.test.ts`
- Create: `src/serve/probe.ts`
- Create: `src/serve/probe.test.ts`
- Modify: `src/hook/install.ts`（`apply` 裡多裝 LaunchAgent，`uninstallHook` 收回）
- Modify: `src/hook/health.ts`（`runChecks` 多四項）

**Interfaces:**
- Consumes: `HELM_SERVE_PORT`（Task 1）、`readServeRecord`（Task 5）、`resolveBindAddress`（Task 1）
- Produces: `AGENT_LABEL: string`、`agentPlistPath(paths: HelmPaths): string`、`renderAgentPlist(o: PlistOptions): string`、`agentLoaded(label: string, exec?: LaunchctlExec): boolean`、`probeServe(address: string, port: number, exec?: CurlExec): ProbeResult`、`serveChecks(deps: ServeCheckDeps): Check[]`

- [ ] **Step 1: 寫 agent 的失敗測試**

建立 `src/serve/agent.test.ts`：

```ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_LABEL, agentLoaded, renderAgentPlist } from './agent.ts'

const OPTS = { nodeBin: '/usr/local/bin/node', entry: '/Users/x/helm/src/cli/main.ts', logDir: '/Users/x/.helm' }

test('plist 是合法的 XML 開頭', () => {
  assert.match(renderAgentPlist(OPTS), /^<\?xml version="1\.0"/)
})

test('plist 帶 Label、RunAtLoad 與 KeepAlive', () => {
  const p = renderAgentPlist(OPTS)
  assert.ok(p.includes(AGENT_LABEL))
  assert.ok(p.includes('<key>RunAtLoad</key>'))
  assert.ok(p.includes('<key>KeepAlive</key>'))
})

test('plist 呼叫的是 node 與 main.ts serve', () => {
  const p = renderAgentPlist(OPTS)
  assert.ok(p.includes('/usr/local/bin/node'))
  assert.ok(p.includes('/Users/x/helm/src/cli/main.ts'))
  assert.ok(p.includes('<string>serve</string>'))
})

test('plist 把 stdout 與 stderr 導到 helm 自己的目錄', () => {
  const p = renderAgentPlist(OPTS)
  assert.ok(p.includes('/Users/x/.helm/serve.log'))
  assert.ok(p.includes('/Users/x/.helm/serve.err.log'))
})

test('路徑裡的 & 與 < 有跳脫，不會產生壞掉的 XML', () => {
  const p = renderAgentPlist({ ...OPTS, entry: '/Users/a&b/<c>/main.ts' })
  assert.ok(p.includes('/Users/a&amp;b/&lt;c&gt;/main.ts'))
  assert.equal(p.includes('/Users/a&b/'), false)
})

test('launchctl 列出 label 時算已載入', () => {
  assert.equal(agentLoaded(AGENT_LABEL, () => `123\t0\t${AGENT_LABEL}\n`), true)
})

test('launchctl 沒列出時算沒載入', () => {
  assert.equal(agentLoaded(AGENT_LABEL, () => '123\t0\tcom.other.thing\n'), false)
})

test('launchctl 執行失敗時算沒載入，不丟例外', () => {
  assert.equal(agentLoaded(AGENT_LABEL, () => { throw new Error('ENOENT') }), false)
})
```

- [ ] **Step 2: 跑測試確認它失敗**

Run: `node --test src/serve/agent.test.ts`
Expected: FAIL，`Cannot find module './agent.ts'`

- [ ] **Step 3: 寫 agent.ts**

建立 `src/serve/agent.ts`：

```ts
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import type { HelmPaths } from '../paths.ts'

export const AGENT_LABEL = 'com.helm.serve'

export interface PlistOptions {
  nodeBin: string
  entry: string
  logDir: string
}

export type LaunchctlExec = () => string

export function agentPlistPath(paths: HelmPaths): string {
  return join(paths.launchAgentsDir, `${AGENT_LABEL}.plist`)
}

/**
 * plist 的內容。
 *
 * `KeepAlive` 讓行程掛掉後自己起來：這個服務唯一的用途是隨時可以被手機問到，
 * 一個需要人回去開的常駐服務等於沒有。
 *
 * `--no-warnings` 與 wrapper 的理由相同，避免將來某個 Node 棄用訊息塞滿
 * 錯誤記錄檔。
 */
export function renderAgentPlist(o: PlistOptions): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(o.nodeBin)}</string>
    <string>--no-warnings</string>
    <string>${xml(o.entry)}</string>
    <string>serve</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xml(join(o.logDir, 'serve.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${xml(join(o.logDir, 'serve.err.log'))}</string>
</dict>
</plist>
`
}

/** 家目錄裡有 `&` 的使用者確實存在，未跳脫的 plist 會讓 launchd 整份拒收。 */
function xml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * LaunchAgent 是否真的被 launchd 載入了。
 *
 * 檢查的是 `launchctl list` 的輸出，不是 plist 檔在不在。plist 在而沒載入是
 * 常見狀態（剛寫進去還沒 load、或 load 失敗），而那時服務並沒有在跑。
 */
export function agentLoaded(label: string, exec: LaunchctlExec = defaultLaunchctlExec): boolean {
  try {
    return exec().split('\n').some((line) => line.trim().endsWith(label))
  } catch {
    return false
  }
}

function defaultLaunchctlExec(): string {
  return execFileSync('/bin/launchctl', ['list'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 5_000,
  })
}
```

- [ ] **Step 4: 跑測試確認通過**

Run: `node --test src/serve/agent.test.ts`
Expected: PASS，8 條

- [ ] **Step 5: 寫 probe 的失敗測試**

建立 `src/serve/probe.test.ts`：

```ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { probeServe } from './probe.ts'

test('回 200 就是活著', () => {
  assert.deepEqual(probeServe('100.1.2.3', 7391, () => '200'), { kind: 'ok' })
})

test('回其他狀態碼是失敗，並帶著那個碼', () => {
  const r = probeServe('100.1.2.3', 7391, () => '500')
  assert.equal(r.kind, 'failed')
  if (r.kind !== 'failed') return
  assert.match(r.reason, /500/)
})

test('連不上時 curl 回 000，要說成連不上而不是狀態碼 000', () => {
  const r = probeServe('100.1.2.3', 7391, () => '000')
  assert.equal(r.kind, 'failed')
  if (r.kind !== 'failed') return
  assert.match(r.reason, /連不上/)
})

test('curl 本身失敗時是失敗，不丟例外', () => {
  const r = probeServe('100.1.2.3', 7391, () => { throw new Error('timeout') })
  assert.equal(r.kind, 'failed')
  if (r.kind !== 'failed') return
  assert.match(r.reason, /timeout/)
})

test('輸出有空白時仍然判得出來', () => {
  assert.deepEqual(probeServe('100.1.2.3', 7391, () => ' 200\n'), { kind: 'ok' })
})
```

- [ ] **Step 6: 跑測試確認它失敗**

Run: `node --test src/serve/probe.test.ts`
Expected: FAIL，`Cannot find module './probe.ts'`

- [ ] **Step 7: 寫 probe.ts**

建立 `src/serve/probe.ts`：

```ts
import { execFileSync } from 'node:child_process'
import { API_PATH } from './config.ts'

export type ProbeResult = { kind: 'ok' } | { kind: 'failed'; reason: string }

/** 跑一次 curl，回傳它印出的 HTTP 狀態碼。注入讓測試不碰網路。 */
export type CurlExec = (url: string) => string

/**
 * 實際打一次服務，這是唯一能證明它可用的檢查。
 *
 * 用 `curl` 而不是 `fetch`：`runChecks` 與 `runDoctor` 都是同步的，改成
 * 非同步要動九處既有測試與它們的 `captureSync`。`/usr/bin/curl` 是 macOS
 * 內建，也在 launchd 給的裸 PATH 裡。
 */
export function probeServe(address: string, port: number, exec: CurlExec = defaultCurlExec): ProbeResult {
  const url = `http://${address}:${port}${API_PATH}`
  let out: string
  try {
    out = exec(url)
  } catch (err) {
    return { kind: 'failed', reason: `打 ${url} 失敗：${err instanceof Error ? err.message : String(err)}` }
  }
  const code = out.trim()
  if (code === '200') return { kind: 'ok' }
  // curl 用 000 表示連線根本沒建立。照字面印出來會讓人以為服務回了一個
  // 叫 000 的狀態碼。
  if (code === '000') return { kind: 'failed', reason: `連不上 ${url}` }
  return { kind: 'failed', reason: `${url} 回了 HTTP ${code}` }
}

function defaultCurlExec(url: string): string {
  return execFileSync('/usr/bin/curl', [
    '--silent', '--output', '/dev/null', '--write-out', '%{http_code}',
    '--max-time', '2', url,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 })
}
```

- [ ] **Step 8: 跑測試確認通過**

Run: `node --test src/serve/probe.test.ts`
Expected: PASS，5 條

- [ ] **Step 9: Commit 到這裡**

```bash
git add src/serve/agent.ts src/serve/agent.test.ts src/serve/probe.ts src/serve/probe.test.ts
git commit -m "feat: LaunchAgent 的 plist 與實際打一次的檢查"
```

- [ ] **Step 10: 寫 doctor 四項檢查的失敗測試**

在 `src/hook/health.test.ts` 末尾加以下測試。`serveChecks` 要加進該檔案開頭既有的 `from './health.ts'` import 清單裡，不要另外寫一行 import。

```ts

const SERVE_DEPS_OK = {
  record: { address: '100.1.2.3', port: 7391, pid: 1, startedAt: 0, host: 'H4' },
  loaded: true,
  probe: () => ({ kind: 'ok' as const }),
  bind: () => ({ kind: 'ok' as const, address: '100.1.2.3', hostName: 'H4' }),
}

test('serve 一切正常時四項全綠', () => {
  const checks = serveChecks(SERVE_DEPS_OK)
  assert.equal(checks.length, 4)
  assert.equal(checks.every((c) => c.ok), true)
})

test('沒有 serve.json 時說沒安裝，並給下一步', () => {
  const checks = serveChecks({ ...SERVE_DEPS_OK, record: null })
  const failed = checks.filter((c) => !c.ok)
  assert.notEqual(failed.length, 0)
  assert.match(failed.map((c) => c.detail).join(''), /helm install/)
})

test('plist 沒載入時那一項是紅的', () => {
  const c = serveChecks({ ...SERVE_DEPS_OK, loaded: false }).find((x) => x.name.includes('LaunchAgent'))
  assert.equal(c?.ok, false)
})

test('打不通時那一項是紅的，即使 plist 有載入', () => {
  const checks = serveChecks({ ...SERVE_DEPS_OK, probe: () => ({ kind: 'failed' as const, reason: '連不上' }) })
  const c = checks.find((x) => x.name.includes('連得上'))
  assert.equal(c?.ok, false)
  assert.match(c?.detail ?? '', /連不上/)
})

test('Tailscale 位址變了要指出來，即使服務還打得通', () => {
  const checks = serveChecks({
    ...SERVE_DEPS_OK,
    bind: () => ({ kind: 'ok' as const, address: '100.9.9.9', hostName: 'H4' }),
  })
  const c = checks.find((x) => x.name.includes('位址'))
  assert.equal(c?.ok, false)
  assert.match(c?.detail ?? '', /100\.9\.9\.9/)
  assert.match(c?.detail ?? '', /100\.1\.2\.3/)
})

test('打得通但 plist 沒載入時，以打得通為準說服務活著', () => {
  const checks = serveChecks({ ...SERVE_DEPS_OK, loaded: false })
  const c = checks.find((x) => x.name.includes('連得上'))
  assert.equal(c?.ok, true)
})

test('印出手機要開的網址那一項一定是綠的，它只是資訊', () => {
  const c = serveChecks({ ...SERVE_DEPS_OK, record: null }).find((x) => x.name.includes('網址'))
  assert.equal(c?.ok, true)
})

test('runChecks 用注入的 serve 依賴，不去問這台機器', () => {
  let probed = false
  const checks = runChecks(paths(home()), emptyBoard(), {
    ...FAKE_APP_DEPS,
    serveRecord: { address: '100.1.2.3', port: 7391, pid: 1, startedAt: 0, host: 'H4' },
    serveAgentLoaded: true,
    serveProbe: () => { probed = true; return { kind: 'ok' as const } },
    serveBind: () => ({ kind: 'ok' as const, address: '100.1.2.3', hostName: 'H4' }),
  })
  assert.equal(probed, true, '注入的 probe 沒被呼叫，表示 runChecks 走了真實路徑')
  assert.equal(checks.filter((c) => c.name.includes('serve')).every((c) => c.ok), true)
})
```

最後一條測試裡的 `paths`、`home`、`emptyBoard`、`FAKE_APP_DEPS` 用該檔案
既有的同類輔助函式（名稱以檔案內實際的為準）；重點是它注入四個依賴並斷言
`serveProbe` 真的被呼叫過。

- [ ] **Step 11: 跑測試確認它失敗**

Run: `node --test src/hook/health.test.ts`
Expected: FAIL，`serveChecks is not exported`

- [ ] **Step 12: 在 health.ts 加 serveChecks**

在 `src/hook/health.ts` 加入 import 與新函式：

```ts
import { agentLoaded, AGENT_LABEL } from '../serve/agent.ts'
import { probeServe, type ProbeResult } from '../serve/probe.ts'
import { resolveBindAddress, type BindResult } from '../serve/bind.ts'
import { readServeRecord, type ServeRecord } from '../serve/record.ts'
import { HELM_SERVE_PORT } from '../serve/config.ts'
```

（`ProbeResult` 與 `BindResult` 上面那兩行 import 已經帶進來了，`CheckDeps`
的新欄位直接用。）

```ts

export interface ServeCheckDeps {
  record: ServeRecord | null
  loaded: boolean
  probe: (address: string, port: number) => ProbeResult
  bind: () => BindResult
}

/**
 * serve 的四項檢查。
 *
 * 第一項與第三項讀的都是宣稱，第二項才是實際結果。`serve.json` 在而請求打不
 * 通，說的是服務死了，不是設定壞了。
 */
export function serveChecks(deps: ServeCheckDeps): Check[] {
  const rec = deps.record
  const address = rec?.address ?? null
  const port = rec?.port ?? HELM_SERVE_PORT

  const agent: Check = {
    name: 'helm serve 的 LaunchAgent',
    ok: deps.loaded,
    detail: deps.loaded
      ? `${AGENT_LABEL} 已載入`
      : `launchctl 沒有列出 ${AGENT_LABEL}。跑 helm install 安裝，或 launchctl load ~/Library/LaunchAgents/${AGENT_LABEL}.plist 手動載入。`,
  }

  const probe = address === null
    ? { kind: 'failed' as const, reason: `沒有 serve.json，不知道服務綁在哪裡。跑 helm install，或手動跑一次 helm serve。` }
    : deps.probe(address, port)
  const reachable: Check = {
    name: 'helm serve 連得上',
    ok: probe.kind === 'ok',
    detail: probe.kind === 'ok'
      ? `${address}:${port} 回了 200`
      : `${probe.reason}。確認 helm serve 在跑：helm serve 手動起一次看它說什麼。`,
  }

  const bound = deps.bind()
  const addrOk = address !== null && bound.kind === 'ok' && bound.address === address
  const addrCheck: Check = {
    name: 'Tailscale 位址沒有變',
    ok: addrOk,
    detail: addrOk
      ? `${address} 仍然是這台機器的位址`
      : bound.kind === 'failed'
        ? `拿不到目前的 Tailscale 位址：${bound.reason}。${bound.nextStep}。`
        : `服務綁在 ${address ?? '（不知道）'}，但這台機器現在的位址是 ${bound.address}。重跑 helm serve，或 launchctl kickstart -k gui/$(id -u)/${AGENT_LABEL} 讓它重綁。`,
  }

  const url = address === null ? null : `http://${address}:${port}`
  const info: Check = {
    name: '手機要開的網址',
    ok: true,
    detail: url ?? '服務還沒起來，起來之後這裡會印出網址。',
  }

  return [agent, reachable, addrCheck, info]
}
```

在既有的 `CheckDeps` 介面末尾加四個選用欄位：

```ts
  /**
   * serve 那四項檢查會跑 launchctl、curl 與 tailscale 三個外部指令。注入
   * 的理由與上面 `*Installed` 完全相同：不注入的話，既有的 health 與 doctor
   * 測試會在每次執行時真的去問這台機器，結果隨機器狀態時綠時紅。
   */
  serveRecord?: ServeRecord | null
  serveAgentLoaded?: boolean
  serveProbe?: (address: string, port: number) => ProbeResult
  serveBind?: () => BindResult
```

在 `runChecks` 的回傳陣列末尾加：

```ts
    ...serveChecks({
      record: deps.serveRecord ?? readServeRecord(paths.serveFile),
      loaded: deps.serveAgentLoaded ?? agentLoaded(AGENT_LABEL),
      probe: deps.serveProbe ?? probeServe,
      bind: deps.serveBind ?? (() => resolveBindAddress()),
    }),
```

註：`serveRecord` 用 `??` 時，注入 `null` 會落回真實讀取。測試要表達「沒有
serve.json」時，改注入一個指向空目錄的 `paths`，或在該測試裡注入
`serveRecord: null` 並接受它會讀真實路徑。實作時把型別改成
`serveRecord?: ServeRecord | null | undefined` 並用
`'serveRecord' in deps ? deps.serveRecord : readServeRecord(paths.serveFile)`
判斷，讓注入的 `null` 有意義。

- [ ] **Step 12b: 補上 doctor 測試的注入**

`src/cli/doctor.test.ts` 的 `CHECK_DEPS` 常數要加同樣四個欄位，否則
`runDoctor` 的每一條測試都會去打真的 launchctl、curl 與 tailscale：

```ts
const CHECK_DEPS = {
  ...FAKE,
  swiftbarInstalled: true, ubersichtInstalled: true,
  swiftbarRunning: true, ubersichtRunning: true,
  serveRecord: null,
  serveAgentLoaded: false,
  serveProbe: () => ({ kind: 'failed' as const, reason: '測試不打真的服務' }),
  serveBind: () => ({ kind: 'failed' as const, reason: '測試不問 tailscale', nextStep: '無' }),
}
```

既有那條「每一項都帶勾或叉」的測試斷言 `rows.length >= 6`，多了四項仍然成立。
既有那條「沒安裝過時回 1」的測試斷言輸出含 `helm install`，serve 那四項的
失敗訊息也含 `helm install`，仍然成立。

- [ ] **Step 13: 跑測試確認通過**

Run: `node --test src/hook/health.test.ts src/cli/doctor.test.ts && npm run typecheck`
Expected: PASS，型別無錯誤

- [ ] **Step 14: 寫 install 整合的失敗測試**

在 `src/hook/install.test.ts` 末尾加：

`home()`、`DEPS` 與 `resolvePaths` 都是該檔案既有的東西，`existsSync`、
`writeFileSync`、`join` 也都已經 import 過，不必再加。

```ts
const PLIST = ['Library', 'LaunchAgents', 'com.helm.serve.plist']

test('install 會寫 LaunchAgent 的 plist', () => {
  const h = home()
  const report = installHook(resolvePaths({ home: h }), DEPS)
  assert.equal(existsSync(join(h, ...PLIST)), true)
  assert.match(report.steps.join('\n'), /com\.helm\.serve\.plist/)
})

test('uninstall 會移除 plist 與 serve.json', () => {
  const h = home()
  installHook(resolvePaths({ home: h }), DEPS)
  writeFileSync(
    join(h, '.helm', 'serve.json'),
    '{"address":"1.2.3.4","port":7391,"pid":1,"startedAt":0,"host":"x"}',
  )
  uninstallHook(resolvePaths({ home: h }), DEPS)
  assert.equal(existsSync(join(h, ...PLIST)), false)
  assert.equal(existsSync(join(h, '.helm', 'serve.json')), false)
})

test('uninstall 不刪 live 檔', () => {
  const h = home()
  installHook(resolvePaths({ home: h }), DEPS)
  const live = join(h, '.helm', 'live', 'abc.json')
  writeFileSync(live, '{}')
  uninstallHook(resolvePaths({ home: h }), DEPS)
  assert.equal(existsSync(live), true)
})
```

- [ ] **Step 15: 跑測試確認它失敗**

Run: `node --test src/hook/install.test.ts`
Expected: FAIL，plist 不存在

- [ ] **Step 16: 在 install.ts 裝與收 LaunchAgent**

在 `src/hook/install.ts` 的 import 區加：

```ts
import { AGENT_LABEL, agentPlistPath, renderAgentPlist } from '../serve/agent.ts'
```

在 `apply` 函式裡，兩個 `isolate` 呼叫之後加：

```ts
  // 與兩個 GUI app 一樣獨立處理：LaunchAgents 目錄不可寫時，不能連帶讓
  // 前面已經完成的步驟變成沒回報。
  isolate('helm serve', () => {
    const plist = agentPlistPath(paths)
    mkdirSync(dirname(plist), { recursive: true })
    writeFileSync(plist, renderAgentPlist({
      nodeBin,
      entry: entryRaw,
      logDir: paths.helmHome,
    }), { encoding: 'utf8', mode: 0o644 })
    steps.push(`已寫入 ${plist}`)
    warnings.push(`helm serve 要 launchctl load ${plist} 或重新登入才會開始跑。`)
  }, warnings)
```

在 `uninstallHook` 的檔案清單迴圈之前加：

```ts
  // plist 與 serve.json 都是 helm 自己的檔案，不走 isOurScript 那條路徑
  // （那是給帶內容雜湊的腳本用的）。serve.json 描述的是一個正在跑的服務，
  // 服務收掉之後留著它，doctor 會拿它去比對一個不存在的東西。
  for (const path of [agentPlistPath(paths), paths.serveFile]) {
    if (!existsSync(path)) continue
    rmSync(path, { force: true })
    steps.push(`已移除 ${path}`)
  }
  warnings.push(`如果 ${AGENT_LABEL} 還在跑，執行 launchctl bootout gui/$(id -u)/${AGENT_LABEL} 停掉它。`)
```

- [ ] **Step 17: 跑測試確認通過**

Run: `node --test src/hook/install.test.ts && npm run typecheck`
Expected: PASS，型別無錯誤

- [ ] **Step 18: 跑完整測試**

Run: `npm run check`
Expected: typecheck、測試、覆蓋率都通過

- [ ] **Step 19: Commit**

```bash
git add src/hook/health.ts src/hook/health.test.ts src/hook/install.ts src/hook/install.test.ts
git commit -m "feat: install 裝 LaunchAgent，doctor 實際打一次確認 serve 活著"
```

---

## 收尾：對真實環境驗收

這一節不是測試，是規格 §15 的五項判準。每一項都要實際跑過看到結果，不能推論。

- [ ] **1. 裝起來**

```bash
node src/cli/main.ts install
launchctl load ~/Library/LaunchAgents/com.helm.serve.plist
```

- [ ] **2. doctor 四項全綠**

```bash
node src/cli/main.ts doctor
```

Expected: 新增的四項都是 `✓`，最後一項印出手機要開的網址。

- [ ] **3. 手機開得起來**

用 iPhone Safari 開上一步印出的網址。Expected: 看到專案與 session 清單。

- [ ] **4. 與終端機一致**

同一時刻跑 `node src/cli/main.ts status`，比對專案名稱與 session 數量。Expected: 兩邊一致。

- [ ] **5. 停掉服務後頁面說得出來**

```bash
launchctl bootout gui/$(id -u)/com.helm.serve
```

Expected: 手機頁面在 10 秒內出現「連不上 helm」的橫幅，並標出最後一次收到資料的時間，而不是繼續畫舊清單。

- [ ] **6. doctor 指得出是哪一項壞了**

```bash
node src/cli/main.ts doctor
```

Expected: 「helm serve 連得上」那一項變紅，其餘不受影響。

- [ ] **7. 收得回去**

```bash
node src/cli/main.ts uninstall
ls ~/Library/LaunchAgents/com.helm.serve.plist 2>&1
ls ~/.helm/live | head -3
```

Expected: plist 不存在；`~/.helm/live` 底下的檔案還在。

- [ ] **8. 更新 README**

在指令表格加一行：

```
| `helm serve` | 起一個唯讀服務，讓同一個 tailnet 上的手機看得到這台的 session |
```

在需求清單加一行：

```
- 手機看板：[Tailscale](https://tailscale.com)（選用）
```

- [ ] **9. Commit**

```bash
git add README.md
git commit -m "docs: README 補上 helm serve"
```

---

## 這份計畫沒有做的事

- 跨機器合併。節點發現、抓取、快取與過期標示都在 P2。
- 卡片式版面、連線與執行分兩軸、最新回覆的節錄、篩選器。全部在 P3。
- 選單列與桌面 widget 的機器維度。P3。
- 雲端沙箱裡的 session。走這條路就看不到，是接受的限制。
- HTTPS。Safari 會標「不安全」，規格 §14 說明了為什麼 P1 不處理。
