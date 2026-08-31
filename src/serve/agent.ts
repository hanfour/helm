import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import type { HelmPaths } from '../paths.ts'

export const AGENT_LABEL = 'com.helm.serve'

export interface PlistOptions {
  nodeBin: string
  entry: string
  logDir: string
}

export type LaunchctlExec = () => string

export function agentPlistPath(paths: HelmPaths): string {
  return join(paths.launchAgentsDir, `${AGENT_LABEL}.plist`)
}

/**
 * 重啟節流秒數。
 *
 * launchd 預設 10 秒，對這個服務太密：它有一個合理的「暫時起不來」狀態，
 * 也就是開機時 Tailscale 還沒連上，`bind.ts` 拿不到位址而退出。10 秒重試一次
 * 會在登入後的頭幾分鐘寫進幾十輪錯誤紀錄；5 分鐘一次同樣會等到 Tailscale
 * 起來，而代價小得多。
 */
const THROTTLE_SECONDS = 300

/**
 * plist 的內容。
 *
 * `KeepAlive` 讓行程掛掉後自己起來：這個服務唯一的用途是隨時可以被手機問到，
 * 一個需要人回去開的常駐服務等於沒有。
 *
 * `--no-warnings` 與 wrapper 的理由相同，避免將來某個 Node 棄用訊息塞滿
 * 錯誤記錄檔。
 */
export function renderAgentPlist(o: PlistOptions): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(o.nodeBin)}</string>
    <string>--no-warnings</string>
    <string>${xml(o.entry)}</string>
    <string>serve</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>${THROTTLE_SECONDS}</integer>
  <key>StandardOutPath</key>
  <string>${xml(join(o.logDir, 'serve.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${xml(join(o.logDir, 'serve.err.log'))}</string>
</dict>
</plist>
`
}

/** 家目錄裡有 `&` 的使用者確實存在，未跳脫的 plist 會讓 launchd 整份拒收。 */
function xml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * LaunchAgent 是否真的被 launchd 載入了。
 *
 * 檢查的是 `launchctl list` 的輸出，不是 plist 檔在不在。plist 在而沒載入是
 * 常見狀態（剛寫進去還沒 load、或 load 失敗），而那時服務並沒有在跑。
 */
export function agentLoaded(label: string, exec: LaunchctlExec = defaultLaunchctlExec): boolean {
  try {
    return exec().split('\n').some((line) => line.trim().endsWith(label))
  } catch {
    return false
  }
}

function defaultLaunchctlExec(): string {
  return execFileSync('/bin/launchctl', ['list'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 5_000,
  })
}

/**
 * 把已載入的 job 停掉，回傳「真的停掉了嗎」。
 *
 * uninstall 刪掉 plist 並不會讓跑著的 job 停下來，它會一直服務到下次重開機。
 * 那時 `serve.json` 已經被刪了，`doctor` 說「不知道服務綁在哪裡」，而手機上的
 * 頁面還在正常更新 —— 使用者剛剛才看到「解除安裝完成」。
 *
 * 護欄放在會造成傷害的這一層，而不是靠每個呼叫端記得注入：`HELM_NO_REAL_PREFS`
 * 開著時一律不執行，否則跑一次 `npm test` 就會把使用者真的在用的服務停掉。
 */
export function bootoutAgent(label: string, exec: BootoutExec = defaultBootoutExec): boolean {
  if (process.env['HELM_NO_REAL_PREFS'] === '1') return false
  try {
    exec(label)
    return true
  } catch {
    // 沒載入時 launchctl 也是非 0 結束。兩者都當成「helm 沒能停掉它」，
    // 由呼叫端決定要不要印那句有條件的警告。
    return false
  }
}

/** 跑 `launchctl bootout gui/<uid>/<label>`。注入讓測試不碰真的 launchd。 */
export type BootoutExec = (label: string) => void

function defaultBootoutExec(label: string): void {
  execFileSync('/bin/launchctl', ['bootout', `gui/${process.getuid?.() ?? 0}/${label}`], {
    encoding: 'utf8',
    stdio: ['ignore', 'ignore', 'ignore'],
    timeout: 5_000,
  })
}
