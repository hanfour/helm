/**
 * 畫一列與算統計的共用邏輯，本機與 peer 都走這裡。
 *
 * 分出來的理由是型別：`renderTable` 吃整個 `Board`，而 `ProjectView.sessions`
 * 是 `SessionState[]`，帶著 `cwd`、`pid`、`transcriptPath` 這些另一台機器
 * 送過來的 `FleetSession` 沒有的欄位。畫一列實際上只需要下面這四個。
 *
 * 另一個理由是整份 `renderTable` 還會輸出統計行、警告行與「helm open 接續」
 * 那句提示。逐機呼叫它會產生三份統計與三句對 peer 無效的提示。
 */
import { UNEARNED_LABEL, isUnearnedClaim, statusOf, type StatusKey } from '../session-status.ts'
import type { Confidence, Lifecycle, NativeStatus } from '../types.ts'
import type { RenderOptions } from './table.ts'
import { dim, markOf, paint, relativeTime } from './glyphs.ts'
import { displayWidth, padTo } from './width.ts'

export interface RowSession {
  lifecycle: Lifecycle
  lifecycleConfidence: Confidence
  nativeStatus: NativeStatus | null
  idleSince: number | null
}

export interface RowProject {
  name: string
  pinned: boolean
  lastActivityMs: number
  aggregateStatus: StatusKey | null
  sessionCount: number
  sessions: readonly RowSession[]
}

// 原函式只讀 lifecycle 與 lifecycleConfidence；在此縮窄過寬的參數宣告。
const rowIsUnearnedClaim = isUnearnedClaim as (s: RowSession) => boolean

/** 狀態標籤固定為三個中文字，避免終端機欄寬錯位。 */
const LABEL: Record<StatusKey, string> = {
  busy: '執行中',
  done: '跑完了',
  idle: '等輸入',
  ended: '已結束',
  crashed: '已中斷',
}

/** 專案列描述 session 的數量，不直接使用狀態名稱。 */
const NOTE: Record<StatusKey, string> = {
  crashed: '中斷未回收',
  done: '跑完了',
  busy: '在跑',
  idle: '等輸入',
  ended: '已結束',
}

/** 最需要處理的狀態排在前面，避免漏看中斷。 */
const NOTE_ORDER: readonly StatusKey[] = ['crashed', 'done', 'busy', 'idle']

/** 保留兩欄，讓低信心記號不會推移整列。 */
const MARK_COLUMNS = 2
const GAP = '  '

export function renderProjectRows(projects: readonly RowProject[], opts: RenderOptions): string {
  const sorted = projects.toSorted(byPinnedThenStatusThenRecent)
  const { shown, folded } = splitFinished(sorted, opts.all)
  const rows = shown.map((p) => cellsOf(p, opts))
  const widths = columnWidths(rows)
  const bodyLines = shown.map((p, i) => renderRow(p, rows[i] as Cells, widths, opts))
  // 摺疊行接在最後一列專案之後，佔的是「原本這裡有幾列」的位置，不是另外
  // 補一段。shown.length 為 0（全部都摺起來）時 bodyLines 是空陣列，這裡
  // 就會是唯一一行內容，而不是走上面「沒有找到符合條件的專案」那條早退
  // 路徑 —— 那句話是給時間窗口濾光了用的，會誤導使用者去查錯地方。
  const foldLine = folded > 0
    ? [`另外 ${folded} 個專案都結束了，helm status --all 列出`]
    : []
  return [...bodyLines, ...foldLine].join('\n')
}

/**
 * 專案列的順序。null 是「底下每個 session 都結束了」，排最後。
 */
const SORT_ORDER: readonly (StatusKey | null)[] = ['crashed', 'done', 'busy', 'idle', 'ended', null]

function statusRank(k: StatusKey | null): number {
  const i = SORT_ORDER.indexOf(k)
  // 認不得的值排在已知的全部之後，而不是插到最前面。
  return i === -1 ? SORT_ORDER.length : i
}

/**
 * 釘選在第一層。`include.ts:42` 讓釘選豁免 14 天活動窗口，也就是釘選的意思是
 * 「不管規則怎麼算，這個要在」。同一個開關不能在納入那一層壓過系統判定、在
 * 排序這一層被系統判定壓過。
 *
 * 只在這裡排。`groupIntoProjects` 維持時間排序，讓不做狀態排序的呈現面不會
 * 因為狀態改變而在使用者眼前跳位。
 */
function byPinnedThenStatusThenRecent(a: RowProject, b: RowProject): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
  const rank = statusRank(a.aggregateStatus) - statusRank(b.aggregateStatus)
  if (rank !== 0) return rank
  return b.lastActivityMs - a.lastActivityMs
}

