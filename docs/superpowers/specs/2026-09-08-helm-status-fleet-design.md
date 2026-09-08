# helm status 的機器維度 — 設計

**日期**：2026-09-08
**狀態**：設計已核可，待實作計畫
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

### 3.1 本機照舊算，serve 只補 peer

`helm status` 仍然在本機跑 `collectStatus`，拿到完整的 `Board`。**不從 fleet 拿本機資料**，因為 `toPayload()` 丟掉了 `path`、`cwd`、`pid` 與 `prDegraded`，從 fleet 還原不出完整的 `Board`。硬要那樣做會同時毀掉三件事：`--json` 的頂層欄位會少東西、`collectStatus` 觸發的 PR 背景刷新不會發生、`--all` 拿不到 programmatic 的 session。

serve 的角色因此縮小成一件事：**提供 peer 那幾台的資料與它們的成功歷史**。那份歷史（`lastOkAt`，用來說「最後成功 3 分鐘前」）只活在 serve 的記憶體裡，CLI 自己抓不到。

流程：本機 `collectStatus` → 打 `/api/fleet?wait=1` → **只取回應裡的 peer 機器，丟掉它的 self** → 一起畫。

丟掉 self 代表 serve 那端白算一次自己的 board（21 到 46 毫秒）。這是已知的浪費，換到的是不必新增一個只給 CLI 用的端點。

### 3.2 serve 多一條「刷新並等待」的路徑

現在的 `/api/fleet` 是 `cache.refreshIfStale(peers, now)` 之後立刻回手上那份快取（`src/cli/serve.ts` 的 `fleet()`）。手機頁面每 5 秒輪詢，拿到舊的沒關係，下一輪就新了。

一次性指令沒有這個退路。安靜十分鐘後跑 `helm status`，那份快取一定超過 `PEER_ABANDON_MS`（60 秒），畫面會說「mac-mini 問不到」，而那台其實好好的。這與 P2 在手機頁面上修過的 C1 是同一個形狀。

新增 `/api/fleet?wait=1`：刷新之後等它完成才回應。手機頁面繼續走不帶參數那條。

**不能直接用現有的 `settled()`。** 它的實作是 `while (pending.size > 0) await Promise.allSettled([...pending])`，註解自己寫著「一輪等待期間可能又排進新的，所以要等到真的空為止」。手機頁面同時在輪詢時，CLI 會連頁面排進去的工作一起等，沒有上界。

要在 `PeerCache` 上加一個回傳「本輪這些 promise」的方法，只等那一組。單次抓取有 `PEER_TIMEOUT_MS`（2000）的上界，所以本輪的等待才有上界。

### 3.3 等完要重新取時間

`fleet()` 現在一開始就固定 `now`。等待兩秒之後如果還用那個值，先完成的 peer 年齡會少算，甚至被 clamp 成 0，而本機那組標著 `ageMs: 0` 卻是等待前收集的，不是回應當下的。

順序要是：刷新 → 等本輪完成 → 取新的 `now` → 收集 self → 合併。

### 3.4 回應層要能接非同步

`src/serve/server.ts` 的 `respondJson(res, build, errorPrefix)` 現在是同步的 `JSON.stringify(build())`。`build` 回一個 Promise 的話會序列化成 `{}`，而且 rejection 不在現有的同步 `catch` 保護範圍內。這一層要跟著改成能接 Promise，錯誤處理也要涵蓋 rejection。

### 3.5 用 `serve.json` 記的位址，不綁 loopback

原本這裡寫要多綁 `127.0.0.1`，理由是行程內 fetch 打 tailnet 位址量到 71 到 118 毫秒。**那個歸因是錯的**：用固定 body 的空 server 分別綁兩個位址各打十次，中位數都是 3.0 毫秒（loopback 最小 1.2、最大 7.2；tailnet 最小 1.5、最大 10.9）。傳輸不是成本，那 71 到 118 毫秒幾乎全是 serve 那端跑 `collectStatus` 加上 fetch 初始化與解析 5.5 KB。

所以不綁 loopback：買不到效能，卻要處理兩個 listener 的啟動失敗、關閉與埠管理（現在的生命週期只管一個），而且會讓仍在跑的舊版 serve 完全連不上，連降級路徑都走不到。

`helm status` 讀 `serve.json` 拿位址與埠，打那個位址。

### 3.6 serve 沒跑就退回本機

**判斷方式是打打看，不是看檔案在不在。** `src/cli/serve.ts` 沒有任何結束時的清理（沒有 signal handler，也沒有刪除 `serve.json`），所以行程被砍掉或機器重開之後那個檔案會留著，裡面的 pid 可能已經被系統配給別的行程。

**回 200 也不代表資料能用。** 殘留的埠可能被別的服務占用，那個服務也會回 200。回應要用 zod 驗 `MergedPayload` 的形狀，驗不過就當作沒拿到，沿用 `fetch-peer.ts` 既有的那套（逾時、不跟重導向、大小上限，上限要按多台的總量抓）。

