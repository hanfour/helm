import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DONE_WINDOW_MS, aggregateStatus, isUnearnedClaim, statusOf } from './session-status.ts'
import type { SessionState } from './types.ts'

const NOW = 1_700_000_000_000

const s = (over: Partial<SessionState>): SessionState => ({
  adapterId: 'claude-code', sessionId: 'x', cwd: '/p', pid: 1, procStart: null,
  startedAt: 0, updatedAt: 0, nativeStatus: null, kind: 'interactive', name: '',
  origin: 'interactive',
  transcriptPath: null, transcriptMtimeMs: null, lifecycle: 'running', lifecycleConfidence: 'high',
  live: null, taskStatus: null, idleSince: null, ...over,
})

test('running + busy → busy', () => {
  assert.equal(statusOf(s({ lifecycle: 'running', nativeStatus: 'busy' }), NOW), 'busy')
})

test('running + idle → idle', () => {
  assert.equal(statusOf(s({ lifecycle: 'running', nativeStatus: 'idle' }), NOW), 'idle')
})

test('running 但沒有 nativeStatus → idle（保守假設在等輸入）', () => {
  assert.equal(statusOf(s({ lifecycle: 'running', nativeStatus: null }), NOW), 'idle')
})

test('crashed → crashed，不受 nativeStatus 影響', () => {
  assert.equal(statusOf(s({ lifecycle: 'crashed', nativeStatus: 'busy' }), NOW), 'crashed')
})

test('ended_clean → ended', () => {
  assert.equal(statusOf(s({ lifecycle: 'ended_clean' }), NOW), 'ended')
})

test('registry 說閒著且在窗口內 → done', () => {
  assert.equal(
    statusOf(s({ nativeStatus: 'idle', idleSince: NOW - 60_000 }), NOW),
    'done',
  )
})

test('窗口外 → idle', () => {
  assert.equal(
    statusOf(s({ nativeStatus: 'idle', idleSince: NOW - DONE_WINDOW_MS - 1 }), NOW),
    'idle',
  )
})

test('HELM_NO_DONE 設定時，本來會判 done 的 session 退回 idle', () => {
  const before = process.env['HELM_NO_DONE']
  process.env['HELM_NO_DONE'] = '1'
  try {
    assert.equal(
      statusOf(s({ nativeStatus: 'idle', idleSince: NOW - 60_000 }), NOW),
      'idle',
    )
  } finally {
    if (before === undefined) delete process.env['HELM_NO_DONE']
    else process.env['HELM_NO_DONE'] = before
  }
})

test('沒設 HELM_NO_DONE 時 done 照常判定', () => {
  const before = process.env['HELM_NO_DONE']
  delete process.env['HELM_NO_DONE']
  try {
    assert.equal(
      statusOf(s({ nativeStatus: 'idle', idleSince: NOW - 60_000 }), NOW),
      'done',
    )
  } finally {
    if (before !== undefined) process.env['HELM_NO_DONE'] = before
  }
})

test('沒看到它閒著就不宣告跑完了', () => {
  // nativeStatus 為 null 的意思是「helm 沒看到它忙」，不是「helm 看到它閒」。
  assert.equal(
    statusOf(s({ nativeStatus: null, idleSince: NOW - 60_000 }), NOW),
    'idle',
  )
})

test('沒有 idleSince 就不宣告跑完了', () => {
  assert.equal(statusOf(s({ nativeStatus: 'idle', idleSince: null }), NOW), 'idle')
})

test('idleSince 在未來（時鐘壞掉）→ idle，不是 done', () => {
  assert.equal(
    statusOf(s({ nativeStatus: 'idle', idleSince: NOW + 600_000 }), NOW),
    'idle',
  )
})

test('idleSince 為 0 → idle', () => {
  assert.equal(statusOf(s({ nativeStatus: 'idle', idleSince: 0 }), NOW), 'idle')
})

test('crashed 蓋過 done', () => {
  assert.equal(
    statusOf(s({ lifecycle: 'crashed', nativeStatus: 'idle', idleSince: NOW - 60_000 }), NOW),
    'crashed',
  )
})

test('ended_clean 蓋過 done', () => {
  assert.equal(
    statusOf(s({ lifecycle: 'ended_clean', nativeStatus: 'idle', idleSince: NOW - 60_000 }), NOW),
    'ended',
  )
})

test('聚合優先序：crashed 蓋過 busy', () => {
  assert.equal(
    aggregateStatus([
      s({ lifecycle: 'running', nativeStatus: 'busy' }),
      s({ lifecycle: 'crashed' }),
      s({ lifecycle: 'ended_clean' }),
    ], NOW),
    'crashed',
  )
})

test('聚合優先序：busy 蓋過 idle', () => {
  assert.equal(
    aggregateStatus([
      s({ lifecycle: 'running', nativeStatus: 'idle' }),
      s({ lifecycle: 'running', nativeStatus: 'busy' }),
    ], NOW),
    'busy',
  )
})

test('聚合優先序：idle 蓋過 ended', () => {
  assert.equal(
    aggregateStatus([
      s({ lifecycle: 'ended_clean' }),
      s({ lifecycle: 'running', nativeStatus: 'idle' }),
    ], NOW),
    'idle',
  )
})

test('聚合優先序：done 蓋過 busy', () => {
  assert.equal(
    aggregateStatus([
      s({ nativeStatus: 'busy' }),
      s({ nativeStatus: 'idle', idleSince: NOW - 60_000 }),
    ], NOW),
    'done',
  )
})

test('聚合優先序：crashed 蓋過 done', () => {
  assert.equal(
    aggregateStatus([
      s({ lifecycle: 'crashed' }),
      s({ nativeStatus: 'idle', idleSince: NOW - 60_000 }),
    ], NOW),
    'crashed',
  )
})

test('全部結束時聚合為 null —— 不畫圓點，減少視覺噪音', () => {
  assert.equal(aggregateStatus([s({ lifecycle: 'ended_clean' })], NOW), null)
})

test('沒有 session 時聚合為 null', () => {
  assert.equal(aggregateStatus([], NOW), null)
})

test('aggregateStatus 不修改輸入', () => {
  const input = [s({ lifecycle: 'crashed' }), s({ lifecycle: 'ended_clean' })]
  const snapshot = structuredClone(input)
  aggregateStatus(input, NOW)
  assert.deepEqual(input, snapshot)
})

test('isUnearnedClaim：低信心 + ended_clean → true', () => {
  assert.equal(isUnearnedClaim(s({ lifecycle: 'ended_clean', lifecycleConfidence: 'low' })), true)
})

test('isUnearnedClaim：低信心但 crashed → false（crashed 不是未賺到的宣告）', () => {
  assert.equal(isUnearnedClaim(s({ lifecycle: 'crashed', lifecycleConfidence: 'low' })), false)
})

test('isUnearnedClaim：高信心 + ended_clean → false', () => {
  assert.equal(isUnearnedClaim(s({ lifecycle: 'ended_clean', lifecycleConfidence: 'high' })), false)
})

test('isUnearnedClaim：低信心 + running → false', () => {
  assert.equal(isUnearnedClaim(s({ lifecycle: 'running', lifecycleConfidence: 'low' })), false)
})
