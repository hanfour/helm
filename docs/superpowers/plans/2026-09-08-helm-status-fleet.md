# helm status 的機器維度 實作計畫

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `helm status` 在有設定 peer 時顯示全部機器的 session，本機資料照舊自己算，peer 那段從本機 `helm serve` 拿。

**Architecture:** 分三層改。serve 那層加一條「刷新並等本輪完成」的路徑，並讓回應層接得住非同步。呈現那層把畫一列與統計的邏輯抽出來，讓本機的 `Board` 與 peer 的 `FleetPayload` 走同一條路。CLI 那層保留現有的 `collectStatus`，另外抓 peer 並在拿不到時退回只顯示本機。

**Tech Stack:** Node 24、TypeScript 直接執行（無 build step）、`node --test`、zod

**Spec:** `docs/superpowers/specs/2026-09-08-helm-status-fleet-design.md`

## Global Constraints

- 不新增任何 npm 依賴
- 註解一律用繁體中文
- 測試絕不碰真實家目錄：跑測試時 `HELM_NO_REAL_PREFS=1`；fixture 寫 `/private/var/tmp` 不寫 `/tmp`
- `src/hook/record.mjs` 必須維持沒有任何 import（這次不碰它）
- 單檔 200 到 400 行為常態、800 行為上限；函式少於 50 行
- 測試裡的 fetch 一律注入，不能打到真實服務
- **不綁 loopback**。規格 §3.5 量過：loopback 與 tailnet 的傳輸中位數都是 3.0 毫秒，綁它買不到效能還會讓舊版 serve 連不上
- **本機資料一律來自 `collectStatus`，不從 fleet 還原**。規格 §3.1：`toPayload` 丟掉 `path`、`cwd`、`pid`、`prDegraded`
- 全部的退回路徑離開碼都是 0

## File Structure

| 檔案 | 這次的責任 |
|---|---|
| `src/serve/peer-cache.ts` | `refreshIfStale` 回傳本輪相關的 promise，讓呼叫端能只等這一輪 |
| `src/serve/server.ts` | 解析 `?wait=1`、`respondJson` 接得住 Promise |
| `src/cli/serve.ts` | `fleet()` 收 wait 參數，等完重新取時間再收集 self |
| `src/render/sanitize.ts` | 新檔。把外來字串裡的控制字元換掉，只給終端機用 |
| `src/render/rows.ts` | 新檔。最小呈現型別，加上畫一列與統計的共用邏輯 |
| `src/render/table.ts` | 改成呼叫 `rows.ts` 的共用邏輯，對外行為不變 |
| `src/cli/fleet-source.ts` | 新檔。打本機 serve 拿 peer，含逾時、大小上限、zod 驗證 |
| `src/cli/status.ts` | `runStatus` 改非同步，接上 peer 與退回 |
| `src/cli/main.ts` | 入口不用改（已經 `return await import(...)`），但要確認 |

`src/render/table.ts` 現在 252 行，抽出共用邏輯之後會變短。新增的兩個 render 檔各自單一責任，符合這個專案「多個小檔」的規矩。

---

### Task 1: `refreshIfStale` 回傳本輪的 promise

**Files:**
- Modify: `src/serve/peer-cache.ts`（`PeerCache` 介面第 26-39 行、`start` 第 107-120 行、`refreshIfStale` 第 127-146 行）
- Test: `src/serve/peer-cache.test.ts`

**Interfaces:**
- Produces: `refreshIfStale(peers: readonly PeerEntry[], now: number): readonly Promise<void>[]`，回傳的是「這一輪之後，這些機器身上還沒結束的抓取」，包含這一輪新排的與先前已經在跑的

現在的 `settled()` 是 `while (pending.size > 0) await ...`，會連別人在等待期間排進來的工作一起等。手機頁面每 5 秒輪詢一次，CLI 等待的兩秒內頁面會排新的進去，於是 CLI 沒有上界。`settled()` 保留給測試用，不要刪。

- [ ] **Step 1: 寫失敗測試**

在 `src/serve/peer-cache.test.ts` 最後加：

```ts
test('refreshIfStale 回傳本輪相關的 promise，不含之後才排進來的', async () => {
  // 這是 CLI 等待的上界所在。settled() 會等到 pending 真的空掉，所以頁面
  // 在 CLI 等待期間排進來的工作會把 CLI 一起拖著。
  const gate: Array<() => void> = []
  const cache = createPeerCache({
    fetch: () => new Promise<PeerFetchResult>((resolve) => {
      gate.push(() => { resolve({ kind: 'ok', payload: PAYLOAD }) })
    }),
    now: () => 1_000,
  })

  const first = cache.refreshIfStale([{ name: 'a', address: '100.64.0.1' }], 1_000)
  assert.equal(first.length, 1)

  // 另一台在第一輪之後才被加進清單，等同頁面在 CLI 等待期間排進新的。
  cache.refreshIfStale(
    [{ name: 'a', address: '100.64.0.1' }, { name: 'b', address: '100.64.0.2' }],
    1_000,
  )
  assert.equal(cache.pendingCount(), 2)

  // 只放行第一台，等第一輪回傳的那一組。第二台仍然卡著。
  gate[0]?.()
  await Promise.allSettled(first)
  assert.equal(cache.pendingCount(), 1)

  gate[1]?.()
  await cache.settled()
})

test('已經在跑的抓取也會出現在回傳裡', async () => {
  // 頁面剛排了一個，CLI 接著進來。CLI 要等的是那份資料變新，不是「我這輪
  // 有沒有排到東西」，所以已經在跑的那個也算本輪相關。
  const gate: Array<() => void> = []
  const cache = createPeerCache({
    fetch: () => new Promise<PeerFetchResult>((resolve) => {
      gate.push(() => { resolve({ kind: 'ok', payload: PAYLOAD }) })
    }),
    now: () => 1_000,
  })
  const peers = [{ name: 'a', address: '100.64.0.1' }]

  const page = cache.refreshIfStale(peers, 1_000)
  assert.equal(page.length, 1)

  // 同一輪內再問一次：不會重複排（inFlight 擋著），但仍要拿得到那個 promise。
  const cli = cache.refreshIfStale(peers, 1_000)
  assert.equal(cli.length, 1)
  assert.equal(cache.pendingCount(), 1)

  gate[0]?.()
  await Promise.allSettled(cli)
  assert.equal(cache.pendingCount(), 0)
})
```

- [ ] **Step 2: 跑測試確認失敗**

```bash
HELM_NO_REAL_PREFS=1 node --test src/serve/peer-cache.test.ts
```

預期：兩條都失敗，因為 `refreshIfStale` 現在回 `void`，`first.length` 讀不到。

- [ ] **Step 3: 改成按位址追蹤進行中的抓取**

`src/serve/peer-cache.ts`。把 `inFlight` 從 `Set<string>` 換成 `Map<string, Promise<void>>`，這樣同一個位址正在跑的 promise 拿得回來：

