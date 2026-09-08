import { stripVTControlCharacters } from 'node:util'

/**
 * 先移除外來字串裡的完整 VT 控制序列，再把剩餘控制字元換成看得見的符號。
 *
 * peer 送來的專案名與 session 名會被印進終端機，而 `payload.ts` 的 schema
 * 只驗它是非空字串。ESC 可以清畫面、移動游標、改顏色，換行與回車可以偽造
 * 出一個看起來像機器分節的標題。這與 P2 §8 記的「另一台機器現在能決定你
 * 頁面上的字」是同一件事，只是換了一個呈現面。
 * 雙向文字覆寫與隔離字元也要擋，避免 peer 改變顯示順序來偽造名字。
 *
 * 剩餘控制字元換成 Unicode 的 Control Pictures（U+2400 起）而不是直接刪掉：刪掉會讓
 * 帶控制字元的名字與正常的名字在畫面上分不出來，而前者是有人在試探。
 *
 * 只給終端機用。JSON 那條保留原始值，那是給程式讀的。
 */
export function sanitizeForTerminal(text: string): string {
  return [...stripVTControlCharacters(text)].map(replaceControl).join('')
}

/** U+2400 起是 C0 的圖形化表示，順序與 C0 本身一致，所以可以直接位移。 */
const PICTURES_BASE = 0x2400

function replaceControl(ch: string): string {
  const cp = ch.codePointAt(0)
  if (cp === undefined) return ch
  // C0（含 tab、換行、回車）。欄位對齊靠 `padTo`，不需要 tab。
  if (cp < 0x20) return String.fromCodePoint(PICTURES_BASE + cp)
  // DEL 沒有連號的圖形，U+2421 是它的專屬符號。
  if (cp === 0x7f) return '␡'
  // C1。單一位元組的 CSI（U+009B）同樣能啟動控制序列，而它不在 C0 裡。
  // 這一段沒有對應的圖形，一律用 ESC 的符號表示「這裡有控制字元」。
  if (cp >= 0x80 && cp <= 0x9f) return '␛'
  // 雙向文字控制使用 U+2426（SYMBOL FOR SUBSTITUTE FORM TWO），與既有替代符號區分。
  if ((cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069)) return '\u2426'
  return ch
}
