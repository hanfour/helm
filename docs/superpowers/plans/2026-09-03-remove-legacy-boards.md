# 拆掉選單列與桌面看板 實作計畫

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 移除 SwiftBar 選單列與 Übersicht 桌面 widget 的整合，讓 helm 只剩終端機與手機頁面兩條呈現路線。

**Architecture:** 純刪除，沒有任何行為改進。先拿掉最外層的葉子（`helm menu` 這個指令），再一次拆掉兩個看板的整合與它們的支援模組。原本想把後者切成三塊，實際跑的時候發現依賴纏繞（同樣四個檔案被三塊共同修改），任何切法都會留下編不過的中間狀態，所以合併成一個。install 這一版負責清掉自己裝過的兩個檔案，不留孤兒。

**Tech Stack:** Node 24（TypeScript 直接執行，沒有 build step）、`node --test`、zod。不新增任何 npm 依賴。

**Spec:** `docs/superpowers/specs/2026-09-03-remove-legacy-boards-design.md`

## Global Constraints

- **這一輪只刪東西，不順手改別的。** 任何「既然都動到了」的改進都不做。刪除的 diff 要能一眼看出沒有邏輯變更。
- 不新增任何 npm 依賴。
- 測試不碰真實家目錄，不寫 `~/.claude`、`~/.codex`、`~/.helm`。暫存目錄用 `tempDir(prefix)`（`src/temp-dir.ts`）。
- **每刪一個模組之前先 `grep -rn "from '.*<模組名>.ts'" src/` 確認沒有別的消費者。** 計畫裡的清單是 2026-09-03 查的起點，不是授權。
- `npm run typecheck` 是這一輪最重要的防線，每個 task 都要跑。`npm test` 不檢查型別，刪過頭只有 tsc 抓得到。
- 中文不用破折號、不自創術語。改寫註解時，新的說法要仍然成立。
- **`src/hook/referenced.ts` 不能刪。** 它與被刪的那批同一個目錄、同時期加的，但 `health.ts` 用它檢查 PreToolUse hook 的路徑，與看板無關。
- 測試數起點 1390，預期落在 1150 到 1250。低於 1150 要在報告裡解釋。

## 既有位置（2026-09-03 確認過）

| 東西 | 位置 |
|---|---|
| `helm menu` 的 case | `src/cli/main.ts` 的 switch，`case 'menu'` |
| USAGE 那一行 | `src/cli/main.ts` 的 `USAGE` 常數，`helm menu` 那行 |
| 四個面的交叉比對 | `src/faces.test.ts`，import 了 `renderSwiftBar`、`renderTable`、`renderSessions`、`buildWidget` |
| health 的兩個檢查函式 | `src/hook/health.ts` 的 `swiftbar()`（約 614 行）與 `ubersicht()`（約 657 行） |
| health 的四個 app 常數 | `src/hook/health.ts` 約 29 到 32 行 |
| health 的行程比對 | `src/hook/health.ts` 的 `appRunning()`（約 98 行）與 `APP_PROCESS_PATTERNS`（約 116 行） |
| health 的執行路徑檢查 | `src/hook/health.ts` 約 589 行，`resolvePluginDir` 與 widget 各一條 |
| install 的兩段安裝 | `src/hook/install.ts` 約 212 到 213 行的兩個 `isolate` 呼叫，函式是 `installPlugin`（約 293 行）與 `installWidget`（約 337 行） |
| uninstall 的移除清單 | `src/hook/install.ts` 約 541 到 545 行（三個路徑，含一個舊的 SwiftBar 位置），加上 565 與 569 行的 `releasePluginDir`／`releaseWidgetDir` |
| `currentPrefs()` | `src/cli/status.ts` 約 145 行，回 `{ swiftbar: PrefsIO, ubersicht: PrefsIO }` |
| 雜湊標記 | `src/hook/install.ts` 的 `HASH_LABEL = 'helm-content'`（52 行），讀它的正則在 75 行 |

---

### Task 1: 拿掉 helm menu 與選單列的輸出格式

**Files:**
- Delete: `src/cli/menu.ts`、`src/cli/menu.test.ts`
- Modify: `src/cli/main.ts`、`src/faces.test.ts`
- Modify: `src/cli/main.test.ts`（如果它斷言了 `menu` 指令或 USAGE 的內容）

