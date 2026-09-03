# 拆掉選單列與桌面看板 實作計畫

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 移除 SwiftBar 選單列與 Übersicht 桌面 widget 的整合，讓 helm 只剩終端機與手機頁面兩條呈現路線。

**Architecture:** 純刪除，沒有任何行為改進。從葉子往根拆：先拿掉沒有人依賴的指令與輸出格式，再拆兩個看板各自的整合，最後刪只服務它們的支援模組。install 這一版負責清掉自己裝過的兩個檔案，不留孤兒。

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

**`src/render/swiftbar.ts` 不在這個 task**。它還有一個消費者在 `src/hook/widget.test.ts`（那個檔案 Task 2 才刪），所以它挪到 Task 3 跟 SwiftBar 的其餘部分一起走。這個 task 只把 `faces.test.ts` 對它的引用拿掉，檔案本身留著。

**Interfaces:**
- Consumes: 無
- Produces: 無。這個 task 之後 `helm menu` 這個指令不存在，`renderSwiftBar` 的消費者只剩 `src/hook/widget.test.ts`（Task 2 刪它）。

**這個 task 為什麼先做**：`menu.ts` 與 `render/swiftbar.ts` 是這批裡最外層的葉子。`helm menu` 只有 SwiftBar plugin 會呼叫，而那個 plugin 在 Task 5 才會從使用者機器上被清掉；中間這段時間 plugin 會拿到「未知指令」，那是可接受的，因為使用者的 SwiftBar 沒在跑。

- [ ] **Step 1: 確認沒有別的消費者**

```bash
grep -rn "from '.*menu.ts'" src/
grep -rn "menu.ts" src/cli/main.ts
```

預期：第一個只印出 `src/cli/menu.test.ts`（那是它自己的測試，跟著刪）。`src/cli/main.ts` 用的是動態 `await import('./menu.ts')`，靜態 import 的 grep 抓不到它，所以第二個指令另外確認。

看到這兩者以外的消費者就停下來，在報告裡說明。

- [ ] **Step 2: 刪掉四個檔案**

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

### Task 2: 拆掉 Übersicht 整合

**Files:**
- Delete: `src/hook/widget.ts`、`src/hook/widget.test.ts`、`src/hook/ubersicht.ts`、`src/hook/ubersicht.test.ts`
- Modify: `src/hook/health.ts`、`src/hook/install.ts`、`src/faces.test.ts`
- Modify: `src/hook/health.test.ts`、`src/cli/install.test.ts`、`src/cli/doctor.test.ts`（拿掉針對 Übersicht 的測試與注入）

**Interfaces:**
- Consumes: Task 1 之後 `renderSwiftBar` 已不存在
- Produces: `CheckDeps` 少掉 `ubersicht`、`ubersichtInstalled`、`ubersichtRunning` 三個欄位；`InstallDeps` 少掉 `ubersicht`、`ubersichtInstalled` 兩個。Task 3 會對 SwiftBar 做同樣的事。

**注意**：`widget.ts` 裡有一份手抄的 `statusOf` 複本（因為 Übersicht 直接載入那個模組，`import` 進不來）。它跟著檔案一起走，這是這一輪順帶解決的積欠之一，不要試圖把它搬到別處。

- [ ] **Step 1: 確認沒有別的消費者**

```bash
grep -rn "from '.*widget.ts'" src/
grep -rn "from '.*ubersicht.ts'" src/
```

預期：`widget.ts` 被 `health.ts`、`install.ts`、`faces.test.ts`、`ubersicht.ts` 用；`ubersicht.ts` 被 `health.ts`、`install.ts` 用。都在這個 task 的範圍內。

- [ ] **Step 2: 刪掉四個檔案**

```bash
rm src/hook/widget.ts src/hook/widget.test.ts src/hook/ubersicht.ts src/hook/ubersicht.test.ts
```

- [ ] **Step 3: 從 health.ts 拿掉那一項**

