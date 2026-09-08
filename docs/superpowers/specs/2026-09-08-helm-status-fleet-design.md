# helm status 的機器維度 — 設計

**日期**：2026-09-08
**狀態**：設計待核可
**關聯**：2026-09-01-helm-peers-design.md（P2，peer 的抓取、快取與合併）、2026-09-07-fleet-idle-since-design.md（`FleetPayload` 的形狀與消費策略）

---

## 1. 問題

P2 讓手機頁面看得到全部機器，但終端機沒有跟上。`helm status` 現在完全不知道 peer 的存在，`grep -n "peer" src/cli/status.ts` 只有指令表那一行。

坐在電腦前的人要知道另一台機器上有沒有東西在等他，得開手機或另外打一個網址。這與 helm 的原始問題陳述相反：那份設計說終端機一行指令就該看到全部。

## 2. 範圍

### 目標

`helm status` 在 `~/.helm/peers.json` 有設定機器時，自動顯示全部機器的 session，資料從本機 `helm serve` 拿。沒有設定 peer 時輸出與今天完全相同。

### 非目標

- `helm sessions` 維持只看本機。它的下一步是 `helm open <專案>` 接續，而那只對本機的 session 有意義，列出一個打不開的 session 是死路
- `helm doctor`、`helm open`、`helm prefs`、`helm brief` 都不變。這四個加上 `helm serve` 與 `helm sessions` 共用 `collectStatus`，peer 資料不能加進那一層，否則會漏進六個不該有它的指令
- 不改 `/api/sessions` 的契約。那是機器之間的介面，動它要考慮新舊版本互通

## 3. 資料從哪來

### 3.1 serve 多一條「刷新並等待」的路徑

現在的 `/api/fleet` 是 `cache.refreshIfStale(peers, now)` 之後立刻回手上那份快取（`src/cli/serve.ts` 的 `fleet()`）。手機頁面每 5 秒輪詢一次，拿到舊的沒關係，下一輪就新了。

一次性指令沒有這個退路。安靜十分鐘後跑 `helm status`，那份快取一定超過 `PEER_ABANDON_MS`（60 秒），畫面會說「mac-mini 問不到」，而那台其實好好的。這與 P2 在手機頁面上修過的 C1 是同一個形狀，只是 CLI 沒有「五秒後自己會好」。

新增 `/api/fleet?wait=1`：與現有路徑的唯一差別是回應前多一個 `await cache.settled()`。`PeerCache.settled()` 已經存在（`src/serve/peer-cache.ts`），等待有上限，因為每台 peer 的抓取本來就有 `PEER_TIMEOUT_MS`（2000）的逾時。

手機頁面繼續走不帶參數那條。舊版的 serve 收到 `?wait=1` 會忽略它並回舊快取，這是可接受的降級：使用者看到的是標著年齡的舊資料，不是錯的資料。

### 3.2 serve 要多綁 loopback

`src/cli/serve.ts` 現在只 `server.listen(port, bound.address)`，綁 tailnet 位址。實測行程內 `fetch` 打本機自己的 serve 要 71 到 118 毫秒（五次：185、117、118、82、71），因為封包繞了 `utun` 介面。而現在整個 `helm status` 端到端是 240 到 280 毫秒，多這一段不划算。

`src/serve/server.ts` 的 Host 檢查**早就接受 loopback**（`LOOPBACK` 常數含 `localhost`、`127.0.0.1`、`[::1]`），只是從來沒有綁過。多綁一個 `127.0.0.1` 不會讓更多東西連得進來：loopback 只有這台機器上的行程連得到，那些行程本來就讀得到 `~/.helm` 底下的全部東西。

這是對 P1 §6.1 那條綁定規則的延伸，不是推翻：對外仍然只在 tailnet 位址上聽。

### 3.3 `helm status` 變成非同步

`src/cli/main.ts` 的 `main` 已經是 async 且每個指令都 `await import(...)`，所以 `runStatus` 改成回 `Promise<number>` 只動入口那一行。

流程：讀 `serve.json` 拿埠（位址不用，一律打 loopback）→ 打 `http://127.0.0.1:<port>/api/fleet?wait=1` → 拿 `MergedPayload` 畫表。

