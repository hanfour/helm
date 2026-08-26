import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDir } from '../../temp-dir.ts'
import { readEntrypoint } from './entrypoint.ts'

function fixture(lines: readonly string[]): string {
  const path = join(tempDir('helm-ep-'), 'session.jsonl')
  writeFileSync(path, lines.map((l) => `${l}\n`).join(''))
  return path
}

const line = (over: Record<string, unknown>): string =>
  JSON.stringify({ type: 'user', uuid: 'u', ...over })

test('讀得到檔尾的 entrypoint', () => {
  const path = fixture([line({}), line({ entrypoint: 'cli' })])
  assert.equal(readEntrypoint(path), 'cli')
})

test('檔案比窗口小的時候不會把第一行丟掉', () => {
  const path = fixture([line({ entrypoint: 'sdk-cli' })])
  assert.equal(readEntrypoint(path), 'sdk-cli')
})

test('空檔回 null', () => {
  const path = join(tempDir('helm-ep-'), 'empty.jsonl')
  writeFileSync(path, '')
  assert.equal(readEntrypoint(path), null)
})

test('每一行都解析不了的時候回 null，不丟例外', () => {
  const path = fixture(['not json at all', '{ broken'])
  assert.equal(readEntrypoint(path), null)
})

test('檔案不存在回 null，不丟例外', () => {
  assert.equal(readEntrypoint('/private/var/tmp/helm-ep-nope/none.jsonl'), null)
})

test('對話內容裡出現 entrypoint 字串時不會誤中', () => {
  // helm 自己討論這個欄位的 session 就長這樣。位元組比對會讀到內容裡那個，
  // 逐行解析取頂層欄位才會讀到真的。
  const path = fixture([
    line({ message: { role: 'user', content: '規格說 "entrypoint": "sdk-ts" 要濾掉' }, entrypoint: 'cli' }),
  ])
  assert.equal(readEntrypoint(path), 'cli')
})

test('檔案超過窗口大小時仍讀得到正確的 entrypoint', () => {
  // 第一行灌到超過 32 KB，這樣窗口一定從它中間開始。被切開的半行本身會讓
  // JSON.parse 失敗而自然跳過，不需要 slice(1) 才能過這條測試 —— 這條測試
  // 驗的是「超過窗口時答案仍然對」，不是「半行不會被讀成一筆」。
  const padding = 'x'.repeat(40_000)
  const path = fixture([
    line({ entrypoint: 'sdk-ts', pad: padding }),
    line({ entrypoint: 'cli' }),
  ])
  assert.equal(readEntrypoint(path), 'cli')
})

test('陣列與非物件的行不算數', () => {
  const path = fixture(['[1,2,3]', '"just a string"', line({ entrypoint: 'cli' })])
  assert.equal(readEntrypoint(path), 'cli')
})
