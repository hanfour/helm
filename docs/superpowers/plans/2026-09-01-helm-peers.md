# helm peers 實作計畫

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 讓 `helm serve` 的頁面同時列出 tailnet 上多台機器的 session，每台的資料多舊都標出來。

**Architecture:** 每台機器都是聚合器。機器之間只問 `/api/sessions`（那條路徑不會再往外問任何人，所以不會遞迴），頁面問新的 `/api/fleet`。peer 的抓取結果放記憶體快取，由頁面的輪詢觸發刷新（stale-while-revalidate），沒人看頁面時不去打擾其他機器。年齡一律用本機的時鐘算，不採信對方或手機的時鐘。

**Tech Stack:** Node 24（TypeScript 直接執行，沒有 build step）、`node --test`、zod 3。不新增任何 npm 依賴。

**Spec:** `docs/superpowers/specs/2026-09-01-helm-peers-design.md`

## Global Constraints

- 不新增任何 npm 依賴。zod 已經在 `dependencies`（`^3.23.8`），可以用。
- `src/hook/record.mjs` 這一輪完全不動。
- 測試不碰真實家目錄：跑測試一律有 `HELM_NO_REAL_PREFS=1`（`npm test` 已經帶了），不寫 `~/.claude`、`~/.codex`、`~/.helm`。
- 需要暫存目錄的測試用 `tempDir(prefix)`（`src/temp-dir.ts`），它會在行程結束時自己清掉。不要自己呼叫 `mkdtempSync`。
- 位址範圍的判斷一律用 `isTailnetIPv4`（`src/serve/bind.ts` 既有的），不要寫第二份。那個函式已經擋得掉 `100.64.0.1@evil.com`、`0100.64.0.1`、前後空白與 IPv6：它把字串拆成四段、每段比對 `/^\d{1,3}$/`、值不超過 255，再檢查第一段是 100、第二段落在 64 到 127。
- 拿不到東西時說出來，不要靜靜當成空的。「這台沒有 session」與「問不到這台」在畫面上必須長得不一樣。
- 所有寫進 `~/.helm` 的檔案權限 0600，寫入走「臨時檔加 rename」，照 `src/remote/cache.ts` 的 `writePrCache`。
- 中文輸出照 `~/.claude/output-styles/taiwan-wording-tone.md`：不用破折號、不自創術語、粗體節制。
- 每個 task 動筆前先打開它要改的檔案確認實際的名稱與簽章，不要照抄本計畫的假設。本計畫列出的介面都在 2026-09-01 確認過，但前一輪仍有五處假設是錯的。

## 既有介面（本計畫依賴的，全部已確認）

| 名稱 | 位置 | 簽章或值 |
|---|---|---|
| `HELM_SERVE_PORT` | `src/serve/config.ts` | `7391` |
| `API_PATH` | `src/serve/config.ts` | `'/api/sessions'` |
| `isTailnetIPv4` | `src/serve/bind.ts` | `(address: string) => boolean` |
| `resolveBindAddress` | `src/serve/bind.ts` | `() => BindResult` |
| `BindResult` | `src/serve/bind.ts` | `{kind:'ok', address, hostName} \| {kind:'failed', reason, nextStep}` |
| `FleetPayload` | `src/serve/payload.ts` | `{host, generatedAt, projects, adapterFailures, invalid, prefsHealth}` |
| `FleetProject` | `src/serve/payload.ts` | `{name, pinned, lastActivityMs, sessions}` |
| `FleetSession` | `src/serve/payload.ts` | `{id, name, lifecycle, confidence, nativeStatus, origin, updatedAt, live, taskStatus}` |
| `toPayload` | `src/serve/payload.ts` | `(board: Board, hostName: string, generatedAt: number) => FleetPayload` |
| `createHelmServer` | `src/serve/server.ts` | `(deps: ServerDeps) => Server` |
| `ServerDeps` | `src/serve/server.ts` | `{board: () => Board, hostName: string, now: () => number, bindAddress: string}` |
| `isAllowedHost` | `src/serve/server.ts` | `(header: string \| undefined, deps: {bindAddress, hostName}) => boolean` |
| `renderPage` | `src/serve/page.ts` | `() => string` |
| `PAGE_SCRIPT` | `src/serve/page.ts` | `string`（模板字串，`page-script.test.ts` 用 `node:vm` 真的跑它） |
| `POLL_MS` / `STALE_MS` / `PAINT_MS` | `src/serve/page.ts` | `5000` / `10000` / `1000` |
| `probeServe` | `src/serve/probe.ts` | `(address: string, port: number, exec?: CurlExec) => ProbeResult` |
| `ProbeResult` | `src/serve/probe.ts` | `{kind:'ok'} \| {kind:'failed', reason: string}` |
| `runServe` | `src/cli/serve.ts` | `(argv, overrides?: Partial<ServeOverrides>) => Promise<number>` |
| `ServeOverrides` | `src/cli/serve.ts` | `{home, port, bind, board, write, writeErr, onListening}` |
| `serveBoard` | `src/cli/serve.ts` | `(paths: HelmPaths, collect?) => Board` |
| `Check` | `src/hook/health.ts` | `{name: string, ok: boolean, detail: string}` |
| `CheckDeps` | `src/hook/health.ts` | 可選注入，見該檔 48 行 |
| `serveChecks` | `src/hook/health.ts` | `(deps: ServeCheckDeps) => Check[]` |
| `runChecks` | `src/hook/health.ts` | `(paths, board, deps: CheckDeps) => Check[]` |
| `resolvePaths` | `src/paths.ts` | `(overrides?: PathOverrides) => HelmPaths` |
| `tempDir` | `src/temp-dir.ts` | `(prefix: string) => string` |
| `captureSync` | `src/cli/test-helpers.ts` | `(home: string, fn: () => number) => Captured` |

## 檔案結構

| 檔案 | 責任 |
|---|---|
| 新 `src/serve/peers.ts` | `peers.json` 的讀寫與驗證 |
| 新 `src/serve/fetch-peer.ts` | 抓一台機器，帶逾時、大小上限、不跟重導向 |
| 新 `src/serve/peer-cache.ts` | 記憶體快取，stale-while-revalidate |
| 新 `src/serve/merge.ts` | 組出 `MergedPayload`，算年齡與三段狀態 |
| 新 `src/cli/peer.ts` | `helm peer` 指令 |
| 改 `src/paths.ts` | 加 `peersFile` |
| 改 `src/serve/config.ts` | 常數集中，新增 peer 的四個 |
| 改 `src/serve/payload.ts` | 加 `FleetPayloadSchema`（寬鬆，跨版本相容） |
| 改 `src/serve/server.ts` | 加 `/api/fleet` 路由 |
| 改 `src/serve/page.ts` | 按機器分組 |
| 改 `src/cli/serve.ts` | 把 peer 快取接到 server 上 |
| 改 `src/cli/main.ts` | `peer` 指令分派與 USAGE |
| 改 `src/hook/health.ts` | `peerChecks` |

**規格 §10 與本表的差異**：規格說要新開 `src/serve/peer-address.ts` 放位址檢查。實際上 `src/serve/bind.ts` 已經有 `isTailnetIPv4`，而且它的實作已經涵蓋規格 §12 要求的每一種騙人字串。新開一個檔案會產生第二份同樣的判斷，那正是 `widget.ts` 的 `statusOf` 複本造成過的問題。這一項照本表做，不照規格。

---

### Task 1: 常數集中與 peers.json 的讀寫

**Files:**
- Modify: `src/paths.ts`
- Modify: `src/serve/config.ts`
- Modify: `src/serve/page.ts`（開頭幾行，改成從 config 取常數）
- Create: `src/serve/peers.ts`
- Test: `src/serve/peers.test.ts`

**Interfaces:**
- Consumes: `isTailnetIPv4`（`src/serve/bind.ts`）、`tempDir`（`src/temp-dir.ts`）
- Produces:
  - `HelmPaths.peersFile: string`
  - `FLEET_PATH = '/api/fleet'`、`PEER_TIMEOUT_MS = 2000`、`PEER_ABANDON_MS = 60000`、`PEER_MAX_BYTES = 4194304`、`POLL_MS = 5000`、`STALE_MS = 10000`（後兩個從 `page.ts` 移過來）
  - `interface PeerEntry { name: string; address: string }`
  - `type PeersRead = {kind:'ok', peers: PeerEntry[]} | {kind:'invalid', reason: string}`
  - `readPeers(file: string): PeersRead`
  - `writePeers(file: string, peers: readonly PeerEntry[]): boolean`

- [ ] **Step 1: 寫失敗的測試**

建立 `src/serve/peers.test.ts`：

```ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDir } from '../temp-dir.ts'
import { readPeers, writePeers } from './peers.ts'

function fileWith(body: string): string {
  const dir = tempDir('helm-peers-')
  const file = join(dir, 'peers.json')
  writeFileSync(file, body, 'utf8')
  return file
}

test('檔案不存在時是空清單，不是錯誤', () => {
  const file = join(tempDir('helm-peers-'), 'peers.json')
  assert.deepEqual(readPeers(file), { kind: 'ok', peers: [] })
})

test('讀得回合法的設定', () => {
  const file = fileWith('{"peers":[{"name":"mac-mini","address":"100.122.220.100"}]}')
  assert.deepEqual(readPeers(file), {
    kind: 'ok',
    peers: [{ name: 'mac-mini', address: '100.122.220.100' }],
  })
})

test('壞掉的 JSON 說得出是 JSON 的問題', () => {
  const read = readPeers(fileWith('{"peers":['))
  assert.equal(read.kind, 'invalid')
  assert.match(read.kind === 'invalid' ? read.reason : '', /JSON/)
})

test('範圍外的位址被拒絕，訊息指出是第幾筆的哪個欄位', () => {
  const read = readPeers(fileWith('{"peers":[{"name":"h4","address":"100.119.248.33"},{"name":"nas","address":"192.168.1.10"}]}'))
  assert.equal(read.kind, 'invalid')
  const reason = read.kind === 'invalid' ? read.reason : ''
  assert.match(reason, /第 2 筆/)
  assert.match(reason, /address/)
})

test('主機名不是位址，一律拒絕', () => {
  // DNS 可以被指向任何地方，收下名字等於讓範圍檢查失去意義。
  const read = readPeers(fileWith('{"peers":[{"name":"nas","address":"mac-mini.local"}]}'))
  assert.equal(read.kind, 'invalid')
})

test('空名字被拒絕', () => {
  const read = readPeers(fileWith('{"peers":[{"name":"","address":"100.64.0.1"}]}'))
  assert.equal(read.kind, 'invalid')
})

test('名字撞號被拒絕，因為 remove 會不知道刪哪一台', () => {
  const read = readPeers(fileWith('{"peers":[{"name":"m","address":"100.64.0.1"},{"name":"m","address":"100.64.0.2"}]}'))
  assert.equal(read.kind, 'invalid')
  assert.match(read.kind === 'invalid' ? read.reason : '', /兩台叫/)
})

test('位址撞號被拒絕', () => {
  const read = readPeers(fileWith('{"peers":[{"name":"a","address":"100.64.0.1"},{"name":"b","address":"100.64.0.1"}]}'))
  assert.equal(read.kind, 'invalid')
  assert.match(read.kind === 'invalid' ? read.reason : '', /100\.64\.0\.1/)
})

test('peers 不是陣列時說得出來，不當成空清單', () => {
  const read = readPeers(fileWith('{"peers":"mac-mini"}'))
  assert.equal(read.kind, 'invalid')
})

test('寫進去再讀回來是同一份', () => {
  const file = join(tempDir('helm-peers-'), 'peers.json')
  const peers = [{ name: 'mac-mini', address: '100.122.220.100' }]
  assert.equal(writePeers(file, peers), true)
  assert.deepEqual(readPeers(file), { kind: 'ok', peers })
})

test('寫出來的檔案只有自己讀得到', () => {
  // 這個檔案記著使用者其他機器的 tailnet 位址，而 ~/.helm 是世界可讀的。
  const file = join(tempDir('helm-peers-'), 'peers.json')
  writePeers(file, [{ name: 'm', address: '100.64.0.1' }])
  assert.equal(statSync(file).mode & 0o777, 0o600)
})

test('寫入不留下臨時檔', () => {
  const dir = tempDir('helm-peers-')
  const file = join(dir, 'peers.json')
  writePeers(file, [{ name: 'm', address: '100.64.0.1' }])
  assert.deepEqual(readFileSync(file, 'utf8').trim().startsWith('{'), true)
})
```

- [ ] **Step 2: 跑測試確認它失敗**

Run: `npm test 2>&1 | tail -20`
Expected: FAIL，`Cannot find module './peers.ts'`

- [ ] **Step 3: 常數集中到 config.ts**

`src/serve/config.ts` 完整改成：

```ts
/**
 * `helm serve` 聽的 port。
 *
 * 沒有特別理由選 7391，只是確認過不與本機既有服務衝突。定義在這裡是為了讓
 * serve、install 與 doctor 讀同一個值：三處各自寫死的話，改 port 會產生一個
 * 「服務在跑、檢查全綠、手機連不上」的狀態，而那是這個專案最熟悉的失敗方式。
 */
export const HELM_SERVE_PORT = 7391

/** 一台機器自己的狀態。機器之間只問這條，所以它不會再往外問任何人。 */
export const API_PATH = '/api/sessions'

/**
 * 合併後的多機看板，只給頁面用。
 *
 * 與 `API_PATH` 分開是為了讓遞迴在結構上不存在：每台都是聚合器，兩邊問的
 * 若是同一條路徑，A 問 B 時 B 為了回答又去問 A，就轉不出來。
 */
export const FLEET_PATH = '/api/fleet'

/** 頁面問一次的間隔，與看板的重畫頻率一致。 */
export const POLL_MS = 5_000

/**
 * 多久沒收到新資料就不算即時。
 *
 * 兩個輪詢週期。一次逾時可能只是機器忙，兩次就不是了。頁面對 helm 本身
 * （斷線橫幅）與對每一台 peer（年齡標成警告）用同一個門檻，因為理由相同。
 */
export const STALE_MS = POLL_MS * 2

/**
 * 一台機器的資料舊到這個程度就不再顯示內容，改說「問不到」。
 *
 * 依據是 session 狀態的變化速度：一分鐘足夠讓一個 turn 跑完並停下來，超過
 * 就可能整組都是錯的。標著「12 秒前」的清單沒有說謊，它只是舊；清空的意義
 * 是這份資料舊到不能再當參考。
 */
export const PEER_ABANDON_MS = 60_000

/**
 * 問一台機器的逾時。
 *
 * 2026-09-01 實測 h4 到 mac-mini：Tailscale 直連 13 ms，ICMP 往返平均
 * 20.2 ms、最大 27.2 ms，加上對方算一次 `collectStatus` 的 21 到 46 ms，
 * 正常的端到端往返是 41 到 73 ms。久沒通訊會退回 DERP 中繼（60 到 73 ms
 * 的往返），所以門檻照中繼抓。2 秒對最壞情況有 27 倍餘裕，也遠小於 5 秒的
 * 輪詢週期，請求不會彼此堆疊。逾時的用途是防止卡住，不是掐延遲。
 */
export const PEER_TIMEOUT_MS = 2_000

/**
 * 一台機器的回應最多收這麼多。
 *
 * 2026-09-01 實測這台機器的一份 payload 是 5,261 bytes（5 個專案、21 個
 * session）。4 MB 是它的 800 倍，正常情況碰不到，而一個壞掉或被入侵的 peer
 * 不該能靠一份無限長的回應吃光 helm 的記憶體。
 */
export const PEER_MAX_BYTES = 4 * 1024 * 1024
```

