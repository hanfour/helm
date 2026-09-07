# fleet payload 補上 idleSince — 設計

**日期**：2026-09-07
**狀態**：設計已核可，待實作計畫
**關聯**：2026-09-01-helm-peers-design.md（`FleetPayload` 的原始設計）、2026-09-07-project-planning-audit.md（發現這個落差的稽核 §6、§7）

---

## 1. 問題

`FleetPayload` 當初設計成「頁面要顯示的東西」，刻意不帶 `cwd` 與 `pid`（P2 規格 §7 有寫理由）。但同一份精簡也把 `idleSince` 一起拿掉了，而 `statusOf()`（`src/session-status.ts`）判斷一個 session 是不是「跑完了」，靠的正是這個欄位：

```ts
if (s.nativeStatus !== 'idle' || s.idleSince === null) return 'idle'
const age = nowMs - s.idleSince
return age >= 0 && age < DONE_WINDOW_MS ? 'done' : 'idle'
```

稽核發現這件事同時擋住兩塊還沒開工的規劃：P3b（終端機顯示其他機器的 session）沒辦法對 peer 的 session 算出跟本機一致的狀態；P3c（手機頁面）現在只分 `running`／`crashed`／其他（`src/serve/page.ts` 裡把 `lifecycle` 轉成 CSS class 的那個三元式），沒有辦法畫出「跑完了」這個狀態，不是前端偷懶，是資料裡本來就沒有這個欄位。

## 2. 範圍

### 目標

1. `FleetSession` 補上 `idleSince`，讓兩塊規劃都拿得到判斷 done 狀態需要的原始資料
2. 定出 TypeScript 端與瀏覽器端該怎麼消費這份資料，不要在兩塊規劃各自開工時重新吵一次
3. 明確排除不需要的欄位，不順手加

### 非目標

- 不做 P3b 或 P3c 本身的實作，那是各自的 brainstorming
- 不決定 P3b 怎麼把 CLI 接到 peer 資料（HTTP、同步 curl、寫快照到磁碟，這幾個選項的取捨留給 P3b 自己的設計）
- 不解決 `HELM_NO_DONE` 搆不到手機頁面這件事，見 §7

## 3. 加什麼、不加什麼

`src/serve/payload.ts` 的 `FleetSession` 加一個欄位：

```ts
idleSince: number | null
```

跟 `src/types.ts` 的 `SessionState.idleSince` 同型：絕對時間戳，不是「已經閒置多久」這種算好的差值。`toPayload()` 多搬一個欄位過去，跟現有那九個欄位待遇相同：只搬不算。

**不加 `aggregateStatus`。** 它是 `PRIORITY.find(k => keys.has(k))`（`src/session-status.ts` 的 `PRIORITY`）這種對一組 `StatusKey` 取優先序的一行邏輯，任何拿到 session 陣列的消費端都能自己算。傳一個算好的值反而會製造第二個「這個值是哪個時間點算的」問題，理由見 §4。

**不加 `path`。** 稽核原本以為 `renderTable` 需要它，查證後發現 `renderTable`（`src/render/table.ts`）沒有用到 `.path`。`ProjectView.path` 的三個既有用途（檢查本機目錄還在不在、比對本機偏好設定、`helm open` 用路徑消歧義，都在 `src/projects/resolve.ts`、`src/projects/group.ts`）全部是本機檔案系統的概念，對另一台機器的專案沒有意義，而且 P2 的頁面已經按機器分組顯示，每台機器自成一節（`2026-09-01-helm-peers-design.md` §4），同名專案不需要靠路徑分辨。

## 4. 為什麼傳原始時間戳，以及消費端要拿什麼當「現在」

傳原始時間戳而不是算好的 done／idle，理由是 peer 資料會被快取（P2 的 stale-while-revalidate，10 到 60 秒的門檻，`src/serve/merge.ts`）。算好的離散值在快取撐住的那段時間裡可能已經翻過去，而收到的那一端看不出來。

但傳時間戳之後有第二個問題，這份規格的初稿沒有處理：`idleSince` 是寫它的那台機器的牆鐘。P2 §3.4 對這件事有明文規定：「整條路上不採信 mac-mini 的時鐘，也不採信手機的牆鐘」，P2 的年齡計算因此完全不碰對方的時間戳。

要分清楚被禁止的是哪一種用法：

- **兩台機器各出一個運算元相減**，例如 `h4 的 Date.now() - mac-mini 寫的 idleSince`。時鐘偏差會整個進到結果裡，這是 §3.4 禁止的
- **同一台機器的兩個時間戳相減**，例如 `generatedAt - idleSince`（兩個都是 mac-mini 寫的）。偏差是兩者共有的，相減時自己抵銷，結果與那台機器的鐘準不準無關

下面的公式只用後者，再加上一段純粹在本機的鐘上量出來的長度。所以它是 §3.4 那條原則的延伸，不是例外。

**消費端要傳的「現在」是每台機器各自的有效時刻，不是 `Date.now()`：**

```
nowMs = machine.payload.generatedAt + machine.ageMs
```

`statusOf` 內部算的 `nowMs - idleSince` 就展開成：