```ts
  // 進行中的請求，位址對到那個還沒結束的 promise。用 Map 不用 Set 是因為
  // 呼叫端要能拿到「這台正在跑的那一個」來等：一次性的 CLI 指令要等的是
  // 資料變新，不是自己這一輪有沒有排到東西。
  const inFlight = new Map<string, Promise<void>>()
```

`start` 改成回傳那個 promise 並登記進 `inFlight`：

```ts
  function start(address: string, at: number): Promise<void> {
    // 發出請求的當下就記。重複請求由 `inFlight` 擋，所以早記不會讓請求堆疊。
    mark(address, at)
    const done = attempt(address)
      .catch((err: unknown) => {
        // `attempt` 已經把抓取本身的失敗轉成結果了，走到這裡表示記錄那一步壞了。
        report(`helm serve 記不下 ${address} 的抓取結果：${messageOf(err)}\n`)
      })
      .finally(() => { inFlight.delete(address) })
    inFlight.set(address, done)
    pending.add(done)
    // 結束時把自己移出追蹤。上面已經接住錯誤，這條鏈不會再 reject。
    void done.then(() => { pending.delete(done) })
    return done
  }
```

- [ ] **Step 4: `refreshIfStale` 回傳本輪相關的 promise**

同檔，把 `refreshIfStale` 改成：

```ts
    refreshIfStale(peers, now) {
      listed = new Set(peers.map((p) => p.address))
      // 使用者跑過 `helm peer remove` 之後，那台的快取要跟著走，否則
      // 它會一直留在記憶體裡，而且重新加回來時看到的是一份舊資料。
      table = new Map([...table].filter(([address]) => listed.has(address)))

      const round: Promise<void>[] = []
      for (const peer of peers) {
        const running = inFlight.get(peer.address)
        if (running !== undefined) {
          // 已經在跑的也算本輪相關：等它結束就是等這台的資料變新。
          round.push(running)
          continue
        }
        const snap = table.get(peer.address)
        // 沒有 snapshot 就一定抓。不要拿 `triedAt` 的預設值 0 去比時間差：
        // 那是「從沒抓過」的哨兵值，不是一個真的時刻，而 `now` 剛好接近 0 時
        // （測試裡很常見）那台機器會被判定成「才剛抓過」而永遠不被刷新。
        //
        // `Math.abs` 是為了時鐘倒退：差值變負的話，只比較大小同樣會判定成
        // 才剛抓過。`remote/cache.ts` 的 `shouldRefresh` 是同一個處理。
        if (snap !== undefined && Math.abs(now - snap.triedAt) < POLL_MS) continue

        round.push(start(peer.address, now))
      }
      return round
    },
```

介面宣告（第 29 行）跟著改：

```ts
  /**
   * 該刷新的就在背景抓，不等抓完。順便把已經不在清單裡的機器清掉。
   *
   * 回傳這一輪與這些機器相關、還沒結束的抓取。呼叫端要等資料變新時只等
   * 這一組，不要用 `settled()`：那個會等到 pending 真的空掉，包含別人在
   * 等待期間排進來的，於是沒有上界。
   */
  refreshIfStale(peers: readonly PeerEntry[], now: number): readonly Promise<void>[]
```

- [ ] **Step 5: 跑測試確認通過**

```bash
HELM_NO_REAL_PREFS=1 node --test src/serve/peer-cache.test.ts
npm run typecheck
```

預期：全綠，typecheck exit 0。既有的測試不用改，因為它們忽略回傳值。

- [ ] **Step 6: Commit**

```bash
git add src/serve/peer-cache.ts src/serve/peer-cache.test.ts
git commit -m "feat: refreshIfStale 回傳本輪相關的 promise

一次性的 CLI 指令要等 peer 資料變新，但 settled() 會等到 pending 真的
空掉，包含手機頁面在等待期間排進來的工作，所以沒有上界。改成回傳這一輪
與這些機器相關的 promise，呼叫端只等那一組。

inFlight 從 Set 換成 Map：已經在跑的那個也要拿得回來，因為呼叫端要等的
是資料變新，不是自己這輪有沒有排到東西。"
```

---

### Task 2: `/api/fleet?wait=1` 與非同步的回應層

**Files:**
- Modify: `src/serve/server.ts`（`respondJson` 第 77-90 行、`ServerDeps.fleet`、`FLEET_PATH` 那段路由）
- Modify: `src/cli/serve.ts`（`fleet()` 第 92 行起）
- Test: `src/serve/server.test.ts`、`src/cli/serve.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `refreshIfStale(peers, now): readonly Promise<void>[]`
- Produces: `ServerDeps.fleet: (wait: boolean) => MergedPayload | Promise<MergedPayload>`

三件事一起改，因為它們在同一條路徑上：路由要解析 `?wait=1`、`respondJson` 現在是同步的 `JSON.stringify(build())`（`build` 回 Promise 會序列化成 `{}`）、`fleet()` 一開始就固定 `now` 而等完之後那個值已經舊了。

- [ ] **Step 1: 寫失敗測試**

`src/cli/serve.test.ts` 加：

```ts
test('wait 為 true 時等本輪抓取完成才回應', async () => {
  // 一次性的 CLI 指令拿到 60 秒以上的舊快取會顯示「問不到」，而那台其實好好的。
  let release: (() => void) | null = null
  const slow = () => new Promise<PeerFetchResult>((resolve) => {
    release = () => { resolve({ kind: 'ok', payload: peerPayload('mac-mini') }) }
  })
  const deps = serveDeps({ fetch: slow, peers: [{ name: 'mac-mini', address: '100.64.0.1' }] })

  const answered = deps.fleet(true)
  // 還沒放行，回應不該回來。
  assert.equal(release === null, false)
  release?.()
  const merged = await answered

  const peer = merged.machines.find((m) => !m.self)
  assert.equal(peer?.state, 'ok')
})

test('wait 為 false 時不等，立刻回手上那份', async () => {
  // 頁面每 5 秒輪詢，拿到舊的沒關係，下一輪就新了。這條路不能被拖慢。
  const never = () => new Promise<PeerFetchResult>(() => {})
  const deps = serveDeps({ fetch: never, peers: [{ name: 'mac-mini', address: '100.64.0.1' }] })

  const merged = await deps.fleet(false)
  const peer = merged.machines.find((m) => !m.self)
  // 從沒問到過：不是 ok，也還沒有「最後成功」。
  assert.equal(peer?.state, 'unreachable')
  assert.equal(peer?.lastOkAt, null)
})

