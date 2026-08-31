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
| 有 Stop marker | marker | 高 |
| 兩者都沒有 | 現有的 cwd 比對加 mtime 推論 | 低 |

三種情況都會存在，而且會長期存在：裝 hook 之前的 session、程式跑的 session（§2.4）、以及使用者選擇不裝。所以低信心那一層不能拆掉，`◍` 那個字符也不能退休，只是不再是唯一的可能。

這與 Claude Code 那邊「transcript 為主、registry 補上還活著嗎」是同一個形狀：兩個來源各自回答自己能回答的，誰都不假裝知道對方的部分。

「中斷」的判定這一輪不動。它取決於 `Stop` 在 session 被 Ctrl-C 殺掉時會不會觸發（§12 第四項），量完之前沿用現有規則：超過六小時沒動靜的 Codex session 不會被說成中斷，因為那時 helm 其實不知道它是當機還是正常關掉。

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

裝的位置取決於 §12 的第一項量測。`HookSource` 的 enum 有 `user`，所以 `~/.codex/hooks.json` 這個層級應該存在，但沒有實測過；量完才寫得出安裝步驟。

如果 user 層級不成立，退而求其次是每個專案裝一次，那要在 `install` 的輸出裡說清楚涵蓋範圍，不能讓使用者以為裝一次就全機器生效。這正是這個專案出過四次的那種錯。

不論哪一層，`install` 都必須說出使用者接下來要做什麼。Codex 有信任機制（§2.6），而測試中它是自動記錄的，因為那個專案早已 trusted；一台沒有信任過的機器上會發生什麼，是 §12 的第三項。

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

Codex 每次工具呼叫會多一個行程。Claude Code 那邊同一件事量到 21 ms，這是 hook 寫成無 import `.mjs` 的原因。Codex 這邊要重新量（§12 第五項），因為它的工具呼叫頻率與 Claude Code 不同。

`Stop` 每個 session 只跑一次，成本可忽略。

## 11. 測試

hook 本身用真實檔案測，fixture 寫到 `/private/var/tmp`。payload 的形狀用 §2.2 那份實測資料當 fixture，不要自己造一份想像的。

兩層判定要有交叉比對測試：同一個 session，有 marker 時信心是高、拿掉 marker 之後回到低，而且低信心那條路徑的結果與現在完全相同。第二點是「不退步」這個目標的唯一守門人。

測試絕不碰真實的 `~/.codex`。

## 12. 進場前要量的五件事

沒有數字之前不寫實作步驟。

1. `~/.codex/hooks.json` 這個 user 層級位置到底吃不吃。這決定 §7 整節。
2. user 層級與專案層級並存時的行為。這台機器的 super-dsp-2.0 已經有一份專案層級的設定，兩者同時存在時是相加、覆蓋、還是其中一個被忽略。
3. 一台沒有信任過的機器上，helm 寫進 hooks.json 之後使用者要做什麼。測試中 Codex 自動記了 `trusted_hash`，但那是因為專案早已 `trust_level = "trusted"`。
4. `Stop` 在 session 被 Ctrl-C 中斷時會不會觸發。這決定「中斷」與「跑完了」分不分得開。
5. hook 對每次工具呼叫的延遲。Claude Code 那邊是 21 ms。

## 13. 已知限制

- `codex exec` 不執行 hook（§2.4），所以程式跑的 Codex session 永遠停在低信心。這與 Claude Code 那邊的處理一致：`sdk-cli` 的 session 預設就被過濾掉。
- Codex 的 log 不記 hook 執行（§2.5），所以 hook 沒跑時無法從 Codex 這一側診斷，只能靠 helm 自己的 marker。
- app-server 協定（`ThreadList`、`ThreadRead`）可以提供比 rollout 掃描更可信的 session 清單，但它需要 daemon 在跑，而這台機器的 `~/.codex/ipc/ipc.sock` 目前沒有 listener。那是另一輪的事。

## 14. 完成的判準

1. 裝好 hook 之後開一個 Codex session 跑一件事，`helm status` 顯示它在跑，且不是低信心
2. 那個 session 結束後，`helm status` 說它跑完了，時刻來自 `Stop` 而不是 mtime
3. 停用 hook（`HELM_OFF=1`，與 Claude Code 那邊同一個開關；或在沒裝的機器上），同一批 session 的判定與這次改動之前逐項相同
4. `helm doctor` 在「裝了但沒有任何 marker」的狀態下說得出那三種可能與下一步
5. `npm run check` 通過