刪掉這些：`ubersicht.ts` 與 `widget.ts` 的 import；`UBERSICHT_APP` 與 `UBERSICHT_BUNDLE` 兩個常數；`ubersicht()` 這個檢查函式；`runChecks` 回傳陣列裡呼叫它的那一段；`CheckDeps` 裡的 `ubersicht`、`ubersichtInstalled`、`ubersichtRunning` 三個欄位；`APP_PROCESS_PATTERNS` 裡的 `ubersicht` 那一筆；以及「執行路徑」檢查裡 widget 的那一條（約 589 行附近，`resolveWidgetDir` 相關）。

`appRunning()` 與 `appInstalled` 這個 task 先留著，Task 3 拆完 SwiftBar 之後它們才會沒有消費者。

- [ ] **Step 4: 從 install.ts 拿掉那一段**

刪掉：`ubersicht.ts` 與 `widget.ts` 的 import；`InstallDeps` 裡的 `ubersicht`、`ubersichtInstalled`；`installWidget` 這個函式；約 213 行呼叫它的 `isolate('Übersicht', ...)` 那一行；以及 `uninstallHook` 裡的 `releaseWidgetDir` 呼叫（那是釋放 adopt 過的目錄，隨整合一起走）。

**`uninstallHook` 移除檔案的能力要留著。** 那是 helm 清掉自己裝過的東西的唯一途徑，Task 5 會讓 `install` 也用它。但它現在依賴 `defaultWidgetDir()` 與 `WIDGET_NAME`，兩個都來自這個 task 要刪的檔案，所以把值內聯成 `install.ts` 自己的常數。2026-09-03 查到的值是：目錄 `join(paths.home, 'Library', 'Application Support', 'Übersicht', 'widgets')`、檔名 `'helm.jsx'`。**動手前打開 `ubersicht.ts` 與 `widget.ts` 確認這兩個值，不要照抄這裡。**

`uninstallHook` 清單裡 SwiftBar 的那兩條（含一個舊位置）這個 task 不要動，Task 3 才處理。

- [ ] **Step 5: 從 faces.test.ts 拿掉那個面**

刪掉 `buildWidget` 的 import 與每一處用到它的斷言。這個檔案現在比對的是 `renderTable` 與 `renderSessions` 兩個面，開頭那段註解要跟著改成現在的實際情況，但**關於三個真實 bug 的那段理由保留**。

- [ ] **Step 6: 清掉測試裡的注入**

`src/hook/health.test.ts` 的 `checksOf` 輔助（約 80 行）預設注入了 `ubersicht`、`ubersichtInstalled`、`ubersichtRunning`，拿掉那三行。針對 Übersicht 那一項的測試整條刪掉。`src/cli/install.test.ts` 與 `src/cli/doctor.test.ts` 裡對應的注入與斷言同樣處理。

- [ ] **Step 7: 型別檢查與測試**

Run: `npm run typecheck`
Expected: 沒有錯誤。

Run: `npm test 2>&1 | tail -5`
Expected: 全過。

- [ ] **Step 8: Commit**

```bash
git add -A
git commit -m "refactor: 拆掉 Übersicht 桌面 widget 的整合"
```

---

### Task 3: 拆掉 SwiftBar 整合

**Files:**
- Delete: `src/hook/swiftbar.ts`、`src/hook/swiftbar.test.ts`、`src/render/swiftbar.ts`、`src/render/swiftbar.test.ts`
- Modify: `src/hook/health.ts`、`src/hook/install.ts`
- Modify: `src/hook/health.test.ts`、`src/cli/install.test.ts`、`src/cli/doctor.test.ts`

**Interfaces:**
- Consumes: Task 2 之後 `CheckDeps` 與 `InstallDeps` 已經少掉 Übersicht 那幾個欄位
- Produces: `CheckDeps` 與 `InstallDeps` 不再有任何看板相關的欄位。`appRunning()`、`APP_PROCESS_PATTERNS`、`appInstalled` 在這個 task 之後沒有消費者，一併刪掉。

- [ ] **Step 1: 確認沒有別的消費者**

```bash
grep -rn "from '.*hook/swiftbar.ts'" src/
grep -rn "from '.*render/swiftbar.ts'" src/
grep -rn "appInstalled\|appRunning\|APP_PROCESS_PATTERNS" src/
```