test('等完之後用新的時刻算年齡，不是等待前那個', async () => {
  // 等兩秒之後還用舊的 now，先完成的 peer 年齡會少算甚至被 clamp 成 0，
  // 而本機那組標著 ageMs 0 卻是等待前收集的，不是回應當下的。
  const clock = { v: 1_000 }
  let release: (() => void) | null = null
  const slow = () => new Promise<PeerFetchResult>((resolve) => {
    release = () => { resolve({ kind: 'ok', payload: peerPayload('mac-mini') }) }
  })
  const deps = serveDeps({
    fetch: slow,
    peers: [{ name: 'mac-mini', address: '100.64.0.1' }],
    now: () => clock.v,
  })

  const answered = deps.fleet(true)
  clock.v = 3_500          // 等待期間時間走了 2.5 秒
  release?.()
  const merged = await answered

  assert.equal(merged.generatedAt, 3_500)
})
```

`serveDeps` 這個 helper 如果 `serve.test.ts` 還沒有，就照該檔既有的組裝方式寫一個，接受 `fetch`、`peers`、`now` 三個覆寫。`peerPayload(host)` 回一個最小的 `FleetPayload`（`{ host, generatedAt: 0, projects: [], adapterFailures: [], invalid: 0, prefsHealth: 'ok' }`）。

`src/serve/server.test.ts` 加：

```ts
test('/api/fleet?wait=1 會把 wait 傳給 fleet', async () => {
  const seen: boolean[] = []
  const server = createHelmServer(serverDeps({
    fleet: (wait: boolean) => { seen.push(wait); return MERGED },
  }))
  await request(server, '/api/fleet?wait=1')
  await request(server, '/api/fleet')
  assert.deepEqual(seen, [true, false])
})

test('fleet 回 Promise 時序列化的是它解出來的值，不是 {}', async () => {
  // respondJson 原本是同步的 JSON.stringify(build())，build 回 Promise
  // 會序列化成 {}，而且 rejection 不在那個同步 catch 的保護範圍內。
  const server = createHelmServer(serverDeps({
    fleet: () => Promise.resolve(MERGED),
  }))
  const res = await request(server, '/api/fleet?wait=1')
  assert.equal(res.status, 200)
  assert.equal(JSON.parse(res.body).machines.length, MERGED.machines.length)
})

test('fleet 的 Promise reject 時回 500 而不是讓行程掛掉', async () => {
  const server = createHelmServer(serverDeps({
    fleet: () => Promise.reject(new Error('組不出來')),
  }))
  const res = await request(server, '/api/fleet?wait=1')
  assert.equal(res.status, 500)
  assert.match(res.body, /helm 組不出這份看板：組不出來/u)
})
```

`serverDeps` 與 `request` 照 `server.test.ts` 既有的寫法，`MERGED` 是一份最小的 `MergedPayload`。

- [ ] **Step 2: 跑測試確認失敗**

```bash
HELM_NO_REAL_PREFS=1 node --test src/serve/server.test.ts src/cli/serve.test.ts
```

預期：新加的都失敗。`fleet` 現在不收參數，`respondJson` 也接不住 Promise。

- [ ] **Step 3: `respondJson` 改成接得住 Promise**

`src/serve/server.ts`：

```ts
async function respondJson(
  res: ServerResponse,
  build: () => unknown | Promise<unknown>,
  errorPrefix: string,
): Promise<void> {
  let body: string
  try {
    // await 對同步的值是 no-op，所以兩種 build 走同一條路。
    body = JSON.stringify(await build())
  } catch (err) {
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    res.end(`${errorPrefix}${err instanceof Error ? err.message : String(err)}\n`)
    return
  }
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}
```

兩處呼叫端改成 `void respondJson(...)`。**不要把 `createServer` 的回呼整個改成 async**：那條路上的 rejection 沒有人接，而這是一個 24 小時常駐的行程，一個 unhandled rejection 足以讓 Node 把它結束掉。`respondJson` 內部已經把全部錯誤轉成 500，所以 `void` 是安全的。

- [ ] **Step 4: 路由解析 `?wait=1`**

同檔，`FLEET_PATH` 那段：

```ts
    if (path === FLEET_PATH) {
      // 只認 `wait=1`。多一個值就多一個要解釋的行為，而這個參數只有一個
      // 用途：一次性的 CLI 指令要等資料變新。
      const wait = new URLSearchParams((req.url ?? '').split('?')[1] ?? '').get('wait') === '1'
      // `deps.fleet()` 丟例外表示連組出一份 payload 都失敗了，那與「某一台
      // 算不出來」不同：後者由 `mergeFleet` 標在那一台上，整份仍然回 200，
      // 走不到這個 catch。
      void respondJson(res, () => deps.fleet(wait), 'helm 組不出這份看板：')
      return
    }
```

`ServerDeps.fleet` 的型別改成：

```ts
  /**
   * 合併好的多機看板。
   *
   * `wait` 為 true 時等本輪的 peer 抓取完成才回應，給一次性的 CLI 指令用；
   * false 是頁面走的那條，立刻回手上那份。
   *
   * 必填。做成可選的話，「忘了接線」會變成一個空白的頁面而不是一個編不過的
   * 專案，而 `npm test` 不檢查型別，那種漏接不會有任何一條測試抓得到。
   */
  fleet: (wait: boolean) => MergedPayload | Promise<MergedPayload>
```

- [ ] **Step 5: `fleet()` 收 wait 並在等完之後重新取時間**

`src/cli/serve.ts` 的 `fleet`：

```ts
  const fleet = async (wait: boolean): Promise<MergedPayload> => {
    // 每次請求重讀。這個檔案只有幾百 bytes，換到的是 `helm peer add` 之後
    // 不必重啟服務。
    const read = readPeers(paths.peersFile)
    const peers = read.kind === 'ok' ? read.peers : []
    const round = cache.refreshIfStale(peers, Date.now())
    if (wait) {
      // 只等這一輪。`settled()` 會等到 pending 真的空掉，包含頁面在這段
      // 期間排進來的，那樣就沒有上界了。
      await Promise.allSettled(round)
    }

    // 時間在等待之後才取：等了兩秒還用等待前的值，先完成的 peer 年齡會
    // 少算，而 self 標著 ageMs 0 卻是等待前收集的。self 的收集也放在這裡。
    const now = Date.now()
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
      peersError: read.kind === 'ok' ? null : read.reason,
      now,
    })
  }
```

原本傳給 `mergeFleet` 的參數名照該檔現況對齊，不要改 `mergeFleet` 的介面。

- [ ] **Step 6: 跑測試確認通過**

```bash
HELM_NO_REAL_PREFS=1 node --test src/serve/server.test.ts src/cli/serve.test.ts
npm run typecheck
```

- [ ] **Step 7: 跑全部測試**

```bash
npm test 2>&1 | tail -6
```

預期：全綠。特別看 `serve.test.ts` 那條比對 `/api/fleet` 與 `/api/sessions` 內容一致的測試還在過。

- [ ] **Step 8: Commit**

```bash
git add src/serve/server.ts src/serve/server.test.ts src/cli/serve.ts src/cli/serve.test.ts
git commit -m "feat: /api/fleet?wait=1 等本輪抓取完成才回應