**`src/render/swiftbar.ts` 不在這個 task**。它還有一個消費者在 `src/hook/widget.test.ts`（那個檔案 Task 2 才刪），所以它挪到 Task 2 跟兩個看板的其餘部分一起走。這個 task 只把 `faces.test.ts` 對它的引用拿掉，檔案本身留著。

**Interfaces:**
- Consumes: 無
- Produces: 無。這個 task 之後 `helm menu` 這個指令不存在，`renderSwiftBar` 的消費者只剩 `src/hook/widget.test.ts`（Task 2 刪它）。

**這個 task 為什麼先做**：`menu.ts` 與 `render/swiftbar.ts` 是這批裡最外層的葉子。`helm menu` 只有 SwiftBar plugin 會呼叫，而那個 plugin 在 Task 3 才會從使用者機器上被清掉；中間這段時間 plugin 會拿到「未知指令」，那是可接受的，因為使用者的 SwiftBar 沒在跑。

- [ ] **Step 1: 確認沒有別的消費者**

```bash
grep -rn "from '.*menu.ts'" src/
grep -rn "menu.ts" src/cli/main.ts
```

預期：第一個只印出 `src/cli/menu.test.ts`（那是它自己的測試，跟著刪）。`src/cli/main.ts` 用的是動態 `await import('./menu.ts')`，靜態 import 的 grep 抓不到它，所以第二個指令另外確認。

看到這兩者以外的消費者就停下來，在報告裡說明。

- [ ] **Step 2: 刪掉兩個檔案**

```bash
rm src/cli/menu.ts src/cli/menu.test.ts
```

- [ ] **Step 3: 從 main.ts 拿掉指令**

`src/cli/main.ts` 的 switch 裡刪掉這兩行：

```ts
    case 'menu':
      return (await import('./menu.ts')).runMenu(rest)
```

`USAGE` 常數裡刪掉這一行：

```
  helm menu                           輸出 SwiftBar 格式（由選單列 plugin 呼叫）
```

其餘每一行的對齊不要動。

- [ ] **Step 4: 從 faces.test.ts 拿掉那個面**

`src/faces.test.ts` 刪掉 `renderSwiftBar` 的 import 與每一處用到它的斷言。**保留這個檔案與它開頭那段註解裡關於三個真實 bug 的說明**，只把「四個面」改成描述現在實際比對的那幾個面。`buildWidget` 這個 task 先不動，Task 2 會處理。

`src/render/swiftbar.ts` 本身留著（見這個 task 開頭的說明），只是 `faces.test.ts` 不再引用它。

- [ ] **Step 5: 型別檢查與測試**

Run: `npm run typecheck`
Expected: 沒有錯誤。有錯誤表示還有地方 import 被刪掉的模組。

Run: `npm test 2>&1 | tail -5`
Expected: 全過。測試數會比 1390 少（`menu.test.ts` 與 `render/swiftbar.test.ts` 跟著走）。

- [ ] **Step 6: 實際確認指令不見了**

```bash
node --no-warnings src/cli/main.ts menu 2>&1 | head -2
node --no-warnings src/cli/main.ts help 2>&1 | grep -c "helm menu"
```

Expected: 第一個印「未知指令：menu」，第二個印 0。

- [ ] **Step 7: Commit**

```bash
git add -A
git commit -m "refactor: 拿掉 helm menu 與選單列的輸出格式"
```

---
### Task 2: 一次拆掉兩個看板的整合與它們的支援模組

**Files:**
- Delete: `src/hook/widget.ts`、`src/hook/widget.test.ts`、`src/hook/ubersicht.ts`、`src/hook/ubersicht.test.ts`、`src/hook/swiftbar.ts`、`src/hook/swiftbar.test.ts`、`src/render/swiftbar.ts`、`src/render/swiftbar.test.ts`、`src/hook/app-present.ts`、`src/hook/scan-dir.ts`、`src/hook/scan-dir.test.ts`、`src/hook/defaults.ts`、`src/hook/defaults.test.ts`、`src/hook/test-prefs.ts`
- Modify: `src/hook/health.ts`、`src/hook/install.ts`、`src/cli/status.ts`、`src/faces.test.ts`、`src/hook/referenced.test.ts`
- 不用改（但要跑 Step 6 確認）：`src/cli/doctor.ts`、`src/cli/install.ts`、`src/cli/status-cli.test.ts`
- Modify: `src/hook/health.test.ts`、`src/cli/install.test.ts`（`src/hook/install.test.ts` 也要看）、`src/cli/doctor.test.ts`、`src/cli/main.test.ts`