### 3.4 serve 沒跑就退回本機

**判斷方式是打打看，不是看檔案在不在。** `src/cli/serve.ts` 沒有任何結束時的清理（沒有 signal handler，也沒有刪除 `serve.json`），所以行程被砍掉或機器重開之後那個檔案會留著，裡面的 pid 可能已經被系統配給別的行程。唯一能證明服務可用的是它真的回了 200。

打不通、逾時、或回非 200 時，走現在的 `collectStatus` 本機路徑，並在表格下方印一行說明只有這台機器與原因。**退回不是錯誤**，`helm status` 仍然回 0：使用者要的是看到 session，不是一個非零的離開碼。

## 4. 畫面

### 4.1 機器當外層分節

```
h4
●   helm    剛剛      1 個在跑    4 個 session
●   mirage  剛剛      1 個在跑    2 個 session

mac-mini  12 秒前
●   proj-x  剛剛      2 個在跑    5 個 session

7 個專案・執行中 2・等輸入 1・沒有動靜 4・已結束 13
```

與手機頁面同一個結構。機器名旁邊帶資料年齡，本機不標（那是當下算的）。年齡的三段門檻沿用 P2 §4.1，超過 60 秒的那一台改印「mac-mini 問不到 · 最後成功 3 分鐘前」，其他機器照常顯示。

底下的統計行跨機器加總。這個看板的目的就是一眼看完全部，分開統計要讀的人自己加。

### 4.2 沒有設定 peer 時一字不變

`peers.json` 不存在或裡面是空清單時，輸出與今天完全相同：沒有機器名那一行、沒有空行分隔。這條用測試守，比對方式與 P2 那輪相同（`helm status` 的輸出取 md5 與改動前相同）。

### 4.3 `--all` 只對本機完整生效

`--all` 是資料層的過濾（`collectStatus` 的 `includeAll`，控制要不要含 programmatic 的 session），不是呈現層。而 `serveBoard` 從來不傳它，所以 peer 送過來的 payload 本來就不含那些 session。

`helm status --all` 打 `/api/fleet?wait=1&all=1`，serve 把它傳給自己那一段的 `collectStatus`。**peer 那邊拿到的仍是對方預設的集合**，這是已知限制，寫在 §8。

不做成「有 `--all` 就整個退回本機」：那會讓機器在加上一個旗標之後從畫面上消失，比少列幾個 programmatic session 難理解得多。

## 5. 型別的接法

### 5.1 `renderTable` 的參數要窄化

`renderTable` 吃 `ProjectView`（`src/projects/group.ts`），而 peer 送來的是 `FleetProject`，少 `path`、`aggregateStatus` 與 `sessionCount` 三個欄位。

- `sessionCount`：`sessions.length`，直接算
- `aggregateStatus`：呼叫 `aggregateStatus()`，這正是 2026-09-07 那輪把它的參數型別窄化成 `StatusInput` 的原因
- `path`：**`renderTable` 根本不讀它**（已查證）。所以窄化 `renderTable` 的參數型別成不要求這個欄位的結構介面，用跟 `statusOf` 同一招，比填一個假路徑進去誠實

### 5.2 信心度的欄位改名要在單一位置轉換

`toPayload` 把 `lifecycleConfidence` 改名成 `confidence`，所以 `FleetSession` 餵不進 `isUnearnedClaim`，也餵不進 `render/sessions.ts` 與 `render/table.ts` 裡直接讀 `lifecycleConfidence` 的地方。這在 2026-09-07 的規格 §5 已經寫明。

轉換只做一次，放在把 `MergedPayload` 攤平成畫面要吃的形狀那一步：

```ts
{ lifecycle: s.lifecycle, lifecycleConfidence: s.confidence, ... }
```

不要在每個呼叫點各寫一次，也不要為了繞過它而讓 peer 的 session 跳過 `isUnearnedClaim`。跳過的後果是別台一個低信心的 `ended_clean` 在畫面上被說成「已結束」，而那是 helm 沒有掙得的宣稱。

### 5.3 每台機器的「現在」

