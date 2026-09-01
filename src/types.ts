import type { TaskStatus } from './task-status.ts'

export type Lifecycle = 'running' | 'ended_clean' | 'crashed'
export type Confidence = 'high' | 'low'
export type NativeStatus = 'busy' | 'idle'
/** 這個 session 是使用者開的、程式開的，還是判斷不出來。 */
export type SessionOrigin = 'interactive' | 'programmatic' | 'unknown'

/** One raw ~/.claude/sessions/<PID>.json file. */
export interface RegistryEntry {
  pid: number
  sessionId: string
  cwd: string
  startedAt: number
  procStart: string
  kind: string
  name: string
  status: NativeStatus | null
  updatedAt: number
  /** Claude Code 寫的，說明這個 session 怎麼開的。舊版沒有這個欄位。 */
  entrypoint: string | null
  /** Claude Code 記錄 status 上一次改變的時刻。舊版沒有這個欄位。 */
  statusUpdatedAt: number | null
}

/** A session found by an adapter, before lifecycle is decided. */
export interface DiscoveredSession {
  adapterId: string
  sessionId: string
  cwd: string
  pid: number | null
  procStart: string | null
  startedAt: number
  updatedAt: number
  nativeStatus: NativeStatus | null
  kind: string
  name: string
  origin: SessionOrigin
  transcriptPath: string | null
  /**
   * Carried from the directory scan that already stat'ed this file. Null when
   * the path came from somewhere that did not stat it; reconciliation then
   * falls back to asking the filesystem.
   */
  transcriptMtimeMs: number | null
  /**
   * registry 說這個 session 進入閒置的時刻，null 表示沒有這個依據。
   *
   * 刻意不用 `updatedAt`：那個值是 `Math.max(registry, transcript mtime)`，
   * 回答的是「使用者最後在這裡做了什麼」。這台機器上 898 個 transcript 有 43 個
   * 的 mtime 比最後一句真話晚超過 30 分鐘（打草稿的 `last-prompt`、事後補寫的
   * `ai-title`），拿它當「什麼時候跑完」會無中生有地說跑完了。
   */
  idleSince: number | null
}

/** Contents of ~/.helm/live/<session_id>.json — always a single line. */
export interface LiveMarker {
  sessionId: string
  ts: number
  toolName: string
  summary: string
  /** 哪一家 CLI 寫的。舊的 marker 沒有這個欄位，讀取端補 'claude-code'。 */
  adapter: 'claude-code' | 'codex'
  /**
   * `running` 是工具呼叫前寫的，`stopped` 是一個 turn 結束時寫的。
   *
   * Codex 的 Stop 事件是 turn 結束不是 session 結束（規格 §2.8），所以
   * `stopped` 的意思是「這一輪跑完了、在等你」，不是「這個 session 收了」。
   */
  kind: 'running' | 'stopped'
  /** Codex 直接給的 rollout 路徑。Claude Code 沒有，是空字串。 */
  transcriptPath: string
  /** Stop 事件帶的最後一則回覆。其餘情況是空字串。 */
  lastMessage: string
  /**
   * The file was there but its body could not be used. The timestamp still
   * holds — it comes from the file's mtime — so crash detection is unaffected;
   * what is lost is *which* tool was running, and with it the right to claim
   * high confidence.
   */
  degraded: boolean
}

/** A session after lifecycle reconciliation. */
export interface SessionState extends DiscoveredSession {
  lifecycle: Lifecycle
  lifecycleConfidence: Confidence
  live: LiveMarker | null
  /**
   * 從交接簡報來的任務狀態，未知時為 null。
   *
   * adapter 產不出這個值（它來自簡報快取），所以 adapter 一律填 null，
   * 由 `attachTaskStatus` 在 collectStatus 裡補上。
   */
  taskStatus: TaskStatus | null
}
