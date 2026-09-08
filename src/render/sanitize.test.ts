import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sanitizeForTerminal } from './sanitize.ts'

test('一般的名字原樣通過', () => {
  assert.equal(sanitizeForTerminal('helm'), 'helm')
  assert.equal(sanitizeForTerminal('我的專案-2'), '我的專案-2')
})

test('完整 VT 序列移除，不讓它啟動終端機指令', () => {
  // \u001b[2J 是清畫面。原樣印出去的話，另一台機器可以決定你終端機的內容。
  assert.equal(sanitizeForTerminal('proj\u001b[2J'), 'proj')
})

test('換行與回車換掉，不讓它偽造出新的一行', () => {
  // 換行可以偽造出一個看起來像機器分節的標題。
  assert.equal(sanitizeForTerminal('proj\nmac-mini'), 'proj␊mac-mini')
  assert.equal(sanitizeForTerminal('proj\rmac-mini'), 'proj␍mac-mini')
})

test('tab 也算控制字元，欄位對齊靠 padTo 不靠 tab', () => {
  assert.equal(sanitizeForTerminal('a\tb'), 'a␉b')
})

test('NUL 與 DEL 一律換掉', () => {
  assert.equal(sanitizeForTerminal('a\u0000b'), 'a␀b')
  assert.equal(sanitizeForTerminal('a\u007fb'), 'a␡b')
})

test('C1 那段也擋：單一位元組的 CSI 同樣能啟動序列', () => {
  assert.equal(sanitizeForTerminal('a\u009bb'), 'a␛b')
})

test('emoji 與寬字元不受影響', () => {
  assert.equal(sanitizeForTerminal('📌 專案'), '📌 專案')
})

test('空字串回空字串', () => {
  assert.equal(sanitizeForTerminal(''), '')
})

test('雙向文字覆寫與嵌入字元換成獨立的可見替代符號', () => {
  for (const ch of ['\u202a', '\u202b', '\u202c', '\u202d', '\u202e']) {
    assert.equal(sanitizeForTerminal(`proj${ch}peer`), 'proj\u2426peer')
  }
})

test('雙向文字隔離字元一律換掉', () => {
  for (const ch of ['\u2066', '\u2067', '\u2068', '\u2069']) {
    assert.equal(sanitizeForTerminal(`proj${ch}peer`), 'proj\u2426peer')
  }
})

test('雙向文字控制範圍外的相鄰字元原樣通過', () => {
  for (const ch of ['\u2029', '\u202f', '\u2065', '\u206a']) {
    assert.equal(sanitizeForTerminal(`a${ch}b`), `a${ch}b`)
  }
})

test('整個 CSI 序列連同參數與結尾移除，不只替換 ESC', () => {
  assert.equal(sanitizeForTerminal('before\u001b[12;34Hafter'), 'beforeafter')
  assert.equal(sanitizeForTerminal('before\u009b2Jafter'), 'beforeafter')
  assert.equal(sanitizeForTerminal('a\u001b'), 'a␛')
})
