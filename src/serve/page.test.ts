import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PAGE_SCRIPT, renderPage, POLL_MS, STALE_MS } from './page.ts'
import { FLEET_PATH } from './config.ts'

test('過期門檻是兩個輪詢週期', () => {
  assert.equal(STALE_MS, POLL_MS * 2)
})

test('頁面問的是合併後的那條路徑', () => {
  // 問 API_PATH 的話頁面只看得到本機，而那正是 P1 的樣子。
  assert.ok(renderPage().includes(FLEET_PATH))
})

test('頁面帶 viewport，手機上不會被縮成桌面寬度', () => {
  assert.match(renderPage(), /name=["']?viewport/)
})

test('頁面宣告 UTF-8，中文專案名不會變亂碼', () => {
  assert.match(renderPage(), /charset=["']?utf-8/i)
})

test('頁面含斷線時要顯示的字', () => {
  assert.ok(renderPage().includes('連不上'))
})

test('頁面把過期門檻寫進腳本，不是另外寫死一個數字', () => {
  assert.ok(renderPage().includes(String(STALE_MS)))
})

test('副標限制成兩行，長指令不會吃掉半個手機畫面', () => {
  // hook 把 summary 截到 200 字元，在手機寬度下那是五行。實測過沒有這條
  // 限制時，一個 session 就佔掉半個螢幕。
  const css = renderPage()
  assert.match(css, /-webkit-line-clamp:\s*2/)
  assert.match(css, /overflow:\s*hidden/)
})

test('頁面沒有外部資源，離線也能畫', () => {
  const html = renderPage()
  assert.equal(/<script[^>]+src=/.test(html), false)
  assert.equal(/<link[^>]+href=/.test(html), false)
})

test('每次呼叫產生一樣的字串，沒有夾帶時間或亂數', () => {
  assert.equal(renderPage(), renderPage())
})

test('頁面的腳本就是 PAGE_SCRIPT 那一份，不是另外寫一遍', () => {
  // 逾時上限、斷線落點與 500 的處理都由 page-script.test.ts 實際執行驗證，
  // 這裡只釘住「被驗的那份程式碼真的有被送到瀏覽器上」。對原始碼字面做
  // includes 斷言的那條測試已經移除：它測的是字串，不是行為。
  assert.ok(renderPage().includes(PAGE_SCRIPT))
})