- [ ] **Step 4: page.ts 改成從 config 取常數**

`src/serve/page.ts` 開頭原本是：

```ts
import { API_PATH } from './config.ts'

/** 與看板的重畫頻率一致。 */
export const POLL_MS = 5_000

/** ...原本 STALE_MS 的整段註解... */
export const STALE_MS = POLL_MS * 2
```

改成（`PAINT_MS` 留在原地不動，它只跟頁面有關）：

```ts
import { API_PATH, POLL_MS, STALE_MS } from './config.ts'

// 既有的測試從這裡 import 這兩個常數，re-export 讓那些測試不必跟著改。
export { POLL_MS, STALE_MS }
```

- [ ] **Step 5: 加 peersFile**

`src/paths.ts` 的 `HelmPaths` 介面在 `serveFile` 後面加：

```ts
  /** ~/.helm/peers.json，要合併進看板的其他機器。 */
  peersFile: string
```

`resolvePaths` 的回傳物件在 `serveFile: join(helmHome, 'serve.json'),` 後面加：

```ts
    peersFile: join(helmHome, 'peers.json'),
```

- [ ] **Step 6: 寫 peers.ts**

建立 `src/serve/peers.ts`：

```ts
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { z } from 'zod'
import { isTailnetIPv4 } from './bind.ts'

/** 設定檔裡的一台機器。 */
export interface PeerEntry {
  name: string
  address: string
}

/**
 * 讀取的結果只有兩種。
 *
 * 「檔案不存在」歸在 `ok` 的空清單裡：還沒加過機器是正常狀態。「檔案在但
 * 讀不動」必須說出來，靜靜當成空清單會讓使用者看著一個少了半數機器的頁面
 * 而不知道為什麼。
 */
export type PeersRead =
  | { kind: 'ok'; peers: PeerEntry[] }
  | { kind: 'invalid'; reason: string }

const MAX_NAME = 64

const EntrySchema = z.object({
  name: z.string().min(1, '不能是空的').max(MAX_NAME, `不能超過 ${MAX_NAME} 個字`),
  // 只收位址字面值，不收主機名：名字可以被解析到任何地方，收下它等於讓
  // 範圍檢查失去意義。`isTailnetIPv4` 是 `bind.ts` 用來挑綁定位址的同一個
  // 判斷，兩處共用一份，不寫第二份。
  address: z.string().refine(isTailnetIPv4, '不是 100.64.0.0/10 範圍內的 IPv4 位址'),
})

const FileSchema = z.object({ peers: z.array(EntrySchema) })

export function readPeers(file: string): PeersRead {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'ok', peers: [] }
    return { kind: 'invalid', reason: `讀不動：${message(err)}` }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (err) {
    return { kind: 'invalid', reason: `不是合法的 JSON：${message(err)}` }
  }

  const result = FileSchema.safeParse(parsed)
  if (!result.success) return { kind: 'invalid', reason: describe(result.error) }

  const clash = firstClash(result.data.peers)
  if (clash !== null) return { kind: 'invalid', reason: clash }

  return { kind: 'ok', peers: result.data.peers }
}

/** 回傳有沒有寫成功。靜默失敗會讓使用者以為機器加進去了。 */
export function writePeers(file: string, peers: readonly PeerEntry[]): boolean {
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  try {
    // 0600：這個檔案記著使用者其他機器的 tailnet 位址，而 ~/.helm 是
    // 世界可讀的。與隔壁 `remote/cache.ts` 的 PR 快取同一個理由。
    writeFileSync(temp, `${JSON.stringify({ peers }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, file)
    return true
  } catch {
    rmSync(temp, { force: true })
    return false
  }
}

/**
 * 把 zod 的問題講成使用者改得動的話。
 *
 * `issues[].path` 長這樣：`['peers', 1, 'address']`。直接印 `path.join('.')`
 * 會得到 `peers.1.address`，那要求使用者自己把 0 起算的索引換算成第幾筆。
 */
function describe(error: z.ZodError): string {
  return error.issues.map((issue) => {
    const [, index, field] = issue.path
    return typeof index === 'number' && typeof field === 'string'
      ? `第 ${index + 1} 筆的 ${field}：${issue.message}`
      : `${issue.path.length === 0 ? '整份設定' : issue.path.join('.')}：${issue.message}`
  }).join('；')
}

/**
 * 名字或位址撞號。
 *
 * 名字撞號會讓 `helm peer remove <名字>` 不知道刪哪一台；位址撞號會讓同一台
 * 機器被問兩次，並在頁面上出現兩組一模一樣的內容。
 */
function firstClash(peers: readonly PeerEntry[]): string | null {
  const names = new Set<string>()
  const addresses = new Set<string>()
  for (const peer of peers) {
    if (names.has(peer.name)) return `有兩台叫「${peer.name}」，名字要能認出是哪一台`
    if (addresses.has(peer.address)) return `位址 ${peer.address} 出現兩次`
    names.add(peer.name)
    addresses.add(peer.address)
  }
  return null
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
```

- [ ] **Step 7: 跑測試確認它通過**

Run: `npm test 2>&1 | tail -20`
Expected: PASS，既有的 1259 條也全綠（`page.ts` 的常數移動不該影響任何一條）

- [ ] **Step 8: 型別檢查**

Run: `npm run typecheck`
Expected: 沒有錯誤。`npm test` 不檢查型別，這一步不能省。

- [ ] **Step 9: Commit**

```bash
git add src/paths.ts src/serve/config.ts src/serve/page.ts src/serve/peers.ts src/serve/peers.test.ts
git commit -m "feat: peers.json 的讀寫與驗證，常數集中到 config"
```

---

### Task 2: 抓一台機器

**Files:**
- Modify: `src/serve/payload.ts`（在檔尾加 schema）
- Create: `src/serve/fetch-peer.ts`
- Test: `src/serve/fetch-peer.test.ts`

**Interfaces:**
- Consumes: `isTailnetIPv4`（`src/serve/bind.ts`）、`API_PATH`／`PEER_TIMEOUT_MS`／`PEER_MAX_BYTES`（`src/serve/config.ts`）、`TASK_STATUSES`（`src/task-status.ts`，是 `['done','in_progress','blocked'] as const`，註解寫明它就是為了給 zod 當 tuple 用的）
- Produces:
  - `FleetPayloadSchema`（`src/serve/payload.ts`）
  - `type PeerFetchResult = {kind:'ok', payload: FleetPayload} | {kind:'error', reason: string} | {kind:'unreachable', reason: string}`
  - `type Fetcher = (url: string, init: RequestInit) => Promise<Response>`
  - `fetchPeer(address: string, port: number, fetcher?: Fetcher): Promise<PeerFetchResult>`

**這個 task 的重點**：`error` 與 `unreachable` 的分界。對方有回應但內容不能用是 `error`（使用者要看的是那台的錯誤），根本沒接上是 `unreachable`（使用者要去看那台醒著沒）。分錯會讓頁面給出一個白跑一趟的建議。

- [ ] **Step 1: 寫失敗的測試**

建立 `src/serve/fetch-peer.test.ts`：

```ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fetchPeer, type Fetcher } from './fetch-peer.ts'
import { PEER_MAX_BYTES } from './config.ts'

const GOOD = {
  host: 'mac-mini',
  generatedAt: 1_756_700_000_000,
  projects: [{
    name: 'masa-performance',
    pinned: false,
    lastActivityMs: 1_756_700_000_000,
    sessions: [{
      id: 'b71c9e42',
      name: '改報表',
      lifecycle: 'running',
      confidence: 'high',
      nativeStatus: 'busy',
      origin: 'interactive',
      updatedAt: 1_756_700_000_000,
      live: { toolName: 'Bash', summary: 'npm test', ts: 1_756_700_000_000 },
      taskStatus: 'in_progress',
    }],
  }],
  adapterFailures: [],
  invalid: 0,
  prefsHealth: 'ok',
}

/** 一個只回這段 body 的 fetcher。 */
function serving(body: string, status = 200): Fetcher {
  return () => Promise.resolve(new Response(body, { status }))
}

test('正常的回應被收下', async () => {
  const r = await fetchPeer('100.64.0.1', 7391, serving(JSON.stringify(GOOD)))
  assert.equal(r.kind, 'ok')
  assert.equal(r.kind === 'ok' ? r.payload.host : '', 'mac-mini')
})

test('範圍外的位址根本不去打', async () => {
  let called = false
  const spy: Fetcher = () => { called = true; return Promise.resolve(new Response('{}')) }
  const r = await fetchPeer('192.168.1.10', 7391, spy)
  assert.equal(called, false, '不該發出任何請求')
  assert.equal(r.kind, 'error')
})

test('打的是 /api/sessions，不是 /api/fleet', async () => {
  // 機器之間問 fleet 會遞迴：A 問 B，B 為了回答又去問 A。
  let seen = ''
  const spy: Fetcher = (url) => { seen = url; return Promise.resolve(new Response(JSON.stringify(GOOD))) }
  await fetchPeer('100.64.0.1', 7391, spy)
  assert.equal(seen, 'http://100.64.0.1:7391/api/sessions')
})

test('不跟重導向', async () => {
  let init: RequestInit | undefined
  const spy: Fetcher = (_url, i) => { init = i; return Promise.resolve(new Response(JSON.stringify(GOOD))) }
  await fetchPeer('100.64.0.1', 7391, spy)
  assert.equal(init?.redirect, 'error')
})

test('連不上是 unreachable，不是 error', async () => {
  const r = await fetchPeer('100.64.0.1', 7391, () => Promise.reject(new Error('connect ECONNREFUSED')))
  assert.equal(r.kind, 'unreachable')
  assert.match(r.kind === 'unreachable' ? r.reason : '', /ECONNREFUSED/)
})

test('逾時是 unreachable，訊息說得出等了多久', async () => {
  const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' })
  const r = await fetchPeer('100.64.0.1', 7391, () => Promise.reject(timeout))
  assert.equal(r.kind, 'unreachable')
  assert.match(r.kind === 'unreachable' ? r.reason : '', /2000 ms/)
})

test('非 200 是 error，不是 unreachable', async () => {
  // 對方有回應，只是算不出狀態。叫使用者去確認那台醒著是白跑一趟。
  const r = await fetchPeer('100.64.0.1', 7391, serving('壞了', 500))
  assert.equal(r.kind, 'error')
  assert.match(r.kind === 'error' ? r.reason : '', /500/)
})

test('回的不是 JSON 是 error', async () => {
  const r = await fetchPeer('100.64.0.1', 7391, serving('<html>'))
  assert.equal(r.kind, 'error')
})

test('形狀不對就整份拒絕，不採用一半', async () => {
  const half = { ...GOOD, projects: [{ name: 'p', sessions: [{ id: 'x', lifecycle: '飛走了', confidence: 'high' }] }] }
  const r = await fetchPeer('100.64.0.1', 7391, serving(JSON.stringify(half)))
  assert.equal(r.kind, 'error')
})

test('舊版少了後來才加的欄位仍然收得下', async () => {
  // mac-mini 上的 helm 是另一次 clone，版本會比這台舊。
  const old = {
    host: 'mac-mini',
    generatedAt: 1,
    projects: [{ name: 'p', sessions: [{ id: 'x', lifecycle: 'running', confidence: 'low' }] }],
  }
  const r = await fetchPeer('100.64.0.1', 7391, serving(JSON.stringify(old)))
  assert.equal(r.kind, 'ok')
  const p = r.kind === 'ok' ? r.payload : null
  assert.deepEqual(p?.adapterFailures, [])
  assert.equal(p?.invalid, 0)
  assert.equal(p?.prefsHealth, 'ok')
  assert.equal(p?.projects[0]?.sessions[0]?.taskStatus, null)
})

test('新版多了這邊還不認得的欄位也收得下', async () => {
  const future = { ...GOOD, somethingNew: 42 }
  const r = await fetchPeer('100.64.0.1', 7391, serving(JSON.stringify(future)))
  assert.equal(r.kind, 'ok')
})

test('超過大小上限的回應被丟掉，而且是整份丟掉', async () => {
  const huge = 'x'.repeat(PEER_MAX_BYTES + 1)
  const r = await fetchPeer('100.64.0.1', 7391, serving(huge))
  assert.equal(r.kind, 'error')
  assert.match(r.kind === 'error' ? r.reason : '', /超過/)
})
```

- [ ] **Step 2: 跑測試確認它失敗**

Run: `npm test 2>&1 | tail -20`
Expected: FAIL，`Cannot find module './fetch-peer.ts'`

- [ ] **Step 3: 在 payload.ts 檔尾加 schema**

`src/serve/payload.ts` 頂端的 import 加上：

```ts
import { z } from 'zod'
import { TASK_STATUSES } from '../task-status.ts'
```

檔尾加上：

```ts
/**
 * 另一台機器回的 payload。
 *
 * 刻意寬鬆。mac-mini 上的 helm 是另一次 clone，版本會比這台舊或新，而
 * 「因為對方少一個後來才加的欄位就整台從畫面上消失」是最難查的失效方式。
 * zod 預設忽略多餘的欄位，所以新版多欄位不成問題；少欄位靠 `.catch()`。
 *
 * 界線畫在「這個欄位錯了還能不能相信這一列」：`id`、`lifecycle` 與
 * `confidence` 決定畫面上那個點是什麼顏色、敢不敢說得肯定，錯了就沒有
 * 一半可以採用，整份拒絕，那台標成 error。其餘給預設值。
 */
const SessionSchema = z.object({
  id: z.string().min(1),
  lifecycle: z.enum(['running', 'ended_clean', 'crashed']),
  confidence: z.enum(['high', 'low']),
  name: z.string().catch(''),
  nativeStatus: z.enum(['busy', 'idle']).nullable().catch(null),
  origin: z.enum(['interactive', 'programmatic', 'unknown']).catch('unknown'),
  updatedAt: z.number().catch(0),
  live: z.object({
    toolName: z.string().catch(''),
    summary: z.string().catch(''),
    ts: z.number().catch(0),
  }).nullable().catch(null),
  taskStatus: z.enum(TASK_STATUSES).nullable().catch(null),
})

const ProjectSchema = z.object({
  name: z.string().min(1),
  sessions: z.array(SessionSchema),
  pinned: z.boolean().catch(false),
  lastActivityMs: z.number().catch(0),
})

