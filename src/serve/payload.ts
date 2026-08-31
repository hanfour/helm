import type { Board } from '../board.ts'
import type { PrefsHealth } from '../projects/prefs.ts'
import type { Confidence, Lifecycle, NativeStatus, SessionOrigin } from '../types.ts'
import type { TaskStatus } from '../task-status.ts'

/** 頁面要畫的一個 session。刻意不含本機路徑與 pid。 */
export interface FleetSession {
  id: string
  name: string
  lifecycle: Lifecycle
  confidence: Confidence
  nativeStatus: NativeStatus | null
  origin: SessionOrigin
  updatedAt: number
  live: { toolName: string; summary: string; ts: number } | null
  taskStatus: TaskStatus | null
}

export interface FleetProject {
  name: string
  pinned: boolean
  lastActivityMs: number
  sessions: FleetSession[]
}

/**
 * 一台機器回報的全部內容。
 *
 * P2 合併多台時，合併的單位就是這個型別，所以 `host` 與 `generatedAt` 現在
 * 就要有：在本機看起來多餘，但過期程度的標示完全靠 `generatedAt`。
 */
export interface FleetPayload {
  host: string
  generatedAt: number
  projects: FleetProject[]
  /** 沿用 `Board` 的同名欄位。一個 adapter 整個失敗時，頁面要說得出來。 */
  adapterFailures: string[]
  invalid: number
  /**
   * 偏好檔的狀態，同樣沿用 `Board` 的同名欄位。
   *
   * 表格、選單列與桌面 widget 三個呈現面都帶著這個訊號，手機這一個是唯一漏掉
   * 的。偏好檔被隔離時，pinned 的 14 天豁免會失效、hidden 的專案會冒出來，
   * 手機上的清單就真的與 `helm status` 不一致 —— 而手機正是使用者最沒辦法
   * 回頭去終端機交叉查證的那一個。
   */
  prefsHealth: PrefsHealth
}

/**
 * 把一份 `Board` 轉成頁面吃的形狀。
 *
 * 這裡不做任何判定。`lifecycle`、`nativeStatus`、`confidence` 全部原樣搬過來，
 * 由 `reconcileSessions` 算好。`widget.ts` 已經有一份手抄的 `statusOf` 複本，
 * 那份複本的存在就是為什麼這裡只搬不算。
 */
export function toPayload(board: Board, hostName: string, generatedAt: number): FleetPayload {
  return {
    host: hostName,
    generatedAt,
    projects: board.projects.map((p) => ({
      name: p.name,
      pinned: p.pinned,
      lastActivityMs: p.lastActivityMs,
      sessions: p.sessions.map((s) => ({
        id: s.sessionId,
        name: s.name,
        lifecycle: s.lifecycle,
        confidence: s.lifecycleConfidence,
        nativeStatus: s.nativeStatus,
        origin: s.origin,
        updatedAt: s.updatedAt,
        live: s.live === null ? null : { toolName: s.live.toolName, summary: s.live.summary, ts: s.live.ts },
        taskStatus: s.taskStatus,
      })),
    })),
    adapterFailures: [...board.adapterFailures],
    invalid: board.invalid,
    prefsHealth: board.prefsHealth,
  }
}
