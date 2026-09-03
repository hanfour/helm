import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderTable } from './render/table.ts'
import { renderSessions } from './render/sessions.ts'
import { UNEARNED_LABEL, isUnearnedClaim, statusOf } from './session-status.ts'
import type { Board } from './board.ts'
import type { ProjectView } from './projects/group.ts'
import type { SessionState } from './types.ts'

/**
 * helm shows the same board through two faces: `helm status` and
 * `helm sessions`. Three of the six bugs found on 2026-08-13 were one face
 * describing a session differently from another. Among them, the old menu
 * bar counted projects differently from the desktop, and `helm status`
 * reported 「已結束 142」 for sessions `helm sessions` called 「沒有動靜」.
 *
 * Each face has its own tests for its own formatting. This file asserts only
 * what has to hold *between* them, because that is the part no single face's
 * test can see.
 */

const NOW = Date.UTC(2026, 7, 14, 12, 0, 0)

const sess = (over: Partial<SessionState> & { sessionId: string }): SessionState => ({
  adapterId: 'claude-code', cwd: '/p/a', pid: null, procStart: null, startedAt: 0,
  updatedAt: NOW - 5 * 60_000, nativeStatus: 'idle', kind: 'interactive', name: '',
  origin: 'interactive',
  transcriptPath: null, transcriptMtimeMs: null, lifecycle: 'running',
  lifecycleConfidence: 'high', live: null, taskStatus: null, idleSince: null, ...over,
})

/**
 * Every (status, confidence) pair a session can land on, which is what the
 * faces disagreed about. Ids are stable and distinct so a row can be found in
 * each rendering.
 */
const SESSIONS: SessionState[] = [
  sess({ sessionId: 'busyhigh', nativeStatus: 'busy' }),
  sess({ sessionId: 'busylow_', nativeStatus: 'busy', adapterId: 'codex', lifecycleConfidence: 'low' }),
  sess({ sessionId: 'idlehigh', nativeStatus: 'idle' }),
  sess({ sessionId: 'idlelow_', nativeStatus: 'idle', adapterId: 'codex', lifecycleConfidence: 'low' }),
  sess({ sessionId: 'crshhigh', lifecycle: 'crashed' }),
  sess({ sessionId: 'crshlow_', lifecycle: 'crashed', adapterId: 'codex', lifecycleConfidence: 'low' }),
  sess({ sessionId: 'endehigh', lifecycle: 'ended_clean' }),
  sess({ sessionId: 'endelow_', lifecycle: 'ended_clean', adapterId: 'codex', lifecycleConfidence: 'low' }),
  sess({ sessionId: 'taskdone', lifecycle: 'ended_clean', taskStatus: 'done' }),
  sess({ sessionId: 'taskprog', lifecycle: 'crashed', taskStatus: 'in_progress' }),
  sess({ sessionId: 'taskblok', lifecycle: 'ended_clean', taskStatus: 'blocked' }),
]

const project: ProjectView = {
  path: '/p/a', name: 'proj', pinned: false, lastActivityMs: NOW - 5 * 60_000,
  aggregateStatus: 'crashed', sessionCount: SESSIONS.length, sessions: SESSIONS,
}

const board: Board = {
  projects: [project], invalid: 0, prefsHealth: 'ok',
  adapterFailures: [], prs: [], prDegraded: null,
}

/**
 * SESSIONS 裡有三個 crashed，aggregateStatus 的優先序讓專案永遠停在
 * 'crashed'，'done' 分支走不到。這裡另組一份沒有中斷的 board，才能真的驗到
 * 兩個面在 done 上說的是同一句話。
 */
const DONE_SESSIONS: SessionState[] = [
  sess({ sessionId: 'd1', nativeStatus: 'idle', idleSince: NOW - 60_000 }),
  sess({ sessionId: 'd2', nativeStatus: 'idle', idleSince: NOW - 60_000, lifecycleConfidence: 'low' }),
  sess({ sessionId: 'b1', nativeStatus: 'busy' }),
]

const doneProject: ProjectView = {
  path: '/p/b', name: 'proj-done', pinned: false, lastActivityMs: NOW - 5 * 60_000,
  aggregateStatus: 'done', sessionCount: DONE_SESSIONS.length, sessions: DONE_SESSIONS,
}

const doneBoard: Board = {
  projects: [doneProject], invalid: 0, prefsHealth: 'ok',
  adapterFailures: [], prs: [], prDegraded: null,
}

const table = () => renderTable(board, { color: false, nowMs: NOW, all: false })

/** The word a face is expected to use for one session, per session-status.ts. */
const expectedLabel = (s: SessionState) =>
  isUnearnedClaim(s) ? UNEARNED_LABEL : ({
    busy: '執行中', done: '跑完了', idle: '等輸入', ended: '已結束', crashed: '已中斷',
  })[statusOf(s, NOW)]

const lineWith = (text: string, id: string) =>
  text.split('\n').find((l) => l.includes(id)) ?? ''

test('helm status 的摘要用的詞跟 helm sessions 一致', () => {
  // 實際發生過：摘要寫「已結束 142」，其中 5 個在 helm sessions 是「沒有動靜」。
  const summary = table().split('\n').find((l) => l.includes('個專案')) ?? ''
  const expected = new Map<string, number>()
  for (const session of SESSIONS) {
    const w = expectedLabel(session)
    expected.set(w, (expected.get(w) ?? 0) + 1)
  }
  for (const [word, n] of expected) {
    assert.match(summary, new RegExp(`${word} ${n}(?!\\d)`), `摘要少了「${word} ${n}」：${summary}`)
  }
})

test('helm status 不畫任務狀態', () => {
  // 這條守的是「helm status 不畫任務狀態」。render/table.ts 是一個專案一列的整案
  // （見該檔開頭的說明），task status 是單一 session 的判斷，塞進整案列會是哪個
  // session 的？SESSIONS 裡已經有帶 taskStatus 的 session（taskdone / taskprog /
  // taskblok），沒有守住的話這裡不會發現。
  const t = table()
  assert.doesNotMatch(t, /任務/, `helm status 不該畫任務狀態：${t}`)
})

test('沒有中斷時，兩個面都說「跑完了」而不是「在跑」', () => {
  const t = renderTable(doneBoard, { color: false, nowMs: NOW, all: false })
  const s = renderSessions(doneProject, { color: false, nowMs: NOW, all: false })

  for (const session of DONE_SESSIONS.filter((sess) => sess.sessionId.startsWith('d'))) {
    const inSessions = lineWith(s, session.sessionId)
    assert.notEqual(inSessions, '', `helm sessions 找不到 ${session.sessionId}`)
    assert.ok(inSessions.includes('跑完了'), `helm sessions 對 ${session.sessionId} 沒說「跑完了」：${inSessions}`)
  }

  // done 排在 busy 前面：專案聚合狀態該是「跑完了」，而不是「在跑」。
  const summary = t.split('\n').find((l) => l.includes('個專案')) ?? ''
  assert.match(summary, /跑完了 2/, `helm status 摘要：${summary}`)
})