打不通、逾時、非 200、或驗不過時，只顯示本機並印一行原因。**退回不是錯誤**，`helm status` 仍然回 0：使用者要的是看到 session，不是一個非零的離開碼。

`peers.json` 讀不動的原因要由 CLI 自己讀一次留著，因為 serve 沒跑時那個訊息也要看得到。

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

`--all` 是資料層的過濾（`collectStatus` 的 `includeAll`，控制要不要含 programmatic 的 session），不是呈現層。本機那段照舊自己算，所以 `--all` 對本機自然正確，**不需要 `?all=1` 這個參數**。

peer 送來的仍是對方 serve 產的預設集合（`serveBoard` 不傳 `includeAll`），要讓 peer 也支援得改 `/api/sessions` 的契約，那是另一輪的事。這個限制寫進 §8，而且 `helm --help` 對 `--all` 的說明要講清楚範圍只到本機，現在那句「列出程式跑的 session」沒有說這件事。

peer 那邊已經送過來的 ended 專案仍然照 `--all` 展開，因為那是呈現層的摺疊，不是資料層的過濾。

## 5. 型別的接法

### 5.1 抽出共用的列與統計，不要逐機呼叫整個 `renderTable`

`renderTable` 吃的是整個 `Board`，而 `ProjectView.sessions` 是 `SessionState[]`，帶著 `cwd`、`pid`、`transcriptPath` 這些 `FleetSession` 沒有的欄位。**光拿掉 `path` 不足以完成窄化**，這是初稿寫得太輕率的地方。

而且整個 `renderTable` 還會輸出自己的統計行、警告行、以及「`helm open <專案>` 接續」那句提示，那句對 peer 的專案無效。逐機呼叫它再把字串拼起來會產生三份統計行與三句無效提示。

做法：定義一個最小的呈現用型別（一列要畫出來真正需要的欄位），把畫一列與累加統計的邏輯抽成共用的部分，`renderTable` 保留成本機那條的 wrapper。本機與 peer 各自轉成那個最小型別再進同一條路。

`sessionCount` 是 `sessions.length`；`aggregateStatus` 呼叫既有的 `aggregateStatus()`，那正是 2026-09-07 那輪把它窄化成吃 `StatusInput` 的原因。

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

這個時間要貫穿那台機器的每一個判斷：畫的狀態、排序、要不要摺疊、以及統計的分桶。統計要各機先用自己的時間分好桶再相加，不能把全部 session 攤平之後用同一個鐘算，那樣跨機器的總計會是錯的。

### 5.4 peer 的字進終端機之前要處理控制字元

peer 送來的專案名與 session 名會被印進終端機。`payload.ts` 的 schema 只驗它是非空字串，`renderTable` 原樣輸出。裡面的 ESC 序列可以清畫面、移動游標、改顏色，換行與回車可以偽造出一個看起來像另一台機器的分節。非 200 的原因字串是同一個入口。

這與 P2 §8 記的「另一台機器現在能決定你頁面上的字」是同一件事，只是換了一個呈現面：頁面有 `esc()` 擋 HTML，終端機沒有對應的東西。

在終端機呈現的邊界統一處理（把 C0 控制字元與 ESC 換成可見的替代或直接移除），JSON 那條保留原始值不動，因為那是給程式讀的。

## 6. `--json` 與 `helm scan`

`helm scan` 就是 `runStatus([...rest, '--json'])`，兩者共用同一條路。

頂層維持現在那個由本機 `collectStatus` 產出的完整 `Board`，一個欄位都不動（§3.1 保留本機自己算，就是為了讓這句話成立），另外多一個 `machines` 陣列放 peer 的資料。既有的串接者讀到的東西一模一樣。

**沒有設定 peer 時不加 `machines` 這個欄位**，輸出與今天逐位元組相同。有設定時才出現。

退回本機的說明文字走 stderr 或放進結構化欄位，**不能接在 stdout 的 JSON 後面**，那會讓解析的人拿到不合法的 JSON。

## 7. 錯誤處理

| 情況 | 顯示 | 離開碼 |
|---|---|---|
| serve 打不通或逾時 | 本機的表，加一行「只顯示這台：helm serve 沒有回應」 | 0 |
| serve 回非 200 | 本機的表，加一行帶上它給的原因 | 0 |
| serve 回 200 但驗不過 schema | 本機的表，加一行說那個埠回的東西不是 helm 的格式 | 0 |
| 某台 peer 標成 `unreachable` 且有過成功 | 那一節印「問不到 · 最後成功 N 前」 | 0 |
| 某台 peer 從來沒成功過（`lastOkAt` 是 null） | 那一節印「還沒問到」，**不能印「最後成功 N 前」** | 0 |
| 某台 peer 標成 `error`（有回應但算不出來） | 那一節印它給的原因，與「問不到」分開 | 0 |
| `peers.json` 讀不動 | 印出 CLI 自己讀到的原因，serve 沒跑時也要看得到 | 0 |