一次性的 CLI 指令拿到 60 秒以上的舊快取會顯示「問不到」，而那台其實
好好的。頁面每 5 秒輪詢不需要這個，所以走不帶參數那條。

respondJson 原本是同步的 JSON.stringify(build())，build 回 Promise 會
序列化成 {}，rejection 也不在那個同步 catch 裡。改成 await，呼叫端用
void：不把 createServer 的回呼改成 async，那條路上的 rejection 沒人接，
而這是 24 小時常駐的行程。

fleet() 的時間改在等待之後才取，並把 self 的收集一起移到那之後：等了
兩秒還用等待前的值，先完成的 peer 年齡會少算，self 標著 ageMs 0 卻是
等待前收集的。"
```

---

### Task 3: 擋掉外來字串裡的控制字元

**Files:**
- Create: `src/render/sanitize.ts`
- Test: `src/render/sanitize.test.ts`

**Interfaces:**
- Produces: `sanitizeForTerminal(text: string): string`

peer 送來的專案名與 session 名會被印進終端機。`payload.ts` 的 schema 只驗它是非空字串，`renderTable` 原樣輸出。裡面的 ESC 可以清畫面、移動游標、改顏色，換行與回車可以偽造出一個看起來像另一台機器的分節。非 200 的原因字串是同一個入口。

這與 P2 §8 記的「另一台機器現在能決定你頁面上的字」是同一件事，換了一個呈現面：頁面有 `esc()` 擋 HTML，終端機沒有對應的東西。

消毒要發生在算寬度之前。`displayWidth`（`src/render/width.ts`）把 ESC 當成寬度 1 的字元算，欄位對齊本來就會被它弄歪。

**測試碼一律用 `\u001b` 這種跳脫寫法，不要在檔案裡放真的控制位元組。**

- [ ] **Step 1: 寫失敗測試**

新檔 `src/render/sanitize.test.ts`：

```ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sanitizeForTerminal } from './sanitize.ts'

test('一般的名字原樣通過', () => {
  assert.equal(sanitizeForTerminal('helm'), 'helm')
  assert.equal(sanitizeForTerminal('我的專案-2'), '我的專案-2')
})

test('ESC 換成可見的替代，不讓它啟動控制序列', () => {
  // \u001b[2J 是清畫面。原樣印出去的話，另一台機器可以決定你終端機的內容。
  assert.equal(sanitizeForTerminal('proj\u001b[2J'), 'proj␛[2J')
})

test('換行與回車換掉，不讓它偽造出新的一行', () => {
  // 換行可以偽造出一個看起來像機器分節的標題。
  assert.equal(sanitizeForTerminal('proj\nmac-mini'), 'proj␊mac-mini')
  assert.equal(sanitizeForTerminal('proj\rmac-mini'), 'proj␍mac-mini')
})

test('tab 也算控制字元，欄位對齊靠 padTo 不靠 tab', () => {
  assert.equal(sanitizeForTerminal('a\tb'), 'a␉b')
})

test('NUL 與 DEL 一律換掉', () => {
  assert.equal(sanitizeForTerminal('a\u0000b'), 'a␀b')
  assert.equal(sanitizeForTerminal('a\u007fb'), 'a␡b')
})

test('C1 那段也擋：單一位元組的 CSI 同樣能啟動序列', () => {
  assert.equal(sanitizeForTerminal('a\u009bb'), 'a␛b')
})

test('emoji 與寬字元不受影響', () => {
  assert.equal(sanitizeForTerminal('📌 專案'), '📌 專案')
})

test('空字串回空字串', () => {
  assert.equal(sanitizeForTerminal(''), '')
})
```

- [ ] **Step 2: 跑測試確認失敗**

```bash
HELM_NO_REAL_PREFS=1 node --test src/render/sanitize.test.ts
```

預期：失敗，`Cannot find module './sanitize.ts'`。

- [ ] **Step 3: 寫實作**

新檔 `src/render/sanitize.ts`：

```ts
/**
 * 把外來字串裡的控制字元換成看得見的替代符號。
 *
 * peer 送來的專案名與 session 名會被印進終端機，而 `payload.ts` 的 schema
 * 只驗它是非空字串。ESC 可以清畫面、移動游標、改顏色，換行與回車可以偽造
 * 出一個看起來像機器分節的標題。這與 P2 §8 記的「另一台機器現在能決定你
 * 頁面上的字」是同一件事，只是換了一個呈現面。
 *
 * 換成 Unicode 的 Control Pictures（U+2400 起）而不是直接刪掉：刪掉會讓
 * 帶控制字元的名字與正常的名字在畫面上分不出來，而前者是有人在試探。
 *
 * 只給終端機用。JSON 那條保留原始值，那是給程式讀的。
 */
export function sanitizeForTerminal(text: string): string {
  return [...text].map(replaceControl).join('')
}

/** U+2400 起是 C0 的圖形化表示，順序與 C0 本身一致，所以可以直接位移。 */
const PICTURES_BASE = 0x2400

function replaceControl(ch: string): string {
  const cp = ch.codePointAt(0)
  if (cp === undefined) return ch
  // C0（含 tab、換行、回車）。欄位對齊靠 `padTo`，不需要 tab。
  if (cp < 0x20) return String.fromCodePoint(PICTURES_BASE + cp)
  // DEL 沒有連號的圖形，U+2421 是它的專屬符號。
  if (cp === 0x7f) return '␡'
  // C1。單一位元組的 CSI（U+009B）同樣能啟動控制序列，而它不在 C0 裡。
  // 這一段沒有對應的圖形，一律用 ESC 的符號表示「這裡有控制字元」。
  if (cp >= 0x80 && cp <= 0x9f) return '␛'
  return ch
}
```

- [ ] **Step 4: 跑測試確認通過**

```bash
HELM_NO_REAL_PREFS=1 node --test src/render/sanitize.test.ts
npm run typecheck
```

- [ ] **Step 5: Commit**

```bash
git add src/render/sanitize.ts src/render/sanitize.test.ts
git commit -m "feat: 擋掉外來字串裡的控制字元

peer 送來的專案名與 session 名會被印進終端機，schema 只驗非空字串。
ESC 可以清畫面、換行可以偽造出一個看起來像機器分節的標題。頁面有
esc() 擋 HTML，終端機一直沒有對應的東西。

