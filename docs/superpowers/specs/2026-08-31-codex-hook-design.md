# Codex 的 hook 判定 — 設計

**日期**：2026-08-31
**狀態**：設計待核可
**關聯**：2026-08-11-helm-design.md（整體設計）、2026-08-24-helm-done-state-design.md（狀態語彙）、2026-08-31-helm-serve-design.md（手機看板）

---

## 1. 問題

README 現在寫著：

> Codex 的判定一律標為低信心。它沒有 hook 也沒有 PID 註冊表，所以「還在跑嗎」只能從行程表比對 cwd、加上檔案的 mtime 推出來。

這句話在 codex-cli 0.149.1 上不再成立。Codex 有完整的 hook 系統，事件比 Claude Code 多，payload 的形狀幾乎相同。不成立的是「一律」兩個字：低信心仍然是某些情況下唯一誠實的答案（見 §4），但它不再是唯一的可能。

這件事現在特別要緊。Claude 那一半，官方的網頁版與桌面版已經提供完整的看與操作；helm 沒有替代品的是另一半，而那一半正好是它看得最模糊的。

## 2. 實測到的事實

以下都有實跑證據，不是推論。

### 2.1 hook 在互動模式下會執行

在一個丟棄的專案裡放一份 `.codex/hooks.json`，用互動模式跑 `執行 echo hello`，三個事件全部觸發並收到 payload。

### 2.2 payload 的形狀

```json
{
  "session_id": "01a05747-02d0-7a00-b426-22733ec67b85",
  "turn_id": "01a05747-06e1-7c61-900d-c2f1c4fd3f7e",
  "transcript_path": "/Users/…/.codex/sessions/2026/08/31/rollout-….jsonl",
  "cwd": "/private/var/tmp/codex-hook-test",
  "hook_event_name": "PreToolUse",
  "model": "gpt-5.6-luna",
  "permission_mode": "default",
  "tool_name": "Bash",
  "tool_input": { "command": "echo hello" },
  "tool_use_id": "exec-780845d9-e6b6-489c-9d2b-776556573355"
}
```

`PostToolUse` 多一個 `tool_response`。`Stop` 沒有工具欄位，改帶 `stop_hook_active` 與 `last_assistant_message`。

`tool_name` 與 `tool_input` 兩個欄位與 Claude Code 同名同義，helm 現有的 hook 讀的就是這兩個。

### 2.3 rollout 記的形狀與 hook 收到的不同

同一次工具呼叫，rollout 裡記的是 code mode 的 JavaScript：

```
custom_tool_call { "name": "exec", "input": "const r = await tools.exec_command({cmd:\"echo hello\"…})" }
```

而 hook 收到的是正規化後的 `tool_name: "Bash"`、`tool_input.command: "echo hello"`。設計要吃 hook 那一份，不要去解析 rollout 裡的 JS。

### 2.4 `codex exec` 不執行 hook

同一份設定，用 `codex exec` 跑三次（含 `--dangerously-bypass-hook-trust`、含把目錄變成 git repo），hook 一次都沒執行，而且 `~/.codex/config.toml` 連一筆待信任的記錄都沒寫。互動模式跑一次就寫了三筆。

### 2.5 Codex 的 log 不記 hook 執行

hook 確實執行的那一次，`~/.codex/logs_2.sqlite` 在該時段的 400 多筆紀錄裡，沒有任何一筆的 `target` 與 hook 有關。診斷不能靠這個 log。

### 2.6 hook 的信任狀態

Codex 把每個 hook 記在 `~/.codex/config.toml` 的 `[hooks.state]`，鍵是 `<hooks.json 路徑>:<事件>:<索引>`，值是 `trusted_hash`。測試中三筆都只有 `trusted_hash` 沒有 `enabled`，而三個 hook 全部執行了，所以 `enabled` 不是執行的條件。

### 2.7 user 層級的 hooks.json 生效，兩層相加

