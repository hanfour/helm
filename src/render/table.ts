import type { Board } from '../board.ts'
import { ACTIVITY_WINDOW_DAYS } from '../projects/include.ts'
import { dim } from './glyphs.ts'
import { renderProjectRows, summaryCounts } from './rows.ts'

export interface RenderOptions {
  color: boolean
  nowMs: number
  /** `--all`：不過濾、不收合。 */
  all: boolean
}

/** 一個專案一列，個別 session 由 helm sessions 往下查看。 */
export function renderTable(board: Board, opts: RenderOptions): string {
  const { invalid } = board
  const warning = renderInvalidWarning(invalid, opts) + renderPrefsWarning(board, opts)
  if (board.projects.length === 0) {
    return `沒有找到符合條件的專案。\n（近 ${ACTIVITY_WINDOW_DAYS} 天內有活動、且是 git repo 的專案才會列出）\n${warning}`
  }
  const body = renderProjectRows(board.projects, opts)
  const parts = [...summaryCounts(board.projects, opts)].map(([label, count]) =>
    label.endsWith('?') ? `${label.slice(0, -1)} ${count}?` : `${label} ${count}`,
  )
  const summary = `\n${board.projects.length} 個專案・${parts.join('・')}`
  return `${body}\n${summary}\n${renderHint(opts)}${warning}`
}

/**
 * Silent data loss is the worst failure mode for a board whose whole promise
 * is "nothing gets forgotten". If a registry file could not be parsed, the
 * user must be told a session is missing rather than shown a short list.
 */
function renderInvalidWarning(invalid: number, opts: RenderOptions): string {
  if (invalid === 0) return ''
  return dim(`\n⚠ 有 ${invalid} 個 session 記錄無法解析，未列於上方。執行 helm doctor 查看原因。\n`, opts.color)
}

/**
 * Pins and hidden flags are user intent and cannot be rebuilt from anything.
 * Resetting them without a word would leave the user believing they had never
 * set them — so say it, and say where the original went.
 */
function renderPrefsWarning(board: Board, opts: RenderOptions): string {
  if (board.prefsHealth === 'ok') return ''
  const where = board.prefsHealth === 'quarantined'
    ? '原檔已保留為同目錄下的 projects.corrupt.json，修好後改回檔名即可。（helm doctor 會告訴你完整路徑）'
    : '原檔還在原地但搬不開（目錄可能不可寫），helm 不會寫入它 —— 請自行處理。'
  return dim(`\n⚠ 偏好檔無法解析，這次的釘選與隱藏設定沒有生效。\n  ${where}\n`, opts.color)
}

/** The board is now one row per project, so the way down has to be signposted. */
function renderHint(opts: RenderOptions): string {
  return dim('helm sessions <專案> 看該專案的 session・helm open <專案> 接續\n', opts.color)
}