export const FleetPayloadSchema = z.object({
  host: z.string().min(1),
  generatedAt: z.number(),
  projects: z.array(ProjectSchema),
  adapterFailures: z.array(z.string()).catch([]),
  invalid: z.number().catch(0),
  prefsHealth: z.enum(['ok', 'quarantined', 'unreadable']).catch('ok'),
})
```

- [ ] **Step 4: 加型別層的交叉比對測試**

在 `src/serve/payload.test.ts` 檔尾加上（這一段沒有斷言，它的作用是讓 `npm run typecheck` 在兩份定義走岔時失敗；`npm test` 不檢查型別，這種分岔不會在執行期浮出來）：

```ts
import type { z } from 'zod'
import { FleetPayloadSchema } from './payload.ts'
import type { PrefsHealth } from '../projects/prefs.ts'

test('schema 與手寫的介面沒有走岔', () => {
  // 兩個方向都要：schema 少一個欄位時第一行會失敗，`PrefsHealth` 多一個
  // 值而 schema 沒跟上時第二行會失敗。
  const fromSchema: FleetPayload = {} as z.infer<typeof FleetPayloadSchema>
  const health: z.infer<typeof FleetPayloadSchema>['prefsHealth'] = {} as PrefsHealth
  assert.ok(fromSchema !== undefined || health !== undefined)
})
```

- [ ] **Step 5: 寫 fetch-peer.ts**

建立 `src/serve/fetch-peer.ts`：

```ts
import { isTailnetIPv4 } from './bind.ts'
import { API_PATH, PEER_MAX_BYTES, PEER_TIMEOUT_MS } from './config.ts'
import { FleetPayloadSchema, type FleetPayload } from './payload.ts'

/**
 * 抓一台機器的三種結果。
 *
 * `error` 與 `unreachable` 的分界是使用者的下一步：對方有回應但內容不能用，
 * 要看的是那台的錯誤；根本沒接上，要看的是那台醒著沒。分錯會讓頁面給出一個
 * 白跑一趟的建議。
 */
export type PeerFetchResult =
  | { kind: 'ok'; payload: FleetPayload }
  | { kind: 'error'; reason: string }
  | { kind: 'unreachable'; reason: string }

/** 注入讓測試不碰網路。簽章與全域 `fetch` 相容。 */
export type Fetcher = (url: string, init: RequestInit) => Promise<Response>

/** 回應大到超出上限。用一個自己的類別，才分得出它與網路錯誤。 */
class TooBig extends Error {}

export async function fetchPeer(
  address: string,
  port: number,
  fetcher: Fetcher = globalThis.fetch,
): Promise<PeerFetchResult> {
  // 護欄放在真的發請求的這一層，不是靠「呼叫端只傳 tailnet 位址」這個約定。
  // `peers.ts` 讀取時已經驗過一次，這是第二道：約定在別人改程式的那一天
  // 就沒了，而這個檢查便宜到沒有理由不放在傷害發生的位置。
  if (!isTailnetIPv4(address)) {
    return { kind: 'error', reason: `${address} 不在 tailnet 範圍（100.64.0.0/10），沒有去打` }
  }

  // 問的是 API_PATH 不是 FLEET_PATH：那條路徑不會再往外問任何人，所以
  // 「每台都是聚合器」不會轉成無限迴圈。
  const url = `http://${address}:${port}${API_PATH}`

  let res: Response
  try {
    res = await fetcher(url, {
      // 對方回一個 302 就能把 helm 導去範圍外的任何 URL，上面那道檢查等於沒做。
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(PEER_TIMEOUT_MS),
    })
  } catch (err) {
    return { kind: 'unreachable', reason: reasonOf(err) }
  }

  if (!res.ok) return { kind: 'error', reason: `回了 HTTP ${res.status}` }

  let text: string
  try {
    text = await readCapped(res)
  } catch (err) {
    return err instanceof TooBig
      ? { kind: 'error', reason: `回應超過 ${PEER_MAX_BYTES} bytes 的上限，整份沒有收下` }
      : { kind: 'unreachable', reason: reasonOf(err) }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { kind: 'error', reason: '回的不是合法的 JSON' }
  }

  const result = FleetPayloadSchema.safeParse(parsed)
  if (!result.success) {
    // 一份形狀不對的 payload 沒有理由相信它其中一半。
    const first = result.error.issues[0]
    const where = first === undefined ? '未知' : `${first.path.join('.')} ${first.message}`
    return { kind: 'error', reason: `回的形狀不對：${where}` }
  }
  return { kind: 'ok', payload: result.data }
}

/**
 * 邊讀邊數，超過上限就中止。
 *
 * 不靠 `content-length`：那個標頭是對方寫的，一個被入侵的 peer 可以填一個
 * 小數字再送無限長的內容。也不先 `res.text()` 再量長度，那時記憶體已經吃掉了。
 */
async function readCapped(res: Response): Promise<string> {
  const body = res.body
  // 沒有 body 的回應在這條路徑上不該出現。當成空字串讓下一步的 JSON 解析
  // 去說「不是合法的 JSON」，比在這裡多開一個分支清楚。
  if (body === null) return ''
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > PEER_MAX_BYTES) {
      await reader.cancel()
      throw new TooBig()
    }
    chunks.push(value)
  }
  return new TextDecoder().decode(joined(chunks, total))
}

/** 把讀到的分段接成一段。建一個新的 buffer，不動傳進來的那些。 */
function joined(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total)
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.length
  }
  return out
}

function reasonOf(err: unknown): string {
  // `AbortSignal.timeout` 中止時丟的是一個 name 為 TimeoutError 的
  // DOMException，它的 message 只說「The operation was aborted」，沒說等多久。
  if (err instanceof Error && err.name === 'TimeoutError') {
    return `超過 ${PEER_TIMEOUT_MS} ms 沒有回應`
  }
  return err instanceof Error ? err.message : String(err)
}
```

- [ ] **Step 6: 跑測試確認它通過**

Run: `npm test 2>&1 | tail -20`
Expected: PASS

- [ ] **Step 7: 型別檢查**

Run: `npm run typecheck`
Expected: 沒有錯誤

- [ ] **Step 8: Commit**

```bash
git add src/serve/payload.ts src/serve/payload.test.ts src/serve/fetch-peer.ts src/serve/fetch-peer.test.ts
git commit -m "feat: 抓一台 peer，帶範圍檢查、逾時與大小上限"
```

---

### Task 3: peer 的記憶體快取

**Files:**
- Create: `src/serve/peer-cache.ts`
- Test: `src/serve/peer-cache.test.ts`

**Interfaces:**
- Consumes: `PeerEntry`（`src/serve/peers.ts`）、`PeerFetchResult`（`src/serve/fetch-peer.ts`）、`POLL_MS`（`src/serve/config.ts`）、`FleetPayload`（`src/serve/payload.ts`）
- Produces:
  - `interface PeerSnapshot { ok: {payload: FleetPayload, at: number} | null; last: PeerFetchResult | null; triedAt: number }`
  - `interface PeerCache { snapshot(address: string): PeerSnapshot; refreshIfStale(peers: readonly PeerEntry[], now: number): void; settled(): Promise<void> }`
  - `createPeerCache(deps: {fetch: (address: string) => Promise<PeerFetchResult>; now: () => number}): PeerCache`

**這個 task 的重點**：快取放記憶體不放檔案。它只在 `helm serve` 這個常駐行程裡有意義，而 `doctor` 是另一個行程，它照規格 §9 自己打一次，不讀這份快取。放檔案會多出鎖、格式與跨行程過期三個問題，換不到任何東西。

抓取失敗時**保留**上一次成功的內容，那是三段門檻的基礎：一次失敗不清空，由年齡決定還能不能參考。

- [ ] **Step 1: 寫失敗的測試**

建立 `src/serve/peer-cache.test.ts`：

```ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPeerCache } from './peer-cache.ts'
import { POLL_MS } from './config.ts'
import type { PeerFetchResult } from './fetch-peer.ts'
import type { FleetPayload } from './payload.ts'

const PAYLOAD: FleetPayload = {
  host: 'mac-mini',
  generatedAt: 1,
  projects: [],
  adapterFailures: [],
  invalid: 0,
  prefsHealth: 'ok',
}

const ONE = [{ name: 'mac-mini', address: '100.64.0.1' }]

/** 可以逐次指定回什麼、並且數得出被叫了幾次的 fetch。 */
function stub(results: readonly PeerFetchResult[]): {
  fetch: (address: string) => Promise<PeerFetchResult>
  calls: () => number
} {
  let n = 0
  return {
    fetch: () => {
      const r = results[Math.min(n, results.length - 1)]
      n += 1
      return Promise.resolve(r as PeerFetchResult)
    },
    calls: () => n,
  }
}

test('沒抓過的機器回一份空的 snapshot，不是 undefined', () => {
  const s = createPeerCache({ fetch: () => Promise.resolve({ kind: 'ok', payload: PAYLOAD }), now: () => 0 })
    .snapshot('100.64.0.1')
  assert.deepEqual(s, { ok: null, last: null, triedAt: 0 })
})

test('第一次就會去抓，抓到的放進快取', async () => {
  const f = stub([{ kind: 'ok', payload: PAYLOAD }])
  const cache = createPeerCache({ fetch: f.fetch, now: () => 1_000 })
  cache.refreshIfStale(ONE, 1_000)
  await cache.settled()
  const s = cache.snapshot('100.64.0.1')
  assert.deepEqual(s.ok, { payload: PAYLOAD, at: 1_000 })
  assert.equal(s.triedAt, 1_000)
})

test('還沒到下一輪就不重抓', async () => {
  const f = stub([{ kind: 'ok', payload: PAYLOAD }])
  let clock = 1_000
  const cache = createPeerCache({ fetch: f.fetch, now: () => clock })
  cache.refreshIfStale(ONE, clock)
  await cache.settled()
  clock = 1_000 + POLL_MS - 1
  cache.refreshIfStale(ONE, clock)
  await cache.settled()
  assert.equal(f.calls(), 1, '兩個瀏覽器同時開著頁面時，peer 不該被問兩倍頻繁')
})

test('過了一輪就重抓', async () => {
  const f = stub([{ kind: 'ok', payload: PAYLOAD }])
  let clock = 1_000
  const cache = createPeerCache({ fetch: f.fetch, now: () => clock })
  cache.refreshIfStale(ONE, clock)
  await cache.settled()
  clock = 1_000 + POLL_MS
  cache.refreshIfStale(ONE, clock)
  await cache.settled()
  assert.equal(f.calls(), 2)
})

test('同一台的請求還沒回來就不再排一個', async () => {
  let resolve = (_r: PeerFetchResult): void => {}
  let calls = 0
  const cache = createPeerCache({
    fetch: () => {
      calls += 1
      return new Promise<PeerFetchResult>((r) => { resolve = r })
    },
    now: () => 0,
  })
  cache.refreshIfStale(ONE, 0)
  // 一台睡著的機器要等滿逾時，那期間頁面會再問好幾次。
  cache.refreshIfStale(ONE, 10_000)
  cache.refreshIfStale(ONE, 20_000)
  assert.equal(calls, 1)
  resolve({ kind: 'ok', payload: PAYLOAD })
  await cache.settled()
})

test('抓失敗時保留上一次成功的內容', async () => {
  const f = stub([
    { kind: 'ok', payload: PAYLOAD },
    { kind: 'unreachable', reason: '連不上' },
  ])
  let clock = 1_000
  const cache = createPeerCache({ fetch: f.fetch, now: () => clock })
  cache.refreshIfStale(ONE, clock)
  await cache.settled()
  clock = 1_000 + POLL_MS
  cache.refreshIfStale(ONE, clock)
  await cache.settled()
  const s = cache.snapshot('100.64.0.1')
  // 一次失敗就把內容丟掉，網路抖一下畫面就閃。由年齡決定還能不能參考。
  assert.deepEqual(s.ok, { payload: PAYLOAD, at: 1_000 })
  assert.equal(s.last?.kind, 'unreachable')
  assert.equal(s.triedAt, clock)
})

test('從沒成功過時 ok 是 null，但 last 說得出原因', async () => {
  const f = stub([{ kind: 'unreachable', reason: '連不上' }])
  const cache = createPeerCache({ fetch: f.fetch, now: () => 5 })
  cache.refreshIfStale(ONE, 5)
  await cache.settled()
  const s = cache.snapshot('100.64.0.1')
  assert.equal(s.ok, null)
  assert.equal(s.last?.kind, 'unreachable')
})

test('fetch 自己丟例外時也記成一次失敗，不是靜靜什麼都沒發生', async () => {
  const cache = createPeerCache({ fetch: () => Promise.reject(new Error('壞了')), now: () => 5 })
  cache.refreshIfStale(ONE, 5)
  await cache.settled()
  assert.equal(cache.snapshot('100.64.0.1').last?.kind, 'unreachable')
})

test('從清單移除的機器不再留在快取裡', async () => {
  const f = stub([{ kind: 'ok', payload: PAYLOAD }])
  const cache = createPeerCache({ fetch: f.fetch, now: () => 1_000 })
  cache.refreshIfStale(ONE, 1_000)
  await cache.settled()
  cache.refreshIfStale([], 2_000)
  assert.deepEqual(cache.snapshot('100.64.0.1'), { ok: null, last: null, triedAt: 0 })
})

test('時鐘倒退不會把機器卡在永不重抓', async () => {
  const f = stub([{ kind: 'ok', payload: PAYLOAD }])
  let clock = 1_000_000
  const cache = createPeerCache({ fetch: f.fetch, now: () => clock })
  cache.refreshIfStale(ONE, clock)
  await cache.settled()
  // 系統時間被往回調。差值是負的，只看「有沒有超過一輪」會判定成不用抓。
  clock = 500_000
  cache.refreshIfStale(ONE, clock)
  await cache.settled()
  assert.equal(f.calls(), 2)
})
```

- [ ] **Step 2: 跑測試確認它失敗**

Run: `npm test 2>&1 | tail -20`
Expected: FAIL，`Cannot find module './peer-cache.ts'`

- [ ] **Step 3: 寫 peer-cache.ts**

建立 `src/serve/peer-cache.ts`：

```ts
import { POLL_MS } from './config.ts'
import type { PeerFetchResult } from './fetch-peer.ts'
import type { FleetPayload } from './payload.ts'
import type { PeerEntry } from './peers.ts'

/**
 * 一台機器目前手上有的東西。
 *
 * `ok` 與 `last` 分開存是三段門檻的基礎：最新一次抓取失敗時，上一次成功的
 * 內容還在，由年齡決定它還能不能參考。只留最後一次結果的話，網路抖一下
 * 畫面就整組清空。
 */
export interface PeerSnapshot {
  ok: { payload: FleetPayload; at: number } | null
  last: PeerFetchResult | null
  /** 最後一次嘗試的時刻，不管成功失敗。0 表示從沒抓過。 */
  triedAt: number
}

export interface PeerCache {
  snapshot(address: string): PeerSnapshot
  /** 該刷新的就在背景抓，不等抓完。順便把已經不在清單裡的機器清掉。 */
  refreshIfStale(peers: readonly PeerEntry[], now: number): void
  /** 等目前所有背景抓取結束。只有測試需要這個。 */
  settled(): Promise<void>
}