換成 Control Pictures 而不是刪掉：刪掉會讓帶控制字元的名字與正常的
名字在畫面上分不出來，而前者是有人在試探。"
```

---

### Task 4: 抽出共用的列與統計

**Files:**
- Create: `src/render/rows.ts`
- Modify: `src/render/table.ts`（把搬走的部分改成 import）
- Test: `src/render/rows.test.ts`（新）、`src/render/table.test.ts`（**一個字都不改**）

**Interfaces:**
- Produces：
  - `interface RowSession { lifecycle: Lifecycle; lifecycleConfidence: Confidence; nativeStatus: NativeStatus | null; idleSince: number | null }`
  - `interface RowProject { name: string; pinned: boolean; lastActivityMs: number; aggregateStatus: StatusKey | null; sessionCount: number; sessions: readonly RowSession[] }`
  - `renderProjectRows(projects: readonly RowProject[], opts: RenderOptions): string`
  - `summaryCounts(projects: readonly RowProject[], opts: RenderOptions): Map<string, number>`

`renderTable` 吃的是整個 `Board`，而 `ProjectView.sessions` 是 `SessionState[]`，帶著 `cwd`、`pid`、`transcriptPath` 這些 `FleetSession` 沒有的欄位。光拿掉 `path` 不足以讓 peer 的資料走同一條路。

而且整個 `renderTable` 還會輸出自己的統計行、警告行、以及「`helm open <專案>` 接續」那句提示，那句對 peer 的專案無效。逐機呼叫它再把字串拼起來會產生三份統計行與三句無效提示。

上面兩個最小型別是查過欄位才定的：`statusOf` 要 `lifecycle`／`nativeStatus`／`idleSince`，`isUnearnedClaim` 與 `confidenceOf` 要 `lifecycleConfidence`，`cellsOf` 要 `name`／`pinned`／`lastActivityMs`／`aggregateStatus`／`sessionCount`。沒有別的了。

**這是重構，對外行為不能變。** `src/render/table.test.ts` 是這件事的守門，一個字都不要改，它要原樣通過。

- [ ] **Step 1: 先確認守門的測試現在是綠的**

```bash
HELM_NO_REAL_PREFS=1 node --test src/render/table.test.ts
```

記下通過的條數，重構後要一樣。

- [ ] **Step 2: 寫 rows.ts 的失敗測試**

新檔 `src/render/rows.test.ts`：

```ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderProjectRows, summaryCounts, type RowProject } from './rows.ts'

const NOW = 1_700_000_000_000
const OPTS = { color: false, nowMs: NOW, all: false }

function proj(over: Partial<RowProject> = {}): RowProject {
  return {
    name: 'proj',
    pinned: false,
    lastActivityMs: NOW - 60_000,
    aggregateStatus: 'busy',
    sessionCount: 1,
    sessions: [{
      lifecycle: 'running', lifecycleConfidence: 'high',
      nativeStatus: 'busy', idleSince: null,
    }],
    ...over,
  }
}

test('只要四個欄位的 session 就畫得出一列', () => {
  // 這是這個檔案存在的理由：peer 送來的 session 沒有 cwd、pid 與
  // transcriptPath，但畫一列不需要那些。
  const out = renderProjectRows([proj()], OPTS)
  assert.match(out, /proj/u)
  assert.match(out, /1 個在跑/u)
})

test('統計用傳進來的 nowMs，不用當下的時鐘', () => {
  // 每台機器有自己的有效時刻（規格 §5.3），統計要各機先分好桶再相加。
  const counts = summaryCounts([proj({
    sessions: [{
      lifecycle: 'running', lifecycleConfidence: 'high',
      nativeStatus: 'idle', idleSince: NOW - 60_000,
    }],
  })], OPTS)
  assert.equal(counts.get('跑完了'), 1)

  const older = summaryCounts([proj({
    sessions: [{
      lifecycle: 'running', lifecycleConfidence: 'high',
      nativeStatus: 'idle', idleSince: NOW - 60_000,
    }],
  })], { ...OPTS, nowMs: NOW + 3_600_000 })
  assert.equal(older.get('跑完了'), undefined)
  assert.equal(older.get('等輸入'), 1)
})

test('低信心的 ended_clean 算成沒有動靜，不算已結束', () => {
  const counts = summaryCounts([proj({
    aggregateStatus: null,
    sessions: [{
      lifecycle: 'ended_clean', lifecycleConfidence: 'low',
      nativeStatus: null, idleSince: null,
    }],
  })], OPTS)
  assert.equal(counts.get('沒有動靜'), 1)
  assert.equal(counts.get('已結束'), undefined)
})
```

- [ ] **Step 3: 跑測試確認失敗**

```bash
HELM_NO_REAL_PREFS=1 node --test src/render/rows.test.ts
```

預期：`Cannot find module './rows.ts'`。

- [ ] **Step 4: 建 rows.ts，把共用的部分搬過去**

新檔 `src/render/rows.ts`。從 `src/render/table.ts` 搬這些過去，內容不改，只改參數型別從 `ProjectView`／`SessionState` 換成 `RowProject`／`RowSession`：`LABEL`、`NOTE`、`NOTE_ORDER`、`MARK_COLUMNS`、`GAP`、`SORT_ORDER`、`statusRank`、`byPinnedThenStatusThenRecent`、`splitFinished`、`cellsOf`、`columnWidths`、`renderRow`、`confidenceOf`、`noteOf`、`summaryLabel`。

檔頭寫清楚它為什麼存在：

```ts
/**
 * 畫一列與算統計的共用邏輯，本機與 peer 都走這裡。
 *
 * 分出來的理由是型別：`renderTable` 吃整個 `Board`，而 `ProjectView.sessions`
 * 是 `SessionState[]`，帶著 `cwd`、`pid`、`transcriptPath` 這些另一台機器
 * 送過來的 `FleetSession` 沒有的欄位。畫一列實際上只需要下面這四個。
 *
 * 另一個理由是整份 `renderTable` 還會輸出統計行、警告行與「helm open 接續」
 * 那句提示。逐機呼叫它會產生三份統計與三句對 peer 無效的提示。
 */
```

兩個最小型別照 **Interfaces** 那段的定義寫。`RowProject` 與 `RowSession` 是結構介面，`ProjectView` 與 `SessionState` 自動滿足它們，不需要顯式實作。

對外只匯出 `renderProjectRows` 與 `summaryCounts` 兩個函式加上兩個型別，其餘保持模組內私有。`summaryCounts` 回 `Map<string, number>`（標籤對到數量）而不是組好的字串，這樣呼叫端才能跨機器相加。

- [ ] **Step 5: `table.ts` 改成用 rows.ts**

`renderTable` 保留在 `table.ts`，繼續吃 `Board`，內部改成呼叫 `renderProjectRows` 與 `summaryCounts`。留在 `table.ts` 的是本機專屬的部分：`renderInvalidWarning`、`renderPrefsWarning`、`renderHint`，以及把統計的 Map 組成那一行字的邏輯。

- [ ] **Step 6: 兩邊都要綠**

```bash
HELM_NO_REAL_PREFS=1 node --test src/render/rows.test.ts src/render/table.test.ts
npm run typecheck
```

預期：`table.test.ts` 的通過條數與 Step 1 記下的完全相同。少一條或多一條都表示重構改到了行為。

- [ ] **Step 7: 跑全部測試**

```bash
npm test 2>&1 | tail -6
```

`src/faces.test.ts` 那條交叉比對特別要看：它守著 `helm status` 與 `helm sessions` 兩個面說同樣的話。

- [ ] **Step 8: Commit**

```bash
git add src/render/rows.ts src/render/rows.test.ts src/render/table.ts
git commit -m "refactor: 抽出畫一列與算統計的共用邏輯

