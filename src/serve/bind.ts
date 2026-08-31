import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { TOOL_DIRS } from '../remote/spawn.ts'

export type BindResult =
  | { kind: 'ok'; address: string; hostName: string }
  | { kind: 'failed'; reason: string; nextStep: string }

/** 跑 `tailscale status --json` 並回傳 stdout。注入讓測試不碰真的 CLI。 */
export type TailscaleExec = () => string

/**
 * Tailscale CLI 可能的位置，依序試。
 *
 * App Store 版與官網版都把它放在 app bundle 裡，brew 與 MacPorts 各有各的
 * 位置。這裡不靠 PATH：`serve` 由 launchd 啟動，那裡的 PATH 只有
 * `/usr/bin:/bin:/usr/sbin:/sbin`，四個目錄裡沒有任何一個放得下它。
 * `remote/spawn.ts` 為 `gh` 解過同一題，所以套件管理員的目錄直接沿用它的
 * `TOOL_DIRS`（規格 §8）。app bundle 那條是 Tailscale 獨有的，排在最前面。
 */
export const TAILSCALE_BINS = [
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
  ...TOOL_DIRS.map((d) => join(d, 'tailscale')),
]

/**
 * Tailscale CLI 在不在這台機器上。
 *
 * `install` 用它決定要不要寫 LaunchAgent：沒有 Tailscale 的機器上，`serve`
 * 每次啟動都會失敗退出，而 `KeepAlive` 會讓 launchd 一直把它拉回來。裝一份
 * 註定重啟到天荒地老的 plist，比不裝更糟。
 *
 * `exists` 注入是為了讓兩個分支都測得到：直接呼叫的話，答案取決於跑測試的
 * 那台機器上有沒有裝 Tailscale。
 */
export function tailscaleInstalled(exists: (path: string) => boolean = existsSync): boolean {
  return TAILSCALE_BINS.some((p) => exists(p))
}

export function defaultTailscaleExec(): TailscaleExec {
  return () => {
    const bin = TAILSCALE_BINS.find((p) => existsSync(p))
    if (bin === undefined) throw new Error(`找不到 Tailscale CLI，試過：${TAILSCALE_BINS.join('、')}`)
    return execFileSync(bin, ['status', '--json'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10_000,
      maxBuffer: 8 * 1024 * 1024,
    })
  }
}

export function resolveBindAddress(exec: TailscaleExec = defaultTailscaleExec()): BindResult {
  let raw: string
  try {
    raw = exec()
  } catch (err) {
    return {
      kind: 'failed',
      reason: `執行 Tailscale CLI 失敗：${err instanceof Error ? err.message : String(err)}`,
      nextStep: '確認 Tailscale 已安裝並在執行，然後手動跑一次 tailscale status --json',
    }
  }
  return parseBindAddress(raw)
}

/**
 * 從 `tailscale status --json` 的輸出取出要綁的位址。
 *
 * 只收 IPv4。IPv6 位址在網址列要用方括號包起來，而這個位址是要唸給人在手機上
 * 輸入的；同一個節點兩種位址都有，取 IPv4 沒有損失。
 */
export function parseBindAddress(raw: string): BindResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {
      kind: 'failed',
      reason: 'tailscale status --json 的輸出不是 JSON',
      nextStep: '手動跑一次 tailscale status --json，看它實際印了什麼',
    }
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return { kind: 'failed', reason: 'tailscale 的回應頂層不是物件', nextStep: '手動跑一次 tailscale status --json' }
  }
  const self = (parsed as Record<string, unknown>)['Self']
  if (typeof self !== 'object' || self === null) {
    return {
      kind: 'failed',
      reason: 'tailscale 的回應裡沒有 Self',
      nextStep: '確認 Tailscale 已登入：tailscale status 應該列出你的節點',
    }
  }
  const ips = (self as Record<string, unknown>)['TailscaleIPs']
  const v4 = Array.isArray(ips)
    ? ips.find((ip): ip is string => typeof ip === 'string' && ip !== '' && !ip.includes(':'))
    : undefined
  if (v4 === undefined) {
    return {
      kind: 'failed',
      reason: '這個節點沒有 Tailscale IPv4 位址',
      nextStep: '確認 Tailscale 已登入且這台機器已加入 tailnet：tailscale status',
    }
  }
  const name = (self as Record<string, unknown>)['HostName']
  // 名字只是拿來顯示的。沒有的話用位址頂替，不要讓頁面標題是一片空白。
  const hostName = typeof name === 'string' && name !== '' ? name : v4
  return { kind: 'ok', address: v4, hostName }
}
