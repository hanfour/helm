# helm

本機的 agent CLI 艦隊看板。你同時開著好幾個 **Claude Code** 與 **Codex** session 時，helm 透過終端機的 `helm status`、`helm sessions` 與手機頁面的 `helm serve` 告訴你**哪個在跑、哪個在等你、哪個已經斷了**。需要查看 PR 時，`helm status --json` 也會帶著快取的 PR 狀態。

```
●  helm             剛剛       1 個在跑        1 個 session
◆  data-svc         剛剛       1 個跑完了      1 個 session
○? report-tool      3 分鐘前   1 個等輸入      1 個 session
   project-alpha    2 小時前                   1 個 session

4 個專案・跑完了 1・執行中 1・等輸入 1・已結束 1
helm sessions <專案> 看該專案的 session・helm open <專案> 接續
```

## 為什麼

開三個 session 之後，「剛才那個跑完了嗎」就只能靠切視窗確認。helm 把答案放在你一眼看得到的地方，並且在你回去接手時，先給你一份交接簡報。

## 需求

- macOS
- Node 24 以上（`.ts` 直接跑，沒有 build step）
- [Claude Code](https://claude.com/claude-code) 與／或 [Codex](https://openai.com/codex)（兩者都支援，各自獨立）
- PR 追蹤：[`gh`](https://cli.github.com)（選用）
- 手機看板：[Tailscale](https://tailscale.com)（選用）

## 安裝

```sh
git clone <this-repo> ~/helm
cd ~/helm && npm install
node src/cli/main.ts install
```

`install` 會依條件處理六件事，已執行的步驟會印出來：

1. 在 `~/.claude/settings.json` 裡加一個 PreToolUse hook（**先備份**，只加一筆，其餘設定不動）
2. 建立 `~/.helm/live`
3. 寫一個 wrapper 到 `~/.local/bin/helm`
4. 這台機器有裝 Codex 的話，在 `~/.codex/hooks.json` 裡加 PreToolUse 與 Stop 兩個 hook（同樣**先備份**，只加自己那一筆）。沒裝 Codex 就跳過並說明。這份設定要等下一個 Codex session 啟動才生效，而且第一次在某個專案跑時 Codex 會問你是否信任那個目錄
5. 這台機器現在有 tailnet 位址的話，寫一個 LaunchAgent 到 `~/Library/LaunchAgents`（要 `launchctl load` 或重新登入之後 `helm serve` 才會開始跑）。判斷的是有沒有位址而不是有沒有裝 Tailscale：登出或退出 tailnet 的機器上，`helm serve` 綁不到位址，裝了那份 LaunchAgent 只會每 5 分鐘被 launchd 重啟一次
6. 檢查三個固定位置的舊 SwiftBar plugin 與 Übersicht widget，只移除帶有正確 `helm-content` 標記且內容未變更的檔案。找到檔案時會印出清理結果與限制，自訂掃描位置和舊版沒有標記的檔案不處理

隨時可以收回：

```sh
HELM_OFF=1        # 停用 hook，其他都留著
helm uninstall    # 移除 hook、背景服務與可辨識的舊看板檔案，還原被 helm 改過的設定
```

`uninstall` 不會刪 `~/.helm` 底下的 live 檔、快取與備份，那是你的資料。它只會刪除三個固定位置中帶有正確 `helm-content` 標記且內容未變更的舊看板檔案；已改過、沒有標記、或位於自訂掃描位置的檔案會保留。

## 指令

| 指令 | 做什麼 |
|---|---|
| `helm status [--json] [--no-color] [--all]` | 列出所有專案（一個專案一行）。`--all` 列出程式跑的 session 與已結束的專案，兩者預設都被摺起來或濾掉 |
| `helm scan` | 等同 `helm status --json` |
| `helm sessions <專案> [--all]` | 展開該專案底下的 session |
| `helm brief <專案或 id> [--refresh]` | 顯示交接簡報；給專案名則取最近的 session |
| `helm open <專案或 id> [--no-brief] [--refresh]` | 開終端機接續，並把簡報寫成檔案讓它讀 |
| `helm install` | 安裝 hook 與背景服務（會先備份設定） |
| `helm uninstall` | 移除 hook 與背景服務，還原被 helm 改過的設定（live 檔、快取與備份保留） |
| `helm pin\|unpin <專案>` | 釘選／取消釘選（釘選的專案不受 14 天窗口約束） |
| `helm hide\|show <專案>` | 隱藏／取消隱藏 |
| `helm pr-refresh` | 在背景更新 PR 狀態（由 helm status、helm sessions 呼叫） |
| `helm serve` | 起一個唯讀服務，讓手機看得到這台的 session |
| `helm peer [add <位址>\|remove <名字>]` | 管理要合併進看板的其他機器 |
| `helm doctor` | 檢查 hook、快取與資料來源是否正常 |
| `helm help` | 顯示本說明 |

專案名可以只打一部分。對不上唯一目標時會列出候選讓你選，不會自己挑一個。

## 它怎麼知道發生了什麼

**探索以 transcript 為主。** Claude Code 的 session 註冊表（`~/.claude/sessions/<pid>.json`）在乾淨結束時會被刪掉，所以只靠它會看不到剛結束的 session。helm 以 `~/.claude/projects/` 底下的 transcript 為主要來源，註冊表只用來補上「還活著嗎」。

**「此刻正在跑什麼」來自一個 PreToolUse hook。** 它是一個沒有任何 import 的 `.mjs`（type stripping 每次要 ~21 ms，而這東西在你每一次工具呼叫前都會跑），寫一行 JSON 到 `~/.helm/live/<session-id>.json`，然後結束。它以 `async` 安裝，永遠不會擋住工具呼叫；任何路徑都 exit 0；寫入是 temp + rename。

**Codex 的判定分兩層。** 裝了 hook 的機器上，Codex 與 Claude Code 是同一個信心層級：`~/.codex/hooks.json` 裡的 PreToolUse 與 Stop 兩個 hook 會寫 marker 到 `~/.helm/live/`，那是 Codex 自己說的，不是 helm 推的。沒裝 hook 時退回原本那層推論，也就是從行程表比對 cwd 加上檔案的 mtime，一律低信心。終端機會在低信心的狀態標記後加 `?`，手機頁面會用低信心樣式標出，兩者都不把猜測說成確定。這兩層會長期並存：裝 hook 之前留下的 session、使用者選擇不裝、以及 `codex exec`（實測不執行 hook，所以程式跑的 session 永遠是低信心）。

Codex 沒有 session 結束的事件（`SessionEnd` 實測不觸發），所以「跑完了在等你」這個高信心的說法額外要求那個 cwd 底下真的有 codex 行程：turn 跑完之後就被關掉的視窗只能從行程表看出來。超過六小時沒動靜的 Codex session 不會被說成「中斷」，因為那時 helm 其實不知道它是當機還是正常關掉，所以什麼都不宣稱。

**手機上的看板走 Tailscale，不走雲端。** `helm serve` 起一個唯讀的 HTTP 服務，綁在這台機器的 tailnet 位址上（啟動時從 `os.networkInterfaces()` 找 `utun` 介面上 100.64.0.0/10 範圍的 IPv4，不寫死，也不跑 Tailscale 的 CLI：那支執行檔在 launchd 環境下拿不到狀態，還用 exit code 0 回報失敗。拿不到位址就明確失敗，不會退回綁 `0.0.0.0` 把看板開在整個區網上）。同一個 tailnet 上的手機開 `http://<位址>:7391` 就看得到，`helm doctor` 會印出那個網址。頁面每 5 秒問一次，連續兩個輪詢週期沒收到就說「連不上」並標出最後一次收到資料的時間，不會繼續畫舊快照。服務只回應打到綁定位址或這台機器名字的請求，其餘一律 403。

**PR 狀態不阻塞終端機指令。** 一次 `gh` 查詢實測 1.9 秒，`helm status` 與 `helm sessions` 只讀一個 60 秒的快取，過期時 fork 一個 detached 行程去更新，自己立刻繼續產生輸出。`helm serve` 傳入 `NO_PR_REFRESH`，因為手機頁面的 payload 不包含 PR 欄位。`helm status --json` 會帶 `prs` 與 `prDegraded`；`gh` 沒裝、沒登入、憑證失效、額度用完時，原因會留在 `prDegraded`，不會被當成「沒有 PR」。

**`helm doctor` 檢查的是「能不能運作」，不是「檔案在不在」。** 包括 hook、live 目錄與資料來源是否可用、hook 和 wrapper 所需的執行路徑是否存在、手機服務是否正常，以及 Codex hook 與其他機器的狀態是否可查。這些都是會讓呈現結果不完整或靜默失效的問題。

## 開發

```sh
npm test          # node --test，1203 個
npm run check     # typecheck + 測試 + 覆蓋率
```

沒有 build step、沒有 bundler、沒有 transpiler 設定。TypeScript 只用來做型別檢查，Node 直接跑 `.ts`。

測試使用 fixture，不寫入真實的 `~/.claude`，也不讀這台機器真的網路介面。`HELM_NO_REAL_PREFS=1` 會阻止背景 PR 更新 fork 真實的 `gh`，也阻止解除安裝呼叫 `launchctl` 停掉使用者的服務。這幾條都是踩過才加的。

## 授權

MIT
