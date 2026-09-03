# 拆掉選單列與桌面看板 — 設計

**日期**：2026-09-03
**狀態**：設計待核可
**關聯**：2026-08-24-helm-done-state-design.md（階段 B 與階段 C 的來源）、2026-08-31-helm-serve-design.md、2026-09-01-helm-peers-design.md

---

## 1. 問題

helm 有四個呈現面：SwiftBar 選單列、Übersicht 桌面 widget、`helm status`、`helm sessions`。加上 P1 的手機頁面是第五個。

使用者已經不用前兩個了。`helm doctor` 連續兩輪報同樣兩項紅的：

```
✗ SwiftBar：裝好了，但 SwiftBar 沒在跑，所以畫不出來
✗ Übersicht：裝好了，但 Übersicht 沒在跑，所以畫不出來
```

那兩個面沒有讀者，但仍然要維護：每加一個狀態、改一個字符、動一次顏色，五個面都要跟著改，而它們是這個專案最大的走岔來源。2026-08-13 找到的六個 bug 裡有三個是「一個面說的跟另一個面不同」，`faces.test.ts` 就是為此而寫的。

兩筆積欠也掛在那兩個面上：三份色票的格式各走各的（`glyphs.ts` 的 ANSI 碼、`widget.ts` 的 hex、`swiftbar.ts` 的顏色名稱，靠註解同步），以及 `widget.ts` 裡手抄的 `statusOf` 複本（Übersicht 直接載入那個模組，`import` 進不來）。

## 2. 範圍

### 目標

1. 移除 SwiftBar 與 Übersicht 的整合，程式碼與測試一起走
2. 清理使用者機器上三個固定位置中，帶正確標記且內容未變更的舊看板檔案
3. 其餘每一個指令與頁面的輸出**完全不變**

### 非目標

- 終端機的機器維度（P3b）
- 頁面改卡片式（P3c）
- 任何行為改進。這一輪只刪東西，不順手改別的

## 3. 刪除清單

整個模組連同測試一起刪：

| 模組 | 憑據 |
|---|---|
| `src/hook/swiftbar.ts` | 只服務 SwiftBar |
| `src/hook/ubersicht.ts` | 只服務 Übersicht |
| `src/hook/widget.ts` | Übersicht 的 widget 內容，`statusOf` 複本在這裡 |
| `src/render/swiftbar.ts` | 選單列的輸出格式 |
| `src/cli/menu.ts` | `helm menu` 指令，只有 SwiftBar plugin 會呼叫 |
| `src/hook/app-present.ts` | 只被 `install.ts` 與 `health.ts` 用在那兩個 app 的存在檢查 |
| `src/hook/scan-dir.ts` | 只被 swiftbar、ubersicht 與 install 用 |
| `src/hook/defaults.ts` | `PrefsIO` 只流向 `currentPrefs()`，見 §4 |
| `src/hook/test-prefs.ts` | `defaults.ts` 的測試替身 |

`app-present.ts` 沒有自己的測試檔，其餘每一個都有。

**動手前每一個都要再 grep 一次確認沒有別的消費者。** 上面的憑據是 2026-09-03 查的，而 `install.ts` 與 `health.ts` 是這個專案最大的兩個檔案，可能還有沒看到的交叉引用。清單是起點不是授權。

## 4. 保留但要改

| 檔案 | 改什麼 |
|---|---|
| `src/hook/health.ts` | 拿掉 swiftbar 與 ubersicht 兩項檢查、`CheckDeps` 裡對應的六個欄位、以及「執行路徑」那一項裡的 plugin 與 widget 兩條（hook 與 wrapper 留著） |
| `src/hook/install.ts` | 拿掉裝 plugin 與裝 widget 的兩段，改成 §6 的移除 |
| `src/cli/status.ts` | `currentPrefs()` **留著**，只拿掉 `swiftbar` 與 `ubersicht` 兩個欄位、`sandboxed` 常數與 `PrefsIO` 的 import。**規格初稿寫「整包刪掉」是錯的**：它總共回十個欄位，另外八個是 serve 的五個依賴與 codex 的三個，是整個專案「測試不碰真實機器狀態」的唯一攔截點，註解裡記著兩次污染事件 |
| `src/cli/doctor.ts`、`src/cli/install.ts` | **不用改**。兩者都只是展開 `currentPrefs()` 的整包，而那個函式留著 |
| `src/cli/main.ts` | 拿掉 `case 'menu'` 與 USAGE 裡那一行 |
| `src/faces.test.ts` | 見 §7 |
| `src/remote/spawn.ts` | 改寫 `TOOL_DIRS` 與 `detached` 的理由。`spawnPrRefresh` 只由 `helm status` 與 `helm sessions` 觸發，`helm serve` 傳入 `NO_PR_REFRESH`。**機制不能動**，不改程式碼 |
| `src/adapters/registry.ts`、`src/projects/filter-origin.ts`、`src/adapters/codex/processes.ts`、`src/cli/open.ts` | 註解提到那兩個 app，改寫成仍然成立的說法 |