`~/.codex/hooks.json` 寫進去之後，一個全新、沒有 `.codex/` 目錄、沒被信任過的專案照樣觸發三個事件。在已經有專案層級 hooks.json 的 super-dsp-2.0 裡，兩層都跑，是相加不是覆蓋。

### 2.8 `SessionEnd` 不觸發

Codex 認得這個事件名稱（把 `session_end:0:0` 寫進了 `hooks.state`），但兩次量測中一次都沒觸發，即使 session 都已經結束（`ps` 查到 0 個 codex 行程）。

`Stop` 是一個 turn 結束，不是 session 結束，與 Claude Code 語意相同：兩次都在 `PostToolUse` 之後 1.7 秒與 4.0 秒觸發，帶著 `last_assistant_message`。

所以「這個 session 被關掉了嗎」在 Codex 這邊拿不到事件。

### 2.9 hook 的延遲

用與 helm 實際會用的同型 `.mjs`（沒有任何 import），以 `process.uptime()` 量從行程啟動到寫完：

| | 值 |
|---|---|
| 中位 | 15.5 ms |
| 最小 | 14.4 ms |
| 最大 | 30.9 ms |

比 Claude Code 那邊的 21 ms 快，因為那邊是 `.ts`，每次要 type stripping。

## 3. 目標與非目標

### 目標

1. 裝了 hook 的機器上，Codex 的「此刻在跑什麼」與「跑完了」達到與 Claude Code 相同的信心層級
2. 沒裝 hook 時，行為與現在完全一樣，不退步
3. `doctor` 能回答「這個 hook 真的執行過嗎」，不是「檔案在不在」

### 非目標

- 用 app-server 協定取代現有的 rollout 掃描（那是另一輪，見 §13）
- `codex queue` 的送訊息能力（那把 helm 從唯讀推向可寫，安全要另外設計）
- Gemini 與其他 CLI 的 adapter

## 4. 判定來源的兩層

有 marker 用 marker，沒有退回現有推論。兩層並存，不是取代。

| 情況 | 用什麼 | 信心 |
|---|---|---|
| 有 PreToolUse marker 且在窗口內 | marker | 高 |
| 有 Stop marker 且那個 cwd 底下有 codex 行程 | marker | 高 |
| 有 Stop marker 但那個 cwd 底下沒有任何 codex 行程 | 現有的 cwd 比對加 mtime 推論 | 低 |
| 兩者都沒有 | 現有的 cwd 比對加 mtime 推論 | 低 |

Stop marker 那一條為什麼要行程表背書：`Stop` 是一個 turn 結束不是 session 結束，而 `SessionEnd` 不觸發（§2.8），所以「跑完之後把視窗關掉」會留下一份新鮮的 stopped marker。只看 marker 的話，helm 會在那之後用**高信心**說它還開著在等你，最長 30 分鐘（窗口長度）。而 `pgrep` 這個負向訊號是現成的、推論那一層本來就算好的：那個 cwd 底下一個 codex 都沒有，這個 session 就一定不在跑。這個專案的立場是不宣稱勝過宣稱錯，所以這裡用它。

`PreToolUse` 那一條不加同樣的條件。它說的是「此刻正在跑某個工具」，而一個剛啟動或剛換過 cwd 的行程會讓 `pgrep` 這一側先答不出來；分辨「這個 session 被 kill 了」靠的是 marker 的窗口。

被否決的 stopped marker 是整列退回推論層，不是只換掉信心：`live`、`nativeStatus`、`idleSince` 一併回到 null，結果與這一輪改動之前逐項相同。這一條的成本是每個「有新鮮 marker」的輪詢都會去問一次行程表，即使所有 rollout 的 mtime 都落在窗口外。

四種情況都會存在，而且會長期存在：裝 hook 之前的 session、程式跑的 session（§2.4）、以及使用者選擇不裝。所以低信心那一層不能拆掉，`◍` 那個字符也不能退休，只是不再是唯一的可能。

