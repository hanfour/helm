# helm 跑完狀態 — 設計

**日期**：2026-08-24，2026-08-25 依圓桌審查改寫
**狀態**：設計待核可
**關聯**：2026-08-11-helm-design.md 的 §7（專案納入規則）、§11（UI）；2026-08-14-helm-task-status-design.md
**設計畫布**：https://claude.ai/code/artifact/cb05fafe-2fc4-451c-b736-43e32a8323e3

---

## 1. 問題

使用者回頭看 helm，最常問的是「我剛剛那個跑完了嗎」。

看板回答不了。`statusOf` 的四個值裡，「剛跑完、正等你回去」和「放著兩小時沒動」都是 `idle`：同一個字符、同一個標籤、在終端機是同一個顏色。相對時間那一欄也分不出來，因為 `busy` 的 session 一樣顯示「剛剛」。

還有一種 session 更需要使用者處理，而看板完全看不見：卡在權限提示上等你按 y 的那一種。它的產出是零，而且是零到你按下去為止，但在時間推論裡它跟「放著沒動」長得一模一樣。

選單列的標題只講優先序最高的那一類，而 `PRIORITY` 是 `crashed > busy > idle`。三個在跑、一個剛停下來時，標題說「3 在跑」，把使用者唯一要採取行動的那件事蓋掉。

同一天量到的另外兩件事：

- `helm status` 列出 10 個專案，其中 6 個是 12 天前以上、每個只剩一個 session 的殘骸。選單列已經用 `renderFinished` 把它們摺成「其他 N 個專案」，終端機與桌面卡片沒有。
- 桌面卡片的 `rowOf` 直接 map 全部 projects，那 6 列在 300px 寬的卡片上畫的是 `color: transparent` 的佔位點。

## 2. 目標與非目標

### 目標

1. 看板能區分「剛跑完」與「放著沒動」
2. 看板能標出「正在等你回答」
3. 這兩類在選單列標題上贏過「在跑」
4. 跑完那一刻主動通知一次
5. 三個會列出專案的面用同一條線決定什麼該摺起來
6. 需要使用者處理的專案排在列表前面
7. 只列使用者自己開的 session，程式跑的不佔版面

### 非目標

- 不統一三份色票。`glyphs.ts` 的 ANSI 表、`widget.ts` 的 `DOT`、`swiftbar.ts` 的顏色名稱各自演化的問題留給下一階段。但 `idle` 目前佔著綠色 32（與 `busy` 同色）這一格要在這一版讓出來，否則新狀態沒有顏色可用
- 不做焦點機制。不追「最後互動的那一個」，也不加 `helm watch`。同時有三個跑完就標三個
- 不通知中斷。理由不是誤報成本，而是 crash 沒有 hook 可掛，唯一的來源會是輪詢，而輪詢要付一份跨行程的去重記錄。未來要做的話只通知 `lifecycleConfidence === 'high'` 的中斷

## 3. 判定

### 3.1 兩個新狀態

`StatusKey` 增加 `done` 與 `waiting`。`statusOf` 改為：

```ts
export function statusOf(s: SessionState, nowMs: number): StatusKey {
  if (s.lifecycle === 'crashed') return 'crashed'
  if (s.lifecycle === 'ended_clean') return 'ended'
  if (s.nativeStatus === 'busy') return 'busy'
  if (s.awaitingSince !== null) return 'waiting'
  // registry 沒說它閒著，就不宣告它跑完了
  if (s.nativeStatus !== 'idle' || s.idleSince === null) return 'idle'
  const age = nowMs - s.idleSince
  return age >= 0 && age < DONE_WINDOW_MS ? 'done' : 'idle'
}
```

`DONE_WINDOW_MS` 為 30 分鐘。

`idleSince` 與 `awaitingSince` 是 `SessionState` 的兩個新欄位，來源不同、可靠度不同，見 §3.2 與 §3.3。

三個防護寫在型別裡而不是註解裡：`nativeStatus !== 'idle'` 擋掉「helm 沒看到它忙」被讀成「helm 看到它閒」；`idleSince === null` 擋掉沒有資料時的猜測；`age >= 0` 擋掉時鐘壞掉時往正面宣告倒。`done` 是這五個狀態裡唯一一個正面宣告，所以它的預設值跟其他四個相反：所有「不知道」都滑出 `done`。

### 3.2 done 從 registry 讀，不從 transcript mtime 讀

原本的設計是拿 `updatedAt` 當「什麼時候跑完」。量測推翻了它。

`~/.claude/projects` 的 898 個 transcript，最後一行的型別分布：

| 最後一行的 type | 檔數 |
| --- | --- |
| `last-prompt` | 686 |
| `ai-title` | 86 |
| `atis-latch` | 77 |
| `file-history-snapshot` | 28 |
| `system` | 10 |
| `assistant` | 2 |
| 其餘八種各 1 到 2 | 9 |

檔案 mtime 減去檔內最後一個 user 或 assistant 行的 timestamp：中位數 0.1 秒、p90 2.2 秒，所以 93% 的檔案這個值是準的。問題在尾端：65 個檔（7.2%）差超過 60 秒，**43 個（4.8%）差超過 30 分鐘**，最大的一個差 223.5 小時。那 43 個會被無中生有地標成「跑完了」。

`last-prompt` 是使用者在輸入框打字（還沒送出）就會寫的。所以這個缺口會反向發作：使用者回去、開始打字、沒送出，mtime 跳到現在，窗口重新計時，「跑完了」再亮 30 分鐘。

`discover.ts:107` 的 `Math.max(e.updatedAt, transcript?.mtimeMs ?? 0)` 回答的是「使用者最後在這裡做了什麼」，給相對時間欄與 14 天活動窗口用，那個用途它是對的。把它同時當成「這一輪什麼時候跑完」是兩件事混在一起。

registry（`~/.claude/sessions/<pid>.json`）有 `statusUpdatedAt`，是 Claude Code 自己寫的、不經過 transcript，也就不受雜務寫入污染。實測三個活著的 registry 檔都有這個欄位。`idleSince` 取自它，且只在 `status` 為 `idle` 時有值。