```
(generatedAt - idleSince)   兩個值都出自那台機器自己的鐘
+ ageMs                     h4 的鐘量的（P2 §3.4 定的算法）
```

兩段各自單一時鐘，沒有跨機器相減。`MergedMachine` 已經同時帶著 `payload.generatedAt` 與 `ageMs`（P2 §7），需要的值都在手上。

本機那一組自動退化成現行行為，不需要特例分支：`merge.ts` 的 `selfMachine` 給 self 的 `ageMs` 是 0，而 self 的 `generatedAt` 就是這次請求的時刻，所以算出來就是 `now - idleSince`。

手機頁面再往上加一段瀏覽器的單調計時（`performance.now() - receivedAt`），與 `page.ts` 現在畫年齡的做法同一條路。

**`statusOf` 本身不用改**，要改的只是呼叫端傳什麼進去。P3b 與 P3c 接線時照這個公式傳。

## 5. TypeScript 消費端：重用，不複製

`statusOf()` 與 `aggregateStatus()`（都在 `src/session-status.ts`）現在的參數型別釘死在 `SessionState`。要窄化成一個結構介面：

```ts
interface StatusInput {
  lifecycle: Lifecycle
  nativeStatus: NativeStatus | null
  idleSince: number | null
}
```

`SessionState` 跟補完 `idleSince` 之後的 `FleetSession` 都會自動滿足這個介面（TypeScript 的結構化型別，不需要顯式實作）。P3b 那一端（`helm status` 或任何跑在 TypeScript 裡的合併層）直接 `import { statusOf, aggregateStatus }`，不必手抄第二份。傳進去的 `nowMs` 照 §4 的公式算，不是 `Date.now()`。

這個窄化本身不動 `statusOf`／`aggregateStatus` 的行為，只是把參數型別從一個具體型別換成一個它們本來就只用到那三個欄位的結構介面。

**「零複製」只涵蓋 `statusOf` 與 `aggregateStatus` 這兩個函式，不涵蓋整條標籤路徑。** 終端機畫一個 session 還用到兩樣東西，兩樣都讀 `lifecycleConfidence`：

- `isUnearnedClaim(s)`（`src/session-status.ts`）：低信心的 `ended_clean` 要印「沒有動靜」而不是「已結束」，因為後者是 helm 沒有掙得的宣稱。這個函式的註解自己寫著「每一張畫標籤的臉都得問這一句，放在這裡就是為了不讓第三張臉忘記」
- `render/sessions.ts` 與 `render/table.ts` 裡直接讀 `lifecycleConfidence` 決定要不要加 `?` 後綴與變淡的地方

`toPayload` 把這個欄位改名成 `confidence`（`payload.ts`），所以 `FleetSession` 餵不進去，而且**這不是窄化型別能解決的，是欄位名不同**。

P3b 接線時要在單一位置把 `FleetSession` 轉成這兩者吃得下的形狀：

```ts
{ lifecycle: s.lifecycle, lifecycleConfidence: s.confidence }
```

轉換只做這一次，不要在每個呼叫點各寫一次，也不要為了繞過它而讓 peer 的 session 跳過 `isUnearnedClaim` 的判斷。跳過的後果是 mac-mini 上一個低信心的 `ended_clean` session 在 h4 的終端機上印出「已結束」，那正是這個專案設計 `isUnearnedClaim` 要防的事。

## 6. 瀏覽器端：要複製，但範圍窄，而且必須有交叉比對測試

`PAGE_SCRIPT`（`src/serve/page.ts` 裡當成字串內嵌的那段 JS）跑在瀏覽器裡，import 不進 TypeScript 模組。

**現況（既有缺口，不是這次才有的）**：`page.ts` 裡把 `lifecycle` 轉成 CSS class 的那個三元式已經在判斷它（分 `running`／`crashed`／其他），這已經是 `statusOf()` 判斷邏輯的一部分被悄悄複製了一次，沒有任何測試釘著這份複製跟 `session-status.ts` 是不是一致。

**這次要補的範圍**：busy／done／idle 那三個分支，也就是 `nativeStatus !== 'idle'` 的判斷、`DONE_WINDOW_MS` 那個門檻常數、以及 `age >= 0` 那個時鐘偏移的負數保護。不複製 `HELM_NO_DONE` 那個分支：那是機器層級的環境變數，瀏覽器讀不到，複製了也沒有意義。

**交叉比對測試是這次的硬性要求，不是可選項。** 這個專案已經因為 `widget.ts` 手抄一份 `statusOf` 複本吃過虧（那是 P3a 移除的兩個舊看板之一），這次是同一個函式的第二次複製機會，不能重蹈覆轍。測試沿用 `src/serve/page-script.test.ts` 既有的 `node:vm` 骨架，那個骨架已經能真的執行 `PAGE_SCRIPT`。fixture 矩陣要讓 `lifecycle`、`nativeStatus`、`idleSince`、`nowMs` 每個維度各自獨立變化，不是只測幾組「看起來會撞到」的組合。這個專案的記憶檔案裡記著一次真的因為 fixture 沒讓每個維度都變成變數而漏掉的 bug（widget 複製了 `statusOf` 但顏色比不了，另外守，fixture 沒有覆蓋到那個維度）。

