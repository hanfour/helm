import { test } from 'node:test'
import assert from 'node:assert/strict'
import { toPayload } from './payload.ts'
import type { Board } from '../board.ts'
import type { SessionState } from '../types.ts'

function session(over: Partial<SessionState> = {}): SessionState {
  return {
    adapterId: 'claude-code',
    sessionId: 'abc-123',
    cwd: '/Users/someone/work/proj',
    pid: 4242,
    procStart: 'Mon Aug 31 10:00:00 2026',
    startedAt: 1_000,
    updatedAt: 2_000,
    nativeStatus: 'busy',
    kind: 'interactive',
    name: 'proj-01',
    origin: 'interactive',
    transcriptPath: '/Users/someone/.claude/projects/x/abc-123.jsonl',
    transcriptMtimeMs: 2_000,
    idleSince: null,
    lifecycle: 'running',
    lifecycleConfidence: 'high',
    live: { sessionId: 'abc-123', ts: 1_900, toolName: 'Bash', summary: 'npm test', degraded: false },
    taskStatus: null,
    ...over,
  }
}

function board(over: Partial<Board> = {}): Board {
  return {
    projects: [{
      path: '/Users/someone/work/proj',
      name: 'proj',
      pinned: false,
      lastActivityMs: 2_000,
      aggregateStatus: 'busy',
      sessionCount: 1,
      sessions: [session()],
    }],
    invalid: 0,
    prefsHealth: 'ok',
    adapterFailures: [],
    prs: [],
    prDegraded: null,
    ...over,
  }
}

test('帶上機器名與產生時刻', () => {
  const p = toPayload(board(), 'H4', 5_000)
  assert.equal(p.host, 'H4')
  assert.equal(p.generatedAt, 5_000)
})

test('lifecycle 原樣搬過來，不重新判定', () => {
  for (const lc of ['running', 'ended_clean', 'crashed'] as const) {
    const b = board({ projects: [{ ...board().projects[0]!, sessions: [session({ lifecycle: lc })] }] })
    assert.equal(toPayload(b, 'H4', 0).projects[0]?.sessions[0]?.lifecycle, lc)
  }
})

test('nativeStatus 與信心度原樣搬過來', () => {
  const b = board({
    projects: [{ ...board().projects[0]!, sessions: [session({ nativeStatus: 'idle', lifecycleConfidence: 'low' })] }],
  })
  const s = toPayload(b, 'H4', 0).projects[0]?.sessions[0]
  assert.equal(s?.nativeStatus, 'idle')
  assert.equal(s?.confidence, 'low')
})

test('不外送本機路徑與 pid', () => {
  const s = toPayload(board(), 'H4', 0).projects[0]?.sessions[0] as unknown as Record<string, unknown>
  for (const key of ['cwd', 'pid', 'transcriptPath', 'procStart', 'transcriptMtimeMs']) {
    assert.equal(key in s, false, `${key} 不該出現在 payload 裡`)
  }
})

test('live 只留頁面要畫的三個欄位', () => {
  const s = toPayload(board(), 'H4', 0).projects[0]?.sessions[0]
  assert.deepEqual(s?.live, { toolName: 'Bash', summary: 'npm test', ts: 1_900 })
})

test('沒有 live 時是 null，不是空物件', () => {
  const b = board({ projects: [{ ...board().projects[0]!, sessions: [session({ live: null })] }] })
  assert.equal(toPayload(b, 'H4', 0).projects[0]?.sessions[0]?.live, null)
})

test('session 數量與 board 一致，不在這一層再過濾一次', () => {
  const b = board({
    projects: [{
      ...board().projects[0]!,
      sessions: [session({ sessionId: 'a' }), session({ sessionId: 'b' }), session({ sessionId: 'c' })],
    }],
  })
  assert.equal(toPayload(b, 'H4', 0).projects[0]?.sessions.length, 3)
})

test('adapter 的失敗要帶出去，不吞掉', () => {
  const p = toPayload(board({ adapterFailures: ['codex: EACCES'], invalid: 2 }), 'H4', 0)
  assert.deepEqual(p.adapterFailures, ['codex: EACCES'])
  assert.equal(p.invalid, 2)
})

test('沒有專案時是空陣列，仍然帶著機器名與時刻', () => {
  const p = toPayload(board({ projects: [] }), 'H4', 7_000)
  assert.deepEqual(p.projects, [])
  assert.equal(p.host, 'H4')
  assert.equal(p.generatedAt, 7_000)
})

test('不就地改動傳進來的 board', () => {
  const b = board()
  const before = JSON.stringify(b)
  toPayload(b, 'H4', 0)
  assert.equal(JSON.stringify(b), before)
})