`discover.ts` 的 `fromRegistry` 在 `statusUpdatedAt` 缺席時退回同一個 registry 檔的 `updatedAt`（`e.statusUpdatedAt ?? e.updatedAt`），而不是直接判 null。這個 fallback 為什麼安全：最終審查實測這台機器上五個活著的 registry 檔，`updatedAt` 與 `statusUpdatedAt` **逐一相等**，其中一個是閒置超過 6 小時的 session，值凍在 6 小時前那一刻沒有再動過——不是心跳，是同一次「轉成 idle」寫入的兩個欄位。`updatedAt` 跟 `statusUpdatedAt` 一樣是 Claude Code 自己寫的，不經過 transcript mtime，所以退到它不會把 §3.2 開頭那個「transcript mtime 混進雜務寫入」的問題帶回來。這條 fallback 只在舊版 Claude Code 沒寫 `statusUpdatedAt` 時才會走到；一旦兩個欄位開始分岔，這裡要重新量一次。

registry 在乾淨結束時會被刪掉，看起來像是個問題，其實正好界定了 `done` 的適用範圍：沒有 registry 的 session 走 `lifecycle.ts:61` 的 `fromAbsence` 判成 `ended_clean`，在 §3.1 的第二行就 return 了，根本走不到時間判斷。所以 `done` 的定義域完全落在「registry 存在」的範圍內，`idleSince` 為 null 時退回 `idle` 不會漏掉任何本來該是 `done` 的 session。

使用者回去送出新的 prompt 時 session 轉為 `busy`，`statusUpdatedAt` 跟著更新，這一輪結束後又是新的 `done`。窗口因此不必處理「已經認領過」。

### 3.3 waiting 只能從 hook 事件來

「正在等你回答」在任何以時間推論的體系裡都長得像「放著沒動」：卡在權限提示時，registry 的 `statusUpdatedAt` 跟 transcript mtime 一樣停在提示彈出的那一刻。把判定基礎從 mtime 換成 registry 救不了它。

它唯一的來源是 Claude Code 的 `Notification` hook 事件，`notification_type` 為 `permission_prompt` 或 `agent_needs_input`（§7）。hook 收到就寫 `~/.helm/waiting/<session-id>.json`，形狀與生命週期沿用現有的 `~/.helm/live/`。

marker 什麼時候失效：registry 的 `statusUpdatedAt` 比 marker 的 mtime 新時，代表狀態在 marker 之後又變過（使用者按了、或 agent 繼續跑了），marker 作廢。這條規則不需要另一個 hook 去清，也不需要跨行程協調。`helm doctor` 沿用清 live marker 的那套掃除。

hook 沒裝、被停用、或這個 session 不觸發時，`awaitingSince` 為 null，那個 session 退回 `idle`。「等回覆」是唯一一個依賴 hook 的狀態，其餘四個不受影響。

### 3.4 呼叫端

`statusOf` 多一個必填參數。實測非測試呼叫點共 8 處：

| 位置 | 處理 |
| --- | --- |
| `session-status.ts:22` | `sessions.map(statusOf)` 改成 `sessions.map((s) => statusOf(s, nowMs))` |
| `session-status.ts:36` | `isUnearnedClaim` 改判 `s.lifecycle === 'ended_clean'`，等價且不需要時間 |
| `render/table.ts:115,122,185` | 四個私有函式各多收一個 `opts` |
| `render/swiftbar.ts:67,223,234` | `renderTitle` 改收 `opts` |
| `render/sessions.ts:35` | 傳 `opts.nowMs` |
| `cli/task-status-of.ts:42` | 改判 `s.nativeStatus === 'busy'`，不讓 `TaskStatusDeps` 多一個 `nowMs` |
| `hook/widget.ts:81,99` | 複本同步改。`viewOf` 已經把 `nowMs` 傳給 `rowOf`，再傳給 `titleOf` |
| `projects/group.ts:51` | `aggregateStatus(group, deps.nowMs)`，`GroupDeps` 已有 `nowMs` |

`session-status.ts:22` 是唯一會靜默壞掉的一個。`Array.prototype.map` 的 callback 型別是 `(value, index, array)`，兩參數的 `statusOf` 對它可指派，於是 index 被當成 `nowMs`。實測 `npx tsc --noEmit --strict` 對這個寫法 exit 0，執行結果從 `['idle']` 變成 `['done']`，所有閒置 session 一律被判成剛跑完。

「必填參數擋得住某個面忘記傳」這句話在這個 repo 只有一半成立。實測套上改動後 `session-status.test.ts` 的 11 條仍用舊的一參數呼叫，`node --test` 11/11 綠，因為 `undefined - 0` 是 NaN、`NaN < DONE_WINDOW_MS` 為 false、直接退回 `idle`。只有 tsc 會報那 11 個 TS2554，而 `npm test` 走 `node --test` 只做 type stripping，tsc 只在 `npm run check` 裡。所以 §12 的第一條測試是「先跑 `npm run check`」，不是某個斷言。

`cli/task-status-of.ts` 那一列是刻意不傳 `nowMs`：`attachTaskStatus` 用 `statusOf` 只為了擋 `busy`，而 `busy` 判定不需要時間。給 `TaskStatusDeps` 一個 `nowMs` 預設值會在模組載入時求值，長跑行程會愈用愈舊。

### 3.5 Codex

Codex 的 `nativeStatus` 恆為 `null`（`adapters/codex/discover.ts:128`），也沒有 registry 與 hook。照 §3.1，Codex session 的 `idleSince` 與 `awaitingSince` 都是 null，永遠落在 `idle`。

也就是說 Codex 拿不到「跑完了」與「等回覆」。這是資料來源的差別，不是刻意的降級。在 Codex 開始提供同等訊號之前，不用 rollout 檔的 mtime 去猜：那正是 §3.2 量測推翻的那條路。

`lifecycleConfidence` 的既有低信心呈現不變。

### 3.6 窗口長度

30 分鐘。

先說原本寫在這裡的量測為什麼不算數：那份快照是在使用者坐在電腦前的那一刻取樣的，而「跑完了」只在使用者離座期間有意義，取樣點與生效點不重疊。「5、15、30 分鐘都是 2 個」證明的是那台機器那一刻的靜態分布，不能背書任何長度。

換成使用情境推導，30 分鐘會在兩種情況下給錯答案：

- 離座 50 分鐘（午餐）回來，agent 在第 5 分鐘跑完，窗口已過，看板說「等輸入」
- 一次開五個 agent 排隊跑，第一個第 3 分鐘完、最後一個第 40 分鐘完，第 45 分鐘回來看板說「1 跑完了・4 等輸入」，五個都好了卻只標一個

