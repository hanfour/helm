# helm serve — 設計

**日期**：2026-08-31
**狀態**：設計待核可
**關聯**：2026-08-11-helm-design.md（整體設計）、2026-08-24-helm-done-state-design.md（狀態語彙與呈現）

---

## 1. 問題

Claude 的手機 App 有一個 Code 分頁，列出使用者名下的 session：哪些在跑、哪些斷線、最後一次動作是多久以前。那份清單涵蓋多台機器與雲端沙箱。

helm 看不到那份清單裡的任何一個 session，而 helm 看得到的，那份清單也看不到。同一時刻實際的狀況：

| | App 的清單 | 這台機器的 helm status |
|---|---|---|
| session 數 | 7 | 21（5 個專案）|
| 兩邊的交集 | 0 | 0 |

原因是資料來源。helm 從三個地方判斷狀態，三個都是本機檔案：`~/.claude/projects/` 的 transcript、`~/.claude/sessions/<pid>.json` 註冊表、`~/.helm/live/` 底下 hook 寫的標記。別台機器與雲端沙箱的 session 不在這三個地方的任何一個。

還有一件事使用者做不到：離開電腦以後看不到 helm。看板畫在選單列與桌布上，兩者都要人坐在那台 Mac 前面。

## 2. 選定的方向

每台機器各跑一份 helm，透過 Tailscale 直連互相取得狀態。手機也在同一個 tailnet 上，直接連其中一台就能看。

不採用的方向是打 Claude 服務的 session 清單介面。那個介面沒有公開承諾，改版就會失效，而 helm 失效的方式會是安靜地少列幾台機器。這個專案已經有過四次「回報成功但事情沒發生」的紀錄，不再增加一個會腐壞的來源。

取捨很明確：雲端沙箱裡跑的 session 看不到，因為那裡不會有 helm。這是接受的限制，不是待辦事項。

## 3. 三階段

| 階段 | 做什麼 | 完成的樣子 |
|---|---|---|
| P1 | `helm serve`，一台機器能在手機上看 | iPhone 開網址，看到這台的 session，與 `helm status` 一致 |
| P2 | 多台合併 | 同一個頁面同時列出兩台機器的 session，過期程度標示清楚 |
| P3 | 視覺與 Mac 看板 | 頁面改成卡片式，選單列與 widget 補上機器維度 |

本文只寫 P1。

## 4. 目標與非目標

### 目標

1. iPhone 開一個網址，看到這台機器的 session
2. 頁面顯示的狀態與終端機 `helm status` 走同一個判定來源
3. 頁面拿不到資料時要說出來，不繼續顯示上一份快照

### 非目標

- 跨機器合併（P2）
- 卡片式版面、選單列與 widget 的機器維度（P3）
- 雲端沙箱的 session（見 §2）
- HTTPS（見 §11）

## 5. 環境條件

設計依據的實測值：

| 項目 | 值 |
|---|---|
| `collectStatus` 一次完整快照 | 冷啟 36.3 ms，暖 p50 21.4 ms、p90 22.6 ms |
| 同一個呼叫在常駐行程裡回應一次 HTTP 請求 | 45.9 ms |
| `tailscale status --json` | 29 到 33 ms |
| 本機到另一台 Mac 的往返 | 首次 60 到 73 ms（走中繼），打通直連後 15 ms |
| iOS 18.7 Safari 連 tailnet 內 `http://` | 正常顯示，`location.protocol` 是 `http:`，不會被轉去 https |

`collectStatus` 21 ms 表示每次請求即時算就夠，`helm serve` 不需要自己再存一份快取。

Tailscale 節點清單的可用欄位：`HostName`、`OS`、`Online`、`Active`、`TailscaleIPs`。`Online` 只代表機器在 tailnet 上，不代表它跑著 helm。這兩件事在 P2 必須分開顯示。

## 6. helm serve

新增指令 `helm serve`。用 `node:http`，不加依賴，維持這個專案沒有 build step 的樣子。

### 6.1 綁定位址

啟動時跑 `tailscale status --json`，取 `Self.TailscaleIPs[0]`，綁那個位址。不寫死。

tailnet 位址會變（重新加入 tailnet、換帳號）。寫死的話 helm 會在一個沒有裝置連得到的位址上聽著，而每個檔案都還在原地、每項檢查都是綠的。那是這個專案最熟悉的失敗方式。

拿不到位址時以非 0 的結束碼退出，訊息說明是哪一步失敗（Tailscale 沒安裝、沒登入、或回應裡沒有位址）以及對應的下一步。**不退回綁 `0.0.0.0`**：那會把看板開在整個區網上，使用者沒有要求那件事。

Port 固定 7391。沒有特別理由，只是確認過不與本機既有服務衝突；寫進常數，`doctor` 與安裝流程都從同一處讀。

