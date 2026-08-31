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