預期：`hook/swiftbar.ts` 只被 `health.ts` 與 `install.ts` 用；`render/swiftbar.ts` 只被它自己的測試用（Task 1 拿掉了 `faces.test.ts` 的引用，Task 2 刪掉了 `widget.test.ts`）；三個 app 相關的東西在這個 task 刪完之後應該只剩定義本身。

- [ ] **Step 2: 刪掉兩個檔案**

```bash
rm src/hook/swiftbar.ts src/hook/swiftbar.test.ts src/render/swiftbar.ts src/render/swiftbar.test.ts
```

- [ ] **Step 3: 從 health.ts 拿掉那一項與行程比對**

刪掉：`swiftbar.ts` 的 import；`SWIFTBAR_APP` 與 `SWIFTBAR_BUNDLE` 常數；`swiftbar()` 檢查函式；`runChecks` 裡呼叫它的那一段；`CheckDeps` 裡的 `swiftbar`、`swiftbarInstalled`、`swiftbarRunning`；「執行路徑」檢查裡 plugin 的那一條；以及現在已經沒有消費者的 `appRunning()`、`APP_PROCESS_PATTERNS`、`appInstalled` 的 import。

`APP_PROCESS_PATTERNS` 是 export 的，刪之前 grep 一次確認沒有別人用（它的註解解釋了 Übersicht 名稱的 NFD／NFC 問題，那段理由跟著走）。

- [ ] **Step 4: 從 install.ts 拿掉那一段**

刪掉：`swiftbar.ts` 與 `app-present.ts` 的 import；`InstallDeps` 裡的 `swiftbar`、`swiftbarInstalled`；`installPlugin` 函式；`isolate('SwiftBar', ...)` 那一行；`uninstallHook` 裡的 `releasePluginDir` 呼叫。

與 Task 2 同樣的處理：**`uninstallHook` 移除 plugin 檔案的能力要留著**，把 `defaultPluginDir()` 與 `PLUGIN_NAME` 的值內聯成常數。2026-09-03 查到的值是：目錄 `join(paths.home, 'SwiftBar')`、檔名 `'helm.5s.sh'`。清單裡還有第三條是舊的 SwiftBar 位置（`join(paths.home, 'Library', 'Application Support', 'SwiftBar', PLUGIN_NAME)`），那一條也要留著，早期版本裝在那裡的使用者才清得掉。**動手前打開 `swiftbar.ts` 確認這些值。**

- [ ] **Step 5: 刪掉 app-present.ts**

```bash
grep -rn "from '.*app-present.ts'" src/
```

預期：沒有輸出。確認之後：

```bash
rm src/hook/app-present.ts
```

那個檔案沒有自己的測試檔。

- [ ] **Step 6: 清掉測試裡的注入**

`src/hook/health.test.ts` 的 `checksOf` 拿掉 `swiftbar`、`swiftbarInstalled`、`swiftbarRunning` 三行與 SwiftBar 那一項的測試。`src/cli/install.test.ts` 與 `src/cli/doctor.test.ts` 同樣處理。

- [ ] **Step 7: 型別檢查與測試**

Run: `npm run typecheck`
Expected: 沒有錯誤。

Run: `npm test 2>&1 | tail -5`
Expected: 全過。

- [ ] **Step 8: 實際看一次 doctor**

```bash
node --no-warnings src/cli/main.ts doctor 2>&1 | head -12
```

Expected: 不再有 SwiftBar 與 Übersicht 兩項，其餘每一項都在。

- [ ] **Step 9: Commit**

```bash
git add -A
git commit -m "refactor: 拆掉 SwiftBar 選單列的整合"
```

---

### Task 4: 刪掉只服務那兩個看板的支援模組

**Files:**
- Delete: `src/hook/scan-dir.ts`、`src/hook/scan-dir.test.ts`、`src/hook/defaults.ts`、`src/hook/defaults.test.ts`、`src/hook/test-prefs.ts`
- Modify: `src/cli/status.ts`、`src/cli/doctor.ts`
- Modify: `src/cli/doctor.test.ts`（如果它用了 `currentPrefs`）

**Interfaces:**
- Consumes: Task 2 與 Task 3 之後 `swiftbar.ts` 與 `ubersicht.ts` 已不存在，這三個模組的最後消費者跟著走了
- Produces: `src/cli/status.ts` 不再 export `currentPrefs`。`runDoctor` 呼叫 `runChecks` 時不再展開它。