第二種比第一種糟：窗口把一批同質事件切成兩半，而切點跟事件本身無關。

即使如此仍然選 30 分鐘，理由是這一版的判定來源已經從 mtime 換成 registry（§3.2），先讓判定變準，再談窗口。窗口長度是這份規格裡最容易之後單獨改的一個常數，而且改它不需要動任何介面。

這個值寫成 `session-status.ts` 的具名常數，不開放設定。

## 4. 只列使用者開的 session

### 4.1 問題

2026-08-25 這台機器上 `~/.claude/projects` 有 898 個 transcript：

| entrypoint | session 數 |
| --- | --- |
| `sdk-cli` | 733 |
| `cli` | 94 |
| `sdk-ts` | 71 |

`cli` 是使用者在終端機開的，其餘兩種是程式呼叫的。corpus 這個專案的 265 個 session 裡有 264 個是 `sdk-cli`，其中 261 個在 2026-08-20 同一天開始，第一句 user turn 都是同一段批次提示詞。使用者自己開的只有 1 個。

看板現在把兩者算在一起。`helm status` 對 corpus 說「265 個 session」，摘要行說「已結束 384」，而這些數字沒有一個能幫使用者決定要接手誰。

沒有這條規則的話，「跑完了」會被同一件事淹掉：一次批次跑 261 個任務，選單列標題會說「261 跑完了」。

選單列的下拉已經是這個狀態。`renderProject` 展開專案底下的每一個 session，`helm menu` 現在實測輸出 1050 行，其中 corpus 一個專案就佔 795 行。用同一套 render 規則反推現況得到 1050，與實測相符，套上這條規則後是 78 行。

### 4.2 Claude Code 怎麼判斷

transcript 的每一個對話行都有頂層 `entrypoint` 欄位。registry 也有，實測三個活著的 registry 檔都帶著 `entrypoint: cli`；`registry.ts` 的 schema 用 `.passthrough()`，值已經在物件裡，只是沒宣告也沒人讀。schema 增加 `entrypoint`，活著的 session 從這裡拿，不必讀檔。

已結束的 session 沒有 registry，只能從 transcript 讀。`scanTranscripts` 現在只 stat 不讀內容（該檔第 19 到 30 行的註解寫明這件事並附了量測），這條規則要打破它，註解要一起改，否則下一次優化會把這次讀檔刪掉。

讀法必須是逐行 `JSON.parse` 取頂層欄位，不能拿正則掃位元組。正則今天在這台機器上 0 次誤中，但那是意外不是設計：使用者對話內容裡的引號在 JSON 行裡是跳脫的 `\"`，所以 `"entrypoint"` 對不上。會中的是同一行裡另一個真的、沒跳脫的 `entrypoint` 鍵，例如工具呼叫的參數，而 helm 自己這幾天正在討論這個欄位。構造驗證顯示切點決定答案：同一行被檔尾窗口從 `message` 切開之後，正則會讀到 `sdk-ts` 而正確答案是 `cli`。

窗口大小的量測（898 個檔，Node，逐行 `JSON.parse`，暖快取；這是設計階段用來比較各種窗口大小相對耗時的 bench，不是對出貨那份實作量的數字）：

| 讀法 | 檔尾命中 | 退檔頭再中 | 讀不到 | 耗時 |
| --- | --- | --- | --- | --- |
| 只 stat（現況） | 不適用 | 不適用 | 不適用 | 1.6 ms |
| 檔尾 8 KB | 705 | 157 | 36 | 68.3 ms |
| 檔尾 16 KB | 869 | 20 | 9 | 39.2 ms |
| 檔尾 32 KB | 898 | 0 | 0 | 52.9 ms |
| 檔尾 64 KB | 898 | 0 | 0 | 82.8 ms |

採 32 KB，不需要檔頭 fallback。8 KB 比 32 KB 慢，因為它逼出 157 次退檔頭，而檔頭那一讀要跨過第一行的 attachment：`entrypoint` 幾乎都落在第 2 或第 3 行，但讀到它的 byte 位置中位是 4.5 KB、p90 是 153 KB、最大 3.9 MB。

上面這張表決定窗口大小該選多少，32 KB 那一列的結論不變，但冷快取的數字不能沿用這裡：那組數字量的是檔尾 8 KB 加補讀檔頭這個後來被否決的方案，不是出貨的 `readEntrypoint`（32 KB、不補讀檔頭）。對出貨那份實作實測（899 個檔）：暖跑三次穩定落在 59 到 68 ms，冷跑（開機後第一次）303.3 ms。SwiftBar 每 5 秒跑一次會一直保溫，所以冷跑的影響僅限開機後第一次。

暖跑加在目前約 130 ms 的 `helm status` 上是約 189 到 198 ms，離 200 ms 只剩 2 到 11 ms，比設計階段估的 17 ms 更緊。所以快取是前提不是優化。快取不放 `cache/store.ts`：該檔的 `writeCache` 目前只有 `cli/brief-source.ts:69` 一個呼叫端（LLM 路徑，一次 57 到 86 秒），是 read-modify-write 且沒有版本檢查，讓 `helm menu` 每 5 秒寫它會蓋掉剛產生的簡報。抄 `adapters/codex/meta.ts:112-190` 的形狀寫成獨立的 `~/.helm/cc-meta.json`：只快取成功、dirty 才寫、`writeAtomic` 用 pid 命名 temp。key 用 sessionId 加 transcript 路徑，檔案 size 縮小時作廢。

### 4.3 Codex 怎麼判斷

Codex adapter 已經有這個判斷。`meta.ts:61` 從 rollout 第一行的 `payload.originator` 讀出 `isExec`，寫法是 `originator.includes('exec')`，讀不到就是 `false` 也就是列出。它目前只用在 `decideCodexLifecycle`，沒有用來決定要不要列。

改成也填 `origin`，不增加成本：`readMeta` 本來就在讀每個 rollout 的第一行。

這台機器上 197 個 rollout 有 181 個 `codex-tui`、16 個 `codex_exec`，但近 14 天的 5 個全部是 `codex_exec`。所以規則上線後 Codex 會暫時從看板上消失。這是這陣子的使用狀態，不是永久的。

### 4.4 兩個 adapter 各自報告，不各自過濾

`AdapterOptions` 這個型別在 repo 裡不存在，唯一出現的地方是這份規格的舊版。真正的介面是 `adapters/registry.ts` 的 `Adapter { id: string; collect: () => AdapterResult }`，零參數 thunk，選項在 `cli/status.ts:44-70` 建 closure 時各自帶進去。

