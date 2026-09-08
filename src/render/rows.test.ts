import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderProjectRows, summaryCounts, type RowProject } from './rows.ts'

const NOW = 1_700_000_000_000
const OPTS = { color: false, nowMs: NOW, all: false }

function proj(over: Partial<RowProject> = {}): RowProject {
  return {
    name: 'proj',
    pinned: false,
    lastActivityMs: NOW - 60_000,
    aggregateStatus: 'busy',
    sessionCount: 1,
    sessions: [{
      lifecycle: 'running', lifecycleConfidence: 'high',
      nativeStatus: 'busy', idleSince: null,
    }],
    ...over,
  }
}

test('只要四個欄位的 session 就畫得出一列', () => {
  // peer 的 session 沒有 cwd、pid 與 transcriptPath，畫列也不需要。
  const out = renderProjectRows([proj()], OPTS)
  assert.match(out, /proj/u)
  assert.match(out, /1 個在跑/u)
})

test('統計用傳進來的 nowMs，不用當下的時鐘', () => {
  // 每台機器先依自己的有效時刻分桶，再由呼叫端相加。
  const project = proj({
    sessions: [{
      lifecycle: 'running', lifecycleConfidence: 'high',
      nativeStatus: 'idle', idleSince: NOW - 60_000,
    }],
  })
  const counts = summaryCounts([project], OPTS)
  assert.deepEqual(counts.get('跑完了'), { count: 1, guess: false })

  const older = summaryCounts([project], { ...OPTS, nowMs: NOW + 3_600_000 })
  assert.equal(older.get('跑完了'), undefined)
  assert.deepEqual(older.get('等輸入'), { count: 1, guess: false })
})

test('低信心的 ended_clean 算成沒有動靜，不算已結束', () => {
  const counts = summaryCounts([proj({
    aggregateStatus: null,
    sessions: [{
      lifecycle: 'ended_clean', lifecycleConfidence: 'low',
      nativeStatus: null, idleSince: null,
    }],
  })], OPTS)
  assert.deepEqual(counts.get('沒有動靜'), { count: 1, guess: false })
  assert.equal(counts.get('已結束'), undefined)
})

test('同一標籤的高低信心合併計數並保留 guess', () => {
  const projects = (['high', 'low'] as const).map((lifecycleConfidence) => proj({
    aggregateStatus: 'crashed',
    sessions: [{
      lifecycle: 'crashed', lifecycleConfidence,
      nativeStatus: null, idleSince: null,
    }],
  }))
  const counts = summaryCounts(projects, OPTS)
  assert.deepEqual([...counts], [['已中斷', { count: 2, guess: true }]])
})