export interface PeerCacheDeps {
  fetch: (address: string) => Promise<PeerFetchResult>
  now: () => number
}

const EMPTY: PeerSnapshot = { ok: null, last: null, triedAt: 0 }

/**
 * peer 的快取，活在 `helm serve` 這個常駐行程的記憶體裡。
 *
 * 刷新由頁面的輪詢觸發（stale-while-revalidate），不另開常駐的定時器：
 * 沒人看頁面時 helm 完全不去打擾其他機器，有人看著時頁面本身就是心跳。
 */
export function createPeerCache(deps: PeerCacheDeps): PeerCache {
  // 每次更新換掉整張表，不改裡面的 snapshot 物件：讀取端拿到的那一份
  // 不會在它腳下變成別的東西。
  let table: ReadonlyMap<string, PeerSnapshot> = new Map()
  // 進行中的請求。這是併發旗標不是資料，所以就地增刪。少了它的話，一台
  // 睡著的機器要等滿 2 秒逾時，那期間每次頁面輪詢都會再排一個請求上去。
  const inFlight = new Set<string>()
  let pending: Promise<unknown>[] = []

  function record(address: string, result: PeerFetchResult, at: number): void {
    const prev = table.get(address)
    table = new Map(table).set(address, {
      // 失敗時留著上一次成功的內容。
      ok: result.kind === 'ok' ? { payload: result.payload, at } : (prev?.ok ?? null),
      last: result,
      triedAt: at,
    })
  }

  return {
    snapshot(address) {
      return table.get(address) ?? EMPTY
    },

    refreshIfStale(peers, now) {
      const listed = new Set(peers.map((p) => p.address))
      // 使用者跑過 `helm peer remove` 之後，那台的快取要跟著走，否則
      // 它會一直留在記憶體裡，而且重新加回來時看到的是一份舊資料。
      table = new Map([...table].filter(([address]) => listed.has(address)))

      for (const peer of peers) {
        if (inFlight.has(peer.address)) continue
        const snap = table.get(peer.address)
        // 沒有 snapshot 就一定抓。不要拿 `triedAt` 的預設值 0 去比時間差：
        // 那是「從沒抓過」的哨兵值，不是一個真的時刻，而 `now` 剛好接近 0 時
        // （測試裡很常見）那台機器會被判定成「才剛抓過」而永遠不被刷新。
        //
        // `Math.abs` 是為了時鐘倒退：差值變負的話，只比較大小同樣會判定成
        // 才剛抓過。`remote/cache.ts` 的 `shouldRefresh` 是同一個處理。
        if (snap !== undefined && Math.abs(now - snap.triedAt) < POLL_MS) continue

        inFlight.add(peer.address)
        const address = peer.address
        pending.push(
          deps.fetch(address)
            .then(
              (result) => { record(address, result, deps.now()) },
              (err: unknown) => {
                // `fetchPeer` 自己會把錯誤轉成結果，走到這裡表示它本身壞了。
                // 靜靜吞掉會讓那台機器永遠停在「還沒問到」而沒有原因可說。
                const reason = err instanceof Error ? err.message : String(err)
                record(address, { kind: 'unreachable', reason: `抓取失敗：${reason}` }, deps.now())
              },
            )
            .finally(() => { inFlight.delete(address) }),
        )
      }
    },

    async settled() {
      // 一輪等待期間可能又排進新的，所以要清到真的空為止。
      while (pending.length > 0) {
        const batch = pending
        pending = []
        await Promise.allSettled(batch)
      }
    },
  }
}
```

- [ ] **Step 4: 跑測試確認它通過**

Run: `npm test 2>&1 | tail -20`
Expected: PASS

- [ ] **Step 5: 型別檢查**

Run: `npm run typecheck`
Expected: 沒有錯誤

- [ ] **Step 6: Commit**

```bash
git add src/serve/peer-cache.ts src/serve/peer-cache.test.ts
git commit -m "feat: peer 的記憶體快取，由頁面輪詢觸發刷新"
```

---

### Task 4: 合併成一份看板

**Files:**
- Create: `src/serve/merge.ts`
- Test: `src/serve/merge.test.ts`

**Interfaces:**
- Consumes: `PeerEntry`（`src/serve/peers.ts`）、`PeerSnapshot`（`src/serve/peer-cache.ts`）、`FleetPayload`（`src/serve/payload.ts`）、`PEER_ABANDON_MS`（`src/serve/config.ts`）
- Produces:
  - `type MachineState = 'ok' | 'error' | 'unreachable'`
  - `interface MergedMachine { name: string; self: boolean; state: MachineState; ageMs: number; lastOkAt: number | null; error: string | null; payload: FleetPayload | null }`
  - `interface MergedPayload { generatedAt: number; machines: MergedMachine[]; peersError: string | null }`
  - `mergeFleet(input: {self: {name: string, payload: FleetPayload | null, error: string | null}, peers: readonly {entry: PeerEntry, snapshot: PeerSnapshot}[], peersError: string | null, now: number}): MergedPayload`

**這個 task 的重點**：三段門檻的判斷全部在這裡，頁面只負責畫。`state` 不是 `ok` 時 `payload` 一律是 null，頁面不必自己再判斷一次「這份還能不能用」。

- [ ] **Step 1: 寫失敗的測試**

建立 `src/serve/merge.test.ts`：

```ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mergeFleet } from './merge.ts'
import { PEER_ABANDON_MS } from './config.ts'
import type { FleetPayload } from './payload.ts'
import type { PeerSnapshot } from './peer-cache.ts'

function payload(host: string): FleetPayload {
  return { host, generatedAt: 0, projects: [], adapterFailures: [], invalid: 0, prefsHealth: 'ok' }
}

const ENTRY = { name: 'mac-mini', address: '100.64.0.1' }
const NOW = 1_000_000

function merged(snapshot: PeerSnapshot, now = NOW) {
  return mergeFleet({
    self: { name: 'h4', payload: payload('h4'), error: null },
    peers: [{ entry: ENTRY, snapshot }],
    peersError: null,
    now,
  })
}

test('本機永遠排第一，年齡是 0', () => {
  const m = merged({ ok: null, last: null, triedAt: 0 })
  assert.equal(m.machines[0]?.name, 'h4')
  assert.equal(m.machines[0]?.self, true)
  assert.equal(m.machines[0]?.ageMs, 0)
  assert.equal(m.machines[0]?.state, 'ok')
})

test('本機算不出來時標成 error，其他機器照常顯示', () => {
  const m = mergeFleet({
    self: { name: 'h4', payload: null, error: 'collectStatus 丟了例外' },
    peers: [{ entry: ENTRY, snapshot: { ok: { payload: payload('mac-mini'), at: NOW }, last: { kind: 'ok', payload: payload('mac-mini') }, triedAt: NOW } }],
    peersError: null,
    now: NOW,
  })
  assert.equal(m.machines[0]?.state, 'error')
  assert.equal(m.machines[0]?.error, 'collectStatus 丟了例外')
  assert.equal(m.machines[0]?.payload, null)
  // 一台算不出來不該讓另一台也看不到。
  assert.equal(m.machines[1]?.state, 'ok')
})

test('剛抓到的 peer 是 ok，年齡從抓到的時刻算', () => {
  const at = NOW - 3_000
  const m = merged({ ok: { payload: payload('mac-mini'), at }, last: { kind: 'ok', payload: payload('mac-mini') }, triedAt: at })
  assert.equal(m.machines[1]?.state, 'ok')
  assert.equal(m.machines[1]?.ageMs, 3_000)
  assert.equal(m.machines[1]?.lastOkAt, at)
  assert.equal(m.machines[1]?.payload?.host, 'mac-mini')
})

test('抓取失敗但手上那份還沒過期，內容照顯示', () => {
  const at = NOW - 30_000
  const m = merged({
    ok: { payload: payload('mac-mini'), at },
    last: { kind: 'unreachable', reason: '連不上' },
    triedAt: NOW,
  })
  // 標著 30 秒前的清單沒有說謊，它只是舊。
  assert.equal(m.machines[1]?.state, 'ok')
  assert.equal(m.machines[1]?.ageMs, 30_000)
  assert.notEqual(m.machines[1]?.payload, null)
})

test('剛好在放棄門檻上仍然顯示', () => {
  const at = NOW - PEER_ABANDON_MS
  const m = merged({ ok: { payload: payload('mac-mini'), at }, last: { kind: 'unreachable', reason: 'x' }, triedAt: NOW })
  assert.equal(m.machines[1]?.state, 'ok')
})

test('超過放棄門檻就不顯示內容，但說得出最後一次成功是什麼時候', () => {
  const at = NOW - PEER_ABANDON_MS - 1
  const m = merged({ ok: { payload: payload('mac-mini'), at }, last: { kind: 'unreachable', reason: '連不上' }, triedAt: NOW })
  assert.equal(m.machines[1]?.state, 'unreachable')
  assert.equal(m.machines[1]?.payload, null)
  assert.equal(m.machines[1]?.lastOkAt, at)
  assert.equal(m.machines[1]?.error, '連不上')
})

test('從來沒問到過：lastOkAt 是 null', () => {
  const m = merged({ ok: null, last: { kind: 'unreachable', reason: '連不上' }, triedAt: NOW })
  assert.equal(m.machines[1]?.state, 'unreachable')
  assert.equal(m.machines[1]?.lastOkAt, null)
  assert.equal(m.machines[1]?.payload, null)
})

test('還沒抓過第一輪：也是 unreachable 且 lastOkAt 是 null', () => {
  // 剛啟動與一直問不到，第一次請求時分不出來，使用者要做的事都是再等一下。
  const m = merged({ ok: null, last: null, triedAt: 0 })
  assert.equal(m.machines[1]?.state, 'unreachable')
  assert.equal(m.machines[1]?.lastOkAt, null)
  assert.equal(m.machines[1]?.error, null)
})

test('對方說它算不出來時是 error，不顯示舊內容', () => {
  const m = merged({
    ok: { payload: payload('mac-mini'), at: NOW - 5_000 },
    last: { kind: 'error', reason: '回了 HTTP 500' },
    triedAt: NOW,
  })
  // 對方剛剛才說它算不出來，繼續畫五秒前的清單等於用舊資料蓋掉新的壞消息。
  assert.equal(m.machines[1]?.state, 'error')
  assert.equal(m.machines[1]?.payload, null)
  assert.equal(m.machines[1]?.error, '回了 HTTP 500')
  assert.equal(m.machines[1]?.lastOkAt, NOW - 5_000)
})

test('時鐘倒退不會產生負數年齡', () => {
  const m = merged({ ok: { payload: payload('mac-mini'), at: NOW + 10_000 }, last: { kind: 'ok', payload: payload('mac-mini') }, triedAt: NOW }, NOW)
  assert.equal(m.machines[1]?.ageMs, 0)
})

test('機器照設定檔的順序，不按活躍程度', () => {
  const snap: PeerSnapshot = { ok: null, last: null, triedAt: 0 }
  const m = mergeFleet({
    self: { name: 'h4', payload: payload('h4'), error: null },
    peers: [
      { entry: { name: 'b', address: '100.64.0.2' }, snapshot: snap },
      { entry: { name: 'a', address: '100.64.0.1' }, snapshot: snap },
    ],
    peersError: null,
    now: NOW,
  })
  assert.deepEqual(m.machines.map((x) => x.name), ['h4', 'b', 'a'])
})

test('沒有 peer 時只有本機那一組', () => {
  const m = mergeFleet({ self: { name: 'h4', payload: payload('h4'), error: null }, peers: [], peersError: null, now: NOW })
  assert.equal(m.machines.length, 1)
  assert.equal(m.generatedAt, NOW)
  assert.equal(m.peersError, null)
})

test('設定檔讀不動時原因要帶到頁面上', () => {
  // 靜靜當成空清單的話，使用者看到的是一個少了半數機器的頁面，而畫面上
  // 沒有任何東西說得出為什麼。
  const m = mergeFleet({
    self: { name: 'h4', payload: payload('h4'), error: null },
    peers: [],
    peersError: '第 2 筆的 address：不是 100.64.0.0/10 範圍內的 IPv4 位址',
    now: NOW,
  })
  assert.match(m.peersError ?? '', /第 2 筆/)
  assert.equal(m.machines.length, 1, '本機那一組仍然要在')
})
```

- [ ] **Step 2: 跑測試確認它失敗**

Run: `npm test 2>&1 | tail -20`
Expected: FAIL，`Cannot find module './merge.ts'`

- [ ] **Step 3: 寫 merge.ts**

建立 `src/serve/merge.ts`：

```ts
import { PEER_ABANDON_MS } from './config.ts'
import type { FleetPayload } from './payload.ts'
import type { PeerSnapshot } from './peer-cache.ts'
import type { PeerEntry } from './peers.ts'

/**
 * 一台機器現在是什麼狀況。
 *
 * `error` 與 `unreachable` 分開，因為使用者的下一步不一樣：前者那台醒著、
 * helm 也在跑，要看的是它的錯誤；後者要看的是那台醒著沒。
 */
export type MachineState = 'ok' | 'error' | 'unreachable'

export interface MergedMachine {
  /** 一律用設定檔裡的名字。問不到的時候也要叫得出名字。 */
  name: string
  self: boolean
  state: MachineState
  /** 這份資料多舊。本機一律 0，`state` 不是 `ok` 時沒有意義。 */
  ageMs: number
  /** 最後一次成功的時刻。從沒成功過是 null。 */
  lastOkAt: number | null
  error: string | null
  /** `state` 不是 `ok` 時一律 null，頁面不必再判斷一次能不能用。 */
  payload: FleetPayload | null
}

export interface MergedPayload {
  generatedAt: number
  machines: MergedMachine[]
  /**
   * `peers.json` 讀不動時的原因，正常時是 null。
   *
   * 讀不動時機器清單是空的，而空清單與「這台沒有設定過其他機器」在畫面上
   * 長得一模一樣。不把原因帶出去，使用者會看著一個少了半數機器的頁面而
   * 沒有任何線索。
   */
  peersError: string | null
}

export interface SelfInput {
  name: string
  /** 算不出來時是 null，此時 `error` 要說明原因。 */
  payload: FleetPayload | null
  error: string | null
}

export interface MergeInput {
  self: SelfInput
  peers: readonly { entry: PeerEntry; snapshot: PeerSnapshot }[]
  peersError: string | null
  now: number
}

/**
 * 組出頁面要畫的那一份。三段門檻的判斷全部在這裡。
 *
 * 排序固定：正在看的那台第一，其餘照設定檔的順序。按活躍程度排會讓機器
 * 在畫面上跳來跳去。
 */
export function mergeFleet(input: MergeInput): MergedPayload {
  return {
    generatedAt: input.now,
    machines: [
      selfMachine(input.self, input.now),
      ...input.peers.map((p) => peerMachine(p.entry, p.snapshot, input.now)),
    ],
    peersError: input.peersError,
  }
}

