import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { z } from 'zod'
import { toPayload, FleetPayloadSchema, type FleetPayload, type FleetSession } from './payload.ts'
import type { StatusInput } from '../session-status.ts'
import type { Board } from '../board.ts'
import type { SessionState } from '../types.ts'
import type { PrefsHealth } from '../projects/prefs.ts'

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
    // 每個維度都是不同的值：全部寫 2_000 的話，「updatedAt 對到 updatedAt」
    // 這條斷言在對到 transcriptMtimeMs 時也會是綠的。
    transcriptMtimeMs: 2_100,
    idleSince: null,
    lifecycle: 'running',
    lifecycleConfidence: 'high',
    live: {
      sessionId: 'abc-123', ts: 1_900, toolName: 'Bash', summary: 'npm test',
      adapter: 'claude-code', kind: 'running', transcriptPath: '', lastMessage: '', degraded: false,
    },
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
      lastActivityMs: 2_500,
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

test('每個欄位都對到 SessionState 的正確來源', () => {
  // 型別檢查抓不到 `id: s.name` 這種打錯（兩個都是 string），而這份映射是
  // P2 跨機器合併時的契約。fixture 裡每個值都刻意不一樣。
  const s = toPayload(board(), 'H4', 0).projects[0]?.sessions[0]
  assert.equal(s?.id, 'abc-123')
  assert.equal(s?.name, 'proj-01')
  assert.equal(s?.origin, 'interactive')
  assert.equal(s?.updatedAt, 2_000)
})

test('專案的名字與釘選狀態也是原樣搬過來', () => {
  const p = toPayload(board(), 'H4', 0).projects[0]
  assert.equal(p?.name, 'proj')
  assert.equal(p?.pinned, false)
  assert.equal(p?.lastActivityMs, 2_500)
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

test('idleSince 原樣搬過來，不重新判定', () => {
  // 手機頁面與終端機都靠這個值算「跑完了」。P2 當初做精簡時把它一起拿掉，
  // 結果頁面在資料層面就無法還原 done 狀態。
  const p = toPayload(board({
    projects: [{
      path: '/Users/someone/work/proj',
      name: 'proj',
      pinned: false,
      lastActivityMs: 2_500,
      aggregateStatus: 'idle',
      sessionCount: 1,
      sessions: [session({ nativeStatus: 'idle', idleSince: 1_234 })],
    }],
  }), 'H4', 0)
  assert.equal(p.projects[0]?.sessions[0]?.idleSince, 1_234)
})

test('沒有 idleSince 時是 null，不是 0 也不是 undefined', () => {
  // 0 是合法的時間戳，undefined 會讓 JSON.stringify 整個欄位消失，
  // 兩者都會讓收到的那一端把「不知道」誤讀成別的意思。
  const p = toPayload(board(), 'H4', 0)
  assert.equal(p.projects[0]?.sessions[0]?.idleSince, null)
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

test('偏好檔的狀態要帶出去 —— 手機是最沒辦法回頭查證的那一個呈現面', () => {
  // 偏好檔被隔離時 pinned 的 14 天豁免會失效、hidden 的專案會冒出來，
  // 手機上的清單就真的與 helm status 不一致。
  for (const health of ['ok', 'quarantined', 'unreadable'] as const) {
    assert.equal(toPayload(board({ prefsHealth: health }), 'H4', 0).prefsHealth, health)
  }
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

test('schema 與手寫的介面沒有走岔', () => {
  // 兩個方向都要：schema 少一個欄位時第一行會失敗，`PrefsHealth` 多一個
  // 值而 schema 沒跟上時第二行會失敗。
  const fromSchema: FleetPayload = {} as z.infer<typeof FleetPayloadSchema>
  const health: z.infer<typeof FleetPayloadSchema>['prefsHealth'] = {} as PrefsHealth
  assert.ok(fromSchema !== undefined || health !== undefined)
})

test('舊版 peer 少了 idleSince 時給 null，不是整份拒絕', () => {
  // mac-mini 上的 helm 是另一次 clone，升級時間差裡它送來的 payload 不會有
  // 這個欄位。整份拒絕的話那台會整個從畫面上消失，比少一個欄位嚴重得多。
  const old = {
    host: 'mac-mini',
    generatedAt: 1,
    projects: [{
      name: 'proj',
      pinned: false,
      lastActivityMs: 0,
      sessions: [{
        id: 'abc-123',
        lifecycle: 'running',
        confidence: 'high',
        name: 'proj-01',
        nativeStatus: 'idle',
        origin: 'interactive',
        updatedAt: 2_000,
        live: null,
        taskStatus: null,
      }],
    }],
    adapterFailures: [],
    invalid: 0,
    prefsHealth: 'ok',
  }
  // assert.ok 會讓 TypeScript 收窄 safeParse 回的聯集，assert.equal(x, true)
  // 不會（實測過）。收窄之後 parsed.data 才不用加問號。
  const parsed = FleetPayloadSchema.safeParse(old)
  assert.ok(parsed.success)
  assert.equal(parsed.data.projects[0]?.sessions[0]?.idleSince, null)
})

test('SessionState 與 FleetSession 都滿足 StatusInput', () => {
  // 型別層級的契約。哪天有人改了其中一邊的欄位名而另一邊沒跟上，
  // npm run typecheck 會在這裡失敗，而不是等 P3b 接線時才發現。
  // 兩個方向都要：少一邊的話那一邊的漂移就沒有人守。
  const fromSession: StatusInput = {} as SessionState
  const fromFleet: StatusInput = {} as FleetSession
  assert.ok(fromSession !== undefined || fromFleet !== undefined)
})