P3c 動工時，這條交叉比對測試同時補上 §6 提到的既有缺口（`lifecycle` 那部分的複製也一起釘住），不要只測這次新加的三個分支。

## 7. 已知限制：`HELM_NO_DONE` 的作用範圍在跨機器之後沒有定義

`HELM_NO_DONE` 是讀伺服器那台機器的環境變數（`src/session-status.ts` 裡 `statusOf` 那段回退開關的註解）。手機的 done／idle 判斷發生在瀏覽器裡（§6 決定的方向），瀏覽器讀不到伺服器的環境變數。

真要接起來，`/api/fleet` 得多傳一個布林值反映「這台現在有沒有開回退」，不能傳環境變數本身。**這次不解決**，先寫下來，免得哪天有人在生產環境設了 `HELM_NO_DONE=1` 卻發現手機頁面沒有跟著退回，被當成一個新發現的 bug 重新調查一次。

終端機那半段有同樣的問題，而且方向相反。`statusOf` 讀的是跑它的那個行程的環境變數，所以跨機器之後：

| 情況 | 實際行為 |
|---|---|
| h4 設了、mac-mini 沒設 | h4 的 `helm status` 對 mac-mini 的 session 也一律回 `idle`。一台的開關管到了另一台的資料 |
| mac-mini 設了、h4 沒設 | 完全沒有效果。`toPayload` 不呼叫 `statusOf`，送出去的是原始 `idleSince`，h4 照自己的判斷算 |

哪一個對，取決於這個開關是「這張臉不要說跑完了」（viewer-scoped）還是「這台機器的 done 判定不可信」（producer-scoped）。`session-status.ts` 的註解寫「上線後若發現『跑完了』誤判率高就退回舊行為」，講的是判定品質，那是 producer 的性質；上面提的修法（`/api/fleet` 多傳一個布林值反映「這台」有沒有開回退）也預設 producer-scoped。

**這次不做這個決定**，但 P3b 接線時會在沒有決定過的情況下繼承 viewer-scoped。要嘛那時候有意識地確認 viewer-scoped 是想要的，要嘛照 producer-scoped 補那個布林值。

## 8. Schema 與相容性

`FleetPayloadSchema` 的 `SessionSchema`（`src/serve/payload.ts`）比照現有欄位的規矩加一行：

```ts
idleSince: z.number().nullable().catch(null),
```

跟 `nativeStatus`、`live`、`taskStatus` 那幾個欄位同一個模式：舊版 helm 的機器沒有這個欄位時，新版讀到的是 `null`，不會整份拒絕（P2 規格 §8 定的相容策略）。

升級的空窗期會有一個看得見的降級：舊版 peer 沒有這個欄位，落地是 `null`，而 `statusOf` 對 `idleSince === null` 一律回 `idle`。所以對方機器上真的剛跑完的 session，在新版機器的畫面上會顯示成「等輸入」而不是「跑完了」，那個專案在 `PRIORITY` 的排序也會從 `done` 掉到 `idle` 而往後排。

方向是少報不是多報，與「所有不知道都滑出 done」這條 invariant 一致，而且對那台機器來說就是現況（它今天根本畫不出 done）。對方升級後自己會好。寫在這裡的理由跟 §7 一樣：免得空窗期有人把它當成新 bug 查一輪。

## 9. 隱私

`idleSince` 不比現有欄位洩漏更多。`updatedAt` 已經在傳輸清單裡，`idleSince` 只是同一個時間軸上再多一個點，不需要新的護欄說明（P2 規格 §8 那段講「peer 餵過來的專案名與 session 名是不可信輸入」的護欄針對的是顯示層的跳脫，跟這裡無關）。

## 10. 測試

- `toPayload()`：`SessionState.idleSince` 為 `null` 與有值兩種情況都要搬過去，比對輸出
- schema 相容性：沒有 `idleSince` 欄位的舊格式 payload（模擬舊版 peer）驗證後 `idleSince` 落地是 `null`，不是整份被拒絕
- `StatusInput` 這個結構介面：型別層級的斷言，確認 `SessionState` 與 `FleetSession` 都滿足它（這條測試如果哪天有人動了其中一邊的欄位名而另一邊沒跟上，`npm run typecheck` 要能抓到）
- §6 那條交叉比對測試留給 P3c 的實作計畫寫，這裡只定下它是必要條件與 fixture 矩陣的要求

## 11. 完成的判準

1. `FleetSession` 有 `idleSince`，`toPayload()` 搬過去，`FleetPayloadSchema` 驗證通過且相容舊格式
2. `statusOf()` 與 `aggregateStatus()` 的參數型別窄化成結構介面，`npm run typecheck` 通過，四個既有呼叫端（`render/table.ts`、`render/sessions.ts`、`cli/open.ts`、`projects/group.ts`）不用改
3. `npm run check` 全綠
4. 這份規格本身：P3b 動工前讀過 §5，P3c 動工前讀過 §6 與 §7，不用重新推導
