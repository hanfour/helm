# helm 專案規劃現況稽核

**日期**：2026-09-07
**方法**：兩份獨立分析交叉驗證。一份由 Codex（`gpt-6-astra`／低推理量，唯讀沙箱，不改任何檔案）讀完全部七份規格與現行程式碼寫出；另一份由 Claude 針對規格宣稱與程式碼現況逐條自行查證。下文每一條發現後面的檔案路徑與行號，兩邊都各自打開過確認，不是照抄任一方的說法。
**涵蓋範圍**：main 分支 248 個 commit，最新一次是 2026-09-03（拆掉選單列與桌面看板那一輪）。

---

## 1. 專案現在的位置

helm 經歷過兩輪完全獨立的分期規劃，共用同一組編號（P1 到 P5），這件事本身就是這次稽核第一個要說清楚的地方。

**第一輪**（`docs/superpowers/specs/2026-08-11-helm-design.md` §15）：P1 核心 CLI、P2 交接簡報、P3 選單列常駐（SwiftBar）、P4 Codex adapter、P5 遠端 PR 追蹤。這輪已經全部做完，而且第一輪的 P3（選單列）在 2026-09-03 被整個移除。那是這份文件寫作當下最新的一個 commit。

**第二輪**（2026-08-31 起）：方向轉成跨機器與手機，重新從 P1 開始編號：P1 `helm serve`（一台機器能在手機上看）、P2 多機合併（`peers.json`、`/api/fleet`）、P3 拆成三塊：3a 拆掉選單列與桌面看板（已完成）、3b 終端機的機器維度（未開始）、3c 頁面改卡片式（未開始）。

只寫「P1 完成」或「P3 待做」不附日期，讀的人分不出指的是哪一輪。這份文件之後一律用「第一輪 P幾」或「第二輪 P幾」消歧義。

## 2. 一個刻意的轉向，非目標從未正式撤回

`2026-08-11-helm-design.md` §2 的非目標寫著「不做遠端／跨機器同步（純本機）」。`2026-08-31-helm-serve-design.md` §2 明確選了相反的方向：每台機器各跑一份 helm，透過 Tailscale 互取狀態。理由寫在那一節：離開電腦就看不到看板，而且不依賴 Claude 那個沒有公開承諾的 session 清單介面。

這是刻意轉向，不是規格寫錯，但原始文件裡那條非目標從來沒有被標記成「已推翻」。第二輪三份規格（serve、peers、remove-legacy-boards）都在最上面的「關聯」欄位互相連結，卻沒有一個回頭指向原始設計說「這條已經不算數」。下一個回頭讀 `2026-08-11-helm-design.md` 的人會先讀到一個不成立的宣稱。

## 3. 規格宣稱與程式碼現況對不上的具體清單

以下每一條都用實際指令或讀檔驗證過，不是憑印象。

### 3.1 從來沒有存在過的 CI

`2026-08-11-helm-design.md:444` 說效能契約「以自動化測試強制：`helm menu` 在 fixture 環境下的執行時間納入 CI 斷言」。

```
$ ls -la .github
ls: .github: No such file or directory
$ find . -maxdepth 2 -iname "*.yml" -o -iname "*.yaml"
（無輸出，排除 node_modules）
```

這個 repo 從來沒有 GitHub Actions 或任何 CI 設定。`scripts/check.sh` 是本機手動跑的 typecheck 加測試加覆蓋率報表，沒有任何一步斷言執行時間，也沒有斷言覆蓋率門檻（見 §6）。而且 `helm menu` 這個指令本身在 2026-09-03 已經移除（`grep -rn "case 'menu'" src/cli/main.ts` 無輸出），所以就算要補 CI，這條契約原本要保護的對象也已經不在了。

**現況**：1390 → 1203 這種測試數字、98% 覆蓋率，全部只在有人（或某個 agent）手動跑 `npm test` 時才會被驗證。推上 GitHub 之後沒有任何自動化在跑。

### 3.2 原始架構敘述已經三處不成立

`2026-08-11-helm-design.md`：

- 73 行「無 daemon、無 HTTP」，`helm serve` 現在是一個常駐的 `node:http` 服務（`src/serve/server.ts`）
- 170 行「hook 不啟動 Node」，`src/hook/snippet.ts:35` 組出的 hook 指令確實會 spawn Node
- 243 行「Codex 零 hook」，`src/adapters/codex/discover.ts:160` 的 marker 判定完全依賴 Codex 那邊裝好的 hook

這三處不是錯誤，是這個專案後來自己推翻的假設（P4 裝了 Codex hook，P1 加了 HTTP 服務）。問題在於原始文件沒有任何一處回頭標註「這條後來不成立了」，讀的人得靠讀完全部七份規格自己拼出時間線。

### 3.3 peers 規格與實作的錯誤分類不一致