做法改成：

1. `SessionState` 增加 `origin: 'interactive' | 'programmatic' | 'unknown'`。adapter 只報告讀到什麼，不決定要不要列
2. 過濾放在 `groupIntoProjects` 之前，跟 `attachTaskStatus`（`status.ts:73`）同一層。`group.ts:26-29` 的註解已經寫過理由：過濾放這裡是為了讓 adapter 對使用者偏好保持無知，而 `--all` 就是使用者偏好
3. 兩個 adapter 都用黑名單。`entrypoint` 開頭是 `sdk` 判 programmatic，`originator` 含 `exec` 判 programmatic，讀不到一律 `unknown`

白名單（「只收 `cli`」）不能用，理由有兩層。第一層是舊版規格自己造成的分歧：Codex 那邊讀不到就列出，Claude Code 那邊讀不到就濾掉，同一件事兩個答案。第二層是 `table.ts:131-135` 的註解講過的失敗模式：Claude Code 之後新增一個互動的 entrypoint 值，白名單會讓那整批 session 靜靜地從看板上消失，而使用者不會知道自己在找的東西為什麼不見了。

讀不到就列出。漏列一個使用者自己開的 session，成本是他找不到自己剛剛那個東西；多列一個程式跑的 session，成本是多一列。

### 4.5 兩個不受過濾的例外

`origin === 'programmatic'` 但符合下列任一條的 session 一律列出：

- `lifecycle === 'crashed'` 且 `lifecycleConfidence === 'high'`。高信心的中斷是 helm 少數真的驗證過的判定（registry 檔還在、PID 死了），把它藏起來等於丟掉這個看板存在的理由。一個 `sdk-cli` 的 session 崩掉代表某個自動化流程斷在半路，這正是使用者最需要知道、也最不會主動去下 `--all` 的一件事
- `taskStatus` 非 null。`swiftbar.ts` 的 `renderFinished` 註解已經替這件事寫過理由：一個行程結束但任務沒結束的 session，正是那一行會埋掉的東西。§8 的收合尊重了它，過濾也要

低信心的中斷照濾，那本來就是猜的。

### 4.6 --all 與預設值

`--all` 同時解除兩件事：非互動 session 的過濾，以及全結束專案的收合（§8）。兩者都是「看板預設只給你要處理的東西」的一部分。

`helm status`、`helm sessions` 都支援。選單列與桌面卡片沒有旗標可帶，一律套用預設。

預設值放進 `PrefsFile`，`--all` 是單次呼叫的覆寫。`group.ts:20` 的 `GroupDeps` 已經在傳 prefs，四個面共用同一份。現在多寫十幾行，之後要改預設就不必動四個面。

### 4.7 對數字的影響

同一份快照，過濾前後：

| | 過濾前 | 過濾後 |
| --- | --- | --- |
| corpus 的 session 數 | 265 | 1 |
| helm | 10 | 4 |
| onetoken | 31 | 3 |
| super-dsp-2.0 | 34 | 8 |
| super-dsp-2.0-clone | 45 | 3 |
| 摘要行的「已結束」 | 384 | 21 |
| `helm menu` 的輸出行數 | 1050 | 78 |

專案數不變，10 個專案每一個都至少有一個 `cli` session。

## 5. 優先序與排序

### 5.1 優先序

`PRIORITY` 改為 `['crashed', 'waiting', 'done', 'busy', 'idle']`。

`waiting` 排在 `done` 前面：跑完的 session 產出已經在磁碟上，晚十分鐘去讀不損失什麼；等你回答的 session 產出是零，而且是零到你按下去為止，損失隨時間累加。同一個下一步動作（`helm open`），機會成本的斜率不同。

`crashed` 仍然排最前面，它是異常。`busy` 排在 `done` 後面：還在跑的 session 不需要使用者做任何事。

同一組順序用在三個地方：`aggregateStatus`（專案列的點）、`renderTitle`（選單列標題）、`titleOf`（桌面卡片標題，`widget.ts` 的複本）。

`NOTE_ORDER`（`table.ts` 的專案列說明）同步。

### 5.2 列表排序

排序鍵三層：釘選、狀態優先序、最近活動。

釘選留在第一層。`include.ts:42` 的 `if (i.prefs?.pinned === true) return true` 讓釘選豁免 14 天活動窗口，也就是釘選現在的意思是「不管你的規則怎麼算，這個要在」。同一個開關不能在納入那一層壓過系統判定、在排序那一層被系統判定壓過。§8 也已經寫了「釘選的專案不摺，摺起來等於讓釘選失效」，三處要說同一句話。

排序函式放在 `renderTable`，`projects/group.ts` 的 `byPinnedThenRecent` 維持時間排序。狀態分組是為 `helm status` 這個靜態輸出做的決定，寫進 `group.ts` 會讓它同時落在每 5 秒重畫的選單列與每 10 秒重畫的桌面卡片上，而那兩個面的列會在使用者眼前跳動。`--json` 輸出也維持時間排序。

選單列的下拉不重排。標題已經處理了「等回覆與跑完了要贏過在跑」，使用者打開選單之後在十行以內找一個 `◇` 或 `◆` 花不到一秒。

`sessions` 陣列（專案底下的 session）維持純時間排序，`helm sessions` 是使用者指名要看的清單，位置穩定比浮動有用。

### 5.3 摘要行

`SUMMARY_ORDER`（`helm status` 最後一行）改為中斷、等回覆、跑完了、執行中、等輸入、沒有動靜、已結束。

「已結束」退到最後：那些沒有一個是使用者會採取行動的對象。「沒有動靜」是 helm 對自己判定不足的說明，比「已結束」更值得看見。`N 個專案` 維持在行首。

## 6. 呈現

### 6.1 狀態語彙

| key | 標籤 | 字符 | ANSI | 桌面 | 視覺層級 |
| --- | --- | --- | --- | --- | --- |
| `crashed` | 已中斷 | `✕` | 31 red | `#f87171` | 要你處理 |
| `waiting` | 等回覆 | `◇` | 33 yellow | `#fbbf24` | 要你處理 |
| `done` | 跑完了 | `◆` | 94 bright blue | `#60a5fa` | 要你處理 |
| `busy` | 執行中 | `●` | 32 green | `#4ade80` | 在跑 |
| `idle` | 等輸入 | `○` | 不上色 | `rgba(255,255,255,0.55)` | 背景 |
| `ended` | 已結束 | `.` | 90 bright black | 不畫點 | 背景 |