照 2026-09-07 規格 §4：

```
nowMs = machine.payload.generatedAt + machine.ageMs
```

不是 `Date.now()`。本機那組 `ageMs` 是 0 且 `generatedAt` 就是這次請求的時刻，自動退化成現行行為，不需要特例分支。

## 6. `--json` 與 `helm scan`

`helm scan` 就是 `runStatus([...rest, '--json'])`，兩者共用同一條路。

**維持現有的頂層欄位，另外多一個 `machines` 陣列。** 頂層的 `projects`、`prs`、`prefsHealth`、`invalid`、`adapterFailures` 內容仍然是本機的，既有的串接者看到的東西一模一樣。要跨機器資料的人讀 `machines`。

代價是本機的專案在 JSON 裡出現兩次（頂層一次、`machines[0].payload` 一次）。接受這個冗餘，換到的是不破壞一個已經承諾過「供其他工具串接」的介面。

`prs` 只有在走本機路徑時才有內容：`serveBoard` 傳 `NO_PR_REFRESH`，peer 的 payload 也不帶 `prs`（`FleetPayload` 沒有這個欄位）。走 fleet 路徑時頂層的 `prs` 讀本機的 `~/.helm/prs.json` 快取補上，與今天同一個來源。

## 7. 錯誤處理

| 情況 | 顯示 | 離開碼 |
|---|---|---|
| serve 打不通或逾時 | 本機的表，加一行「只顯示這台：helm serve 沒有回應」 | 0 |
| serve 回非 200 | 本機的表，加一行帶上它給的原因 | 0 |
| 某台 peer 問不到 | 那一節印「問不到 · 最後成功 N 前」，其他機器照常 | 0 |
| `peers.json` 讀不動 | serve 已經把原因放進 `peersError`，照樣印出來 | 0 |

全部回 0。這些都不是使用者下錯指令，而且畫面上仍然有本機的資訊可看。

## 8. 已知限制

- `--all` 只對本機完整生效（§4.3）。peer 送來的集合由對方的 serve 決定
- `helm status` 需要本機 `helm serve` 在跑才看得到別台。沒跑就只有本機，這是刻意的：另一條路是讓 CLI 自己去抓每一台，那會跳過既有的快取與合併，而且每次跑指令都去打擾別台機器
- 安靜一陣子後的第一次 `helm status` 會慢，最多多等 `PEER_TIMEOUT_MS`（2 秒）。這是選「拿新的」而不是「拿快的」換來的
- 手機頁面與終端機的年齡可能差幾秒：頁面每 5 秒輪詢，終端機是當下抓的

## 9. 測試

- 沒有設定 peer 時 `helm status` 的輸出與改動前逐字相同（取 md5 比對，手法與 P2 那輪相同）
- `renderTable` 對 `ProjectView` 與 `FleetProject` 兩種輸入產出同樣的語意，交叉比對
- `?wait=1` 真的等到刷新完成才回應：注入一個會延遲的 fetcher，確認回應裡的年齡是新的而不是舊快取
- 不帶 `wait` 的路徑行為不變（頁面那條不能被拖慢）
- serve 打不通、逾時、回 500 三種退回路徑各一條，確認離開碼是 0 且訊息說得出原因
- `serve.json` 殘留（檔案在但服務不在）時走退回路徑，不是相信檔案
- 低信心的 `ended_clean` 從 peer 過來時顯示「沒有動靜」而不是「已結束」

## 10. 完成的判準

1. h4 上跑 `helm status`，看得到 h4 與 mac-mini 兩台的 session，與各自機器上跑 `helm status` 的內容一致
2. 停掉 mac-mini 的 `helm serve`，h4 的 `helm status` 顯示那台問不到，h4 自己那組不受影響
3. 停掉 h4 自己的 `helm serve`，`helm status` 退回只顯示本機並說出原因，離開碼 0
4. 移除 `peers.json` 之後，`helm status` 的輸出與這一輪動工前逐字相同
5. 安靜十分鐘後跑 `helm status`，mac-mini 那組的年齡是幾秒而不是幾分鐘
6. `npm run check` 通過