`2026-09-01-helm-peers-design.md:230`（§8 那張表最後一列）寫「回來的 JSON 用 zod 驗，驗不過整台標成問不到」。

實際的 `src/serve/fetch-peer.ts:69-73`：

```ts
const result = FleetPayloadSchema.safeParse(parsed)
if (!result.success) {
  const first = result.error.issues[0]
  const where = first === undefined ? '未知' : `${first.path.join('.')} ${first.message}`
  return { kind: 'error', reason: `回的形狀不對：${where}` }
}
```

驗不過回的是 `kind: 'error'`，不是 `kind: 'unreachable'`（頁面上顯示成「問不到」的那個狀態）。這兩者在整條路徑上是刻意分開的：`error` 對應「那台醒著、helm 也在跑，只是這次答不出來」，`unreachable` 對應「連不上」，兩者在 `helm peer add`、頁面橫幅、`doctor` 上給的下一步都不一樣（P2 那一輪的審查花了不少力氣把這兩者分清楚）。規格 §8 那一列的措辭沒有跟著那次澄清一起改，現在讀起來像是驗證失敗會被歸類成「問不到」，但程式碼不是這樣做的。

這個落差不影響行為（程式碼是對的），但下一個只讀規格不讀程式碼的人會照著規格的錯誤描述去理解這個系統。

### 3.4 doctor 說「通」不等於「有效」

`src/serve/probe.ts:37-43`，`doctor` 用來判斷「helm serve 連得上」的那個函式：

```ts
const code = out.trim()
if (code === '200') return { kind: 'ok' }
```

`code` 是 `curl --write-out %{http_code}` 印出的狀態碼文字，內容（body）被 `--output /dev/null` 丟棄，從來沒有被讀取或驗證。所以 `doctor` 可能同時說「helm serve 連得上」（HTTP 200）而 `/api/fleet` 實際回傳的內容是一份 `mergeFleet` 判定失敗、`peersError` 有值的 payload，doctor 看不到這件事，因為它只問到了 HTTP 層。

`src/hook/health.ts` 的 `anyCodexMarker` 同理：只確認 `~/.helm/live/` 底下有沒有任何一筆 `adapter === 'codex'` 的 JSON，不驗時效也不驗那筆 marker 是不是還新鮮。「Codex hook：Codex session 有回報」這句話成立的意思是「曾經有過」，不是「現在還在正常運作」。

### 3.5 我自己的記憶檔案有八成過期了（這是這次稽核連帶查出來的）

寫這份文件之前，我自己保存的專案記憶（`helm-goes-multi-machine.md`）裡記著兩批「留給下一輪」的問題，共八項。逐條對照現行程式碼查證，**其中七項已經修好**，是在後續某輪收尾（commit `eb6094d`／`fa00ce6`）跟 P3a 的最終審查裡處理掉的，只是記憶檔案沒有跟著更新：

| 記憶裡記著的問題 | 現況 |
|---|---|
| doctor 對沒有 tailnet 位址的機器給死路 | 已修，`health.ts:113-121` |
| install 沒有 tailnet 位址時不移除既有 plist | 已修，`install.ts:306-309` |
| `LOOPBACK` 常數裡有永遠比不中的裸 `::1` | 已修，現在只有 `'[::1]'` |
| 帶結尾點的 FQDN 被 Host 檢查判 403 | 已修，`server.ts` 的 `hostOf` 有 `.replace(/\.$/u, '')` |
| `readPeers`／`writePeers`／`backupThenWrite` 的 fs 失敗分支沒測試 | 已修，`peers.test.ts:103`、`peer.test.ts:198` |
| `helm peer remove` 交叉撞號會一次砍兩筆 | 已修，`peer.ts:206` 有 `matches.length > 1` 判斷 |
| 效能測試用固定牆鐘門檻會偶發失敗 | 已修，`transcript.test.ts:181-199` 改成相對基準 |
| 手機頁面 500 持續存在時橫幅不說內容是幾點的 | **仍未修**，`page.ts:196` |

已經把記憶檔案改正過來。留這張表在這裡是為了說明一件事：**這個專案追蹤「還剩什麼」的機制本身會漂移**，而且漂移的方向永遠是誇大剩餘工作量，不是低估。因為修好的東西不會自動從「待辦」清單消失，除非有人回頭核對。

## 4. 技術債的具體位置