五個詞、三個視覺層級。詞留給看得仔細的人讀，符號與顏色只分三層。

形狀是主要編碼，顏色是備援。`◇` 與 `◆` 是同一個形狀家族，空心對實心沿用 `●` 與 `○` 既有的語意：實心是東西已經在裡面，空心是還沒有。這正是「等回覆」與「跑完了」的實際關係，它們是同一件事的兩個階段。

`idle` 從綠色 32 移到不上色。綠色現在同時代表「在跑」與「等輸入」，不移開的話新的藍色 `◆` 與綠色 `○` 會變成需要比對顏色才分得出的一組。

`crashed` 從 `●` 改成 `✕`。目前 busy 是綠 `●`、crashed 是紅 `●`，同一個字符、紅對綠，對紅綠色盲（男性約 8%）這兩個是同一個東西，而它們正好是嚴重度最高與最不需要理會的兩端。這一版動的就是 `glyphs.ts` 那張四行的表，順手修的成本接近零。

舊版規格拒絕新字符的理由是「`◆`、`◉`、`⊙` 在多數終端機是 ambiguous width，會讓靠等長對齊的欄位錯位」。這條不成立：`src/render/width.ts` 第 8 到 13 行寫明 `●`（U+25CF）本身就是 East Asian Ambiguous，程式刻意當成一欄寬，並接受「最壞就是飄一欄」。`○`（U+25CB）、`◇`（U+25C7）、`◆`（U+25C6）跟它同屬 EAW=A。理由若成立，現在正在用的兩個符號一樣不該用。

標籤全部是三個 CJK 字。`table.ts` 的註解說明了原因：CJK 佔兩個終端機欄位，`padEnd` 對不齊，等長是唯一能對齊那一欄的方式。「等你回答」是四個字，所以用「等回覆」。

`--no-color` 與非 TTY 時六種全靠形狀分開，這是形狀優先這條規則買到的東西。專案列（`cellsOf`）沒有狀態標籤欄，只有符號、名稱、時間、`note`、計數，所以符號必須自己說得清楚。

只發 16 色 SGR。`glyphs.ts` 現在就是這樣，而 helm 沒有任何 `$TERM` 或 `$COLORTERM` 偵測，要用 256 色得先寫偵測，那是下一階段的獨立工作。8 色退化時 94 會變成 34 藍、90 會變成 30 黑，後者是 `ended` 現在就承擔的風險，這一版不增加新風險。

### 6.2 選單列

標題用兩個字：`⚓ 1 跑完`、`⚓ 1 等回覆`。選單列寬度是四個面裡最貴的資源，`TITLE` 現有的字彙是「中斷」「在跑」「等輸入」。低信心時掛 `?`，與現有規則相同。

下拉的 session 列這一版不上色。`renderSession` 現在五種狀態一律是預設白色（顏色只出現在標題、中斷的專案列、和警告行），只替一兩種狀態上色的效果不是「它們被標出來」，是「其餘幾種變成未分類」。五種一起上是下一階段的事。這一版下拉只換符號：`SHAPE` 增加 `waiting: '◇'`、`done: '◆'`，`crashed` 改 `✕`。

標題的顏色要給 light 與 dark 兩個值。`#60a5fa` 是照深色卡片挑的，淺色選單列上對白底約 2.5:1。SwiftBar 的 `color=` 是否吃逗號分隔的雙值要先驗，驗不過就退回顏色名稱。

### 6.3 桌面卡片

`rowOf` 的點目前永遠是 `●` 或 `◍`，形狀負責的是信心不是狀態，所以 busy、crashed、idle 之間純靠顏色分。加第五個顏色會讓這件事更糟。

改成形狀給狀態、信心用 `?` 後綴（選單列與終端機本來就是這樣，widget 是唯一的例外）。`DOT` 增加 `waiting` 與 `done` 兩個 hex。

排序照 §5.2 留在 `renderTable`，所以桌面卡片的列不會因為狀態改變而跳位。`rowOf` 產出的列目前沒有任何 click handler，只有卡片本身掛 `onMouseDown={startDrag}`，所以「正要點的東西跳走」在這個面不會發生。

### 6.4 helm status

專案列的點與 `NOTE`、摘要行的順序如 §5、§6.1。

### 6.5 helm sessions

`LABEL` 增加 `waiting: '等回覆'` 與 `done: '跑完了'`。

`resumeHint` 目前只在 `crashed` 時提示 `helm open`。`waiting` 與 `done` 也提示：這兩個時刻正是 `helm open` 與 `helm brief` 唯一有用的時候。

## 7. 通知

### 7.1 掛 Notification hook，不是 Stop hook

舊版規格寫「『使用者人就在那個終端機前面』判斷不了，hook 拿不到前景視窗，60 秒門檻是這件事唯一便宜的近似」。這句話不成立。官方 terminal-config 文件原文：

> When Claude finishes a task or pauses for a permission prompt, and you appear to be away from the terminal, it fires a notification event.

Claude Code 自己就在算「使用者離開了沒」，並把結果變成 `Notification` hook 事件。這台機器是 2.1.243，事件現在就拿得到。

`notification_type` 的完整清單有 12 個值，helm 收其中三個：

| notification_type | 用途 |
| --- | --- |
| `agent_completed` | 發通知，並寫 `~/.helm/done/<session-id>.json` |
| `agent_needs_input` | 寫 `~/.helm/waiting/<session-id>.json`（§3.3） |
| `permission_prompt` | 同上 |

改掛之後，舊版 §7.2 的四個條件裡有三個消失：60 秒門檻（Claude Code 已經算過）、`stop_hook_active`（`Notification` 不會被 hook 自己引發）、「這個 session 是使用者開的」（見 §7.2）。舊版 §10 那段「要讀 transcript 最後一個 user turn 來算時長，實作要量不能假設」的效能未知數整段不存在。

`hook/settings.ts` 目前只驗證 `PreToolUse`，但 `scanReferenced` 已經走遍所有 event（該檔第 94 行）。寫入層要新增的是 `Notification` 的 schema 與 group 產生。

`isHelmGroup` 目前用 `matcher === '*'` 且 command 含 `record.mjs` 認人。第二個 hook 用別的檔名的話，`hasHelmHook`、`removeHelmHook`、`helmHookCommand` 三個一起失效，`uninstall` 會留下一個還在發通知的 hook。這三個函式要改成認得兩個 group。