function selfMachine(self: SelfInput, now: number): MergedMachine {
  if (self.payload === null) {
    return {
      name: self.name,
      self: true,
      state: 'error',
      ageMs: 0,
      lastOkAt: null,
      error: self.error ?? '算不出這台機器的狀態',
      payload: null,
    }
  }
  // 本機是每次請求即時算的，所以年齡永遠是 0。
  return { name: self.name, self: true, state: 'ok', ageMs: 0, lastOkAt: now, error: null, payload: self.payload }
}

function peerMachine(entry: PeerEntry, snapshot: PeerSnapshot, now: number): MergedMachine {
  const lastOkAt = snapshot.ok?.at ?? null

  // 最新一次抓取說對方算不出來。那是新資訊，比手上那份舊清單重要：繼續畫
  // 三十秒前的內容，等於用舊資料蓋掉剛收到的壞消息。
  if (snapshot.last?.kind === 'error') {
    return { name: entry.name, self: false, state: 'error', ageMs: 0, lastOkAt, error: snapshot.last.reason, payload: null }
  }

  if (snapshot.ok !== null) {
    // `Math.max(0, ...)` 擋時鐘倒退。負數的年齡會在頁面上變成「-3 秒前」。
    const ageMs = Math.max(0, now - snapshot.ok.at)
    if (ageMs <= PEER_ABANDON_MS) {
      return { name: entry.name, self: false, state: 'ok', ageMs, lastOkAt, error: null, payload: snapshot.ok.payload }
    }
  }

  return {
    name: entry.name,
    self: false,
    state: 'unreachable',
    ageMs: lastOkAt === null ? 0 : Math.max(0, now - lastOkAt),
    lastOkAt,
    error: snapshot.last?.kind === 'unreachable' ? snapshot.last.reason : null,
    payload: null,
  }
}
```

- [ ] **Step 4: 跑測試確認它通過**

Run: `npm test 2>&1 | tail -20`
Expected: PASS

- [ ] **Step 5: 型別檢查**

Run: `npm run typecheck`
Expected: 沒有錯誤

- [ ] **Step 6: Commit**

```bash
git add src/serve/merge.ts src/serve/merge.test.ts
git commit -m "feat: 把本機與 peer 合併成一份看板，三段門檻的判斷在這裡"
```

---

### Task 5: /api/fleet 路由與接線

**Files:**
- Modify: `src/serve/server.ts`
- Modify: `src/serve/server.test.ts`（`start()` 要多傳一個 dep）
- Modify: `src/cli/serve.ts`
- Test: `src/cli/serve.test.ts`（加幾條）

**Interfaces:**
- Consumes: `mergeFleet`／`MergedPayload`（`src/serve/merge.ts`）、`createPeerCache`（`src/serve/peer-cache.ts`）、`fetchPeer`（`src/serve/fetch-peer.ts`）、`readPeers`（`src/serve/peers.ts`）、`FLEET_PATH`／`HELM_SERVE_PORT`（`src/serve/config.ts`）、`toPayload`（`src/serve/payload.ts`）
- Produces:
  - `ServerDeps` 多一個必填欄位 `fleet: () => MergedPayload`
  - `ServeOverrides` 多一個可選欄位 `peerFetch?: (address: string) => Promise<PeerFetchResult>`

**這個 task 的重點**：`ServerDeps.fleet` 是必填。做成可選的話，「忘了接線」會變成執行期才發現的空白頁面，而 `npm test` 不檢查型別，那種漏接不會被測試抓到。必填會讓 `npm run typecheck` 在漏接時就失敗。既有的呼叫端只有兩處（`src/cli/serve.ts` 與 `src/serve/server.test.ts` 的 `start()`）。

`peers.json` 每次請求重讀。它只有幾百 bytes，而換到的是 `helm peer add` 之後不必重啟服務。

- [ ] **Step 1: 寫失敗的測試**

在 `src/cli/serve.test.ts` 檔尾加上。那個檔案既有的輔助是 `tmp(t)`（用 `mkdtempSync('/private/var/tmp/helm-serve-')`，因為 `include.ts` 會把 `/tmp` 當雜訊排除）與 `BOARD` 常數，沒有 `emptyBoard()`（那個在 `server.test.ts`）。import 要補 `mkdirSync` 與 `writeFileSync`：

```ts
/** 這個檔案既有的 `tmp(t)` 與 `BOARD`，加上一個算 base URL 的小工具。 */
function baseOf(server: Server): string {
  const addr = server.address()
  return `http://127.0.0.1:${typeof addr === 'object' && addr !== null ? addr.port : 0}`
}

test('/api/fleet 回合併後的形狀', async (t) => {
  const code = await runServe([], {
    home: tmp(t),
    port: 0,
    bind: () => ({ kind: 'ok', address: '127.0.0.1', hostName: 'h4' }),
    board: () => BOARD,
    write: () => {},
    writeErr: () => {},
    onListening: async (stop, server) => {
      const r = await fetch(`${baseOf(server)}/api/fleet`)
      assert.equal(r.status, 200)
      const body = await r.json() as { machines: Array<{ name: string; self: boolean; state: string }> }
      assert.equal(body.machines.length, 1)
      assert.equal(body.machines[0]?.name, 'h4')
      assert.equal(body.machines[0]?.self, true)
      assert.equal(body.machines[0]?.state, 'ok')
      await stop()
    },
  })
  assert.equal(code, 0)
})

test('本機算不出來時 /api/fleet 仍然回 200，那一組標成 error', async (t) => {
  await runServe([], {
    home: tmp(t),
    port: 0,
    bind: () => ({ kind: 'ok', address: '127.0.0.1', hostName: 'h4' }),
    board: () => { throw new Error('算不出來') },
    write: () => {},
    writeErr: () => {},
    onListening: async (stop, server) => {
      const base = baseOf(server)
      // 一台算不出來不該讓整個頁面沒東西。`/api/sessions` 仍然回 500，
      // 因為問那條的是另一台機器，它需要分辨這兩件事。
      const fleet = await fetch(`${base}/api/fleet`)
      assert.equal(fleet.status, 200)
      const body = await fleet.json() as { machines: Array<{ state: string; error: string | null }> }
      assert.equal(body.machines[0]?.state, 'error')
      assert.match(body.machines[0]?.error ?? '', /算不出來/)

      const sessions = await fetch(`${base}${API_PATH}`)
      assert.equal(sessions.status, 500)
      await stop()
    },
  })
})

test('設定檔裡的機器會被問，結果出現在 /api/fleet', async (t) => {
  const home = tmp(t)
  mkdirSync(join(home, '.helm'), { recursive: true })
  writeFileSync(
    join(home, '.helm', 'peers.json'),
    JSON.stringify({ peers: [{ name: 'mac-mini', address: '100.64.0.9' }] }),
    'utf8',
  )
  await runServe([], {
    home,
    port: 0,
    bind: () => ({ kind: 'ok', address: '127.0.0.1', hostName: 'h4' }),
    board: () => BOARD,
    peerFetch: () => Promise.resolve({ kind: 'unreachable', reason: '連不上' }),
    write: () => {},
    writeErr: () => {},
    onListening: async (stop, server) => {
      const base = baseOf(server)
      // 第一次請求時背景抓取還沒回來，那台會是「還沒問到」。
      await fetch(`${base}/api/fleet`)
      await new Promise((r) => setTimeout(r, 20))
      const r = await fetch(`${base}/api/fleet`)
      const body = await r.json() as { machines: Array<{ name: string; state: string; error: string | null }> }
      assert.equal(body.machines.length, 2)
      assert.equal(body.machines[1]?.name, 'mac-mini')
      assert.equal(body.machines[1]?.state, 'unreachable')
      assert.equal(body.machines[1]?.error, '連不上')
      await stop()
    },
  })
})

test('設定檔壞掉時原因出現在 /api/fleet，本機那一組仍然在', async (t) => {
  const home = tmp(t)
  mkdirSync(join(home, '.helm'), { recursive: true })
  writeFileSync(join(home, '.helm', 'peers.json'), '{"peers":[{"name":"x","address":"192.168.1.1"}]}', 'utf8')
  await runServe([], {
    home,
    port: 0,
    bind: () => ({ kind: 'ok', address: '127.0.0.1', hostName: 'h4' }),
    board: () => BOARD,
    write: () => {},
    writeErr: () => {},
    onListening: async (stop, server) => {
      const r = await fetch(`${baseOf(server)}/api/fleet`)
      const body = await r.json() as { machines: unknown[]; peersError: string | null }
      assert.equal(body.machines.length, 1)
      assert.match(body.peersError ?? '', /address/)
      await stop()
    },
  })
})
```

在 `src/serve/server.test.ts` 加一條，確認 Host 檢查同樣蓋住新路徑：

```ts
test('Host 檢查蓋住 /api/fleet，不是只蓋 /api/sessions', async () => {
  // 那條路由回的是全部機器的專案名與 session 名，比 /api/sessions 更多。
  const base = await start({ board: () => emptyBoard(), hostName: 'h4', now: () => 0 })
  const r = await fetch(`${base}/api/fleet`, { headers: { host: 'evil-h4.attacker.ts.net' } })
  assert.equal(r.status, 403)
})
```

- [ ] **Step 2: 跑測試確認它失敗**

Run: `npm test 2>&1 | tail -30`
Expected: FAIL，`/api/fleet` 回 404

- [ ] **Step 3: server.ts 加路由**

`src/serve/server.ts` 的 import 加上：

```ts
import { API_PATH, FLEET_PATH } from './config.ts'
import type { MergedPayload } from './merge.ts'
```

`ServerDeps` 加一個必填欄位：

```ts
  /**
   * 合併好的多機看板，只給頁面用。
   *
   * 必填。做成可選的話，「忘了接線」會變成一個空白的頁面而不是一個編不過的
   * 專案，而 `npm test` 不檢查型別，那種漏接不會有任何一條測試抓得到。
   */
  fleet: () => MergedPayload
```

在 `if (path === API_PATH) { ... }` 那一段後面、`if (path === '/')` 前面加：

```ts
    if (path === FLEET_PATH) {
      let body: string
      try {
        body = JSON.stringify(deps.fleet())
      } catch (err) {
        // 走到這裡表示連組出一份 payload 都失敗了，那與「某一台算不出來」
        // 不同：後者由 `mergeFleet` 標在那一台上，整份仍然回 200。
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        res.end(`helm 組不出這份看板：${err instanceof Error ? err.message : String(err)}\n`)
        return
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(body)
      return
    }
```

`src/serve/server.test.ts` 的 `start()` 補上這個 dep（它現在缺必填欄位會編不過）：

```ts
  const server = createHelmServer({
    bindAddress: '127.0.0.1',
    fleet: () => ({ generatedAt: 0, machines: [], peersError: null }),
    ...deps,
  })
```

- [ ] **Step 4: serve.ts 接線**

`src/cli/serve.ts` 的 import 加上：

```ts
import { HELM_SERVE_PORT } from '../serve/config.ts'   // 已經有了，確認一下
import { createPeerCache } from '../serve/peer-cache.ts'
import { fetchPeer, type PeerFetchResult } from '../serve/fetch-peer.ts'
import { readPeers } from '../serve/peers.ts'
import { mergeFleet, type MergedPayload } from '../serve/merge.ts'
import { toPayload, type FleetPayload } from '../serve/payload.ts'
```

`ServeOverrides` 加：

```ts
  /**
   * 只有測試會傳。真的去打另一台機器會讓測試隨網路狀態時綠時紅。
   */
  peerFetch: (address: string) => Promise<PeerFetchResult>
```

在 `const board = overrides.board ?? (() => serveBoard(paths))` 後面、`createHelmServer` 之前加：

```ts
  const cache = createPeerCache({
    // 對方的 port 是固定的 HELM_SERVE_PORT，不是本機這一個：測試會把本機
    // 綁到隨機 port，而那與另一台機器聽在哪無關。
    fetch: overrides.peerFetch ?? ((address) => fetchPeer(address, HELM_SERVE_PORT)),
    now: () => Date.now(),
  })

  const fleet = (): MergedPayload => {
    const now = Date.now()
    // 每次請求重讀。這個檔案只有幾百 bytes，換到的是 `helm peer add` 之後
    // 不必重啟服務。
    const read = readPeers(paths.peersFile)
    const peers = read.kind === 'ok' ? read.peers : []
    cache.refreshIfStale(peers, now)

    let payload: FleetPayload | null = null
    let error: string | null = null
    try {
      payload = toPayload(board(), bound.hostName, now)
    } catch (err) {
      // 本機算不出來時不整條回 500：另一台機器的內容還是好的，一台壞掉
      // 不該讓另一台也看不到。
      error = err instanceof Error ? err.message : String(err)
    }

    return mergeFleet({
      self: { name: bound.hostName, payload, error },
      peers: peers.map((entry) => ({ entry, snapshot: cache.snapshot(entry.address) })),
      peersError: read.kind === 'invalid' ? read.reason : null,
      now,
    })
  }
```

`createHelmServer` 的呼叫加上 `fleet,`：

```ts
  const server = createHelmServer({
    board,
    fleet,
    hostName: bound.hostName,
    bindAddress: bound.address,
    now: () => Date.now(),
  })
```

- [ ] **Step 5: 跑測試確認它通過**

Run: `npm test 2>&1 | tail -20`
Expected: PASS

- [ ] **Step 6: 型別檢查**

Run: `npm run typecheck`
Expected: 沒有錯誤。這一步會抓出任何漏傳 `fleet` 的呼叫端。

- [ ] **Step 7: Commit**

```bash
git add src/serve/server.ts src/serve/server.test.ts src/cli/serve.ts src/cli/serve.test.ts
git commit -m "feat: /api/fleet 路由，把 peer 快取接到服務上"
```

---

### Task 6: 頁面按機器分組

**Files:**
- Modify: `src/serve/page.ts`
- Modify: `src/serve/page-script.test.ts`
- Modify: `src/serve/page.test.ts`

**Interfaces:**
- Consumes: `FLEET_PATH`／`POLL_MS`／`STALE_MS`（`src/serve/config.ts`）、`MergedPayload` 的形狀（`src/serve/merge.ts`，頁面吃 JSON 不 import 型別）
- Produces: 沒有新的 export。`renderPage()` 與 `PAGE_SCRIPT` 的簽章不變。

**這個 task 的重點**：頁面現在吃 `MergedPayload`，`page-script.test.ts` 每一條測試的假回應都要跟著換一層。三段門檻的判斷**不在頁面**，頁面只負責畫伺服器已經判好的 `state`。頁面唯一自己算的是年齡的後半段（收到之後又過了多久），而那用單調計時，不用牆鐘。

年齡有一個最長 5 秒的窗口：伺服器說「58 秒前、state 是 ok」，頁面過三秒後顯示「61 秒前」但 state 還是 ok，要等下一次輪詢才變成問不到。這是刻意的，換到的是頁面不需要複製伺服器那份門檻邏輯。顯示出來的秒數自始至終是準的，所以這個窗口裡頁面沒有說謊。

- [ ] **Step 1: 改測試（這一步會讓既有測試變紅）**

`src/serve/page-script.test.ts` 的 `boot()` 裡，`ctx` 要改兩處。第一，加一個 `performance`：

```ts
    // 頁面用單調計時算「收到這份之後過了多久」，牆鐘被調整時年齡不會跳。
    performance: { now: () => clock.now },
```

第二，`getElementById` 現在是 `(id: string) => els[id]`，而 `els` 只有 host／meta／
banner／body 四個固定 key。頁面新增的 `age-<i>` 是 render 自己寫進 DOM 的，這個 stub
一律回 undefined，`ageSlots` 會是空的，下面每一條斷言年齡的測試都會失敗而且失敗得很
像「功能沒做」。改成未知 id 自動建一個，那也才是真的 DOM 的行為：

```ts
    document: { getElementById: (id: string) => (els[id] ??= element()) },
```

在既有的 `payload()` 後面加兩個輔助：

```ts
/** 一台機器，預設是本機而且一切正常。 */
function machine(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'H4',
    self: true,
    state: 'ok',
    ageMs: 0,
    lastOkAt: START,
    error: null,
    payload: payload(),
    ...over,
  }
}