**這個 task 的重點**：`defaults.ts` 是唯一一個看起來還有外部消費者的（`src/cli/status.ts` import 了它的 `PrefsIO` 型別）。那個 import 只服務 `currentPrefs()`，而那個函式回的就是 `{ swiftbar: PrefsIO, ubersicht: PrefsIO }` 兩個東西。兩個都沒有讀者之後整包跟著走。

- [ ] **Step 1: 確認消費者只剩要刪的東西**

```bash
grep -rn "from '.*scan-dir.ts'" src/
grep -rn "from '.*defaults.ts'" src/
grep -rn "from '.*test-prefs.ts'" src/
grep -rn "currentPrefs" src/
```

預期：`scan-dir.ts` 沒有輸出（Task 2 與 3 已經刪掉它的消費者）；`defaults.ts` 只被 `status.ts`（型別）與 `test-prefs.ts` 用；`test-prefs.ts` 只被測試檔用；`currentPrefs` 只在 `status.ts` 定義、`doctor.ts` 呼叫。有別的就停下來說明。

- [ ] **Step 2: 從 status.ts 刪掉 currentPrefs**

`src/cli/status.ts` 刪掉 `PrefsIO` 的 import 與整個 `currentPrefs()` 函式（約 145 行起，含它內部那個 `sandboxed` 常數）。

- [ ] **Step 3: 從 doctor.ts 拿掉那個展開**

`src/cli/doctor.ts` 裡這一行：

```ts
  const checks = runChecks(paths, board, { ...currentPrefs(), ...deps })
```

改成：

```ts
  const checks = runChecks(paths, board, deps)
```

`currentPrefs` 的 import 一併拿掉。**注意這個檔案開頭那段註解**解釋了 `deps` 存在的理由（測試不碰真實的偏好資料庫，曾經有一次真的把 fixture 的 plugin 蓋掉了工作中的那個）。那段理由現在只剩一半成立，改寫成仍然正確的說法，不要整段刪掉。

- [ ] **Step 4: 刪掉五個檔案**

```bash
rm src/hook/scan-dir.ts src/hook/scan-dir.test.ts src/hook/defaults.ts src/hook/defaults.test.ts src/hook/test-prefs.ts
```

`test-prefs.ts` 沒有自己的測試檔。

- [ ] **Step 5: 清掉測試裡殘留的 import**

`src/hook/health.test.ts` 從 `test-prefs.ts` import 了 `fakePrefs`、`NO_PREFS`、`unreadablePrefs`。Task 2 與 Task 3 應該已經拿掉了用到它們的地方，這一步把 import 本身也刪掉。其他測試檔如果還 import 它，同樣處理。

- [ ] **Step 6: 型別檢查與測試**

Run: `npm run typecheck`
Expected: 沒有錯誤。

Run: `npm test 2>&1 | tail -5`
Expected: 全過，測試數應該已經落在 1150 到 1250 之間。

- [ ] **Step 7: Commit**

```bash
git add -A
git commit -m "refactor: 刪掉只服務那兩個看板的支援模組"
```

---

### Task 5: install 清掉自己裝過的 plugin 與 widget

**Files:**
- Modify: `src/hook/install.ts`
- Test: `src/cli/install.test.ts`

**Interfaces:**
- Consumes: Task 2 與 Task 3 留下的路徑常數（widget 的目錄與檔名、plugin 的兩個目錄與檔名）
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

要處理的路徑就是 `uninstallHook` 那份清單裡的三條（Task 2 與 Task 3 已經把它們內聯成常數）：SwiftBar 的預設目錄、SwiftBar 的舊位置、Übersicht 的 widgets 目錄。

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

### Task 6: 註解、殘留檢查與輸出比對

**Files:**
- Modify: `src/remote/spawn.ts`、`src/adapters/registry.ts`、`src/projects/filter-origin.ts`、`src/adapters/codex/processes.ts`、`src/cli/open.ts`
- Modify: 任何 Step 2 的 grep 找出來、還提到那兩個 app 的地方

**Interfaces:**
- Consumes: 前五個 task 的成果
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