**清單以外的檔案怎麼辦**：`npm run typecheck` 抓不到「跑子行程再比對輸出」這一類的相依，而這個 repo 有好幾條那種端對端測試。如果你發現清單以外的檔案只是**引用了被刪掉的東西**（import 一個沒了的模組、斷言一個沒了的檢查項），一併處理並在回報的 `files_modified` 裡列出來，不要停。只有在**需要改變設計**時才停（例如某個功能該保留但要換一個實作方式，或者你發現這一輪的前提本身有問題）。

**Interfaces:**
- Consumes: Task 1 之後 `helm menu` 這個指令已經不存在
- Produces: `CheckDeps` 與 `InstallDeps` 不再有任何看板相關的欄位；`currentPrefs()` 仍然存在但少了 `swiftbar` 與 `ubersicht` 兩個欄位。Task 3 會用到這個 task 內聯下來的路徑常數。

**這個 task 為什麼這麼大**：原本的計畫把它切成三個（Übersicht、SwiftBar、支援模組），實際跑的時候發現依賴是纏繞的。`health.ts`、`install.ts`、`status.ts`、`doctor.ts` 被三者共同修改；`status.ts` 同時 import `defaults.ts` 的型別與 `ubersicht.ts` 的 `defaultUbersichtDeps`；`widget.ts` 又被 `install.ts`、`health.ts`、`faces.test.ts`、`referenced.test.ts` 分別引用。任何切法都會留下一個編不過的中間狀態。刪除工作的自然單位是一次刪乾淨。

**已知的消費者全表**（2026-09-03 由兩次實際 grep 得到，**動手前自己再跑一次確認**）：

| 模組 | 消費者 |
|---|---|
| `hook/widget.ts` | `faces.test.ts`、`referenced.test.ts`、`widget.test.ts`、`install.ts`、`health.ts` |
| `hook/ubersicht.ts` | `cli/status.ts`、`ubersicht.test.ts`、`install.ts`、`health.ts` |
| `hook/swiftbar.ts` | `health.ts`、`install.ts`、`cli/status.ts`（`defaultSwiftBarDeps`） |
| `render/swiftbar.ts` | `widget.test.ts`（Task 1 已拿掉 `faces.test.ts` 的引用） |
| `hook/app-present.ts` | `install.ts`、`health.ts` |
| `hook/scan-dir.ts` | `swiftbar.ts`、`ubersicht.ts`、`install.ts`、`cli/status.ts`（型別） |
| `hook/defaults.ts` | `cli/status.ts`（型別）、`swiftbar.ts`、`ubersicht.ts`、`test-prefs.ts`、`scan-dir.ts` |
| `hook/test-prefs.ts` | 測試檔 |

**這個 task 額外要收的兩筆**（Task 1 的審查留下的，都在 `src/faces.test.ts`）：

1. 約 86 行的 `sessions` 輔助已經沒有任何呼叫端（原本的三個呼叫者在 Task 1 被刪了）。`tsc` 抓不到它，因為這個專案的 `tsconfig.json` 沒開 `noUnusedLocals`。刪掉它。
2. 約 145 行有一句註解寫「這條守的是『另外兩個面什麼都不畫』」，而建立「兩個面」這個說法的那句話已經隨 Task 1 的測試被刪掉了。你拿掉 `buildWidget` 之後這個檔案剩下的面又會變，連同這一句改寫成當下實際成立的說法。

- [ ] **Step 1: 確認消費者表仍然成立**

```bash
grep -rn "from '.*hook/widget.ts'" src/
grep -rn "from '.*ubersicht.ts'" src/
grep -rn "from '.*hook/swiftbar.ts'" src/
grep -rn "from '.*render/swiftbar.ts'" src/
grep -rn "from '.*app-present.ts'" src/
grep -rn "from '.*scan-dir.ts'" src/
grep -rn "from '.*defaults.ts'" src/
grep -rn "from '.*test-prefs.ts'" src/
```

上面那張表以外的消費者出現時停下來，把 status 設成 BLOCKED 並在 concerns 說明。表內的都在這個 task 的範圍裡。

- [ ] **Step 2: 先把要留下的路徑值抄出來**