/**
 * 摺起來的條件只有 `aggregateStatus === null`，也就是底下每個 session 都結束了。
 * 中斷的專案是 `'crashed'` 不是 `null`，永遠摺不進去 —— 那正是最不該藏的東西。
 *
 * 釘選的不摺。釘選的意思是使用者要一直看到它，摺起來等於讓釘選失效，而
 * `include.ts:42` 已經替同一個開關寫過同一句話。
 */
function splitFinished(
  projects: readonly RowProject[],
  all: boolean,
): { shown: RowProject[]; folded: number } {
  if (all) return { shown: [...projects], folded: 0 }
  const shown = projects.filter((p) => p.aggregateStatus !== null || p.pinned)
  return { shown, folded: projects.length - shown.length }
}

interface Cells {
  mark: string
  name: string
  time: string
  note: string
  count: string
}

function cellsOf(p: RowProject, opts: RenderOptions): Cells {
  return {
    mark: p.aggregateStatus === null
      ? ''
      : markOf(p.aggregateStatus, confidenceOf(p, p.aggregateStatus, opts)),
    name: `${p.pinned ? '📌 ' : ''}${p.name}`,
    time: relativeTime(p.lastActivityMs, opts.nowMs),
    note: noteOf(p, opts),
    count: `${p.sessionCount} 個 session`,
  }
}

function columnWidths(rows: readonly Cells[]): { name: number; time: number; note: number } {
  const widest = (pick: (c: Cells) => string) =>
    Math.max(...rows.map((r) => displayWidth(pick(r))))
  return {
    name: widest((c) => c.name),
    time: widest((c) => c.time),
    note: widest((c) => c.note),
  }
}

function renderRow(
  p: RowProject,
  cells: Cells,
  widths: { name: number; time: number; note: number },
  opts: RenderOptions,
): string {
  const mark = padTo(cells.mark, MARK_COLUMNS)
  const painted = p.aggregateStatus === null
    ? mark
    : paint(p.aggregateStatus, mark, opts.color)
  return [
    `${painted}${GAP}${padTo(cells.name, widths.name)}`,
    padTo(cells.time, widths.time),
    padTo(cells.note, widths.note),
    dim(cells.count, opts.color),
  ].join(GAP).trimEnd()
}

/** 專案圓點繼承決定該狀態的 session 信心，避免把猜測當成事實。 */
function confidenceOf(p: RowProject, key: StatusKey, opts: RenderOptions): Confidence {
  const deciding = p.sessions.filter((s) => statusOf(s, opts.nowMs) === key)
  return deciding.some((s) => s.lifecycleConfidence === 'low') ? 'low' : 'high'
}

/** 已結束的 session 不列附註，總數已包含它們。 */
function noteOf(p: RowProject, opts: RenderOptions): string {
  const counts = p.sessions.reduce<Record<string, number>>(
    (acc, s) => {
      const key = statusOf(s, opts.nowMs)
      return { ...acc, [key]: (acc[key] ?? 0) + 1 }
    },
    {},
  )
  return NOTE_ORDER
    .filter((k) => (counts[k] ?? 0) > 0)
    .map((k) => `${counts[k]} 個${NOTE[k]}`)
    .join('・')
}

/** 依顯示標籤分桶；含低信心判定的桶以標籤尾端的問號保留信心。 */
export function summaryCounts(projects: readonly RowProject[], opts: RenderOptions): Map<string, number> {
  const sessions = projects.flatMap((p) => p.sessions)
  const counts = new Map<string, number>()
  for (const label of SUMMARY_ORDER) {
    const inBucket = sessions.filter((s) => summaryLabel(s, opts) === label)
    if (inBucket.length === 0) continue
    // 「沒有動靜」已表達不確定，不再重複加問號。
    const guess = label !== UNEARNED_LABEL
      && inBucket.some((s) => s.lifecycleConfidence === 'low')
    counts.set(`${label}${guess ? '?' : ''}`, inBucket.length)
  }
  return counts
}

/**
 * 越需要使用者處理的排越前面：中斷未回收、跑完等著被看、還在跑的、
 * 等輸入的、helm 承認自己不確定的（UNEARNED_LABEL），最後才是已結束。
 * 已結束退到最後：那些沒有一個是使用者會採取行動的對象。
 */
const SUMMARY_ORDER: readonly string[] = [
  LABEL.crashed, LABEL.done, LABEL.busy, LABEL.idle, UNEARNED_LABEL, LABEL.ended,
]

function summaryLabel(s: RowSession, opts: RenderOptions): string {
  return rowIsUnearnedClaim(s) ? UNEARNED_LABEL : LABEL[statusOf(s, opts.nowMs)]
}