- `src/hook/codex-hooks.ts:181-183`：明文延期。uninstall 會在 `~/.codex/hooks.json` 留下一個空的 `{"hooks": {}}`，註解寫著「這一輪的審查裡被列為之後再處理，改掉會超出範圍」。
- `src/serve/probe.ts:13`（附近的註解）：doctor 對 peer 的探測是同步 curl，不是非同步 fetch，理由是「改 async 要動九處既有測試」。`health.ts` 逐台同步探測，peer 數量多、有幾台離線時，`doctor` 的等待時間會線性疊加（每台的逾時是 2 秒）。
- `src/adapters/codex/discover.ts:227`：running 狀態的 marker 不驗證那個 cwd 底下真的有行程在跑（stopped 狀態的 marker 有驗，running 的沒有）。這是規格階段就記錄過的已知缺口，不是新發現，但值得記在這裡：一個 turn 跑到一半被強制關掉視窗的話，helm 最長可能用高信心說一個已經死掉的 session 還在跑。
- `src/serve/page.ts:27`：`SHORT_ID = 8` 這個常數與終端機那份 `render/sessions.ts` 的同名常數靠註解人工同步，沒有共用同一個定義。這正是這個專案在別處反覆處理過的那類問題（三份色票、`statusOf` 複本），只是這一個還沒被處理。

## 5. 結構健康度

```
681  src/hook/install.ts
670  src/hook/health.ts
291  src/serve/page.ts
277  src/cli/peer.ts
252  src/render/table.ts
```

規格訂的常態是 200 到 400 行、800 行是硬上限。`install.ts` 與 `health.ts` 沒有超過上限，但只剩 119／130 行餘裕，而且都遠超過常態。兩者同時扛著好幾種互不相關的職責：`install.ts` 一個檔案處理 hook 安裝、`helm serve` 的 LaunchAgent、舊看板檔案清理、設定備份與原子寫入；`health.ts` 一個檔案處理 serve、peer、Codex、資料來源與 marker 清理五種檢查。函式尺度也一樣：`installHook` 的 `apply()`（`install.ts:171` 起）與 `runServe`（`src/cli/serve.ts:61` 起）都遠超過規格另外訂的「函式少於 50 行」。

`tsconfig.json` 的 `include` 只有 `["src/**/*.ts"]`。這代表兩個地方不受型別檢查保護：`src/hook/record.mjs`（那支必須維持零 import、跑在每次工具呼叫熱路徑上的 hook 腳本）與 `src/serve/page.ts` 裡那段當成字串內嵌的 `PAGE_SCRIPT`（真正在瀏覽器執行的 JS）。兩者都各自有測試（`record.test.ts`、`page-script.test.ts` 用 `node:vm` 真的執行 `PAGE_SCRIPT`），但型別層級的錯誤只能靠那些測試的執行期斷言抓到，不會在 `npm run typecheck` 就被攔下來。

`scripts/check.sh` 跑 `node --test --experimental-test-coverage`，只印報表，沒有設 `--test-coverage-threshold`。覆蓋率掉到多低都不會讓這個指令失敗。

## 6. P3b（終端機的機器維度）：真正的風險不在「能不能做」

`helm status` 現在完全不知道 peer 的存在（`grep -n "peer" src/cli/status.ts` 只有指令表那一行）。它是一次性同步指令；peer 的合併結果活在 `helm serve` 這個常駐行程的記憶體快取裡（`src/serve/peer-cache.ts`）。要接起來，選項與各自的代價：

| 做法 | 代價 |
|---|---|
| `helm status` 非同步打本機 `helm serve` 的 `/api/fleet` | 最貼合這個專案已經選定的方向。要加逾時、回應驗證與服務沒跑時的退回。`serve.json` 記著綁定位址，但那是 tailnet 位址不是 `localhost`，不能假設打得通 |
| 同步 curl 打 `/api/fleet` | 維持 `runStatus` 現在的同步簽章，但要新增 body 解析與逾時處理，多一次 spawn 成本 |
| `helm serve` 把快照寫到磁碟，`status` 讀檔 | 不用讓 CLI 發 HTTP，但要新增持久化、寫入時機與過期判斷，而且沒有人開著頁面時 peer 快取本來就不會被主動刷新，寫檔不解決這個 |
| `status` 自己直接抓每一台 peer | 拿得到最新結果，但跳過既有快取、每次都重新打一輪，而且偏離「資料從本機 serve 拿」這個已經定的方向 |

**比選哪個做法更根本的問題有兩個**，兩個都已經驗證過：

第一，`/api/fleet` 是 stale-while-revalidate：`src/cli/serve.ts:96-98` 排了背景刷新之後立刻回傳手上舊的那份，`src/serve/merge.ts:109` 要超過 60 秒才把內容藏起來。這代表 `helm status` 打一次 `/api/fleet` **不保證拿到這一輪真正抓到的資料**，可能是幾秒前甚至更早的快照。終端機指令的使用者期待一次性、當下為準的答案，這個語意要在設計階段先決定：接受「有時候是舊的，年齡會標出來」，還是要多一條路徑讓 CLI 能等一次真正的抓取完成。