`uninstallHook` 移除檔案的能力要留著（那是 helm 清掉自己裝過的東西的唯一途徑，Task 3 會讓 `install` 也用它），但它現在依賴四個馬上要被刪掉的東西。打開 `src/hook/swiftbar.ts` 與 `src/hook/ubersicht.ts`、`src/hook/widget.ts`，把這四個值抄成 `src/hook/install.ts` 自己的常數：

- `defaultPluginDir(paths)` 的內容（2026-09-03 是 `join(paths.home, 'SwiftBar')`）
- `PLUGIN_NAME`（`'helm.5s.sh'`）
- `defaultWidgetDir(paths)` 的內容（`join(paths.home, 'Library', 'Application Support', 'Übersicht', 'widgets')`）
- `WIDGET_NAME`（`'helm.jsx'`）

**以你打開檔案看到的為準，不要照抄這裡的值。**

`uninstallHook` 的移除清單裡還有第三條是舊的 SwiftBar 位置（`join(paths.home, 'Library', 'Application Support', 'SwiftBar', PLUGIN_NAME)`），那一條也要留著，早期版本裝在那裡的使用者才清得掉。

- [ ] **Step 3: 從 health.ts 拿掉兩項檢查與它們的支援**

刪掉：`swiftbar.ts`、`ubersicht.ts`、`widget.ts`、`app-present.ts` 的 import；`SWIFTBAR_APP`、`UBERSICHT_APP`、`SWIFTBAR_BUNDLE`、`UBERSICHT_BUNDLE` 四個常數；`swiftbar()` 與 `ubersicht()` 兩個檢查函式；`runChecks` 回傳陣列裡呼叫它們的那兩段；`CheckDeps` 裡的 `swiftbar`、`swiftbarInstalled`、`swiftbarRunning`、`ubersicht`、`ubersichtInstalled`、`ubersichtRunning` 六個欄位；`appRunning()` 與 `APP_PROCESS_PATTERNS`；以及「執行路徑」檢查裡 plugin 與 widget 的那兩條（hook 與 wrapper 留著）。

`APP_PROCESS_PATTERNS` 是 export 的，刪之前 grep 一次確認沒有別人用。它的註解解釋了 Übersicht 名稱的 NFD 與 NFC 問題，那段理由跟著走。

- [ ] **Step 4: 從 install.ts 拿掉兩段安裝**

刪掉：`swiftbar.ts`、`ubersicht.ts`、`widget.ts`、`app-present.ts`、`scan-dir.ts` 的 import；`InstallDeps` 裡的 `swiftbar`、`swiftbarInstalled`、`ubersicht`、`ubersichtInstalled`；`installPlugin` 與 `installWidget` 兩個函式；呼叫它們的 `isolate('SwiftBar', ...)` 與 `isolate('Übersicht', ...)` 兩行；`uninstallHook` 裡的 `releasePluginDir` 與 `releaseWidgetDir` 呼叫（那是釋放 adopt 過的目錄，隨整合一起走）。

**`uninstallHook` 移除那三個檔案路徑的邏輯留著**，改用 Step 2 抄下來的常數。

- [ ] **Step 5: 從 status.ts 的 currentPrefs 拿掉兩個欄位**

**`currentPrefs()` 這個函式要留著。** 它回十個欄位，`swiftbar` 與 `ubersicht` 只是其中兩個，拿掉之後剩八個；那八個是 serve 的五個依賴（`serveRecord`、`serveAgentLoaded`、`serveProbe`、`serveBind`、`hasTailnetAddress`）與 codex 的三個（`codexInstalled`、`codexHooks`、`codexMarkerSeen`）。那個函式是整個專案「測試不碰真實機器狀態」的唯一攔截點，它的註解記著兩次真實發生過的污染事件。

在 `src/cli/status.ts` 裡只拿掉：

- 回傳型別裡的 `swiftbar: PrefsIO` 與 `ubersicht: PrefsIO` 兩行
- 沒有 `HELM_FAKE_HOME` 那條路徑回傳的 `{ swiftbar: ..., ubersicht: ... }`（改成回一個空物件）
- 有 `HELM_FAKE_HOME` 那條路徑回傳物件裡的 `swiftbar: sandboxed` 與 `ubersicht: sandboxed` 兩行
- 已經沒有用的 `sandboxed` 常數
- `PrefsIO`、`defaultSwiftBarDeps`、`defaultUbersichtDeps`、`ScannedDir` 的 import