## 5. 不能刪

`src/hook/referenced.ts` 看起來像同一批（同一個目錄、同時期加的），但 `health.ts` 用它檢查 **PreToolUse hook** 的路徑，與看板無關。

## 6. 使用者機器上已經裝的檔案

install 裝過兩個檔案：SwiftBar 的 plugin（`helm.5s.sh`）與 Übersicht 的 widget（`helm.jsx`）。程式碼刪掉之後它們變成孤兒，而那個 plugin 的內容是去跑 `helm menu`，那個指令屆時不存在。哪天 SwiftBar 被打開，使用者會看到一個沒有來源可查的錯誤。

`helm install` 這一版只掃三個固定位置：SwiftBar 預設目錄、SwiftBar 的舊位置，以及 Übersicht 的 widgets 目錄。把兩個 app 設定成其他掃描位置的使用者，那些檔案不在這份清單裡，因為讀取該偏好需要已刪掉的模組，所以清不掉。找不到這三個位置的檔案時一個字都不多說。

判斷「這是不是 helm 裝的」用 `install.ts` 既有的 `helm-content:` 雜湊標記，而且雜湊必須相符。舊版 helm 裝的、沒有這個標記的檔案無法核對，會保留；同一個目錄裡別人放的東西也不動。

`helm uninstall` 對應的兩段跟著走。

這與這一輪剛做過的「install 移除既有的 serve plist」是同一個形狀：**刪掉的功能要負責清掉它留下的東西，不能只是不再產生新的**。

## 7. faces.test.ts

那個檔案比對四個面對同一份 `Board` 的說法是否一致。移除兩個面之後它剩 `renderTable` 與 `renderSessions` 兩個。

**保留這個測試**，只拿掉走掉那兩個面的部分。兩個面也會走岔，而它的註解記著那三個真實發生過的 bug，那段理由不要刪。

順帶記下：手機頁面（`src/serve/page.ts`）其實是第五個面，而這個測試沒有涵蓋它。P2 那一輪靠 `payload.ts` 只搬不算來避免走岔，但沒有測試釘住。**這件事留給 P3c**，這一輪不做。

## 8. 測試與數字

刪除前是 1390 條。那些模組的測試跟著走之後預期落在 1150 到 1250 之間。規格寫出這個範圍是為了讓審查分得出「跟著刪的」與「不小心弄壞的」：低於 1150 要解釋為什麼。

型別檢查是這一輪最重要的防線。刪過頭會編不過，而 `npm test` 不檢查型別，所以 `npm run typecheck` 那一步不能省。

## 9. 風險

**刪過頭。** 防線有三道：動手前逐一 grep、型別檢查、以及 §10 判準 6 的人工比對。

**刪不乾淨。** 留下一個 import 已刪模組的檔案會編不過，所以這一類會被抓到。留下一段死掉的註解或設定不會，所以 grep 一次 `swiftbar`、`ubersicht`、`SwiftBar`、`Übersicht`（大小寫與 NFD／NFC 都要，`Ü` 在檔案系統上是分解形式）確認剩下的都是刻意保留的。

**順手改別的。** 這一輪只刪，任何「既然都動到了」的改進都不做。刪除的 diff 要能一眼看出沒有邏輯變更。

## 10. 完成的判準

1. `npm run check` 全綠，測試數落在 1150 到 1250
2. `grep -rn "swiftbar\|ubersicht" src/` 剩下的每一筆都說得出為什麼留著
3. `helm menu` 回「未知指令」，`helm help` 的 USAGE 裡沒有它
4. `helm install` 在有既有 plugin 或 widget 時移除它們並印出來；兩個都不在時輸出與這一輪之前完全一樣
5. `helm doctor` 不再有 SwiftBar 與 Übersicht 兩項，其餘每一項不變
6. `helm status`、`helm sessions <專案>`、`helm serve` 的輸出與刪除前逐字一致，人工比對過並貼出兩邊的輸出
