import type { SessionState } from '../types.ts'

/**
 * 預設只列使用者自己開的 session。
 *
 * 這台機器上 898 個 transcript 有 733 個是 `sdk-cli`，corpus 一個專案就佔
 * 795 個 session。不過濾的話「跑完了」第一天就會被批次任務淹掉：一次跑 261
 * 個，摘要會說「261 跑完了」。
 *
 * 兩個例外，都是「壞掉的東西不該被過濾規則藏起來」：
 *
 *   - 高信心的中斷是 helm 少數真的驗證過的判定（registry 檔還在、PID 死了）。
 *     一個 sdk-cli 的 session 崩掉代表某個自動化流程斷在半路，而使用者不會
 *     主動去下 `--all` 找它。
 *   - 有任務狀態代表行程結束但任務沒結束。這種 session 不能被過濾藏起來，
 *     否則使用者會看不到仍需處理的工作。這條規則要和 `render/table.ts` 的
 *     摺疊行為保持一致：摺疊只藏底下每個 session 都已結束的專案。
 */
export function keepSession(s: SessionState, includeAll: boolean): boolean {
  if (includeAll) return true
  if (s.origin !== 'programmatic') return true
  if (s.lifecycle === 'crashed' && s.lifecycleConfidence === 'high') return true
  return s.taskStatus !== null
}