函式開頭那段註解講的是 `defaults` 資料庫與 SwiftBar 資料夾的污染事件。那段歷史仍然是這個機制存在的理由，但例子已經不存在了，改寫成仍然成立的說法（其餘七個欄位擋的是同一類問題），不要整段刪掉。

- [ ] **Step 6: 確認 doctor.ts 與 install.ts 不用改**

```bash
grep -n "currentPrefs" src/cli/doctor.ts src/cli/install.ts
```

兩者都只是把 `currentPrefs()` 的整包展開進 deps（`{ ...currentPrefs(), ...deps }`），而那個函式留著，所以**這兩個檔案一個字都不用改**。跑這個 grep 確認它們沒有直接提到 `swiftbar` 或 `ubersicht`：

```bash
grep -n "swiftbar\|ubersicht" src/cli/doctor.ts src/cli/install.ts src/cli/status-cli.test.ts
```

預期：沒有輸出。有輸出的話停下來說明。

- [ ] **Step 7: 刪掉十四個檔案**

```bash
rm src/hook/widget.ts src/hook/widget.test.ts \
   src/hook/ubersicht.ts src/hook/ubersicht.test.ts \
   src/hook/swiftbar.ts src/hook/swiftbar.test.ts \
   src/render/swiftbar.ts src/render/swiftbar.test.ts \
   src/hook/app-present.ts \
   src/hook/scan-dir.ts src/hook/scan-dir.test.ts \
   src/hook/defaults.ts src/hook/defaults.test.ts \
   src/hook/test-prefs.ts
```

`app-present.ts` 與 `test-prefs.ts` 沒有自己的測試檔。

- [ ] **Step 8: 改寫 main.test.ts 那條端對端隔離測試**

`src/cli/main.test.ts` 約 76 到 89 行有一條測試「HELM_FAKE_HOME 也要隔離偏好」。它跑一個真的 `helm doctor` 子行程，然後在輸出裡找含 `SwiftBar` 的那一行，確認它沒有提到假家目錄以外的路徑。它守的是這個專案兩次污染事件的防線：假家目錄看起來像隔離，但偏好資料庫是整台機器共用的。

SwiftBar 那一項不存在之後，那個觀察窗口就沒了。**不要刪掉這條測試**，把它改成不依賴任何特定檢查項的一般化版本：掃過 `doctor` 輸出的每一行，凡是含 `/Users/` 的都必須落在那個假家目錄底下。

```ts
  const leaked = r.out.split('\n').filter((l) => l.includes('/Users/') && !l.includes(h))
  assert.deepEqual(leaked, [], `doctor 的輸出提到了假家目錄以外的路徑：\n${leaked.join('\n')}`)
```

註解裡那段關於兩次污染事件的說明保留，把「SwiftBar 資料夾」那個例子改成仍然成立的說法。

**跑一次確認它不是空測試**：在假家目錄底下 `helm doctor` 應該至少印出一條含 `/Users/` 的路徑（沒裝 hook、沒有 serve.json 之類的失敗項會印路徑）。如果一條都沒有，那條測試就變成永遠會過的空測試，回報時說明這件事。

- [ ] **Step 9: 清掉測試裡的引用**

- `src/faces.test.ts`：拿掉 `buildWidget` 的 import 與每一處用到它的斷言。**保留這個檔案與它開頭那段關於三個真實 bug 的註解**，把描述改成現在實際比對的那幾個面。加上前面說的兩筆（刪掉沒有呼叫端的 `sessions` 輔助、改寫那句失去前指對象的註解）。
- `src/hook/referenced.test.ts`：刪掉 `buildWidget` 的 import 與那條「從 widget 抽出 command 裡的路徑」的測試。`referencedPaths` 其餘的測試留著，**`referenced.ts` 本身不能刪**。
- `src/hook/health.test.ts`：`checksOf` 輔助預設注入的六個看板欄位拿掉，兩項檢查各自的測試整條刪掉，`test-prefs.ts` 的 import 也拿掉。
- `src/cli/install.test.ts`、`src/cli/doctor.test.ts`：對應的注入與斷言同樣處理。

- [ ] **Step 10: 型別檢查**

Run: `npm run typecheck`
Expected: 沒有錯誤。這是這個 task 最重要的一步：刪過頭只有 tsc 抓得到。

- [ ] **Step 11: 測試**