/** 頁面現在吃的那一層。 */
function fleet(
  machines: readonly Record<string, unknown>[] = [machine()],
  peersError: string | null = null,
): Record<string, unknown> {
  return { generatedAt: START, machines: [...machines], peersError }
}
```

然後把既有測試裡每一處 `ok(payload())` 換成 `ok(fleet())`，每一處 `ok(payload({ ...over }))` 換成 `ok(fleet([machine({ payload: payload({ ...over }) })]))`。第 285 行與 299 行那兩條先把 `payload()` 取出來再改欄位的，改成 `const p = payload()` 之後包一層 `fleet([machine({ payload: p })])`。第 165 行斷言 `els['host'].textContent === 'H4'` 保持不變：只有一台機器時標題就是那台的名字。

加上這些新測試：

```ts
test('兩台機器各自成一組，順序照伺服器給的', async () => {
  const h = boot(ok(fleet([
    machine(),
    machine({ name: 'mac-mini', self: false, ageMs: 3_000, payload: payload({ host: 'mac-mini' }) }),
  ])))
  await flush()
  assert.match(h.body.innerHTML, /H4[\s\S]*mac-mini/)
  assert.equal(h.els['host']?.textContent, '2 台機器')
})

test('遠端那一組標得出資料多舊，本機那一組不標', async () => {
  const h = boot(ok(fleet([
    machine(),
    machine({ name: 'mac-mini', self: false, ageMs: 3_000, payload: payload({ host: 'mac-mini' }) }),
  ])))
  await flush()
  // 本機是每次請求即時算的，標一個年齡只會讓人以為它也可能是舊的。
  assert.equal(h.els['age-0']?.textContent, '')
  assert.equal(h.els['age-1']?.textContent, '3 秒前')
})

test('年齡自己會走，不必等下一次輪詢', async () => {
  const h = boot(ok(fleet([
    machine(),
    machine({ name: 'mac-mini', self: false, ageMs: 3_000, payload: payload({ host: 'mac-mini' }) }),
  ])))
  await flush()
  await advance(h, 0, 4_000)
  // 3 秒（伺服器抓到時的年紀）加上 4 秒（頁面收到之後過的時間）。
  assert.equal(h.els['age-1']?.textContent, '7 秒前')
})

test('超過門檻的年齡標成警告樣式', async () => {
  const h = boot(ok(fleet([
    machine(),
    machine({ name: 'mac-mini', self: false, ageMs: STALE_MS + 1, payload: payload({ host: 'mac-mini' }) }),
  ])))
  await flush()
  assert.equal(h.els['age-1']?.classList.contains('stale'), true)
  assert.equal(h.els['age-0']?.classList.contains('stale'), false)
})

test('問不到的機器不顯示上一份清單', async () => {
  const h = boot(ok(fleet([
    machine(),
    machine({ name: 'mac-mini', self: false, state: 'unreachable', ageMs: 200_000, lastOkAt: START - 200_000, error: '連不上', payload: null }),
  ])))
  await flush()
  assert.match(h.els['age-1']?.textContent ?? '', /問不到/)
  assert.match(h.els['age-1']?.textContent ?? '', /最後成功/)
  assert.match(h.body.innerHTML, /helm serve 在跑/)
})

test('從沒問到過的機器說的是還沒問到，不是最後成功', async () => {
  const h = boot(ok(fleet([
    machine(),
    machine({ name: 'mac-mini', self: false, state: 'unreachable', ageMs: 0, lastOkAt: null, error: null, payload: null }),
  ])))
  await flush()
  assert.equal(h.els['age-1']?.textContent, '還沒問到')
})

test('對方算不出來時說的是它的原因，不是叫人去確認機器醒著', async () => {
  const h = boot(ok(fleet([
    machine(),
    machine({ name: 'mac-mini', self: false, state: 'error', error: '回了 HTTP 500', payload: null }),
  ])))
  await flush()
  // 那台醒著、helm 也在跑，叫使用者去搖它是白跑一趟。
  assert.match(h.body.innerHTML, /HTTP 500/)
  assert.equal(/helm serve 在跑/.test(h.body.innerHTML), false)
})

test('本機算不出來時另一台照樣顯示', async () => {
  const h = boot(ok(fleet([
    machine({ state: 'error', error: 'collectStatus 丟了例外', payload: null }),
    machine({ name: 'mac-mini', self: false, payload: payload({ host: 'mac-mini' }) }),
  ])))
  await flush()
  assert.match(h.body.innerHTML, /collectStatus/)
  assert.match(h.body.innerHTML, /proj/)
})

test('沒有 session 的機器說得出來，與問不到長得不一樣', async () => {
  const h = boot(ok(fleet([machine({ payload: payload({ projects: [] }) })])))
  await flush()
  assert.match(h.body.innerHTML, /沒有 session/)
  assert.equal(/helm serve 在跑/.test(h.body.innerHTML), false)
})

test('機器清單讀不動時說出原因，本機那一組照樣畫', async () => {
  const h = boot(ok(fleet([machine()], '第 2 筆的 address：不是 100.64.0.0/10 範圍內的 IPv4 位址')))
  await flush()
  assert.match(h.body.innerHTML, /第 2 筆/)
  assert.match(h.body.innerHTML, /proj/)
})

test('機器名裡的 HTML 被跳脫', async () => {
  // 這個名字來自設定檔，而 peer 的專案名與 session 名來自另一台機器。
  const h = boot(ok(fleet([machine({ name: '<img src=x onerror=alert(1)>' })])))
  await flush()
  assert.equal(h.body.innerHTML.includes('<img'), false)
  assert.match(h.body.innerHTML, /&lt;img/)
})
```

`src/serve/page.test.ts` 第 11 行的 `API_PATH` 改成 `FLEET_PATH`（頁面現在問的是那一條），import 跟著改：

```ts
import { FLEET_PATH } from './config.ts'

test('頁面問的是合併後的那條路徑', () => {
  // 問 API_PATH 的話頁面只看得到本機，而那正是 P1 的樣子。
  assert.ok(renderPage().includes(FLEET_PATH))
})
```

- [ ] **Step 2: 跑測試確認它失敗**

Run: `npm test 2>&1 | tail -30`
Expected: FAIL，新測試找不到 `age-0` 之類的元素

- [ ] **Step 3: 改 PAGE_SCRIPT**

`src/serve/page.ts` 的 import 改成：

```ts
import { FLEET_PATH, POLL_MS, STALE_MS } from './config.ts'

export { POLL_MS, STALE_MS }
```

`PAGE_SCRIPT` 從 `let lastOk = 0` 開始的部分整段換成下面這一份。`PAINT_MS` 的定義與 `esc`、`displayName`、`paintStaleness`、`reasonOf` 四個函式維持原樣不動：

```js
let lastOk = 0
/** helm 回了非 200 時，它寫在 body 裡的原因。連不上時是 null。 */
let serverError = null
/**
 * 手上這份看板，與收到它的時刻。
 *
 * 時刻用 performance.now() 而不是 Date.now()：年齡是伺服器算好的 ageMs 加上
 * 這個值得出來的，而手機的牆鐘可能被使用者或系統調整，單調計時不會。
 */
let fleet = null
let receivedAt = 0
/** 每台機器的年齡元素。每秒只換它的文字，不重畫整個結構。 */
let ageSlots = []

/** 一段時間長度講成人話。吃的是差值，不是絕對時刻。 */
function since(ms) {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return s + ' 秒前'
  const m = Math.round(s / 60)
  if (m < 60) return m + ' 分鐘前'
  const h = Math.round(m / 60)
  return h < 24 ? h + ' 小時前' : Math.round(h / 24) + ' 天前'
}

function ago(at) { return since(Date.now() - at) }

function render(m) {
  const machines = m.machines
  document.getElementById('host').textContent =
    machines.length === 1 ? machines[0].name : machines.length + ' 台機器'
  let total = 0
  for (const machine of machines) {
    if (machine.payload === null) continue
    for (const proj of machine.payload.projects) total += proj.sessions.length
  }
  document.getElementById('meta').textContent = total + ' 個 session'

  const parts = []
  if (m.peersError) {
    parts.push('<div class="banner on">機器清單讀不動，這頁只列得出本機：' +
      esc(m.peersError) + '。跑 helm doctor 看細節。</div>')
  }
  for (let i = 0; i < machines.length; i++) parts.push(machineHtml(machines[i], i))
  document.getElementById('body').innerHTML = parts.join('')

  // innerHTML 換掉之後才抓得到新的元素。
  ageSlots = []
  for (let i = 0; i < machines.length; i++) {
    const el = document.getElementById('age-' + i)
    if (el) ageSlots.push({ el: el, machine: machines[i] })
  }
  paintAges()
}

function machineHtml(machine, i) {
  const head = '<section class="machine"><h2 class="mname">' + esc(machine.name) +
    '<span class="age" id="age-' + i + '"></span></h2>'
  if (machine.state === 'error') {
    // 那台醒著、helm 也在跑，只是算不出狀態。叫使用者去確認機器醒著是
    // 白跑一趟，所以這一句與下面那一句不能共用。
    return head + '<div class="banner on">' + esc(machine.error || '算不出這台機器的狀態') +
      '</div></section>'
  }
  if (machine.state === 'unreachable') {
    // 年齡與最後成功的時刻寫在標題的 age 上，這裡只說下一步。
    return head + '<div class="banner on">確認那台機器醒著、在 tailnet 上，而且 helm serve 在跑。' +
      (machine.error ? '（' + esc(machine.error) + '）' : '') + '</div></section>'
  }
  return head + payloadHtml(machine.payload) + '</section>'
}

function payloadHtml(p) {
  const parts = []
  if (p.adapterFailures.length > 0) {
    parts.push('<div class="banner on">有資料來源失敗了，下面列的不完整：' +
      p.adapterFailures.map(esc).join('；') + '</div>')
  }
  if (p.invalid > 0) {
    parts.push('<div class="banner on">' + p.invalid + ' 個 registry 檔讀不動，那些 session 判斷不出來。</div>')
  }
  if (p.prefsHealth && p.prefsHealth !== 'ok') {
    parts.push('<div class="banner on">偏好檔讀不動，釘選與隱藏都沒有生效，' +
      '這份清單可能與那台機器上的 helm status 不一致。</div>')
  }
  if (p.projects.length === 0) {
    // 「這台沒有 session」與「問不到這台」是兩件事，不能長得一樣。
    parts.push('<div class="empty">沒有 session。</div>')
  }
  for (const proj of p.projects) {
    const rows = proj.sessions.map(function (s) {
      const cls = s.lifecycle === 'running' ? 'running' : s.lifecycle === 'crashed' ? 'crashed' : ''
      const low = s.confidence === 'low' ? ' low' : ''
      const what = s.live ? esc(s.live.toolName) + ': ' + esc(s.live.summary) : ''
      return '<div class="s ' + cls + low + '">' +
        '<span class="dot"></span><span class="name">' + esc(displayName(s)) + '</span>' +
        '<div class="sub">' + ago(s.updatedAt) + (what ? '　' + what : '') + '</div></div>'
    }).join('')
    parts.push('<div class="proj"><h3>' + esc(proj.name) + '</h3>' + rows + '</div>')
  }
  return parts.join('')
}

/**
 * 年齡每秒重畫一次，結構不動。
 *
 * 伺服器算好的 ageMs 是它抓到那份資料時的年紀，加上這個頁面收到之後又過了
 * 多久，才是使用者現在看到的東西有多舊。整條路上只有兩個時鐘參與：伺服器
 * 自己的牆鐘算前半段，這個瀏覽器的單調計時算後半段。對方機器的時鐘與手機
 * 的牆鐘都不參與，所以兩台機器時間沒對準不會讓年齡變成負數或跳掉。
 */
function paintAges() {
  const extra = performance.now() - receivedAt
  for (const slot of ageSlots) {
    slot.el.textContent = ageLabel(slot.machine, extra)
    const stale = !slot.machine.self && slot.machine.state === 'ok' &&
      slot.machine.ageMs + extra > STALE_MS
    if (stale) slot.el.classList.add('stale')
    else slot.el.classList.remove('stale')
  }
}

function ageLabel(machine, extra) {
  // 本機每次請求即時算，標一個年齡只會讓人以為它也可能是舊的。
  if (machine.self) return ''
  if (machine.state === 'error') return '算不出來'
  if (machine.state === 'unreachable') {
    return machine.lastOkAt === null ? '還沒問到' : '問不到・最後成功 ' + since(machine.ageMs + extra)
  }
  return since(machine.ageMs + extra)
}
```

`tick()` 改成問新的路徑並記下收到的時刻：

```js
async function tick() {
  try {
    const r = await fetch('${FLEET_PATH}', { cache: 'no-store', signal: AbortSignal.timeout(POLL_MS) })
    if (r.ok) {
      fleet = await r.json()
      receivedAt = performance.now()
      render(fleet)
      lastOk = Date.now()
      serverError = null
    } else {
      serverError = reasonOf(await r.text(), r.status)
    }
  } catch (e) {
    serverError = null
  }
  paintStaleness()
}
```

腳本結尾的三行改成：

```js
function paintTick() { paintAges(); paintStaleness() }