第二，資料形狀本身接不上。`src/serve/payload.ts` 的 `FleetProject` 只有 `name`（沒有 `path`），沒有 `aggregateStatus`；`FleetSession` 沒有 `idleSince`。而 `renderTable`（終端機現在用的呈現函式）吃的是 `ProjectView`（`src/projects/group.ts:7-16`），需要這三者去決定要不要摺疊、要不要標成「跑完了」。這不是型別轉接的小事，是 `FleetPayload` 這個型別當初被設計成「頁面要顯示的東西」，而不是「終端機渲染需要的完整狀態」。P2 那一輪刻意不帶 `cwd` 與 `pid`（規格 §7 有寫理由），但同一份精簡也把 `aggregateStatus` 跟 `idleSince` 一起拿掉了。P3b 動工前要先決定：擴充 `FleetPayload` 補回這些欄位（連帶要重新過一次「這個欄位該不該讓另一台機器知道」的隱私判斷），還是終端機的機器維度只呈現一份縮水的視圖。

另外，`helm serve` 目前不支援 `--all`（`src/cli/serve.ts:45` 的 `serveBoard` 呼叫沒有帶這個旗標），而 `--json`／`scan` 的 schema、PR 更新的觸發時機都跟現在的資料來源（`collectStatus` 直接算）綁在一起。換一條資料來源會動到這些既有契約，範圍比「加一個機器維度」聽起來大。

## 7. P3c（頁面卡片式）：交叉測試的難度不在寫測試，在資料不夠

`src/faces.test.ts` 現在只剩三條測試（`renderTable` 對 `renderSessions` 的交叉比對，第五輪 P3a 拿掉了兩個已刪除的面）：

1. 「helm status 的摘要用的詞跟 helm sessions 一致」，但這條只呼叫了 `table()`，拿它跟一個獨立寫的 `expectedLabel()` 函式算出來的期望值比對。**從頭到尾沒有呼叫 `renderSessions`**（`src/faces.test.ts:93-104`）。它的名字說是交叉比對兩個面，實際比對的是一個面跟一份手寫的第二份判定邏輯，跟這個檔案存在的理由（三個真實 bug 都是「一個面跟另一個面不一致」）不是同一件事。
2. 「helm status 不畫任務狀態」
3. 「沒有中斷時，兩個面都說『跑完了』而不是『在跑』」。這是現在唯一一條真的比較兩個面輸出的測試。

手機頁面（第五個面）完全沒有被這個檔案涵蓋，規格早就記下這件事（`2026-09-01-helm-peers-design.md` §7）留給 P3c。但補一條真正的交叉測試比表面上難：

- `src/serve/page.ts:127` 現在只分 `running`／`crashed`／其他，**所有 `running` 都畫同一個綠點**，沒有終端機那邊 busy／idle／done 三種區分
- 這不是頁面偷懶，是資料真的不夠：§6 已經確認 `FleetSession` 沒有 `idleSince`，而 `statusOf`（`session-status.ts:34-35`）判斷 done 就是靠它。**沒有這個欄位，頁面在資料層面就無法還原「跑完了」這個狀態**，不管前端怎麼寫都一樣
- `src/serve/page-script.test.ts:84-95` 已經有一套堪用的測試骨架（`node:vm`、假 `fetch`、DOM stub、可控時間），可以把同一份 `Board` 經過 `toPayload → mergeFleet → PAGE_SCRIPT` 跑一次，跟終端機的輸出做語意比對。但那個 DOM stub 的 `getElementById` 對不存在的 id 會自動建一個新元素（P2 審查時就記錄過這個特性），這代表測試能驗證「畫出的文字內容對不對」，不能證明「真的 DOM 結構或手機排版對不對」

所以 P3c 動工前的真正決定是：`FleetPayload` 要不要補上 `idleSince`（跟 P3b 需要的欄位有重疊，兩塊工作可能該一起看資料形狀），還是接受手機頁面永遠比終端機少一級狀態細節。

## 8. 建議的下一步

這份文件的目的是把現況說清楚，不是替 P3b 或 P3c 做設計決定，那屬於各自的 brainstorming。但有兩件事值得在那之前先處理：

1. **§3.3 那個規格用詞的落差**（peers 規格 §8 說錯了錯誤分類），十分鐘就能修完，不涉及任何程式碼變動，純粹更新文件。
2. **§6 與 §7 揭露的是同一個根源**：`FleetPayload` 這個型別當初設計成「頁面夠用就好」，P3b 與 P3c 都會撞上它不夠用。與其兩輪各自決定要不要擴充，先把「`FleetPayload` 該不該補 `idleSince`、`aggregateStatus`、`path`」這個問題單獨想清楚，可能能省下一輪重工。

其餘（CI 缺失、覆蓋率沒有門檻、`install.ts`／`health.ts` 逼近上限）都是可以排入任何一輪、不擋路的技術債，不是這次要處理的東西。