peer 送來的 session 沒有 cwd、pid 與 transcriptPath，但畫一列只需要
lifecycle、lifecycleConfidence、nativeStatus、idleSince 四個欄位。
定成結構介面之後 ProjectView 與 FleetSession 都能走同一條路。

沒有逐機呼叫整個 renderTable：那樣會產生三份統計行與三句對 peer 無效的
「helm open 接續」提示。統計改回 Map 讓呼叫端能跨機器相加。

對外行為不變，table.test.ts 一個字都沒改。"
```

---

### Task 5: 打本機 serve 拿 peer

**Files:**
- Create: `src/cli/fleet-source.ts`
- Create: `src/serve/merged-schema.ts`（`MergedPayload` 的 zod schema，放 serve 底下與 `payload.ts` 作伴）
- Test: `src/cli/fleet-source.test.ts`

**Interfaces:**
- Produces：
  - `type FleetSourceResult = { kind: 'ok'; merged: MergedPayload } | { kind: 'unavailable'; reason: string }`
  - `fetchLocalFleet(paths: HelmPaths, deps?: { fetch?: Fetcher }): Promise<FleetSourceResult>`
  - `MergedPayloadSchema`（zod）

**回 200 不代表資料能用。** `serve.json` 會殘留（`src/cli/serve.ts` 沒有任何結束時的清理），那個埠可能已經被別的服務占用，而那個服務也會回 200。所以要驗形狀。

護欄照 `src/serve/fetch-peer.ts` 的做法：`redirect: 'error'`、`AbortSignal.timeout`、邊讀邊數的大小上限。**上限要按多台的總量抓**，`PEER_MAX_BYTES` 是單台的，這裡要另訂一個常數放 `src/serve/config.ts`。

逾時也要另訂：`PEER_TIMEOUT_MS` 是 2000，而 `?wait=1` 本身就可能等滿 2 秒，CLI 的總逾時要涵蓋「連線加上對方等待加上讀 body」，設 5000。

- [ ] **Step 1: 寫失敗測試**

新檔 `src/cli/fleet-source.test.ts`。用注入的 fetch，**不能打到真實服務**：

```ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fetchLocalFleet } from './fleet-source.ts'

const MERGED = {
  generatedAt: 1_000,
  machines: [{
    name: 'h4', self: true, state: 'ok', ageMs: 0, lastOkAt: 1_000, error: null,
    payload: { host: 'H4', generatedAt: 1_000, projects: [], adapterFailures: [], invalid: 0, prefsHealth: 'ok' },
  }],
  peersError: null,
}

function paths(over: Record<string, string> = {}) {
  // serveFile 指向 fixture，其餘欄位這個模組用不到。
  return { serveFile: '/private/var/tmp/helm-fleet-src/serve.json', ...over } as never
}

const okFetch = () => Promise.resolve(new Response(JSON.stringify(MERGED), { status: 200 }))

test('serve.json 不存在時回 unavailable，說得出原因', async () => {
  const r = await fetchLocalFleet(paths({ serveFile: '/private/var/tmp/helm-fleet-src/nope.json' }), { fetch: okFetch })
  assert.equal(r.kind, 'unavailable')
  assert.match(r.kind === 'unavailable' ? r.reason : '', /helm serve/u)
})

test('回 200 但形狀不對時當作拿不到，不是拿到空的', async () => {
  // 殘留的埠可能被別的服務占用，那個服務也會回 200。
  const wrong = () => Promise.resolve(new Response(JSON.stringify({ hello: 'world' }), { status: 200 }))
  const r = await fetchLocalFleet(paths(), { fetch: wrong })
  assert.equal(r.kind, 'unavailable')
  assert.match(r.kind === 'unavailable' ? r.reason : '', /不是 helm 的格式/u)
})

test('回非 200 時把狀態碼帶進原因', async () => {
  const bad = () => Promise.resolve(new Response('boom', { status: 500 }))
  const r = await fetchLocalFleet(paths(), { fetch: bad })
  assert.equal(r.kind, 'unavailable')
  assert.match(r.kind === 'unavailable' ? r.reason : '', /500/u)
})

test('連不上時回 unavailable，不丟例外', async () => {
  const dead = () => Promise.reject(new Error('connect ECONNREFUSED'))
  const r = await fetchLocalFleet(paths(), { fetch: dead })
  assert.equal(r.kind, 'unavailable')
  assert.match(r.kind === 'unavailable' ? r.reason : '', /ECONNREFUSED/u)
})

test('形狀對的時候回 ok', async () => {
  const r = await fetchLocalFleet(paths(), { fetch: okFetch })
  assert.equal(r.kind, 'ok')
  assert.equal(r.kind === 'ok' ? r.merged.machines.length : 0, 1)
})

test('打的網址帶 wait=1', async () => {
  const seen: string[] = []
  const spy = (url: string) => { seen.push(url); return okFetch() }
  await fetchLocalFleet(paths(), { fetch: spy })
  assert.match(seen[0] ?? '', /\/api\/fleet\?wait=1$/u)
})

test('不跟重導向', async () => {
  const seen: RequestInit[] = []
  const spy = (_u: string, init: RequestInit) => { seen.push(init); return okFetch() }
  await fetchLocalFleet(paths(), { fetch: spy })
  assert.equal(seen[0]?.redirect, 'error')
})
```

測試開始前要建 fixture 的 `serve.json`（寫 `/private/var/tmp`，不寫 `/tmp`），內容是 `{"address":"100.64.0.1","port":7391,"pid":1,"startedAt":0,"host":"H4"}`。

- [ ] **Step 2: 跑測試確認失敗**

```bash
HELM_NO_REAL_PREFS=1 node --test src/cli/fleet-source.test.ts
```

- [ ] **Step 3: 寫 `MergedPayload` 的 schema**

新檔 `src/serve/merged-schema.ts`。用 `payload.ts` 既有的 `FleetPayloadSchema`，外面包一層：

```ts
import { z } from 'zod'
import { FleetPayloadSchema } from './payload.ts'

/**
 * `/api/fleet` 回的形狀。
 *
 * CLI 打本機 serve 時要驗這個：`serve.json` 會殘留（`serve.ts` 沒有任何
 * 結束時的清理），那個埠可能已經被別的服務占用，而那個服務也會回 200。
 *
 * 這裡不用 `.catch()` 給預設值，與 `payload.ts` 的策略不同：那邊是跨機器
 * 的相容問題（對方可能是舊版），這裡問的是本機自己的服務，版本一致，形狀
 * 不對就表示那個埠上的不是 helm。
 */
