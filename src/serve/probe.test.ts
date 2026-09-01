import { test } from 'node:test'
import assert from 'node:assert/strict'
import { probeServe } from './probe.ts'

test('回 200 就是活著', () => {
  assert.deepEqual(probeServe('100.64.0.1', 7391, () => '200'), { kind: 'ok' })
})

test('回其他狀態碼是失敗，並帶著那個碼', () => {
  const r = probeServe('100.64.0.1', 7391, () => '500')
  assert.equal(r.kind, 'failed')
  if (r.kind !== 'failed') return
  assert.match(r.reason, /500/)
})

test('連不上時 curl 回 000，要說成連不上而不是狀態碼 000', () => {
  const r = probeServe('100.64.0.1', 7391, () => '000')
  assert.equal(r.kind, 'failed')
  if (r.kind !== 'failed') return
  assert.match(r.reason, /連不上/)
})

test('curl 本身失敗時是失敗，不丟例外', () => {
  const r = probeServe('100.64.0.1', 7391, () => { throw new Error('timeout') })
  assert.equal(r.kind, 'failed')
  if (r.kind !== 'failed') return
  assert.match(r.reason, /timeout/)
})

test('輸出有空白時仍然判得出來', () => {
  assert.deepEqual(probeServe('100.64.0.1', 7391, () => ' 200\n'), { kind: 'ok' })
})

test('範圍外的位址根本不去打，而且說得出下一步', () => {
  // 這條路徑吃的是設定檔裡的位址。`readPeers` 的驗證擋在前面，但護欄要放在
  // 真的造成傷害的這一層，`fetchPeer` 是同一個寫法。
  let called = false
  const r = probeServe('192.168.1.10', 7391, () => { called = true; return '200' })
  assert.equal(called, false, '不該真的發出請求')
  assert.equal(r.kind, 'failed')
  if (r.kind !== 'failed') return
  assert.match(r.reason, /100\.64\.0\.0\/10/)
  assert.match(r.reason, /tailscale ip -4/)
})

test('主機名一樣不去打，名字可以被解析到任何地方', () => {
  let called = false
  const r = probeServe('mac-mini.local', 7391, () => { called = true; return '200' })
  assert.equal(called, false)
  assert.equal(r.kind, 'failed')
})

test('範圍的邊界與 isTailnetIPv4 一致', () => {
  const exec = (): string => '200'
  assert.equal(probeServe('100.63.255.255', 7391, exec).kind, 'failed')
  assert.equal(probeServe('100.64.0.0', 7391, exec).kind, 'ok')
  assert.equal(probeServe('100.127.255.255', 7391, exec).kind, 'ok')
  assert.equal(probeServe('100.128.0.0', 7391, exec).kind, 'failed')
})