這與 Claude Code 那邊「transcript 為主、registry 補上還活著嗎」是同一個形狀：兩個來源各自回答自己能回答的，誰都不假裝知道對方的部分。

「中斷」的判定這一輪不動，而且是量完之後的結論不是保留態度。`SessionEnd` 不觸發（§2.8），所以「這個 session 被關掉了嗎」在 Codex 這邊拿不到任何事件。沿用現有規則：超過六小時沒動靜的 Codex session 不會被說成中斷，因為那時 helm 其實不知道它是當機還是正常關掉。

## 5. hook 的形狀

沿用 helm 現有的那個沒有任何 import 的 `.mjs`。理由不變：type stripping 每次要 21 ms，而這東西在每一次工具呼叫前都會跑。

兩個事件：

| 事件 | 寫什麼 | 取代了什麼 |
|---|---|---|
| `PreToolUse` | 此刻在跑哪個工具、指令是什麼 | 從行程表比對 cwd 推「還在跑嗎」 |
| `Stop` | 跑完的時刻與最後一則回覆 | 從 log 尾端推「怎麼結束的」 |

`PostToolUse` 不用。它的 `tool_response` 對狀態判定沒有貢獻，而每次工具呼叫多跑一個行程是實在的成本。

`Stop` 的 `last_assistant_message` 要留在 marker 裡：`helm brief` 與手機看板的卡片都需要「最後說了什麼」，而現在那個要從 rollout 尾端解析。

## 6. marker

與 Claude Code 共用 `~/.helm/live/`。Codex 的 session id 是 UUIDv7、Claude Code 是 UUIDv4，兩個空間不會撞。

marker 多一個 `adapter` 欄位。它現在只有一個消費者（呈現層要不要畫成低信心），但沒有它就得靠 id 的格式去猜是哪一家，那是會在下一家 CLI 加進來時壞掉的猜測。

`transcript_path` 也要記進 marker。Codex 直接把它給了，而 helm 現在是從 cwd 反推 rollout 檔；有了這個欄位，「這個 marker 對應哪一個 session」不再需要比對。

## 7. 安裝與收回

`helm install` 多寫一份 Codex hook，`helm uninstall` 收回，照現有規矩：先備份、只動 helm 自己那一筆、每件事都印出來。

裝在 `~/.codex/hooks.json`，也就是 user 層級。實測（§2.7）：一個全新、沒有 `.codex/` 目錄、沒被信任過的專案照樣觸發，所以裝一次全機器生效，不必每個專案裝一份。

這個檔案可能已經有使用者自己的內容，`install` 要加自己那一筆而不是覆寫（§9）。使用者的專案層級設定不受影響，兩層是相加的。

## 8. doctor

現有的 Codex 檢查只看資料來源在不在。新增一項，判準是「這個 hook 真的執行過嗎」，唯一能證明的證據是 `~/.helm/live/` 裡有沒有 Codex 的 marker。

三種結果要說得不一樣：

| 狀態 | 說什麼 |
|---|---|
| hooks.json 在，且有 Codex marker | 正常 |
| hooks.json 在，沒有任何 Codex marker | 裝了但沒證據它跑過。下一步：開一個 Codex session 做一件事，再跑一次 doctor |
| hooks.json 不在 | 沒裝。下一步：helm install |

第二種是最要緊的。它涵蓋「裝在 Codex 不讀的位置」「信任沒完成」「使用者只用 `codex exec`」三種情況，而那三種在檔案層面完全看不出差別。

## 9. 錯誤處理

hook 本身的規矩與 Claude Code 那份相同：以 `async` 安裝、永遠不擋工具呼叫、任何路徑都 exit 0、寫入用 temp 加 rename。一個寫不出 marker 的 hook 是一個少了狀態的 session，不是一個壞掉的 Codex。

`~/.codex/hooks.json` 已經存在且不是 helm 寫的時候，不覆寫。那是使用者的設定，helm 只加自己那一筆或明確拒絕並說明。

