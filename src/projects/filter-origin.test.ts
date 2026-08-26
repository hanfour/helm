import { test } from 'node:test'
import assert from 'node:assert/strict'
import { keepSession } from './filter-origin.ts'
import type { SessionState } from '../types.ts'

const s = (over: Partial<SessionState>): SessionState => ({
  adapterId: 'claude-code', sessionId: 'x', cwd: '/p', pid: 1, procStart: null,
  startedAt: 0, updatedAt: 0, nativeStatus: null, kind: 'interactive', name: '',
  transcriptPath: null, transcriptMtimeMs: null, origin: 'interactive',
  lifecycle: 'running', lifecycleConfidence: 'high', live: null, taskStatus: null, idleSince: null, ...over,
})

test('使用者開的列出', () => {
  assert.equal(keepSession(s({ origin: 'interactive' }), false), true)
})

test('程式開的不列', () => {
  assert.equal(keepSession(s({ origin: 'programmatic' }), false), false)
})

test('判斷不出來的列出（fail-open）', () => {
  assert.equal(keepSession(s({ origin: 'unknown' }), false), true)
})

test('--all 之下程式開的也列', () => {
  assert.equal(keepSession(s({ origin: 'programmatic' }), true), true)
})

test('高信心崩潰的程式 session 一律列出', () => {
  assert.equal(keepSession(s({
    origin: 'programmatic', lifecycle: 'crashed', lifecycleConfidence: 'high',
  }), false), true)
})

test('低信心崩潰的程式 session 照濾，那本來就是猜的', () => {
  assert.equal(keepSession(s({
    origin: 'programmatic', lifecycle: 'crashed', lifecycleConfidence: 'low',
  }), false), false)
})

test('有任務狀態的程式 session 一律列出', () => {
  assert.equal(keepSession(s({
    origin: 'programmatic', taskStatus: 'in_progress',
  }), false), true)
})
