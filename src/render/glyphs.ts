import type { StatusKey } from '../session-status.ts'
import type { Confidence } from '../types.ts'

const ESC = '\u001b'
const RESET = `${ESC}[0m`

const COLOR: Record<StatusKey, string> = {
  busy: `${ESC}[32m`,    // green
  done: `${ESC}[94m`,    // bright blue
  // 不上色。綠色原本同時代表「在跑」與「等輸入」，不讓出來的話藍色的 ◆ 與
  // 綠色的 ○ 會變成需要比對顏色才分得出的一組。
  idle: '',
  ended: `${ESC}[90m`,   // bright black
  crashed: `${ESC}[31m`, // red
}

/**
 * 形狀是主要編碼，顏色是備援。
 *
 * `◇`/`◆` 與 `○`/`●` 沿用同一套語意：實心是東西已經在裡面，空心是還沒有。
 * crashed 從 `●` 改成 `✕`，因為紅色的 `●` 與綠色的 `●` 在紅綠色盲下是同一個
 * 東西，而它們正好是嚴重度最高與最不需要理會的兩端。
 *
 * 這幾個字符都是 East Asian Ambiguous，跟 `width.ts` 第 8 到 13 行說明的 `●`
 * 同一類：程式刻意假設一欄寬，最壞就是飄一欄。
 */
const SHAPE: Record<StatusKey, string> = {
  busy: '●',
  done: '◆',
  idle: '○',
  ended: '.',
  crashed: '✕',
}

/** The uncolored mark, so callers that need to align columns can measure it. */
export function markOf(key: StatusKey, confidence: Confidence): string {
  return `${SHAPE[key]}${confidence === 'low' ? '?' : ''}`
}

export function paint(key: StatusKey, text: string, color: boolean): string {
  const code = COLOR[key]
  // 空字串代表這個狀態刻意不上色；照原樣輸出，不要只發一個 RESET。
  return color && code !== '' ? `${code}${text}${RESET}` : text
}

export function glyph(key: StatusKey, confidence: Confidence, color: boolean): string {
  return paint(key, markOf(key, confidence), color)
}

export function dim(text: string, color: boolean): string {
  return color ? `${ESC}[90m${text}${RESET}` : text
}

const MINUTE = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000

export function relativeTime(fromMs: number, nowMs: number): string {
  const d = nowMs - fromMs
  if (d < MINUTE) return '剛剛'
  if (d < HOUR) return `${Math.floor(d / MINUTE)} 分鐘前`
  if (d < DAY) return `${Math.floor(d / HOUR)} 小時前`
  return `${Math.floor(d / DAY)} 天前`
}