export const MergedPayloadSchema = z.object({
  generatedAt: z.number(),
  machines: z.array(z.object({
    name: z.string().min(1),
    self: z.boolean(),
    state: z.enum(['ok', 'error', 'unreachable']),
    ageMs: z.number(),
    lastOkAt: z.number().nullable(),
    error: z.string().nullable(),
    payload: FleetPayloadSchema.nullable(),
  })),
  peersError: z.string().nullable(),
})
```

- [ ] **Step 4: 寫 fleet-source.ts**

新檔 `src/cli/fleet-source.ts`。讀 `serve.json` 拿埠與位址（用記的位址，不是 loopback，理由見規格 §3.5），打 `?wait=1`，驗形狀。逾時與大小上限用新常數，加在 `src/serve/config.ts`：

```ts
/**
 * CLI 打本機 serve 的總逾時。
 *
 * 比 `PEER_TIMEOUT_MS`（2000）大，因為 `?wait=1` 本身就可能等滿那 2 秒，
 * 這個值要涵蓋連線、對方的等待、以及讀完 body。
 */
export const LOCAL_FLEET_TIMEOUT_MS = 5_000

/**
 * CLI 收本機 serve 回應的大小上限。
 *
 * `PEER_MAX_BYTES` 是單台的上限，這裡收的是多台合併之後的，所以另訂。
 */
export const LOCAL_FLEET_MAX_BYTES = PEER_MAX_BYTES * 8
```

失敗一律轉成 `{ kind: 'unavailable', reason }`，不丟例外：呼叫端要退回本機，不是崩潰。

- [ ] **Step 5: 跑測試確認通過**

```bash
HELM_NO_REAL_PREFS=1 node --test src/cli/fleet-source.test.ts
npm run typecheck
```

- [ ] **Step 6: Commit**

```bash
git add src/cli/fleet-source.ts src/cli/fleet-source.test.ts src/serve/merged-schema.ts src/serve/config.ts
git commit -m "feat: 打本機 serve 拿 peer 資料

回 200 不代表資料能用：serve.json 會殘留（serve.ts 沒有任何結束時的
清理），那個埠可能已經被別的服務占用而那個服務也會回 200，所以要驗形狀。

護欄照 fetch-peer 的做法（不跟重導向、逾時、邊讀邊數的大小上限），但
兩個常數另訂：逾時要涵蓋 ?wait=1 自己可能等滿的 2 秒，大小上限收的是
多台合併之後的東西而不是單台。