## 10. 效能

Codex 每次工具呼叫會多一個行程，實測中位 15.5 ms（§2.9）。這比 Claude Code 那邊的 21 ms 低，因為那邊是 `.ts` 每次要 type stripping。hook 維持寫成無 import 的 `.mjs`，這個數字就是那個決定的理由。

`Stop` 每個 session 只跑一次，成本可忽略。

## 11. 測試

hook 本身用真實檔案測，fixture 寫到 `/private/var/tmp`。payload 的形狀用 §2.2 那份實測資料當 fixture，不要自己造一份想像的。

兩層判定要有交叉比對測試：同一個 session，有 marker 時信心是高、拿掉 marker 之後回到低，而且低信心那條路徑的結果與現在完全相同。第二點是「不退步」這個目標的唯一守門人。

測試絕不碰真實的 `~/.codex`。

## 12. 量測結果

五項都量完了，結果在 §2.7 到 §2.9 與下表。

| | 問的事 | 答案 | 影響 |
|---|---|---|---|
| 1 | `~/.codex/hooks.json` 吃不吃 | 吃 | §7 定案為 user 層級，裝一次全機器生效 |
| 2 | 兩層並存的行為 | 相加，不是覆蓋 | 使用者既有的專案設定不受影響 |
| 3 | 信任要使用者做什麼 | 見下 | §7 的 install 輸出 |
| 4 | session 結束的事件 | `SessionEnd` 不觸發 | §4 的中斷判定維持現有推論 |
| 5 | hook 的延遲 | 中位 15.5 ms | §10 |

第三項的細節分兩種情況，量測時只看到第一種，合併前的驗收才看到第二種：

- **全新、沒被信任過的專案**：第一次跑 `codex` 時 Codex 問的是目錄信任。使用者確認之後，`~/.codex/hooks.json` 的事件全部被自動記進 `hooks.state` 帶 `trusted_hash`，沒有再針對 hook 問一次。
- **已經信任過的專案，而 hook 是新的或改過的**：Codex 會另外問一次，提示是「Hooks need review / N hooks are new or changed / Hooks can run outside the sandbox after you trust them」，三個選項是「Review hooks」「Trust all and continue」「Continue without trusting (hooks won't run)」。

第二種才是 helm 使用者的常態：他們的專案早就信任過了，而 helm 剛寫進一份新的 hook。`install` 的輸出必須說出這件事，包括第三個選項會讓 hook 靜默不執行。

## 13. 已知限制

- `codex exec` 不執行 hook（§2.4），所以程式跑的 Codex session 永遠停在低信心。這與 Claude Code 那邊的處理一致：`sdk-cli` 的 session 預設就被過濾掉。
- Codex 的 log 不記 hook 執行（§2.5），所以 hook 沒跑時無法從 Codex 這一側診斷，只能靠 helm 自己的 marker。
- `SessionEnd` 不觸發（§2.8），所以 Codex session 被關掉這件事沒有事件可用。這與 Claude Code 那邊不同，那邊有 registry 檔可以看它還在不在。
- app-server 協定（`ThreadList`、`ThreadRead`）可以提供比 rollout 掃描更可信的 session 清單，但它需要 daemon 在跑，而這台機器的 `~/.codex/ipc/ipc.sock` 目前沒有 listener。那是另一輪的事。

## 14. 完成的判準

1. 裝好 hook 之後開一個 Codex session 跑一件事，`helm status` 顯示它在跑，且不是低信心
2. 那個 session 結束後，`helm status` 說它跑完了，時刻來自 `Stop` 而不是 mtime
3. 停用 hook（`HELM_OFF=1`，與 Claude Code 那邊同一個開關；或在沒裝的機器上），同一批 session 的判定與這次改動之前逐項相同
4. `helm doctor` 在「裝了但沒有任何 marker」的狀態下說得出那三種可能與下一步
5. `npm run check` 通過