Run: `npm test 2>&1 | tail -5`
Expected: 全過（你的沙箱會有幾十條因為 ps、TCP listen、defaults 而失敗的，那些照實回報）。測試數應該落在 1150 到 1250。

- [ ] **Step 12: 實際看一次 doctor**

```bash
node --no-warnings src/cli/main.ts doctor 2>&1 | head -12
```

Expected: 不再有 SwiftBar 與 Übersicht 兩項，其餘每一項都在。你的沙箱可能讓某些檢查失敗，那不影響這一步要看的東西（那兩項在不在）。

- [ ] **Step 13: Commit**

不要 commit，由交辦的人處理。

---

### Task 3: install 清掉自己裝過的 plugin 與 widget

**Files:**
- Modify: `src/hook/install.ts`
- Test: `src/cli/install.test.ts`

**Interfaces:**
- Consumes: Task 2 內聯下來的路徑常數（widget 的目錄與檔名、plugin 的兩個目錄與檔名）
- Produces: 無新的對外介面

**這個 task 為什麼存在**：install 裝過兩個檔案在使用者機器上（SwiftBar 的 `helm.5s.sh`、Übersicht 的 `helm.jsx`）。程式碼刪掉之後它們變成孤兒，而那個 plugin 的內容是去跑 `helm menu`，那個指令現在不存在。哪天 SwiftBar 被打開，使用者會看到一個沒有來源可查的錯誤。

**刪掉的功能要負責清掉它留下的東西**，這與這個專案上一輪做過的「install 移除既有的 serve plist」是同一個形狀。

- [ ] **Step 1: 寫失敗的測試**

在 `src/cli/install.test.ts` 加。先讀那個檔案，沿用它既有的 fixture 建法與 `captureSync(home, () => runInstall([], FAKE))` 的呼叫方式，不要自己另建一套。

```ts
test('install 清掉自己裝過的 SwiftBar plugin 與 Übersicht widget', () => {
  // 那兩個看板的整合被移除了，但檔案還在使用者機器上，而 plugin 的內容是
  // 去跑一個已經不存在的 helm menu。留著會在某天 SwiftBar 被打開時變成一個
  // 查不出來源的錯誤。
  const home = scaffoldHome([])
  const plugin = join(home, 'SwiftBar', 'helm.5s.sh')
  const widget = join(home, 'Library', 'Application Support', 'Übersicht', 'widgets', 'helm.jsx')
  mkdirSync(dirname(plugin), { recursive: true })
  mkdirSync(dirname(widget), { recursive: true })
  // 帶著 helm 自己的雜湊標記，表示這是 helm 裝的
  writeFileSync(plugin, '#!/bin/sh\necho x\n# helm-content:0123456789abcdef\n', 'utf8')
  writeFileSync(widget, 'export const x = 1\n// helm-content:0123456789abcdef\n', 'utf8')

  const r = captureSync(home, () => runInstall([], FAKE))

  assert.equal(existsSync(plugin), false)
  assert.equal(existsSync(widget), false)
  assert.match(r.out, /helm\.5s\.sh/)
  assert.match(r.out, /helm\.jsx/)
})

test('install 不動別人放在同一個目錄的檔案', () => {
  // 沒有 helm 的雜湊標記就不是 helm 裝的。
  const home = scaffoldHome([])
  const plugin = join(home, 'SwiftBar', 'helm.5s.sh')
  mkdirSync(dirname(plugin), { recursive: true })
  writeFileSync(plugin, '#!/bin/sh\necho 這是別人寫的\n', 'utf8')

  captureSync(home, () => runInstall([], FAKE))

  assert.equal(existsSync(plugin), true)
})

test('那兩個檔案都不在時 install 一個字都不多說', () => {
  const home = scaffoldHome([])
  const r = captureSync(home, () => runInstall([], FAKE))
  assert.equal(/helm\.5s\.sh|helm\.jsx/.test(r.out), false)
})
```

- [ ] **Step 2: 跑測試確認它失敗**

Run: `npm test 2>&1 | tail -20`
Expected: FAIL，那兩個檔案還在。

- [ ] **Step 3: 實作**

在 `src/hook/install.ts` 加一個函式，在 `installHook` 的流程裡呼叫（放在其他 `isolate(...)` 呼叫附近，用同樣的 `isolate` 包起來，這樣它出錯不會讓整個 install 失敗）。

