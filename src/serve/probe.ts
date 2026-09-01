import { execFileSync } from 'node:child_process'
import { isTailnetIPv4 } from './bind.ts'
import { API_PATH } from './config.ts'

export type ProbeResult = { kind: 'ok' } | { kind: 'failed'; reason: string }

/** 跑一次 curl，回傳它印出的 HTTP 狀態碼。注入讓測試不碰網路。 */
export type CurlExec = (url: string) => string

/**
 * 實際打一次服務，這是唯一能證明它可用的檢查。
 *
 * 用 `curl` 而不是 `fetch`：`runChecks` 與 `runDoctor` 都是同步的，改成
 * 非同步要動九處既有測試與它們的 `captureSync`。`/usr/bin/curl` 是 macOS
 * 內建，也在 launchd 給的裸 PATH 裡。
 */
export function probeServe(address: string, port: number, exec: CurlExec = defaultCurlExec): ProbeResult {
  // 護欄放在真的往外打的這一層，不是靠「呼叫端只傳 tailnet 位址」這個約定：
  // `fetchPeer` 就是照規格 §8 這條原則寫的，而這條路徑這一輪第一次吃到來自
  // 設定檔的位址（`health.ts` 的 peer 檢查）。`readPeers` 的 zod 今天擋在
  // 前面，但那是別人改程式的那一天就可能不見的一層。
  if (!isTailnetIPv4(address)) {
    return {
      kind: 'failed',
      reason: `${address} 不在 tailnet 範圍（100.64.0.0/10），沒有去打。`
        + '下一步：在那台機器上跑 tailscale ip -4 看它的位址，'
        + '再用 helm peer add 重新加一次；這台自己的位址則是重跑一次 helm serve 更新',
    }
  }
  const url = `http://${address}:${port}${API_PATH}`
  let out: string
  try {
    out = exec(url)
  } catch (err) {
    return { kind: 'failed', reason: `打 ${url} 失敗：${err instanceof Error ? err.message : String(err)}` }
  }
  const code = out.trim()
  if (code === '200') return { kind: 'ok' }
  // curl 用 000 表示連線根本沒建立。照字面印出來會讓人以為服務回了一個
  // 叫 000 的狀態碼。
  if (code === '000') return { kind: 'failed', reason: `連不上 ${url}` }
  return { kind: 'failed', reason: `${url} 回了 HTTP ${code}` }
}

function defaultCurlExec(url: string): string {
  return execFileSync('/usr/bin/curl', [
    '--silent', '--output', '/dev/null', '--write-out', '%{http_code}',
    '--max-time', '2', url,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 })
}