全部回 0。這些都不是使用者下錯指令，而且畫面上仍然有本機的資訊可看。

`unreachable`、`error`、「從沒成功過」三者要分開，理由與 P2 §4.2 相同：使用者要做的事不一樣。

## 8. 已知限制

- `--all` 只對本機完整生效（§4.3）。peer 送來的集合由對方的 serve 決定
- `helm status` 需要本機 `helm serve` 在跑才看得到別台。沒跑就只有本機
- **離線的 peer 會讓每一次 `helm status` 都多等最多 2 秒**，不是只有「安靜之後的第一次」。`refreshIfStale` 的判斷是資料夠不夠新，一台連不上的機器永遠不會變新，所以每次都會重試一輪
- serve 那端會為了這個請求白算一次自己的 board（21 到 46 毫秒），因為 CLI 只取 peer 的部分（§3.1）
- 手機頁面與終端機的年齡可能差幾秒：頁面每 5 秒輪詢，終端機是當下抓的

## 9. 測試

**不用現場的 md5 比對當守門。** `helm status` 的輸出含相對時間（「剛剛」「2 分鐘前」），同一份資料在不同時刻跑出來就不一樣。要固定 Board、固定時鐘、固定色彩與環境變數之後才比對。

- 沒有設定 peer 時，固定輸入下的輸出與改動前逐字相同
- 沒有設定 peer 時，`--json` 的輸出不含 `machines` 欄位
- `--json` 的頂層欄位在有 peer 時仍然完整（含 `prs` 與 `prDegraded`）
- 混合時鐘的統計：兩台機器的 `generatedAt` 相差很多時，總計仍然正確（各機先用自己的時間分桶）
- `?wait=1` 真的等到本輪刷新完成：注入會延遲的 fetcher，確認回應裡的年齡是新的
- `?wait=1` 只等本輪：等待期間再排進新的工作，確認不會被拖著一起等
- 不帶 `wait` 的路徑行為不變，頁面那條不能被拖慢
- 退回路徑四種各一條（打不通、逾時、非 200、驗不過 schema），確認離開碼是 0 且訊息說得出原因
- `serve.json` 殘留時走退回路徑，不是相信檔案
- peer 的專案名含 ESC 與換行時，終端機的輸出不會被它改變版面；同一份資料在 `--json` 裡保留原值
- 低信心的 `ended_clean` 從 peer 過來時顯示「沒有動靜」而不是「已結束」
- `lastOkAt` 是 null 的 peer 印「還沒問到」而不是「最後成功 N 前」
- 測試注入的 fetch 不能打到真實服務：fixture 的埠要能被替換

**效能的實測（2026-09-08，實作完成後量的）**：

| 情境 | 實測 |
|---|---|
| 沒有設定 peer | main 0.63 到 0.76 秒，這個分支 0.67 到 0.71 秒。**沒有可測量的差** |
| 有設定 peer，對方連不上（快速失敗） | 1.21 到 1.71 秒 |
| 有健康的 peer | 還沒量，需要 mac-mini 裝好並跑著 serve |
| 有離線 peer 而且是黑洞（等滿逾時） | 還沒量，需要一個會吞掉封包而不是拒絕連線的位址 |

量法是同一時刻交錯跑 main 與這個分支各三次。**不要拿不同時間的讀數相減**：這台機器的 load average 常態 5 到 15，同一份程式碼在不同時刻可以差三倍（這一節初稿寫的「基準 240 到 280 毫秒」就是幾小時前量的，同一天稍晚同一份 main 量到 630 到 760 毫秒）。

連不上的那個情境比預期快，因為 tailnet 位址沒人聽時是 ECONNREFUSED 快速失敗（約 167 毫秒，見 P2 §11），不是等滿 `PEER_TIMEOUT_MS` 的 2 秒。真正會等滿的是封包被吞掉的情況。

## 10. 完成的判準

1. h4 上跑 `helm status`，看得到 h4 與 mac-mini 兩台的 session，與各自機器上跑 `helm status` 的內容一致
2. 停掉 mac-mini 的 `helm serve`，h4 的 `helm status` 顯示那台問不到，h4 自己那組不受影響
3. 停掉 h4 自己的 `helm serve`，`helm status` 退回只顯示本機並說出原因，離開碼 0
4. 移除 `peers.json` 之後，`helm status` 與 `helm scan --json` 的輸出與這一輪動工前逐字相同
5. 安靜十分鐘後跑 `helm status`，mac-mini 那組的年齡是幾秒而不是幾分鐘
6. 手機頁面在 CLI 等待期間照常刷新，沒有被拖慢
7. `npm run check` 通過