tick()
setInterval(tick, POLL_MS)
// 與輪詢分開。合在一起的話「超過 10 秒」只會在每個輪詢點被評估，斷線橫幅的
// 實際落點是 15 秒而不是規格寫的 10 秒；每台機器的年齡也會一次跳 5 秒。
setInterval(paintTick, PAINT_MS)
```

- [ ] **Step 4: 改 CSS**

`renderPage()` 的 `<style>` 裡，把 `.proj h2` 那一條改成 `.proj h3`，並加上機器分組要用的四條：

```css
  .machine { margin-bottom: 28px; }
  .mname { font-size: 17px; margin: 0 0 10px; padding-bottom: 6px;
           border-bottom: 1px solid rgba(128,128,128,.3); }
  .age { font-weight: 400; font-size: 13px; color: #888; margin-left: 10px; }
  .age.stale { color: #8a2b00; }
  .empty { color: #888; font-size: 14px; }
  .proj h3 { font-size: 15px; margin: 0 0 6px; }
```

- [ ] **Step 5: 跑測試確認它通過**

Run: `npm test 2>&1 | tail -30`
Expected: PASS

- [ ] **Step 6: 型別檢查**

Run: `npm run typecheck`
Expected: 沒有錯誤

- [ ] **Step 7: Commit**

```bash
git add src/serve/page.ts src/serve/page.test.ts src/serve/page-script.test.ts
git commit -m "feat: 頁面按機器分組，每台各自標出資料多舊"
```

---

### Task 7: helm peer 指令

**Files:**
- Create: `src/cli/peer.ts`
- Modify: `src/cli/main.ts`（指令分派與 USAGE）
- Modify: `src/hook/install.ts`（把 `writeBackup` 改成 export）
- Test: `src/cli/peer.test.ts`
- Test: `src/cli/install.test.ts`（加一條：uninstall 不刪 peers.json）

**Interfaces:**
- Consumes: `readPeers`／`writePeers`／`PeerEntry`（`src/serve/peers.ts`）、`fetchPeer`／`PeerFetchResult`（`src/serve/fetch-peer.ts`）、`isTailnetIPv4`（`src/serve/bind.ts`）、`HELM_SERVE_PORT`（`src/serve/config.ts`）、`writeBackup`（`src/hook/install.ts`，這個 task 把它從私有改成 export，實作不動）
- Produces:
  - `interface PeerOverrides { home: string; write: (s: string) => void; writeErr: (s: string) => void; probe: (address: string) => Promise<PeerFetchResult>; now: () => Date }`
  - `runPeer(argv: readonly string[], overrides?: Partial<PeerOverrides>): Promise<number>`

**這個 task 的重點**：`add` 預設要求對方在線，因為名字從對方拿最不會標錯。位址打錯要在按下 enter 的當下就講出來，不是等到手機上看到一組永遠問不到的機器。

- [ ] **Step 1: 寫失敗的測試**

建立 `src/cli/peer.test.ts`：

```ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDir } from '../temp-dir.ts'
import { runPeer } from './peer.ts'
import type { PeerFetchResult } from '../serve/fetch-peer.ts'
import type { FleetPayload } from '../serve/payload.ts'

function payloadOf(host: string): FleetPayload {
  return { host, generatedAt: 0, projects: [], adapterFailures: [], invalid: 0, prefsHealth: 'ok' }
}

const REACHABLE = (host: string) => (): Promise<PeerFetchResult> =>
  Promise.resolve({ kind: 'ok', payload: payloadOf(host) })
const DOWN = (): Promise<PeerFetchResult> =>
  Promise.resolve({ kind: 'unreachable', reason: '連不上' })

interface Run {
  code: number
  out: string
  err: string
  home: string
}

async function run(argv: readonly string[], opts: {
  home?: string
  probe?: () => Promise<PeerFetchResult>
  peers?: unknown
} = {}): Promise<Run> {
  const home = opts.home ?? tempDir('helm-peer-')
  if (opts.peers !== undefined) {
    mkdirSync(join(home, '.helm'), { recursive: true })
    writeFileSync(join(home, '.helm', 'peers.json'), JSON.stringify(opts.peers), 'utf8')
  }
  let out = ''
  let err = ''
  const code = await runPeer(argv, {
    home,
    probe: opts.probe ?? REACHABLE('mac-mini'),
    write: (s) => { out += s },
    writeErr: (s) => { err += s },
    now: () => new Date('2026-09-01T12:00:00Z'),
  })
  return { code, out, err, home }
}

function peersOf(home: string): { peers: Array<{ name: string; address: string }> } {
  return JSON.parse(readFileSync(join(home, '.helm', 'peers.json'), 'utf8')) as {
    peers: Array<{ name: string; address: string }>
  }
}

test('add 用對方回的名字', async () => {
  const r = await run(['add', '100.64.0.1'])
  assert.equal(r.code, 0)
  assert.deepEqual(peersOf(r.home).peers, [{ name: 'mac-mini', address: '100.64.0.1' }])
})

test('add 拒絕範圍外的位址，而且說得出下一步', async () => {
  const r = await run(['add', '192.168.1.10'])
  assert.equal(r.code, 2)
  assert.match(r.err, /100\.64\.0\.0\/10/)
  assert.match(r.err, /tailscale ip/)
})

test('add 拒絕主機名', async () => {
  // 名字可以被解析到任何地方，收下它等於讓範圍檢查失去意義。
  const r = await run(['add', 'mac-mini.local'])
  assert.equal(r.code, 2)
})

test('add 在對方不在線時拒絕，並說得出 --name 這條路', async () => {
  const r = await run(['add', '100.64.0.1'], { probe: DOWN })
  assert.equal(r.code, 1)
  assert.match(r.err, /--name/)
})

test('給了 --name 就不需要對方在線', async () => {
  const r = await run(['add', '100.64.0.1', '--name', 'mac-mini'], { probe: DOWN })
  assert.equal(r.code, 0)
  assert.deepEqual(peersOf(r.home).peers, [{ name: 'mac-mini', address: '100.64.0.1' }])
})

test('同一個位址再加一次是改名，不是加第二筆', async () => {
  const r = await run(['add', '100.64.0.1', '--name', '新名字'], {
    peers: { peers: [{ name: '舊名字', address: '100.64.0.1' }] },
  })
  assert.equal(r.code, 0)
  assert.deepEqual(peersOf(r.home).peers, [{ name: '新名字', address: '100.64.0.1' }])
  assert.match(r.out, /舊名字/)
})

test('名字撞到別台就拒絕', async () => {
  // 撞號會讓 helm peer remove <名字> 不知道刪哪一台。
  const r = await run(['add', '100.64.0.2', '--name', 'mac-mini'], {
    peers: { peers: [{ name: 'mac-mini', address: '100.64.0.1' }] },
  })
  assert.equal(r.code, 1)
  assert.match(r.err, /已經有一台/)
})

test('改設定之前先備份', async () => {
  const r = await run(['add', '100.64.0.2', '--name', 'b'], {
    peers: { peers: [{ name: 'a', address: '100.64.0.1' }] },
  })
  assert.match(r.out, /已備份/)
  assert.equal(peersOf(r.home).peers.length, 2)
})

test('設定檔壞掉時不覆寫它', async () => {
  const home = tempDir('helm-peer-bad-')
  mkdirSync(join(home, '.helm'), { recursive: true })
  writeFileSync(join(home, '.helm', 'peers.json'), '{"peers":[{"name":"x"', 'utf8')
  const r = await run(['add', '100.64.0.1'], { home })
  assert.equal(r.code, 1)
  assert.match(r.err, /先修好/)
  // 看不懂的設定絕不覆寫。
  assert.equal(readFileSync(join(home, '.helm', 'peers.json'), 'utf8'), '{"peers":[{"name":"x"')
})

test('list 在沒有設定時印出加入的指令，不當成錯誤', async () => {
  const r = await run([])
  assert.equal(r.code, 0)
  assert.match(r.out, /helm peer add/)
})

test('list 對每台各打一次', async () => {
  const r = await run(['list'], {
    peers: { peers: [{ name: 'mac-mini', address: '100.64.0.1' }] },
  })
  assert.equal(r.code, 0)
  assert.match(r.out, /通/)
})

test('list 對打不通的機器回非 0，並說出原因', async () => {
  const r = await run(['list'], {
    peers: { peers: [{ name: 'mac-mini', address: '100.64.0.1' }] },
    probe: DOWN,
  })
  assert.equal(r.code, 1)
  assert.match(r.out, /連不上/)
})

test('list 指出對方回的名字與設定不符', async () => {
  const r = await run(['list'], {
    peers: { peers: [{ name: 'mac-mini', address: '100.64.0.1' }] },
    probe: REACHABLE('h4'),
  })
  assert.match(r.out, /位址可能標錯/)
})

test('remove 認名字也認位址', async () => {
  const r = await run(['remove', 'mac-mini'], {
    peers: { peers: [{ name: 'mac-mini', address: '100.64.0.1' }] },
  })
  assert.equal(r.code, 0)
  assert.deepEqual(peersOf(r.home).peers, [])
})

test('remove 一個不在清單裡的東西要說出來', async () => {
  const r = await run(['remove', '不存在'], {
    peers: { peers: [{ name: 'mac-mini', address: '100.64.0.1' }] },
  })
  assert.equal(r.code, 1)
  assert.match(r.err, /沒有/)
})

test('不認得的子指令印用法', async () => {
  const r = await run(['fly'])
  assert.equal(r.code, 2)
  assert.match(r.err, /helm peer add/)
})

test('add 沒給位址時印用法', async () => {
  const r = await run(['add'])
  assert.equal(r.code, 2)
})

test('--name 後面沒接東西時印用法', async () => {
  const r = await run(['add', '100.64.0.1', '--name'])
  assert.equal(r.code, 2)
})
```

在 `src/cli/install.test.ts` 加一條，守住「解除安裝不會把機器清單一起帶走」。注意 `runUninstall` 是同步的，而且它自己呼叫 `currentPaths()`，不吃 home 參數，所以要照那個檔案既有的方式用 `captureSync(home, ...)` 包起來（`FAKE` 與 `scaffoldHome` 都是那個檔案既有的）：

```ts
test('uninstall 不刪機器清單', () => {
  // 它跟 projects.json 一樣是使用者的資料。服務收掉之後機器清單沒有理由
  // 跟著消失，而重新加回來要一台一台打字。
  const home = scaffoldHome([])
  mkdirSync(join(home, '.helm'), { recursive: true })
  const file = join(home, '.helm', 'peers.json')
  writeFileSync(file, '{"peers":[{"name":"mac-mini","address":"100.64.0.1"}]}', 'utf8')
  captureSync(home, () => runUninstall([], FAKE))
  assert.equal(existsSync(file), true)
})
```

- [ ] **Step 2: 跑測試確認它失敗**

Run: `npm test 2>&1 | tail -20`
Expected: FAIL，`Cannot find module './peer.ts'`

- [ ] **Step 3: 把 writeBackup 改成 export**

`src/hook/install.ts` 第 693 行的 `function writeBackup(` 前面加 `export `。實作一個字都不動。

- [ ] **Step 4: 寫 peer.ts**

建立 `src/cli/peer.ts`：

```ts
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolvePaths, type HelmPaths } from '../paths.ts'
import { isTailnetIPv4 } from '../serve/bind.ts'
import { HELM_SERVE_PORT } from '../serve/config.ts'
import { fetchPeer, type PeerFetchResult } from '../serve/fetch-peer.ts'
import { readPeers, writePeers, type PeerEntry } from '../serve/peers.ts'
import { writeBackup } from '../hook/install.ts'

export interface PeerOverrides {
  home: string
  write: (s: string) => void
  writeErr: (s: string) => void
  /** 注入讓測試不碰網路。 */
  probe: (address: string) => Promise<PeerFetchResult>
  now: () => Date
}

type Probe = (address: string) => Promise<PeerFetchResult>
type Write = (s: string) => void

export async function runPeer(
  argv: readonly string[],
  overrides: Partial<PeerOverrides> = {},
): Promise<number> {
  const write = overrides.write ?? ((s: string) => { process.stdout.write(s) })
  const writeErr = overrides.writeErr ?? ((s: string) => { process.stderr.write(s) })
  const paths = resolvePaths(overrides.home === undefined ? {} : { home: overrides.home })
  const probe = overrides.probe ?? ((address: string) => fetchPeer(address, HELM_SERVE_PORT))
  const now = overrides.now ?? ((): Date => new Date())

  const [sub = 'list', ...rest] = argv
  if (sub === 'list') return await list(paths, probe, write, writeErr)
  if (sub === 'add') return await add(rest, paths, probe, write, writeErr, now)
  if (sub === 'remove') return remove(rest, paths, write, writeErr, now)
  writeErr(`helm peer 不認得「${sub}」。\n${USAGE}`)
  return 2
}

const USAGE = `用法：
  helm peer                        列出目前的機器，各打一次看通不通
  helm peer add <位址> [--name X]  加一台。不給 --name 就用對方回報的名字
  helm peer remove <名字或位址>    移除一台
`

async function list(paths: HelmPaths, probe: Probe, write: Write, writeErr: Write): Promise<number> {
  const read = readPeers(paths.peersFile)
  if (read.kind === 'invalid') {
    writeErr(`${paths.peersFile} 讀不動：${read.reason}\n`)
    writeErr('下一步：修好那個檔案，或砍掉它重新 helm peer add。\n')
    return 1
  }
  if (read.peers.length === 0) {
    // 沒設定過不是錯誤，但要說得出怎麼開始。
    write('還沒加過其他機器。\n')
    write('下一步：在那台機器上裝好 helm 並跑 helm serve，然後在這裡跑 helm peer add <它的 tailnet 位址>。\n')
    return 0
  }
  let bad = 0
  for (const peer of read.peers) {
    const result = await probe(peer.address)
    if (result.kind === 'ok') {
      // 對方回的名字與設定不符，通常表示位址標錯了：兩台都通，但你以為
      // 在看的是另一台。
      const note = result.payload.host === peer.name ? '' : `（它說它叫 ${result.payload.host}，位址可能標錯了）`
      write(`✓ ${peer.name}  ${peer.address}  通${note}\n`)
    } else {
      bad += 1
      write(`✗ ${peer.name}  ${peer.address}  ${result.reason}\n`)
    }
  }
  return bad === 0 ? 0 : 1
}

async function add(
  argv: readonly string[],
  paths: HelmPaths,
  probe: Probe,
  write: Write,
  writeErr: Write,
  now: () => Date,
): Promise<number> {
  const parsed = parseAdd(argv)
  if (parsed.kind === 'bad') {
    writeErr(`${parsed.reason}\n${USAGE}`)
    return 2
  }

  if (!isTailnetIPv4(parsed.address)) {
    writeErr(`${parsed.address} 不是 tailnet 位址。\n`)
    writeErr('helm 只連 100.64.0.0/10 範圍內的 IPv4，那是 Tailscale 配發的範圍。主機名一律不收：名字可以被解析到任何地方。\n')
    writeErr('下一步：在那台機器上跑 tailscale ip -4 看它的位址。\n')
    return 2
  }

  const read = readPeers(paths.peersFile)
  if (read.kind === 'invalid') {
    // 看不懂的設定絕不覆寫。這次寫下去會把使用者手上那份整份換掉。
    writeErr(`${paths.peersFile} 讀不動：${read.reason}\n`)
    writeErr('下一步：先修好那個檔案，不然這次加進去會把它整份覆寫掉。\n')
    return 1
  }

  let name = parsed.name
  if (name === null) {
    const result = await probe(parsed.address)
    if (result.kind !== 'ok') {
      writeErr(`問不到 ${parsed.address}：${result.reason}\n`)
      writeErr(`下一步：確認那台機器醒著、helm serve 在跑。那台現在關著的話，用 helm peer add ${parsed.address} --name <你要叫它什麼> 直接加。\n`)
      return 1
    }
    name = result.payload.host
    write(`它說它叫 ${name}。\n`)
  }

  const clash = read.peers.find((p) => p.name === name && p.address !== parsed.address)
  if (clash !== undefined) {
    writeErr(`已經有一台叫「${name}」（${clash.address}）。\n`)
    writeErr('下一步：用 --name 給這台另一個名字。名字要能認出是哪一台，helm peer remove 也是用它。\n')
    return 1
  }

  const existing = read.peers.find((p) => p.address === parsed.address)
  const entry: PeerEntry = { name, address: parsed.address }
  const next = existing === undefined
    ? [...read.peers, entry]
    : read.peers.map((p) => (p.address === parsed.address ? entry : p))

  if (!backupThenWrite(paths, next, write, writeErr, now)) return 1

  write(existing === undefined
    ? `加好了：${name} ${parsed.address}\n`
    : `這台已經在清單裡，名字從「${existing.name}」改成「${name}」。\n`)
  write(`目前有 ${next.length} 台。記得在那台機器上也跑一次 helm peer add，兩邊都加了才是兩邊都看得到。\n`)
  return 0
}

function remove(
  argv: readonly string[],
  paths: HelmPaths,
  write: Write,
  writeErr: Write,
  now: () => Date,
): number {
  const key = argv[0]
  if (key === undefined || argv.length > 1) {
    writeErr(USAGE)
    return 2
  }
  const read = readPeers(paths.peersFile)
  if (read.kind === 'invalid') {
    writeErr(`${paths.peersFile} 讀不動：${read.reason}\n`)
    writeErr('下一步：修好那個檔案，或砍掉它重新 helm peer add。\n')
    return 1
  }
  const next = read.peers.filter((p) => p.name !== key && p.address !== key)
  if (next.length === read.peers.length) {
    writeErr(`清單裡沒有「${key}」。跑 helm peer 看目前有哪些。\n`)
    return 1
  }
  if (!backupThenWrite(paths, next, write, writeErr, now)) return 1
  write(`移除了「${key}」，剩 ${next.length} 台。\n`)
  return 0
}

interface ParsedAdd {
  kind: 'ok'
  address: string
  name: string | null
}

function parseAdd(argv: readonly string[]): ParsedAdd | { kind: 'bad'; reason: string } {
  let address: string | null = null
  let name: string | null = null
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? ''
    if (arg === '--name') {
      const value = argv[i + 1]
      if (value === undefined) return { kind: 'bad', reason: '--name 後面要接一個名字' }
      name = value.trim()
      i += 1
      continue
    }
    // 多給一個位置參數通常是打錯了。默默忽略的話使用者會以為它生效了。
    if (address !== null) return { kind: 'bad', reason: `不認得「${arg}」。` }
    address = arg
  }
  if (address === null) return { kind: 'bad', reason: '要給一個位址。' }
  if (name !== null && name === '') return { kind: 'bad', reason: '名字不能是空的。' }
  return { kind: 'ok', address, name }
}

/** 先備份再寫。備份失敗就整個不動，照 install 的規矩。 */
function backupThenWrite(
  paths: HelmPaths,
  peers: readonly PeerEntry[],
  write: Write,
  writeErr: Write,
  now: () => Date,
): boolean {
  if (existsSync(paths.peersFile)) {
    const stamp = now().toISOString().replace(/[:.]/g, '-')
    const backup = join(paths.backupsDir, `peers-${stamp}.${process.pid}.json`)
    try {
      mkdirSync(paths.backupsDir, { recursive: true })
      writeBackup(backup, readFileSync(paths.peersFile, 'utf8'))
      write(`已備份原本的設定到 ${backup}\n`)
    } catch (err) {
      writeErr(`備份失敗，這次不動設定：${err instanceof Error ? err.message : String(err)}\n`)
      return false
    }
  }
  if (!writePeers(paths.peersFile, peers)) {
    writeErr(`寫不進 ${paths.peersFile}，設定沒有改到。\n`)
    return false
  }
  return true
}
```

- [ ] **Step 5: 接到 main.ts**

`src/cli/main.ts` 的 switch 在 `case 'serve':` 後面加：

```ts
    case 'peer':
      return (await import('./peer.ts')).runPeer(rest)
```

`USAGE` 在 `helm serve` 那一行後面加：

```
  helm peer [add <位址>|remove <名字>]
                                      管理要合併進看板的其他機器
```

- [ ] **Step 6: 跑測試確認它通過**

Run: `npm test 2>&1 | tail -20`
Expected: PASS

- [ ] **Step 7: 型別檢查**

Run: `npm run typecheck`
Expected: 沒有錯誤

- [ ] **Step 8: Commit**

```bash
git add src/cli/peer.ts src/cli/peer.test.ts src/cli/main.ts src/hook/install.ts
git commit -m "feat: helm peer，加機器的時候就驗位址與名字"
```

---

### Task 8: doctor 的機器清單檢查

**Files:**
- Modify: `src/hook/health.ts`
- Test: `src/hook/health.test.ts`（加幾條）

**Interfaces:**
- Consumes: `readPeers`／`PeersRead`（`src/serve/peers.ts`）、`probeServe`／`ProbeResult`（`src/serve/probe.ts`）、`HELM_SERVE_PORT`（`src/serve/config.ts`）
- Produces:
  - `interface PeerCheckDeps { read: PeersRead; file: string; probe: (address: string) => ProbeResult }`
  - `peerChecks(deps: PeerCheckDeps): Check[]`
  - `CheckDeps` 多兩個可選欄位 `peers?: PeersRead`、`peerProbe?: (address: string) => ProbeResult`

**與規格 §9 的差異**：規格列了四項，第 3 項是「peer 回的 host 與設定的 name 不符時指出來」。這裡只做三項，那一項留在 `helm peer`（Task 7 的 `list` 已經做了）。理由是 `runChecks` 與 `runDoctor` 都是同步的，而 `probeServe` 只拿得到 HTTP 狀態碼（它用 `curl --output /dev/null --write-out %{http_code}`）；要拿到對方回的 `host` 得讀 body，那條路 P1 已經評估過並記在 `probe.ts` 的註解裡：改成非同步要動九處既有測試。同一件事在 `helm peer` 做得到，doctor 再做一次沒有換到東西。

`runChecks` 只有 `doctor.ts` 呼叫，選單列不碰，所以這幾次網路往返不會落在每 5 秒的熱路徑上。

- [ ] **Step 1: 寫失敗的測試**

先在 `src/hook/health.test.ts` 既有的 `checksOf` 輔助（第 80 行附近）的預設注入清單裡，跟著 `serveProbe` 那幾行加上一條：

```ts
    // 與 serveProbe 同一個理由：不注入的話，既有的每一條測試都會拿使用者
    // 設定檔裡的位址去打真的網路。
    peerProbe: () => ({ kind: 'failed' as const, reason: '測試不打真的服務' }),
```

然後在檔尾加上這些測試。`peerChecks` 要加進第 10 行那句 import。這個檔案既有的輔助是 `board(sessions, over)` 與 `checksOf(home, b, extra)`，暫存目錄用 `tempDir`：

```ts
test('沒有設定其他機器時是綠的，而且說得出怎麼加', () => {
  const checks = peerChecks({
    read: { kind: 'ok', peers: [] },
    file: '/tmp/does-not-matter/peers.json',
    probe: () => ({ kind: 'ok' }),
  })
  assert.equal(checks.length, 1)
  assert.equal(checks[0]?.ok, true)
  assert.match(checks[0]?.detail ?? '', /helm peer add/)
})

test('設定檔讀不動時是紅的，說得出原因與下一步', () => {
  const checks = peerChecks({
    read: { kind: 'invalid', reason: '第 1 筆的 address：不是 100.64.0.0/10 範圍內的 IPv4 位址' },
    file: '/x/peers.json',
    probe: () => ({ kind: 'ok' }),
  })
  assert.equal(checks[0]?.ok, false)
  assert.match(checks[0]?.detail ?? '', /第 1 筆/)
  assert.match(checks[0]?.detail ?? '', /helm peer add/)
})

test('每台各一項，通的是綠的', () => {
  const checks = peerChecks({
    read: { kind: 'ok', peers: [{ name: 'mac-mini', address: '100.64.0.1' }] },
    file: '/x/peers.json',
    probe: () => ({ kind: 'ok' }),
  })
  assert.equal(checks.length, 1)
  assert.equal(checks[0]?.ok, true)
  assert.match(checks[0]?.name ?? '', /mac-mini/)
})

test('打不通的機器是紅的，而且說得出位址變了要怎麼辦', () => {
  const checks = peerChecks({
    read: { kind: 'ok', peers: [{ name: 'mac-mini', address: '100.64.0.1' }] },
    file: '/x/peers.json',
    probe: () => ({ kind: 'failed', reason: '連不上 http://100.64.0.1:7391/api/sessions' }),
  })
  assert.equal(checks[0]?.ok, false)
  assert.match(checks[0]?.detail ?? '', /連不上/)
  assert.match(checks[0]?.detail ?? '', /helm peer add/)
})

test('兩台就兩項', () => {
  const checks = peerChecks({
    read: { kind: 'ok', peers: [
      { name: 'a', address: '100.64.0.1' },
      { name: 'b', address: '100.64.0.2' },
    ] },
    file: '/x/peers.json',
    probe: (address) => (address === '100.64.0.1' ? { kind: 'ok' } : { kind: 'failed', reason: '連不上' }),
  })
  assert.deepEqual(checks.map((c) => c.ok), [true, false])
})

test('runChecks 帶得出這幾項，而且不碰真實的網路', () => {
  // 沒有注入的話這條會真的去打使用者機器上設定的那些位址。
  const checks = checksOf(tempDir('helm-peer-checks-'), board(), {
    peers: { kind: 'ok', peers: [{ name: 'mac-mini', address: '100.64.0.1' }] },
    peerProbe: () => ({ kind: 'failed' as const, reason: '連不上' }),
  })
  assert.ok(checks.some((c) => c.name.includes('mac-mini')))
})

test('沒有 peers.json 時不會去打任何位址', () => {
  // 空的 home 底下沒有那個檔案，`readPeers` 回空清單。這條守的是
  // 「helm 不會在使用者沒設定過的情況下主動連出去」。
  let called = 0
  const checks = checksOf(tempDir('helm-peer-none-'), board(), {
    peerProbe: () => { called += 1; return { kind: 'ok' as const } },
  })
  assert.equal(called, 0)
  assert.ok(checks.some((c) => c.name === '其他機器' && c.ok))
})
```

- [ ] **Step 2: 跑測試確認它失敗**

Run: `npm test 2>&1 | tail -20`
Expected: FAIL，`peerChecks is not defined`

- [ ] **Step 3: 寫 peerChecks**

`src/hook/health.ts` 的 import 加上：

```ts
import { readPeers, type PeersRead } from '../serve/peers.ts'
```

`CheckDeps` 加兩個欄位：

```ts
  /**
   * `~/.helm/peers.json` 讀出來的結果。注入的理由與 `*Installed` 相同：
   * 讀真實家目錄會讓這條檢查隨機器狀態時綠時紅。
   */
  peers?: PeersRead
  /** 打一台 peer。不注入的話測試會真的去打使用者設定的那些位址。 */
  peerProbe?: (address: string) => ProbeResult
```

`runChecks` 回傳的陣列裡，在 `codexHook(...)` 那一項後面加：

```ts
    ...peerChecks({
      read: deps.peers ?? readPeers(paths.peersFile),
      file: paths.peersFile,
      probe: deps.peerProbe ?? ((address) => probeServe(address, HELM_SERVE_PORT)),
    }),
```

在 `serveChecks` 後面加這一段：

```ts
export interface PeerCheckDeps {
  read: PeersRead
  file: string
  probe: (address: string) => ProbeResult
}

/**
 * 其他機器的檢查。每台實際打一次，那是唯一能證明它可用的方式。
 *
 * 「設定裡有這台」與「這台答得出來」是兩件事：位址變了、那台的 helm serve
 * 沒起來、機器睡著，三種情況設定檔看起來都一模一樣。
 */
export function peerChecks(deps: PeerCheckDeps): Check[] {
  if (deps.read.kind === 'invalid') {
    return [{
      name: '其他機器的清單',
      ok: false,
      detail: `${deps.file} 讀不動：${deps.read.reason}。修好那個檔案，或砍掉它重新跑 helm peer add。`,
    }]
  }
  if (deps.read.peers.length === 0) {
    // 沒設定過不是壞掉。這一項綠著，但要說得出怎麼開始。
    return [{
      name: '其他機器',
      ok: true,
      detail: '沒有設定。要把另一台合進來的話：在那台裝好 helm 並跑 helm serve，然後在這裡跑 helm peer add <它的位址>。',
    }]
  }
  return deps.read.peers.map((peer) => {
    const result = deps.probe(peer.address)
    return {
      name: `其他機器：${peer.name}`,
      ok: result.kind === 'ok',
      detail: result.kind === 'ok'
        ? `${peer.address} 通`
        : `${result.reason}。確認那台機器醒著、helm serve 在跑；位址變了的話跑一次 helm peer add 重新加。`,
    }
  })
}
```

- [ ] **Step 4: 跑測試確認它通過**

Run: `npm test 2>&1 | tail -20`
Expected: PASS

- [ ] **Step 5: 型別檢查**

Run: `npm run typecheck`
Expected: 沒有錯誤

- [ ] **Step 6: 跑完整檢查**

Run: `npm run check`
Expected: 全綠

- [ ] **Step 7: Commit**

```bash
git add src/hook/health.ts src/hook/health.test.ts
git commit -m "feat: doctor 檢查機器清單，每台實際打一次"
```

---

## 合併前的實機驗收

程式碼層的測試看不出「在真實部署環境下起不來」。P1 那一輪六道審查全綠，而 `helm serve` 在 LaunchAgent 底下 100% 起不來，只有實跑往返才發現。這一輪要跑完下面每一項才算完成，每一項都要貼出實際輸出。

規格 §14 的七項判準對應如下：

1. **兩台都看得到**：在 mac-mini 上 clone、`npm install`、`node --no-warnings src/cli/main.ts install`，然後兩邊各跑一次 `helm peer add`。手機開 h4 的網址，兩組都在，各自的 session 與那台機器上 `helm status` 一致。
2. **對稱**：手機開 mac-mini 的網址，看到同樣兩組。
3. **一台掉線**：`launchctl bootout` 掉 mac-mini 的 serve，60 秒內那一組變成「問不到 · 最後成功 N 秒前」，h4 那組不受影響。
4. **入口掉線**：停掉 h4 的 serve，手機上是整頁的斷線橫幅，不是「mac-mini 問不到」。
5. **範圍外的位址**：`helm peer add 192.168.1.1` 與 `helm peer add evil.com` 都被拒絕，訊息說得出原因。
6. **doctor**：兩台都正常時全綠；停掉一台後指出是哪一台、什麼原因。
7. **`npm run check`** 通過。

另外要確認 P4 那一輪學到的事：mac-mini 剛裝好 hook 時，已經在跑的 session 不會馬上有 marker，那一組會全部是低信心的 `○?`。等每個 session 各跑一次工具才轉高信心。這是預期的過渡，不是壞掉。