### 6.2 路由

| 路徑 | 回什麼 |
|---|---|
| `GET /api/sessions` | JSON，本機這一份 payload |
| `GET /` | 頁面 |
| 其他 | 404 |

每次請求即時呼叫 `collectStatus`。PR 刷新一律不在這條路徑上，沿用 `remote/kick.ts` 既有的處理方式。

### 6.3 檔案

| 檔案 | 做什麼 |
|---|---|
| `src/serve/bind.ts` | 解析 Tailscale 位址，拿不到就明確失敗 |
| `src/serve/payload.ts` | 把 `Board` 轉成頁面吃的形狀 |
| `src/serve/server.ts` | 建 server 與路由 |
| `src/serve/page.ts` | 頁面 HTML |
| `src/cli/serve.ts` | CLI 進入點 |

## 7. payload

頁面不吃 `Board` 的原樣。`SessionState` 裡的 `transcriptPath`、`cwd`、`pid` 送到手機上沒有用途，而且是本機路徑。

更重要的原因是 P2：多台機器合併時，合併的單位就是這份 payload。現在切出來，P2 不必重寫。

```
FleetPayload {
  host: string          // 這台機器的名字，取自 Self.HostName
  generatedAt: number   // 產生時刻
  projects: [{
    name: string
    sessions: [{
      id: string
      name: string
      lifecycle: 'running' | 'ended_clean' | 'crashed'
      confidence: 'high' | 'low'
      nativeStatus: 'busy' | 'idle' | null
      origin: 'interactive' | 'programmatic' | 'unknown'
      updatedAt: number
      live: { toolName: string, summary: string, ts: number } | null
      taskStatus: TaskStatus | null
    }]
  }]
  adapterFailures: string[]   // 沿用 Board 的同名欄位，不吞掉
  invalid: number
  prefsHealth: 'ok' | 'quarantined' | 'unreadable'   // 同樣沿用 Board 的同名欄位
}
```

`adapterFailures` 與 `invalid` 要一路帶到頁面上。一個 adapter 整個失敗時，頁面少掉一半內容而沒有任何說明，與 `Board` 註解裡寫過的那件事是同一個問題。

`prefsHealth` 同理，而且更難察覺：偏好檔被隔離時 pinned 的 14 天豁免會失效、hidden 的專案會冒出來，手機上的清單就真的與 `helm status` 不一致。表格、選單列與桌面 widget 三個呈現面都帶著這個訊號，手機是使用者最沒辦法回頭去終端機交叉查證的那一個，不能是唯一漏掉的。

`generatedAt` 在 P1 看起來多餘（頁面就在本機），但 P2 的過期標示完全靠它，現在就要有。

## 8. 常駐與收回

LaunchAgent，`~/Library/LaunchAgents/`，`KeepAlive` 讓行程掛掉後自己起來。

沒有 Tailscale 的機器不裝這一項，照 SwiftBar 與 Übersicht 的模式印一句安裝指引就好。裝了的話 `serve` 每次啟動都會拿不到位址而退出，`KeepAlive` 再把它拉回來，成為一個永遠不會停的重啟迴圈。同理，plist 要帶 `ThrottleInterval`：開機時 Tailscale 還沒連上是這個服務合理的暫時狀態，launchd 預設的 10 秒重試一次太密。

`helm install` 多裝這一項，`helm uninstall` 收回並刪掉 `~/.helm/serve.json`。那個檔案描述的是一個正在跑的服務，服務收掉之後留著它，`doctor` 會拿它去比對一個不存在的東西。`~/.helm` 底下其餘的 live 檔、快取與備份仍然不刪，那是使用者的資料。

收回時要真的把已載入的 job `bootout` 掉。刪掉 plist 不會讓它停下來，它會一路服務到下次重開機，而那時 `serve.json` 已經沒了：`doctor` 說不知道服務在哪，手機上的頁面卻還在更新，使用者剛剛才看到「解除安裝完成」。helm 手上有 `launchctl list`，這件事查得到，不需要用「如果它還在跑」這種假設句帶過。

照現有規矩：每一件事都印出來、先備份、只動 helm 自己那一筆。

`bind.ts` 要執行 Tailscale CLI，而它在 `/Applications/Tailscale.app/Contents/MacOS/Tailscale`，不在 launchd 給的 `/usr/bin:/bin:/usr/sbin:/sbin` 裡。`remote/spawn.ts` 的 `TOOL_DIRS` 已經為 `gh` 處理過同一題，沿用同一份清單並補上 Tailscale 的路徑。

Node 路徑沿用安裝流程既有的釘選方式。

## 9. doctor

檢查的是能不能運作，不是檔案在不在。

