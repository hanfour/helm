import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { loadEntrypointCache, resolveEntrypoint } from './cc-meta.ts'
import { tempDir } from '../../temp-dir.ts'

const tmp = (): string => tempDir('helm-ccm-')

test('第一次讀檔，第二次讀快取', () => {
  const dir = tmp()
  const cache = loadEntrypointCache(join(dir, 'cc-meta.json'))
  let reads = 0
  const read = (): string | null => { reads += 1; return 'cli' }
  assert.equal(resolveEntrypoint('/t.jsonl', 100, cache, read), 'cli')
  assert.equal(resolveEntrypoint('/t.jsonl', 100, cache, read), 'cli')
  assert.equal(reads, 1)
})

test('檔案變小就作廢，重讀一次', () => {
  const dir = tmp()
  const cache = loadEntrypointCache(join(dir, 'cc-meta.json'))
  let reads = 0
  const read = (): string | null => { reads += 1; return 'cli' }
  resolveEntrypoint('/t.jsonl', 100, cache, read)
  resolveEntrypoint('/t.jsonl', 40, cache, read)
  assert.equal(reads, 2)
})

test('檔案長大不作廢，transcript 每一輪都在長', () => {
  const dir = tmp()
  const cache = loadEntrypointCache(join(dir, 'cc-meta.json'))
  let reads = 0
  const read = (): string | null => { reads += 1; return 'cli' }
  resolveEntrypoint('/t.jsonl', 100, cache, read)
  resolveEntrypoint('/t.jsonl', 900_000, cache, read)
  assert.equal(reads, 1)
})

test('讀不到的不快取，下次還會再試', () => {
  const dir = tmp()
  const cache = loadEntrypointCache(join(dir, 'cc-meta.json'))
  let reads = 0
  const read = (): string | null => { reads += 1; return null }
  resolveEntrypoint('/t.jsonl', 100, cache, read)
  resolveEntrypoint('/t.jsonl', 100, cache, read)
  assert.equal(reads, 2)
})

test('沒有新東西就不寫檔', () => {
  const dir = tmp()
  const file = join(dir, 'cc-meta.json')
  const cache = loadEntrypointCache(file)
  cache.flush()
  assert.equal(existsSync(file), false)
})

test('寫出去的內容下一次載入讀得回來', () => {
  const dir = tmp()
  const file = join(dir, 'cc-meta.json')
  const first = loadEntrypointCache(file)
  resolveEntrypoint('/t.jsonl', 100, first, () => 'sdk-cli')
  first.flush()
  let reads = 0
  const second = loadEntrypointCache(file)
  assert.equal(resolveEntrypoint('/t.jsonl', 100, second, () => { reads += 1; return 'cli' }), 'sdk-cli')
  assert.equal(reads, 0)
})

test('快取檔壞掉等同於沒有，不丟例外', () => {
  const dir = tmp()
  const file = join(dir, 'cc-meta.json')
  writeFileSync(file, '{ not json')
  const cache = loadEntrypointCache(file)
  assert.equal(resolveEntrypoint('/t.jsonl', 100, cache, () => 'cli'), 'cli')
})

test('寫出去的檔權限是 0600', () => {
  const file = join(tmp(), 'cc-meta.json')
  const cache = loadEntrypointCache(file)
  resolveEntrypoint('/t.jsonl', 100, cache, () => 'cli')
  cache.flush()
  // 這份檔對映這台機器上每一個專案路徑。
  assert.equal(statSync(file).mode & 0o777, 0o600)
})
