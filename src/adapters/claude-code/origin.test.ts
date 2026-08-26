import { test } from 'node:test'
import assert from 'node:assert/strict'
import { originOfEntrypoint } from './origin.ts'

test('cli 是使用者在終端機開的', () => {
  assert.equal(originOfEntrypoint('cli'), 'interactive')
})

test('sdk-cli 與 sdk-ts 是程式開的', () => {
  assert.equal(originOfEntrypoint('sdk-cli'), 'programmatic')
  assert.equal(originOfEntrypoint('sdk-ts'), 'programmatic')
})

test('未來新增的 sdk-* 一樣算程式開的', () => {
  assert.equal(originOfEntrypoint('sdk-python'), 'programmatic')
})

test('沒讀到就是 unknown，不是 programmatic', () => {
  assert.equal(originOfEntrypoint(null), 'unknown')
  assert.equal(originOfEntrypoint(''), 'unknown')
})

test('未來新增的互動 entrypoint 不會被當成程式開的', () => {
  // 白名單（只收 cli）會讓這種值整批消失，黑名單不會。
  assert.equal(originOfEntrypoint('desktop'), 'interactive')
})
