import { z } from 'zod'
import type { Board } from '../board.ts'
import type { PrefsHealth } from '../projects/prefs.ts'
import type { Confidence, Lifecycle, NativeStatus, SessionOrigin } from '../types.ts'
import { TASK_STATUSES, type TaskStatus } from '../task-status.ts'

/** 頁面要畫的一個 session。刻意不含本機路徑與 pid。 */
export interface FleetSession {
  id: string
  name: string
  lifecycle: Lifecycle
  confidence: Confidence
  nativeStatus: NativeStatus | null
  origin: SessionOrigin
  updatedAt: number
  /**
   * 進入閒置的時刻，不是「已經閒置多久」。
   *
   * 傳絕對時間戳而不是算好的 done／idle，是因為 peer 資料會被快取（P2 的
   * stale-while-revalidate），算好的離散值在快取撐住的那段時間裡可能已經
   * 過期，而收到的那一端看不出來。
   *
   * 這是寫它那台機器的牆鐘。消費端不能拿自己的 `Date.now()` 去減，那是跨
   * 兩台鐘相減，P2 §3.4 明文禁止。要傳的「現在」是
   * `payload.generatedAt + machine.ageMs`，理由見
   * `docs/superpowers/specs/2026-09-07-fleet-idle-since-design.md` §4。
   */
  idleSince: number | null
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
   * `helm status` 與手機頁面都帶著這個訊號。偏好檔被隔離時，pinned 的 14 天
   * 豁免會失效、hidden 的專案會冒出來，手機上的清單就真的與 `helm status`
   * 不一致，而手機正是使用者最沒辦法回頭去終端機交叉查證的那一個。
   */
  prefsHealth: PrefsHealth
}

/**
 * 把一份 `Board` 轉成頁面吃的形狀。
 *
 * 這裡不做任何判定。`lifecycle`、`nativeStatus`、`confidence` 全部原樣搬過來，
 * 由 `reconcileSessions` 算好。這個專案曾發生過一次：同一個判定被手抄成第二份，
 * 兩個呈現面對同一個 session 說了不同的話。因此判定邏輯只放在
 * `reconcileSessions`，這裡只搬它的結果。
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
        idleSince: s.idleSince,
        live: s.live === null ? null : { toolName: s.live.toolName, summary: s.live.summary, ts: s.live.ts },
        taskStatus: s.taskStatus,
      })),
    })),
    adapterFailures: [...board.adapterFailures],
    invalid: board.invalid,
    prefsHealth: board.prefsHealth,
  }
}

/**
 * 另一台機器回的 payload。
 *
 * 刻意寬鬆。mac-mini 上的 helm 是另一次 clone，版本會比這台舊或新，而
 * 「因為對方少一個後來才加的欄位就整台從畫面上消失」是最難查的失效方式。
 * zod 預設忽略多餘的欄位，所以新版多欄位不成問題；少欄位靠 `.catch()`。
 *
 * 界線畫在「這個欄位錯了還能不能相信這一列」：`id`、`lifecycle` 與
 * `confidence` 決定畫面上那個點是什麼顏色、敢不敢說得肯定，錯了就沒有
 * 一半可以採用，整份拒絕，那台標成 error。其餘給預設值。
 */
const SessionSchema = z.object({
  id: z.string().min(1),
  lifecycle: z.enum(['running', 'ended_clean', 'crashed']),
  confidence: z.enum(['high', 'low']),
  name: z.string().catch(''),
  nativeStatus: z.enum(['busy', 'idle']).nullable().catch(null),
  origin: z.enum(['interactive', 'programmatic', 'unknown']).catch('unknown'),
  updatedAt: z.number().catch(0),
  idleSince: z.number().nullable().catch(null),
  live: z.object({
    toolName: z.string().catch(''),
    summary: z.string().catch(''),
    ts: z.number().catch(0),
  }).nullable().catch(null),
  taskStatus: z.enum(TASK_STATUSES).nullable().catch(null),
})

const ProjectSchema = z.object({
  name: z.string().min(1),
  sessions: z.array(SessionSchema),
  pinned: z.boolean().catch(false),
  lastActivityMs: z.number().catch(0),
})

export const FleetPayloadSchema = z.object({
  host: z.string().min(1),
  generatedAt: z.number(),
  projects: z.array(ProjectSchema),
  adapterFailures: z.array(z.string()).catch([]),
  invalid: z.number().catch(0),
  prefsHealth: z.enum(['ok', 'quarantined', 'unreadable']).catch('ok'),
})