`helm doctor` 也要改。`helmHookCommand` 回傳全部 event 裡的第一個命中，`health.ts:151` 把它標成「PreToolUse hook」。兩個 hook 之下，PreToolUse 掉了而 Notification 還在，doctor 會綠燈。

### 7.2 什麼時候不發

三個條件，全部滿足才發：

1. `notification_type` 是 `agent_completed`
2. `HELM_OFF` 未設定。與既有 hook 同一個開關
3. 這個 session 的 `origin` 不是 `programmatic`

第 3 條在實作前要量，不要照抄。SDK session 預設不載入 `~/.claude/settings.json` 的 hook（要在 SDK options 裡明確傳 `setting_sources`），所以它可能本來就不會觸發。`~/.helm/live/` 現在的 21 個 marker 全部屬於 `entrypoint: cli` 的 session、733 個 `sdk-cli` 一個都沒有，這是旁證不是量測。量法寫在 §14。

節流這一版不做，但要在上線前看過實際觀感：使用者一次開八個終端機下同一批指令，八個 agent 在相近時間收工，八則通知在幾秒內連發，macOS 會疊在通知中心但音效響八次。量法寫在 §14。

`SubagentStop` 這個 event 會為每一個子代理各觸發一次。helm 不掛它，但 `removeHelmHook` 是掃全部 event 的，install 那邊寫錯 event 名稱不會有任何測試擋下來。§12 因此有一條專門測 event 名稱。

### 7.3 由誰發

這台機器上沒有 `terminal-notifier`，只有 `/usr/bin/osascript`。

| 方式 | 得到 | 代價 |
| --- | --- | --- |
| `open "swiftbar://notify?…"` | 通知掛在 SwiftBar 名下，圖示與名稱都對，可帶 href | 只有裝了 SwiftBar 的人有 |
| `osascript -e 'display notification …'` | 每台 mac 都有 | 見下方實測，這條路不能當退路 |
| 自帶 `helm.app` | 名稱與圖示完全受控 | 安裝要多放一個未簽名的 app，Gatekeeper 會擋，而 helm 目前的安裝承諾是四個可還原的檔案 |

2026-08-26 實測了 `osascript` 這條，結論比原本估的差得多，所以先寫在這裡：

那則通知的兩行排版沒問題（標題塞得下錨點加專案名加狀態，內文放時長與 `helm open` 加短 id 讀得完）。問題在圖示與點擊。圖示是「指令碼編輯程式」的紙捲，跟 helm 沒有任何視覺關聯，在通知中心一排訊息裡認不出來源。而**點下去會啟動指令碼編輯程式，並跳出一個「要開哪個檔案」的 iCloud 開檔對話框**。使用者收到通知當下想做的是回去看那個 session，得到的是一個無關 app 的檔案選擇器。

`display notification` 帶不了目標，所以這不是參數調得好就能修的，是這條路的性質。於是它不能當「沒裝 SwiftBar 的人」的退路：不做通知都比按下去跳出檔案選擇器好。

剩下兩條的取捨因此變成：`swiftbar://notify` 能用的話就用它（圖示與名稱跟選單列一致，而且帶得了 `href`，點擊才有機會回到那個 session）；不能用的話，這個功能就只給裝了 SwiftBar 的人，或者去付自帶 `helm.app` 的 Gatekeeper 代價。實作的第一件事仍然是把 `swiftbar://notify` 那條驗掉。

通知內容兩行：標題 `⚓ super-dsp-2.0 跑完了`，內文 `4 分 12 秒・helm open a1b2c3d4`。不放 prompt 內容：macOS 預設在鎖定畫面顯示通知預覽。

session 名稱來自 registry 的 `nameSource`，是 AI 從使用者內容生出來的字串。串進 URL 之前要編碼，§12 有一條專門測含 `&`、`?`、`#`、換行的名稱。

### 7.4 Codex

不發。Codex 沒有對應的 hook，唯一的來源會是輪詢加 mtime 推測，而 §3.2 的量測已經推翻那條路。

### 7.5 hook 的形狀

沿用 `record.mjs` 的既有約束：沒有任何 import 的 `.mjs`、以 `async` 安裝、任何路徑都 exit 0、錯誤寫進 `~/.helm/hook-errors.log`。

`Notification` 一輪最多跑幾次，比 `PreToolUse` 的每次工具呼叫壓力小得多，仍然照同一個形狀寫。

## 8. 全結束的專案收合

`helm status` 與桌面卡片採用選單列已經在用的那條線：`aggregateStatus === null`，也就是 `swiftbar.ts` 的 `isLive` 的反面。

- `helm status`：摺成一行「另外 N 個專案都結束了，helm status --all 列出」
- 桌面卡片：摺成一行「另外 N 個都結束了」，沒有展開方式

`ended` 保留為內部 `StatusKey`。§6.1 把它從視覺上降級成一個句點加暗灰，但收合這條線掛在 `aggregateStatus === null` 上，而 null 的意思是「這裡每一個 session 都是 `ended`」。把 `ended` 併進別的值會讓這條線沒地方掛：全部結束的專案該回 null（可以摺），有 session 卡在權限提示的專案絕不能回 null，合併後兩者會是同一個值。呈現層的格數與資料層的 `StatusKey` 不必一樣多。

中斷的專案 `aggregateStatus` 永遠不是 `null`，摺不進去。`waiting` 與 `done` 同理。這條性質在 `renderFinished` 的註解裡已經寫明，並且有測試守著。

釘選的專案不摺，即使底下每個 session 都結束了。選單列現有的 `renderFinished` 也要跟著加這條，否則三個面又分岔。

收合與 §4 的過濾都由 `--all` 解除。兩者是不同的規則：過濾看的是 session 怎麼開的，收合看的是專案還有沒有活著的 session。一個專案可以只剩程式跑的 session 而被過濾成空，也可以有互動 session 但全部結束而被收合。

## 9. 錯誤處理

所有「不知道」都滑出 `done`，這條規則在 §3.1 的程式碼裡已經寫死，這一節列出它涵蓋的情況：

