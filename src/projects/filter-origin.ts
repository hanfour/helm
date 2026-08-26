import type { SessionState } from '../types.ts'

/**
 * 預設只列使用者自己開的 session。
 *
 * 這台機器上 898 個 transcript 有 733 個是 `sdk-cli`，corpus 一個專案就佔
 * `helm menu` 1050 行輸出裡的 795 行。不過濾的話「跑完了」第一天就會被批次
 * 任務淹掉：一次跑 261 個，選單列標題會說「261 跑完了」。
 *
 * 兩個例外，都是「壞掉的東西不該被過濾規則藏起來」：
 *
 *   - 高信心的中斷是 helm 少數真的驗證過的判定（registry 檔還在、PID 死了）。
 *     一個 sdk-cli 的 session 崩掉代表某個自動化流程斷在半路，而使用者不會
 *     主動去下 `--all` 找它。
 *   - 有任務狀態代表行程結束但任務沒結束。`swiftbar.ts` 的 `renderFinished`
 *     註解已經替這件事寫過理由，§8 的收合尊重了它，過濾也要。
 */
export function keepSession(s: SessionState, includeAll: boolean): boolean {
  if (includeAll) return true
  if (s.origin !== 'programmatic') return true
  if (s.lifecycle === 'crashed' && s.lifecycleConfidence === 'high') return true
  return s.taskStatus !== null
}