失敗一律轉成 unavailable 不丟例外，呼叫端要退回本機不是崩潰。"
```

---

### Task 6: 接起來

**Files:**
- Create: `src/cli/fleet-view.ts`（把 `MergedPayload` 轉成畫面要吃的形狀）
- Modify: `src/cli/status.ts`（`runStatus` 第 116-125 行）
- Modify: `src/cli/status-cli.test.ts`（七處 `captureSync` 改 `captureAsync`）
- Test: `src/cli/fleet-view.test.ts`（新）

**Interfaces:**
- Consumes：Task 3 的 `sanitizeForTerminal`、Task 4 的 `RowProject`／`renderProjectRows`／`summaryCounts`、Task 5 的 `fetchLocalFleet`
- Produces：`machineSections(merged: MergedPayload, opts: RenderOptions): string`

轉換集中在 `fleet-view.ts` 一個地方，三件事一起做：

1. **信心度的欄位改名**。`toPayload` 把 `lifecycleConfidence` 改名成 `confidence`，所以 `FleetSession` 餵不進 `isUnearnedClaim`。不轉的話，別台一個低信心的 `ended_clean` 會被說成「已結束」，而那是 helm 沒掙得的宣稱
2. **消毒**。peer 的專案名與 session 名進終端機之前過 `sanitizeForTerminal`
3. **每台自己的時刻**。`nowMs = machine.payload.generatedAt + machine.ageMs`，不是 `Date.now()`。這個值要貫穿那台的狀態、排序、摺疊與統計分桶

**測試碼裡的控制字元一律用 `\u001b` 這種跳脫寫法，不要放真的位元組。**

- [ ] **Step 1: 寫 fleet-view 的失敗測試**

新檔 `src/cli/fleet-view.test.ts`。至少要有下面這九條，fixture 的每個維度都給不同的值：

| 測試 | 守的是什麼 |
|---|---|
| 機器名旁邊帶資料年齡 | 版面的基本形狀 |
| 本機那組不標年齡 | 本機是當下算的，標年齡會誤導 |
| 問不到且有過成功時說「最後成功 N 前」 | P2 §4.1 的顯示規矩 |
| 從沒問到過（`lastOkAt` 是 null）時說「還沒問到」 | **不能說「最後成功 N 前」，那是編的** |
| `state` 是 `error` 時印它給的原因，不說「問不到」 | P2 §4.2：兩者使用者要做的事不一樣 |
| 用那台自己的時刻算狀態 | 見下面那條的算式 |
| 低信心的 `ended_clean` 說「沒有動靜」 | 信心度欄位有轉換到 |
| 專案名裡的控制字元不改變版面 | Task 3 有接上 |
| 同一份資料在 `--json` 裡保留原始值 | 消毒只在終端機那條，JSON 是給程式讀的 |
| `peersError` 有值時說出來 | 設定檔壞掉不能靜默 |

「用那台自己的時刻」那條的算式要寫死在測試裡才驗得出來：`generatedAt` 給 `4_000_000`、`ageMs` 給 `12_000`，所以那台的現在是 `4_012_000`。一個 `idleSince` 是 `4_000_000` 的 session 在那台只閒置 12 秒，是「跑完了」；拿本機的 `nowMs`（給 `5_000_000`）去算會變成閒置 16 分鐘，是「等輸入」。斷言輸出裡有「1 個跑完了」。

控制字元那條：專案名給 `'evil' + '\u001b' + '[2J\nh4'`，斷言輸出裡沒有 `[2J`，而且含 `evil` 的行只有一行（換行被換掉，不會裂成兩行偽造出假的機器分節）。

- [ ] **Step 2: 跑測試確認失敗**

```bash
HELM_NO_REAL_PREFS=1 node --test src/cli/fleet-view.test.ts
```

預期：`Cannot find module './fleet-view.ts'`。

- [ ] **Step 3: 寫 fleet-view.ts**

新檔 `src/cli/fleet-view.ts`。`machineSections` 逐台輸出，每台一個標題加上它的專案列。標題的年齡照 P2 §4.1 的三段門檻。轉換函式：

```ts
function toRowSession(s: FleetSession): RowSession {
  return {
    lifecycle: s.lifecycle,
    // `toPayload` 把 `lifecycleConfidence` 改名成 `confidence`，這裡轉回來。
    // 只轉這一次：不轉的話低信心的 `ended_clean` 會被說成「已結束」，
    // 而那是 helm 沒有掙得的宣稱（規格 §5.2）。
    lifecycleConfidence: s.confidence,
    nativeStatus: s.nativeStatus,
    idleSince: s.idleSince,
  }
}

function toRowProject(p: FleetProject, machineNow: number): RowProject {
  const sessions = p.sessions.map(toRowSession)
  return {
    // 外來的字進終端機之前一律過消毒（規格 §5.4）。
    name: sanitizeForTerminal(p.name),
    pinned: p.pinned,
    lastActivityMs: p.lastActivityMs,
    // 用那台自己的時刻算，不是本機的鐘（規格 §5.3）。
    aggregateStatus: aggregateStatus(sessions, machineNow),
    sessionCount: sessions.length,
    sessions,
  }
}
```

`machineNow` 是 `machine.payload.generatedAt + machine.ageMs`，`payload` 是 null 時那台沒有專案可畫，只印標題與狀態。

- [ ] **Step 4: 跑測試確認通過**

```bash
HELM_NO_REAL_PREFS=1 node --test src/cli/fleet-view.test.ts
npm run typecheck
```

- [ ] **Step 5: `runStatus` 改非同步並接上**

`src/cli/status.ts`：

```ts
export async function runStatus(argv: readonly string[]): Promise<number> {
  const now = Date.now()
  const all = argv.includes('--all')
  const paths = currentPaths()
  // 本機一律自己算。不從 fleet 還原：`toPayload` 丟掉了 `path`、`cwd`、
  // `pid` 與 `prDegraded`，硬要那樣做會同時毀掉 `--json` 的頂層欄位、
  // PR 的背景刷新、以及 `--all`（規格 §3.1）。
  const result = collectStatus(paths, now, queryProcesses, spawnPrRefresh, all)

  // 沒有設定 peer 時完全不打 serve，輸出要與加這個功能之前逐字相同。
  const peers = readPeers(paths.peersFile)
  const wanted = peers.kind === 'ok' ? peers.peers : []
  const fleet = wanted.length === 0 ? null : await fetchLocalFleet(paths)

  const json = argv.includes('--json')
  process.stdout.write(
    json
      ? jsonOutput(result, fleet)
      : tableOutput(result, fleet, { color: useColor(argv), nowMs: now, all }),
  )
  if (json && fleet?.kind === 'unavailable') {
    // JSON 模式的說明不能接在 stdout 的 JSON 後面，那會讓解析的人拿到
    // 不合法的 JSON（規格 §6）。
    process.stderr.write(`只顯示這台：${fleet.reason}\n`)
  }
  // 退回本機不是錯誤，使用者要的是看到 session。
  return 0
}
```

`jsonOutput` 在 `fleet` 是 `{ kind: 'ok' }` 時於頂層加上 `machines`，**其餘情況不加這個欄位**，輸出與今天逐位元組相同。`tableOutput` 在 `fleet` 是 `unavailable` 時把原因印在表格下方。

`readPeers` 讀不動時（`peers.kind` 不是 `ok`）也要把原因印出來，因為 serve 沒跑時那個訊息不會從 `peersError` 來（規格 §3.6）。

`src/cli/main.ts` 的 `case 'status'` 與 `case 'scan'` 已經是 `return (await import(...)).runStatus(rest)`，會自動接住 Promise，不用改。**動工時確認一次，對不上就停下來回報。**

- [ ] **Step 6: `--help` 補上 `--all` 的範圍**

`src/cli/main.ts` 的說明文字裡 `--all` 現在寫的是「列出程式跑的 session」，沒有說範圍只到本機。改成講清楚：peer 那邊送過來的是對方 serve 產的預設集合，這個旗標管不到（規格 §4.3）。

`src/cli/main.test.ts` 如果有測試在比對說明文字，跟著改。**動工時先 `grep -n "\-\-all" src/cli/main.ts src/cli/main.test.ts` 確認實際的字串與位置，對不上就停下來回報。**

- [ ] **Step 7: 七處測試改用 captureAsync**

`src/cli/status-cli.test.ts` 的七處 `captureSync(home(), () => runStatus(...))` 改成 `await captureAsync(home(), () => runStatus(...))`，外層的 `test` 回呼加 `async`。`captureAsync` 已經存在（`src/cli/test-helpers.ts:82`），不用新寫。

那個檔案的 fixture home 底下沒有 `peers.json`，所以這些測試會走「沒有 peer」那條，不會發出任何請求。**動工時確認這件事**：如果 fixture 真的有 peers.json，測試會去打真實的埠，那是不能接受的。

- [ ] **Step 8: 跑全部測試與完整檢查**

```bash
npm test 2>&1 | tail -6
npm run check 2>&1 | tail -6
```

- [ ] **Step 9: 手動確認沒有 peer 時輸出一字未變**

**這一步要在 Task 1 動工之前先存基準**：

```bash
node --no-warnings src/cli/main.ts status --no-color > /private/var/tmp/helm-baseline.txt
```

全部做完之後比對。這台機器有設定 peer，所以要先把 `~/.helm/peers.json` 移開：

```bash
mv ~/.helm/peers.json /private/var/tmp/peers-backup.json
node --no-warnings src/cli/main.ts status --no-color > /private/var/tmp/helm-after.txt
mv /private/var/tmp/peers-backup.json ~/.helm/peers.json
diff /private/var/tmp/helm-baseline.txt /private/var/tmp/helm-after.txt && echo "一字未變"
```

**移開與移回都要確認做到了**，那是使用者的資料。移回之後 `ls ~/.helm/peers.json` 確認它回來了。

比對前後兩份的時間差如果跨過了「剛剛」與「1 分鐘前」的界線，diff 會出現與這次改動無關的差異。看到差異時先確認是不是只有時間欄位。

- [ ] **Step 10: Commit**

```bash
git add src/cli/fleet-view.ts src/cli/fleet-view.test.ts src/cli/status.ts src/cli/status-cli.test.ts
git commit -m "feat: helm status 顯示全部機器的 session

本機照舊自己算，serve 只補 peer 那一段。沒有設定 peer 時完全不打 serve，
輸出與加這個功能之前逐字相同，--json 也不會多出 machines 欄位。

轉換集中在 fleet-view 一個地方：信心度的欄位改名（不轉的話低信心的
ended_clean 會被說成已結束）、外來字串的消毒、以及每台用自己的
generatedAt + ageMs 當現在而不是本機的鐘。

退回本機時離開碼仍是 0，JSON 模式的說明走 stderr 不接在 JSON 後面。"
```

---

## 完成之後

規格 §10 的七條判準裡，1、2、3、5、6 需要兩台機器實機驗收，mac-mini 那台要先 `git pull` 到這一版。判準 4（移除 peers.json 之後輸出逐字相同）由 Task 6 Step 9 涵蓋，判準 7（`npm run check`）由 Task 6 Step 8 涵蓋。

規格 §9 最後那段說效能的實際數字要在實作完成後量了補進規格。三種情境各量一次：沒有 peer、有健康 peer、有離線 peer。