| 情況 | 結果 |
| --- | --- |
| registry 讀不到或解析失敗 | `nativeStatus` 為 null，落 `idle` |
| `status` 是模型不認得的值（Claude Code 已有第三個值 `shell`） | schema 的 `.catch(null)` 給 null，落 `idle` |
| `idleSince` 為 0 或缺欄位 | 落 `idle` |
| `nowMs - idleSince` 為負（時鐘回撥、檔案時間異常） | `age >= 0` 擋掉，落 `idle` |
| `nowMs - idleSince` 為極大值 | 落 `idle` |
| transcript 是空檔或讀不到完整的一行 JSON | `origin` 為 `unknown`，列出（§4.4） |
| NTP 修正幾分鐘 | 窗口兩端都可能翻，後果是徽章錯一次，不丟例外 |

負數落 `idle` 而不是落 `done`，這跟 `decideCodexLifecycle:198` 的 `Math.max(0, …)` 是同一個安全方向：那裡往「還在跑」倒，這裡往「不宣告」倒，兩處都是不做正面宣告。

通知失敗不影響任何東西：hook 一律 exit 0，錯誤寫進 `hook-errors.log`，`helm doctor` 讀得到。

## 10. 效能

`statusOf` 多兩個比較與一個減法，`helm status` 目前的行程內部量測是約 130 ms，這個改動量不到量測誤差。

讀 `entrypoint` 是這份規格唯一有量級的成本，但描述它要分清楚兩個組態，不能只講一組數字。

**沒有快取的組態（不出貨）**：對出貨那份 `readEntrypoint` 實作直接量測（899 個檔、檔尾 32 KB、逐行 `JSON.parse`，不經過 `cc-meta.json`），暖跑 59 到 68 ms、冷跑（開機後第一次）303.3 ms。暖的加上原本約 130 ms 的 `helm status` 是約 189 到 198 ms，離 `helm menu` 每 5 秒一次的 200 ms 預算只剩 2 到 11 ms。這組數字說明的是「快取是前提不是優化」這句話為什麼成立：沒有 §4.2 的獨立快取，這份規格幾乎把預算吃光。

**出貨的組態**：Task 4 對 `collectStatus` 整條路徑（含 `cc-meta.json` 快取與 §4 的過濾）實測，暖跑三次穩定落在 110 ms、92 ms、91 ms，冷跑（`~/.helm/cc-meta.json` 不存在）265 ms。這組數字比改動前約 130 ms 的 baseline **更低**，不是更高：§4 的過濾把 733 個 `sdk-cli`／`sdk-ts` session 從 grouping 與 render 拿掉，省下來的比快取本身花的多。實際餘裕約 90 到 108 ms，不是前一段算出來的 2 到 11 ms —— 那段算式描述的是沒有快取的組態，我們不出貨那個組態。「快取是前提不是優化」這句結論仍然成立，只是它成立的前提是「跟沒有快取的組態比」，不是在描述出貨後的實際餘裕。

熱路徑另有一筆新成本：每次跑都要讀並解析一次 `~/.helm/cc-meta.json`，這台機器上約 73 KB、約 1 ms，上面兩組實測數字都已經含著這筆成本。

活著的 session 從 registry 拿 `entrypoint`，不必讀檔。

Codex 那邊不增加成本，`readMeta` 本來就在讀第一行。

marker 的成本：`~/.helm/waiting/` 與 `~/.helm/done/` 各是 stat 一個小目錄，量級與現有的 `~/.helm/live/`（21 個檔）相同。

## 11. 已知限制

- 「等回覆」依賴 `Notification` hook。hook 沒裝、被停用、或這個 session 不觸發時，那些 session 退回「等輸入」
- Codex 拿不到「跑完了」與「等回覆」，它沒有 registry 也沒有 hook
- 使用者回去看了但沒送出新的 prompt 時，helm 不知道，那個 session 會維持「跑完了」直到窗口過期
- 30 分鐘是固定值。跑一整晚的任務，早上起來已經退回「等輸入」；一批任務跨過 30 分鐘完成時，只有窗口內的那幾個被標
- 同時有五個跑完時，五個都標。沒有焦點機制決定哪個是「你剛剛那個」
- 通知沒有節流。八個 session 同時收工會發八則

## 12. 測試策略

| 對象 | 驗證方式 |
| --- | --- |
| 型別 | `npm run check` 必須綠。`npm test` 走 `node --test` 只做 type stripping，漏傳 `nowMs` 會靜靜退回 `idle`（NaN 比較），只有 tsc 會叫 |
| `statusOf` 的 done | 窗口內外各一條；`nativeStatus` 為 null、為 `busy`、為未知值時各一條，都不得是 `done` |
| `statusOf` 的 waiting | 有 marker、marker 比 `statusUpdatedAt` 舊（作廢）、沒有 marker，各一條 |
| 時鐘異常 | `idleSince` 為 0、為未來時間，各一條，都落 `idle` |
| `aggregateStatus` | `waiting` 與 `done` 並存回 `waiting`；`done` 與 `busy` 並存回 `done`；`crashed` 與 `waiting` 並存回 `crashed`；全部 `ended` 回 null |
| `isUnearnedClaim` | 改寫後與改寫前對同一組輸入結果相同 |
| 排序 | 釘選贏過狀態；同釘選狀態下等回覆贏過跑完了、跑完了贏過在跑；同組同釘選狀態時按時間 |
| 排序放哪裡 | `--json` 與選單列維持時間排序，只有 `helm status` 分組 |
| entrypoint 讀取 | 檔尾 32 KB 命中；檔案比窗口小（不能丟第一行）；空檔；讀不到完整 JSON 行；同一檔出現兩種 entrypoint 值時哪一邊贏 |
| 正則不夠用 | 一份 transcript，對話內容裡含未跳脫的 `"entrypoint"` 字串，斷言逐行解析取到的是頂層那個值 |
| 過濾 | `sdk-cli` 與 `sdk-ts` 不列；`cli` 列出；`origin` 為 `unknown` 時列出；`--all` 全列 |
| Codex 過濾 | `codex_exec` 不列；`codex-tui` 列出；判斷不出 originator 時列出 |
| 兩個 adapter | Codex session 不會因為在 `~/.claude/projects` 查不到 entrypoint 而被濾掉 |
| 過濾的例外 | 高信心中斷的非互動 session 列出；有 `taskStatus` 的非互動 session 列出；低信心中斷的照濾 |
| 收合 | 中斷的專案不被摺；等回覆與跑完了的不被摺；釘選且全結束的不被摺；其餘全結束的被摺；`--all` 列出全部 |
| 各呈現面 | 六個狀態各一條，確認標籤、字符、顏色 |
| 跨面一致 | `faces.test.ts` 增加 `waiting` 與 `done`。現有 fixture 有 3 個 crashed，優先序永遠停在 crashed，新分支走不到，要另外做一份沒有 crashed 的 board |
| widget 複本 | `widget.test.ts` 的交叉比對測試單獨列一條。`widget.ts` 的 `statusOf` 在 template literal 的字串裡，變異測試工具改不到它，這條是唯一守得住的東西 |
| fixture 的時間 | `updatedAt` 改成相對 `DONE_WINDOW_MS` 表述，不留裸數字。現有四個 fixture 檔都是 `NOW - 5 * 60_000`，落在窗口內 |
| Notification hook | 三種 `notification_type` 各一條；`HELM_OFF` 設定時不發；event 名稱是 `Notification` 不是 `SubagentStop` |
| 通知內容 | session 名稱含 `&`、`?`、`#`、換行時，URL 編碼正確 |
| 安裝 | 裝了兩個 hook 之後 `uninstall` 兩個都還原，與安裝前的備份逐位元組相同 |
| doctor | 手動刪掉 `PreToolUse` 那個 group 之後，`helm doctor` 必須報紅 |