server 啟動時把綁定位址、port、pid 與啟動時刻寫進 `~/.helm/serve.json`，`doctor` 據此檢查四項：

1. `launchctl list` 確認 LaunchAgent 真的在跑
2. 實際打一次 `http://<綁定位址>:7391/api/sessions`，看回不回 200。這是唯一能證明它可用的檢查
3. 比對 Tailscale 目前的 `Self.TailscaleIPs[0]` 與 `serve.json` 記的綁定位址。位址變掉是這個設計最可能的靜默失效方式
4. 印出手機要開的網址，讓使用者可以直接照著輸入

第 1 項與第 3 項讀的都是宣稱，第 2 項才是實際結果。三者不一致時以第 2 項為準：`serve.json` 存在而請求打不通，說的是服務死了，不是設定壞了。

四項各自的失敗都要說出下一步，不是只說失敗。

## 10. 頁面

P1 只求可用，版面留給 P3。兩件事現在就要對。

每 5 秒輪詢 `/api/sessions`，與看板的重畫頻率一致。

頁面必須能說出「我拿不到資料」。手機離開 tailnet、Mac 睡著、server 掛掉，這三種情況都要顯示出來，不能繼續畫上一份快照。

實作方式：每次收到 200 就記下時刻。距離上一次 200 超過 10 秒（兩個輪詢週期）時，頁面切換成斷線顯示，並標出最後一次成功的時間。請求逾時與連線被拒都算沒收到，不必分開處理。

這個判定要有自己的計時器（每秒一次），不能掛在輪詢的尾端。掛在輪詢上的話「超過 10 秒」只會在 t=5、10、15 秒這幾個點被評估，橫幅的實際落點永遠是 15 秒。

回非 200 是第三種情況，不能併進上面兩種：那表示 helm 有回應，只是算不出狀態，而它把原因寫在 500 的 body 裡（§11）。頁面要顯示那個原因，不是顯示「確認那台 Mac 醒著、在 tailnet 上、helm serve 在跑」—— 那三件事在這個情況下全都是真的。

## 11. 錯誤處理

| 情況 | 行為 |
|---|---|
| Tailscale 沒跑、拿不到位址 | `serve` 拒絕啟動，說明原因與下一步 |
| Port 被占用 | 拒絕啟動，指出占用的行程 |
| `collectStatus` 丟例外 | 回 500 與原因；頁面顯示錯誤，不顯示空清單 |
| 某個 adapter 失敗 | payload 的 `adapterFailures` 帶出去，頁面顯示 |
| 手機連不上 | 頁面顯示斷線與最後成功時刻（§10）|

空清單與失敗必須長得不一樣。「這台沒有 session」與「helm 問不到」是兩件事。

## 12. 效能

每次請求 21 到 46 ms。頁面每 5 秒問一次，單一裝置的負載是每秒 4 到 9 ms 的工作量。不需要快取。

若之後有多個裝置同時開著頁面而出現負擔，再加快取，`remote/cache.ts` 的 stale-while-revalidate 可以直接沿用。P1 不做。

## 13. 測試

`bind.ts` 與 `payload.ts` 是純函式，直接測。

`server.ts` 用 `listen(0, '127.0.0.1')` 起在隨機 port 測路由，不碰 Tailscale，測完關閉，不留 port。

測試不碰真實家目錄（`HELM_NO_REAL_PREFS=1`），不寫 `~/.claude`，不留暫存目錄。

要有一條交叉比對測試：`payload.ts` 算出的 lifecycle 與 `helm status` 使用同一個判定來源，不是第二份手抄的邏輯。`widget.ts` 已經有一份手抄的 `statusOf` 複本（列在 P3 待處理），不要再產生第二份。

## 14. 已知限制

- 雲端沙箱裡的 session 看不到（§2）
- 沒有裝 helm 的機器看不到，P2 也一樣
- Safari 網址列會標「不安全」。tailnet 內的流量本身是 WireGuard 加密的，那個標示描述的是有沒有 TLS。要去掉的話得改用 `tailscale serve`，代價是多一個外部設定狀態，P1 不做
- 網址是一串 IP，不好記。MagicDNS 名稱可用時 `doctor` 會一併印出

## 15. 完成的判準

1. iPhone 開 `http://<位址>:7391`，看到這台機器的 session
2. 同一時刻終端機 `helm status` 的 session 清單與頁面一致
3. 停掉 LaunchAgent 之後，頁面在兩個輪詢週期（約 10 到 11 秒）內顯示斷線，而不是繼續畫舊資料。上限是 11 秒而不是 10 秒，因為過期的判定每秒重畫一次：門檻是 10 秒，最壞情況會多等一次重畫
4. `helm doctor` 的四項檢查在服務正常時全綠，在停掉服務後指出是哪一項壞了
5. `npm run check` 通過
