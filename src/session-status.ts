import type { Confidence, Lifecycle, NativeStatus } from './types.ts'

export type StatusKey = 'busy' | 'idle' | 'done' | 'ended' | 'crashed'

/**
 * `statusOf` 真正需要的三個欄位。
 *
 * 不用 `SessionState` 是為了讓 `FleetSession`（另一台機器回報的形狀，沒有
 * cwd 與 pid）也能餵進同一組函式。判斷邏輯只有這一份，跨機器與本機共用，
 * 不必手抄第二份。`SessionState` 與 `FleetSession` 都結構化地滿足它。
 */
export interface StatusInput {
  lifecycle: Lifecycle
  nativeStatus: NativeStatus | null
  idleSince: number | null
}

/** 只要求宣告可信度判斷需要的欄位，讓 SessionState 與 RowSession 共用。 */
export interface UnearnedClaimInput {
  lifecycle: Lifecycle
  lifecycleConfidence: Confidence
}

/**
 * 「剛跑完」還算剛剛的時間長度。
 *
 * 30 分鐘是取捨不是量測結果：短到隔夜的東西不會還掛著「跑完了」，長到離開座位
 * 一段時間回來仍看得到。它在兩種情況下會給錯答案：離座 50 分鐘而 agent 在第 5
 * 分鐘就跑完了，以及一批任務跨過 30 分鐘陸續完成時只有窗口內的被標。改這個
 * 常數不需要動任何介面。
 */
export const DONE_WINDOW_MS = 1_800_000

/**
 * Spec 11.1。`done` 是這五個值裡唯一一個正面宣告，所以它的預設值跟其他四個
 * 相反：所有「不知道」都滑出 `done`。三個防護寫在這裡而不是註解裡。
 */
export function statusOf(s: StatusInput, nowMs: number): StatusKey {
  if (s.lifecycle === 'crashed') return 'crashed'
  if (s.lifecycle === 'ended_clean') return 'ended'
  if (s.nativeStatus === 'busy') return 'busy'
  // 回滾開關（spec §14）。上線後若發現「跑完了」誤判率高，設這個環境變數就
  // 退回舊行為，不必改 code 重裝。但這裡讀到的是「這個行程」的環境變數：
  // helm status／helm sessions／helm open 直接繼承使用者的 shell 環境，
  // helm serve 則繼承 LaunchAgent 載入時的環境。終端機的 export 只改這個 shell，
  // 已載入的 LaunchAgent 有自己的環境；launchctl kickstart 重用的是 launchd
  // 的 GUI session 環境，不會讀你的 shell。要讓 helm serve 看到它，先執行
  // `launchctl setenv HELM_NO_DONE 1` 設定整個登入 session，再執行
  // `launchctl kickstart -k gui/$(id -u)/com.helm.serve`。
  if (process.env['HELM_NO_DONE'] !== undefined) return 'idle'
  // 「沒看到它忙」不等於「看到它閒」。registry 讀不到、status 是模型不認得的
  // 值（Claude Code 已經有第三個值 shell）都落在這裡。
  if (s.nativeStatus !== 'idle' || s.idleSince === null) return 'idle'
  const age = nowMs - s.idleSince
  // 負數有兩種來源：本機的時間軸壞了，或者（peer 的 session）對方的鐘走在
  // 前面。後者是正常情況，不是故障。兩種的正確輸出都是不做正面宣告，方向
  // 與 decideCodexLifecycle 的 Math.max(0, …) 一致。
  return age >= 0 && age < DONE_WINDOW_MS ? 'done' : 'idle'
}

/**
 * Severity order for rolling several sessions up into one project row. A
 * project with anything abandoned must read as abandoned even when a dozen
 * healthy sessions sit beside it — the whole point of the board is that
 * nothing gets forgotten.
 *
 * `done` 排在 `busy` 前面：還在跑的 session 不需要使用者做任何事，剛跑完的需要。
 */
const PRIORITY: readonly StatusKey[] = ['crashed', 'done', 'busy', 'idle']

/** Null means every session here has ended: no dot at all, not a grey one. */
export function aggregateStatus(
  sessions: readonly StatusInput[],
  nowMs: number,
): StatusKey | null {
  const keys = new Set(sessions.map((s) => statusOf(s, nowMs)))
  return PRIORITY.find((k) => keys.has(k)) ?? null
}

/**
 * Whether a verdict is too uncertain to be stated as a fact.
 *
 * `ended_clean` is borrowed by the Codex adapter to mean "helm has stopped
 * guessing" — justified by its effect on a rendered project being to draw no
 * dot at all. But `helm status` and `helm sessions` print the word 「已結束」, which is
 * a claim helm has not earned. Every face that renders a label has to ask
 * this; putting it here is what stops the third one from forgetting.
 */
export function isUnearnedClaim(s: UnearnedClaimInput): boolean {
  // `statusOf` 回 'ended' 的充要條件就是 lifecycle 為 ended_clean，直接判
  // lifecycle 讓這個函式不必知道時間。
  return s.lifecycleConfidence === 'low' && s.lifecycle === 'ended_clean'
}

/** What to say instead. */
export const UNEARNED_LABEL = '沒有動靜'