要處理的路徑就是 `uninstallHook` 那份清單裡的三條（Task 2 已經把它們內聯成常數）：SwiftBar 的預設目錄、SwiftBar 的舊位置、Übersicht 的 widgets 目錄。

判斷「是不是 helm 裝的」用這個檔案既有的雜湊標記機制：`HASH_LABEL` 是 `'helm-content'`，讀它的正則在約 75 行。**動手前打開那一段確認函式名與它接受的參數**，直接用既有的那個，不要自己寫第二份比對。

檔案不存在、或存在但沒有 helm 的標記，都是「不動它」，而且不要印任何東西。真的刪掉了才 `steps.push(...)` 說明刪了哪一個。

- [ ] **Step 4: 跑測試確認它通過**

Run: `npm test 2>&1 | tail -5`
Expected: 全過。

- [ ] **Step 5: 型別檢查**

Run: `npm run typecheck`
Expected: 沒有錯誤。

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "feat: install 清掉自己裝過的 plugin 與 widget"
```

---

### Task 4: 註解、殘留檢查與輸出比對

**Files:**
- Modify: `src/remote/spawn.ts`、`src/adapters/registry.ts`、`src/projects/filter-origin.ts`、`src/adapters/codex/processes.ts`、`src/cli/open.ts`
- Modify: 任何 Step 2 的 grep 找出來、還提到那兩個 app 的地方

**Interfaces:**
- Consumes: 前三個 task 的成果
- Produces: 無

**這個 task 的重點**：`src/remote/spawn.ts` 的註解說 `TOOL_DIRS` 與 `detached` 是為了「看板跑在 SwiftBar 與 Übersicht 底下，launchd 給的 PATH 只有四個目錄」。**那個機制不能動**：`helm serve` 也跑在 LaunchAgent 底下，同樣的限制還在。只改理由，不改程式碼。

- [ ] **Step 1: 改寫五處註解**

各檔案裡提到那兩個 app 的註解，改寫成仍然成立的說法：

- `src/remote/spawn.ts`：`TOOL_DIRS` 與 `detached` 的理由從「看板跑在 SwiftBar 與 Übersicht 底下」改成「`helm serve` 跑在 LaunchAgent 底下」。程式碼一行都不動。
- `src/adapters/registry.ts`：那段講唯讀資料夾造成 widget 出事的往事，改成不依賴那兩個 app 也說得通的說法，或者刪掉那個例子只留規則本身。
- `src/projects/filter-origin.ts`：引用了 `swiftbar.ts` 的 `renderFinished` 當例子，那個檔案不存在了，改引用還在的地方或直接說明規則。
- `src/adapters/codex/processes.ts`：「which is what SwiftBar and Übersicht hand to the plugin」改成現在實際的來源。
- `src/cli/open.ts`：列舉其他呈現面時提到 `render/swiftbar.ts`，改成現在還存在的那幾個。

- [ ] **Step 2: 找出所有殘留**

```bash
grep -rn "swiftbar\|Swiftbar\|SwiftBar\|SWIFTBAR" src/
grep -rn "ubersicht\|Ubersicht\|Übersicht\|UBERSICHT" src/
grep -rni "uebersicht" src/
```

第三個是為了 NFD 與 NFC 的差異：`Ü` 在檔案系統上可能是分解形式，而 bundle id 用的是 `Uebersicht`。

剩下的每一筆都要說得出為什麼留著。預期是零筆，任何一筆都要寫進報告。

- [ ] **Step 3: 比對輸出**

這一輪是純刪除，使用者看得到的東西不該變。跑這三個指令，把輸出貼進報告：

```bash
node --no-warnings src/cli/main.ts status
node --no-warnings src/cli/main.ts sessions helm
node --no-warnings src/cli/main.ts help
```

`status` 與 `sessions` 的輸出要與刪除前一致（`git stash` 之類的手法不要用，這個 repo 的 stash 是共用的；要比對的話用 `git show <這個分支的第一個 commit>^:<檔案>` 之類的唯讀方式，或者單純確認格式沒有變）。`help` 的 USAGE 應該只少了 `helm menu` 那一行。

- [ ] **Step 4: 完整檢查**

Run: `npm run check`
Expected: 全綠，測試數在 1150 到 1250 之間。低於 1150 要在報告裡解釋是哪些測試不見了。

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "docs: 改寫提到選單列與桌面看板的註解"
```
