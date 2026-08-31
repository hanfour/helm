import { test } from 'node:test'
import assert from 'node:assert/strict'
import { probeServe } from './probe.ts'

test('回 200 就是活著', () => {
  assert.deepEqual(probeServe('100.1.2.3', 7391, () => '200'), { kind: 'ok' })
})

test('回其他狀態碼是失敗，並帶著那個碼', () => {
  const r = probeServe('100.1.2.3', 7391, () => '500')
  assert.equal(r.kind, 'failed')
  if (r.kind !== 'failed') return
  assert.match(r.reason, /500/)
})

test('連不上時 curl 回 000，要說成連不上而不是狀態碼 000', () => {
  const r = probeServe('100.1.2.3', 7391, () => '000')
  assert.equal(r.kind, 'failed')
  if (r.kind !== 'failed') return
  assert.match(r.reason, /連不上/)
})

test('curl 本身失敗時是失敗，不丟例外', () => {
  const r = probeServe('100.1.2.3', 7391, () => { throw new Error('timeout') })
  assert.equal(r.kind, 'failed')
  if (r.kind !== 'failed') return
  assert.match(r.reason, /timeout/)
})

test('輸出有空白時仍然判得出來', () => {
  assert.deepEqual(probeServe('100.1.2.3', 7391, () => ' 200\n'), { kind: 'ok' })
})