實作完成後對判定與收合跑變異測試。

## 13. 對既有規格的修改

`2026-08-11-helm-design.md` 需要同步調整。這份清單混著這條分支已經做完的，跟依 §14 留到 PR6（`waiting`／`Notification` hook）才會做的，用標記分開：

- ✅ 已完成 §4.2：transcript 掃描不再只 stat，會讀檔尾 32 KB 取 `entrypoint`
- ⏳ 留給 PR6 §4.3：唯一的採集不再唯一，`Notification` hook 加入
- 🟡 部分完成 §5.1：`SessionState` 增加 `origin`、`idleSince`、`awaitingSince` 三個欄位——`origin` 與 `idleSince` 已完成，`awaitingSince` 留給 PR6
- ✅ 已完成 §7：釘選的專案不受收合影響，與既有的不受活動窗口約束並列
- 🟡 部分完成 §11.1：狀態語彙增加 `waiting` 與 `done`，優先序改寫，`crashed` 字符改 `✕`，`idle` 不再上色——除了 `waiting` 本身（留給 PR6），其餘都已完成
- ✅ 已完成 §11.4：終端機視圖增加收合與 `--all`；`--all` 同時解除過濾與收合

## 14. 實作順序

風險最高的是 §4 不是 §3。§3 改的是同一份資料的呈現，錯了看得見也改得回；§4 改的是「哪些 session 存在」，錯了是靜默遺失，而且同時碰兩個 adapter、快取、和一條 5 秒跑一次的熱路徑。

| PR | 內容 | 為什麼在這個位置 |
| --- | --- | --- |
| 1 | 純重構：拆掉 `sessions.map(statusOf)` 這類點免式呼叫，讓 `isUnearnedClaim` 與 `attachTaskStatus` 不再依賴 `statusOf` | 零行為改變。做完之後加參數不會再有靜默的那一種 |
| 2 | 只採集不過濾：`SessionState` 加 `origin`，兩個 adapter 都填，誰也不過濾。含逐行解析、獨立快取、冷暖快取量測 | 行為零改變（`--json` 多一個欄位），可以先觀察幾天確認命中率在別台機器也成立 |
| 3 | 開啟過濾與 `--all` | 只有一行決定要不要列，出事就把預設改回全列 |
| 4 | `done` 本體：registry 讀 `idleSince`、`PRIORITY`、`aggregateStatus`、各呈現面、widget 複本、測試 fixture | 必須一次進，`faces.test.ts` 守的就是四個面同時說同一句話，拆開會有一個 commit 是紅的 |
| 5 | 排序與收合（§5.2、§8） | 純呈現，靠現有的 group.test.ts 與 swiftbar.test.ts 守 |
| 6 | `Notification` hook、`waiting` 狀態、通知 | 依賴下面那份量測，做不出來不影響前五個 |

先做 PR2 而不是 PR4 的另一個理由：§3.6 討論窗口長度時用的是沒過濾的資料，過濾上線後 `done` 的實際數量會變，先量到過濾後剩幾個，才知道 30 分鐘選得對不對。

### 進 PR6 之前要量的事

1. **`agent_completed` 對前景 cli session 觸不觸發。** 官方文件把它跟 background session 綁在一起講，前景 session 跑完時落下來的可能是 `idle_prompt`。開一個 session、下一個跑三分鐘的指令、人離開終端機，記錄實際收到的 type。
2. **SDK session 觸不觸發。** 用 SDK 起一個 session 跑超過一分鐘，看有沒有通知。這決定 §7.2 第 3 條留不留。
3. **`SubagentStop` 會不會被牽連。** 開一個會叫三個子代理的 session，數通知則數。應該是 1 則。
4. **`swiftbar://notify` 的參數格式與副作用。** 含 `&`、`?`、`#`、換行的 session 名稱各試一次；SwiftBar 沒在跑時 `open` 會不會把它啟動起來；通知點下去跳到哪裡。
5. **八則通知的實際觀感。** 對 hook 直接餵八份 payload，不必真的開八個 agent，看通知中心怎麼疊、音效響幾次。決定要不要加節流。
6. **Ctrl-C 之後看板說什麼。** 開一個 session 下三分鐘的指令，60 秒後按 Esc 中止，立刻跑 `helm status --json`。`Stop` 在 Ctrl-C 時不觸發、rate limit 時觸發的是 `StopFailure`，所以通知那側不會響；確認看板那側因為 registry 的 `statusUpdatedAt` 也不會說「跑完了」。

### 回滾

這份規格改的是使用者每天看的畫面，要留兩個開關：

- `HELM_NO_DONE=1`：`statusOf` 裡一行 early return 讓 `done` 與 `waiting` 退回 `idle`。`PRIORITY` 不必動（不會出現就不會被選中）。SwiftBar plugin 與 `helm.jsx` 是產生檔，install 時把這一行一起寫進去
- 通知獨立於看板：`helm install --no-notify` 不裝 `Notification` 那個 group。通知吵人可以單獨拆掉而不影響看板

`git revert` 加重跑 `helm install` 這條路要在合併前走一次，確認 SwiftBar plugin 與 `helm.jsx` 都退回舊版本、而使用者手改過的檔案照 install 的既有承諾被保留。
