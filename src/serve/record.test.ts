import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readServeRecord, writeServeRecord } from './record.ts'

function tmp(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync('/private/var/tmp/helm-record-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const REC = { address: '100.1.2.3', port: 7391, pid: 999, startedAt: 1_000, host: 'H4' }

test('寫進去讀得回來', (t) => {
  const file = join(tmp(t), 'serve.json')
  writeServeRecord(file, REC)
  assert.deepEqual(readServeRecord(file), REC)
})

test('目錄不存在時自己建', (t) => {
  const file = join(tmp(t), 'nested', 'serve.json')
  writeServeRecord(file, REC)
  assert.deepEqual(readServeRecord(file), REC)
})

test('檔案不存在時回 null，不丟例外', (t) => {
  assert.equal(readServeRecord(join(tmp(t), 'nope.json')), null)
})

test('內容壞掉時回 null，不丟例外', (t) => {
  const file = join(tmp(t), 'serve.json')
  writeFileSync(file, '{ 不是 JSON')
  assert.equal(readServeRecord(file), null)
})

test('欄位缺一個就當作讀不到，不回半份紀錄', (t) => {
  const file = join(tmp(t), 'serve.json')
  writeFileSync(file, JSON.stringify({ address: '100.1.2.3', port: 7391 }))
  assert.equal(readServeRecord(file), null)
})
