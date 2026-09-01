import { test } from 'node:test'
import assert from 'node:assert/strict'
import { discoverCodex, type CodexDeps } from './discover.ts'
import type { RolloutFile } from './scan.ts'
import type { RolloutMeta } from './meta.ts'
import { CODEX_ABANDON_MS } from '../../reconcile/lifecycle.ts'
import type { LiveMarker } from '../../types.ts'

const NOW = Date.UTC(2026, 7, 12, 12, 0, 0)
const SID = '019f40fa-de00-7f01-9f17-23f4771535c1'
const OTHER = '019fc64c-6b8a-7882-8c7b-c019bd18484c'

const file = (over: Partial<RolloutFile> & { rolloutId: string }): RolloutFile => ({
  path: `/r/${over.rolloutId}.jsonl`,
  startedAt: NOW - 3600_000,
  mtimeMs: NOW,
  ...over,
})

/** Records what `scan` was asked for, so the arguments are observable. */
const asked: { dir?: string; sinceMs?: number } = {}

function deps(over: Partial<CodexDeps> = {}): CodexDeps {
  const metas: Record<string, RolloutMeta> = { r1: { sessionId: SID, cwd: '/p/a', isExec: false } }
  return {
    scan: (dir, sinceMs) => {
      asked.dir = dir
      asked.sinceMs = sinceMs
      return { files: [file({ rolloutId: 'r1' })], unreadable: [] }
    },
    meta: (f) => metas[f.rolloutId] ?? null,
    liveCwds: () => new Set<string>(),
    // 預設 unknown＝退回計時器，所以既有斷言的意思不變。
    ending: () => 'unknown',
    // 預設沒有 marker，所以既有斷言（改動之前寫的那些）的意思不變：
    // 兩層判定退回純推論那一層。
    readLive: () => null,
    flush: () => {},
    ...over,
  }
}

const run = (d: Partial<CodexDeps> = {}) =>
  discoverCodex({ sessionsDir: '/s', cacheFile: '/c', windowDays: 14, nowMs: NOW, liveDir: '/live' }, deps(d))

test('一個 rollout 變成一個 session', () => {
  const { sessions } = run()
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0]?.sessionId, SID)
  assert.equal(sessions[0]?.cwd, '/p/a')
  assert.equal(sessions[0]?.adapterId, 'codex')
})

test('同一個 session 的多個 rollout 合併成一行', () => {
  // 實測：192 個檔案只有 86 個 session，最多的一個橫跨 33 個檔。
  // 照檔案畫的話那個專案會出現 33 行同一個 session。
  const files = [
    file({ rolloutId: 'r1', startedAt: NOW - 7200_000, mtimeMs: NOW - 3600_000 }),
    file({ rolloutId: 'r2', startedAt: NOW - 3600_000, mtimeMs: NOW - 60_000 }),
    file({ rolloutId: 'r3', startedAt: NOW - 1800_000, mtimeMs: NOW }),
  ]
  const { sessions } = run({
    scan: () => ({ files, unreadable: [] }),
    meta: () => ({ sessionId: SID, cwd: '/p/a', isExec: false }),
  })
  assert.equal(sessions.length, 1, '三個檔案是同一個 session')
  const s = sessions[0]
  assert.equal(s?.startedAt, NOW - 7200_000, '開始時間取最早的')
  assert.equal(s?.updatedAt, NOW, '更新時間取最新的')
  assert.equal(s?.transcriptPath, '/r/r3.jsonl', 'transcript 指向最新的那個檔')
  assert.equal(s?.transcriptMtimeMs, NOW)
})

test('不同 session 各自成行', () => {
  const { sessions } = run({
    scan: () => ({ files: [file({ rolloutId: 'r1' }), file({ rolloutId: 'r2' })], unreadable: [] }),
    meta: (f) => ({ sessionId: f.rolloutId === 'r1' ? SID : OTHER, cwd: '/p/a', isExec: false }),
  })
  assert.equal(sessions.length, 2)
})

test('nativeStatus 一律 null —— Codex 沒有 hook，沒有 busy/idle 之分', () => {
  // 偽造一個「執行中」比留白更糟：看板會宣稱它知道一件無從得知的事。
  assert.equal(run().sessions[0]?.nativeStatus, null)
})

test('pid 一律 null —— Codex 沒有 PID 註冊表', () => {
  const s = run().sessions[0]
  assert.equal(s?.pid, null)
  assert.equal(s?.procStart, null)
})

test('讀不出 meta 的檔案計入 invalid，不是靜默消失', () => {
  const { sessions, invalid } = run({
    scan: () => ({ files: [file({ rolloutId: 'r1' }), file({ rolloutId: 'bad' })], unreadable: [] }),
    meta: (f) => (f.rolloutId === 'bad' ? null : { sessionId: SID, cwd: '/p/a', isExec: false }),
  })
  assert.equal(sessions.length, 1)
  assert.equal(invalid, 1, '看板要說得出「有一筆讀不到」')
})

test('cwd 有 codex 行程時判為 running', () => {
  const { sessions } = run({ liveCwds: () => new Set(['/p/a']) })
  assert.equal(sessions[0]?.lifecycle, 'running')
  assert.equal(sessions[0]?.lifecycleConfidence, 'low')
})

test('沒有行程且超過 30 分鐘沒動靜時判為 crashed', () => {
  const { sessions } = run({
    scan: () => ({ files: [file({ rolloutId: 'r1', mtimeMs: NOW - 31 * 60_000 })], unreadable: [] }),
  })
  assert.equal(sessions[0]?.lifecycle, 'crashed')
})

test('live 一律 null —— 那是 hook 的產物，Codex 沒有', () => {
  assert.equal(run().sessions[0]?.live, null)
})

test('掃描完一定 flush 快取，即使沒有任何 session', () => {
  let flushed = 0
  run({ scan: () => ({ files: [], unreadable: [] }), flush: () => { flushed++ } })
  assert.equal(flushed, 1)
})

test('scan 丟例外時回空結果，不讓整個看板掛掉', () => {
  const { sessions, invalid } = run({
    scan: () => { throw new Error('boom') },
  })
  assert.deepEqual(sessions, [])
  assert.equal(invalid, 0)
})

test('沒有任何 session 時不查行程 —— 省一次 spawn', () => {
  // pgrep 在沒有 codex 在跑時也要 35.7 ms，佔 200ms 契約的 18%。
  // 沒裝 Codex 的人不該付這筆錢。
  let queried = 0
  run({ scan: () => ({ files: [], unreadable: [] }), liveCwds: () => { queried++; return new Set() } })
  assert.equal(queried, 0)
})

test('全部都是舊 session 時也不查行程', () => {
  // 而且這不只是省成本：一個六天沒動的 session，即使它的 cwd 現在有
  // codex 在跑，那也是別人的行程 —— 把它標成 running 是錯的。
  let queried = 0
  run({
    scan: () => ({ files: [file({ rolloutId: 'r1', mtimeMs: NOW - 5 * 3600_000 })], unreadable: [] }),
    liveCwds: () => { queried++; return new Set(['/p/a']) },
  })
  assert.equal(queried, 0)
})

test('舊 session 不會因為 cwd 現在有 codex 就被說成 running', () => {
  const { sessions } = run({
    scan: () => ({ files: [file({ rolloutId: 'r1', mtimeMs: NOW - 5 * 3600_000 })], unreadable: [] }),
    liveCwds: () => new Set(['/p/a']),
  })
  assert.equal(sessions[0]?.lifecycle, 'crashed', '五小時前的活動不會因為現在有行程就變成執行中')
})

test('有最近活動的 session 時才查行程', () => {
  let queried = 0
  const { sessions } = run({
    scan: () => ({ files: [file({ rolloutId: 'r1', mtimeMs: NOW - 60_000 })], unreadable: [] }),
    liveCwds: () => { queried++; return new Set(['/p/a']) },
  })
  assert.equal(queried, 1)
  assert.equal(sessions[0]?.lifecycle, 'running')
})

test('目錄讀不到時說出是哪一個 —— 靜靜少半個看板是最糟的失敗', () => {
  const r = run({ scan: () => ({ files: [], unreadable: ['/s/2026/08'] }) })
  assert.match(r.failure ?? '', /\/s\/2026\/08/)
})

test('讀得到的部分照常交出來，同時說出讀不到的那些', () => {
  const r = run({
    scan: () => ({ files: [file({ rolloutId: 'r1' })], unreadable: ['/s/locked'] }),
  })
  assert.equal(r.sessions.length, 1)
  assert.match(r.failure ?? '', /locked/)
})

test('沒有讀不到的目錄時不帶 failure', () => {
  assert.equal(run().failure, undefined)
})

test('掃的是 sessionsDir，窗口是 windowDays 天前 —— 這四個參數之前完全不可觀測', () => {
  // 原本的 scan stub 忽略全部參數，於是「掃錯目錄」（永遠 0 個 Codex
  // session）與「窗口從 14 天變 140 天」都不會讓任何測試變紅。
  run()
  assert.equal(asked.dir, '/s')
  assert.equal(asked.sinceMs, NOW - 14 * 86_400_000)
})

test('活動窗口真的會濾掉舊 session', () => {
  const old = file({ rolloutId: 'r1', mtimeMs: NOW - 20 * 86_400_000 })
  const { sessions } = run({ scan: () => ({ files: [old], unreadable: [] }) })
  assert.deepEqual(sessions, [], '20 天前的不該出現在 14 天的窗口裡')
})

test('釘選的專案不受窗口約束（規格 §7）—— Codex 這邊之前一行測試都沒有', () => {
  // status.test.ts 有一條註解說「那條例外會變死碼」，但只防到了
  // Claude Code 那半邊。使用者釘選的 Codex 專案超過 14 天沒動就默默消失。
  const old = file({ rolloutId: 'r1', mtimeMs: NOW - 90 * 86_400_000 })
  const { sessions } = discoverCodex(
    { sessionsDir: '/s', cacheFile: '/c', windowDays: 14, nowMs: NOW, liveDir: '/live', alwaysInclude: ['/p/a'] },
    deps({ scan: (dir, sinceMs) => { asked.sinceMs = sinceMs; return { files: [old], unreadable: [] } } }),
  )
  assert.equal(sessions.length, 1, '釘選的要留下')
  assert.equal(asked.sinceMs, 0, '有釘選時掃描要看到更早的檔案')
})

test('沒有釘選任何東西時，掃描不會白掃整個歷史', () => {
  run()
  assert.equal(asked.sinceMs, NOW - 14 * 86_400_000)
})

test('kind 是 interactive —— 那是看板用來分辨背景任務的欄位', () => {
  assert.equal(run().sessions[0]?.kind, 'interactive')
})

test('結尾是完成事件的 session 不會被叫做中斷', () => {
  const { sessions } = run({
    scan: () => ({ files: [file({ rolloutId: 'r1', mtimeMs: NOW - 90 * 60_000 })], unreadable: [] }),
    ending: () => 'finished',
  })
  assert.equal(sessions[0]?.lifecycle, 'ended_clean')
})

test('結尾在半途且久無動靜才是中斷', () => {
  const { sessions } = run({
    scan: () => ({ files: [file({ rolloutId: 'r1', mtimeMs: NOW - 90 * 60_000 })], unreadable: [] }),
    ending: () => 'midflight',
  })
  assert.equal(sessions[0]?.lifecycle, 'crashed')
})

test('有行程在跑時根本不去讀檔尾 —— 那是一次沒必要的 I/O', () => {
  let reads = 0
  const { sessions } = run({
    liveCwds: () => new Set(['/p/a']),
    ending: () => {
      reads++
      return 'midflight'
    },
  })
  assert.equal(sessions[0]?.lifecycle, 'running')
  assert.equal(reads, 0, '有行程就是在跑，不需要問結尾')
})

test('讀檔尾讀的是最新的那個 rollout，不是隨便一個', () => {
  // 一個 session 橫跨多個檔案（實測最多 33 個），舊檔的結尾說明不了現在。
  const asked: string[] = []
  run({
    scan: () => ({
      files: [
        file({ rolloutId: 'old', mtimeMs: NOW - 5 * 3600_000 }),
        file({ rolloutId: 'new', mtimeMs: NOW - 90 * 60_000 }),
      ],
      unreadable: [],
    }),
    meta: () => ({ sessionId: SID, cwd: '/p/a', isExec: false }),
    ending: (p) => {
      asked.push(p)
      return 'finished'
    },
  })
  assert.deepEqual(asked, ['/r/new.jsonl'], asked.join(','))
})

test('被中止的 exec session 不會被判成中斷', () => {
  const { sessions } = run({
    scan: () => ({ files: [file({ rolloutId: 'r1', mtimeMs: NOW - 43 * 60_000 })], unreadable: [] }),
    meta: () => ({ sessionId: SID, cwd: '/p/a', isExec: true }),
    ending: () => 'midflight',
  })
  assert.equal(sessions[0]?.lifecycle, 'ended_clean')
})

test('互動式的 session 停在半途照樣是中斷', () => {
  const { sessions } = run({
    scan: () => ({ files: [file({ rolloutId: 'r1', mtimeMs: NOW - 43 * 60_000 })], unreadable: [] }),
    meta: () => ({ sessionId: SID, cwd: '/p/a', isExec: false }),
    ending: () => 'midflight',
  })
  assert.equal(sessions[0]?.lifecycle, 'crashed')
})

/** 造一個 marker，欄位比照 Task 2 之後的 LiveMarker。 */
function marker(over: Partial<LiveMarker> = {}): LiveMarker {
  return {
    sessionId: SID, ts: 0, toolName: '', summary: '',
    adapter: 'codex', kind: 'running', transcriptPath: '', lastMessage: '',
    degraded: false, ...over,
  }
}

test('有 running 的 marker 時是高信心的執行中，而且 nativeStatus 是 busy', () => {
  const { sessions } = run({
    readLive: () => marker({ kind: 'running', toolName: 'Bash', summary: 'npm test', ts: NOW - 1_000 }),
  })
  const s = sessions[0]
  assert.equal(s?.lifecycle, 'running')
  assert.equal(s?.lifecycleConfidence, 'high')
  assert.equal(s?.nativeStatus, 'busy')
  assert.equal(s?.live?.summary, 'npm test')
})

test('有 stopped 的 marker 而且那個 cwd 底下有 codex 時仍然是執行中，nativeStatus 是 idle', () => {
  // Codex 的 Stop 是一個 turn 結束不是 session 結束（規格 §2.8）：那個
  // session 還開著，只是在等使用者。
  const { sessions } = run({
    liveCwds: () => new Set(['/p/a']),
    readLive: () => marker({ kind: 'stopped', lastMessage: '做完了', ts: NOW - 1_000 }),
  })
  const s = sessions[0]
  assert.equal(s?.lifecycle, 'running')
  assert.equal(s?.lifecycleConfidence, 'high')
  assert.equal(s?.nativeStatus, 'idle')
})

test('stopped 的 marker 填得出 idleSince，那是 done 狀態的依據', () => {
  const stoppedAt = NOW - 5_000
  const { sessions } = run({
    liveCwds: () => new Set(['/p/a']),
    readLive: () => marker({ kind: 'stopped', ts: stoppedAt }),
  })
  assert.equal(sessions[0]?.idleSince, stoppedAt)
})

test('stopped 的 marker 在那個 cwd 一個 codex 都沒有時不採信，退回推論層', () => {
  // 使用者的 turn 跑完（寫下 Stop marker），三十秒後把那個 Codex 視窗關掉。
  // SessionEnd 不觸發（規格 §2.8），所以那份 marker 會新鮮 30 分鐘，而 helm
  // 會用高信心說它還開著在等你。行程表這個負向訊號是現成的：那個 cwd 底下
  // 一個 codex 都沒有，這個 session 就一定不在跑。
  const { sessions } = run({
    liveCwds: () => new Set<string>(),
    ending: () => 'finished',
    readLive: () => marker({ kind: 'stopped', ts: NOW - 30_000 }),
  })
  const s = sessions[0]
  assert.equal(s?.lifecycleConfidence, 'low')
  assert.equal(s?.lifecycle, 'ended_clean', '退回推論層之後與這次改動之前逐項相同')
  assert.equal(s?.live, null)
  assert.equal(s?.nativeStatus, null)
  assert.equal(s?.idleSince, null, '沒有要宣稱它跑完在等你，就不能填 done 的依據')
})

test('running 的 marker 不需要行程表背書', () => {
  // 那種 marker 說的是「此刻正在跑某個工具」，而 pgrep 會輸給一個剛啟動或
  // 剛換過 cwd 的行程。窗口（CODEX_ABANDON_MS）已經在管它會不會過期。
  const { sessions } = run({
    liveCwds: () => new Set<string>(),
    readLive: () => marker({ kind: 'running', ts: NOW - 1_000 }),
  })
  const s = sessions[0]
  assert.equal(s?.lifecycle, 'running')
  assert.equal(s?.lifecycleConfidence, 'high')
})

test('有新鮮 marker 但 mtime 落在窗口外時，仍然會去問行程表', () => {
  // 這是「stopped 要行程表背書」的陷阱：`recent` 只看 mtime 的話，一個
  // 「marker 比最後一次寫檔還新」的 session 會因為我們根本沒問行程表而被
  // 否決，等於每個那樣的 marker 都被判死。
  let queried = 0
  const { sessions } = run({
    scan: () => ({ files: [file({ rolloutId: 'r1', mtimeMs: NOW - CODEX_ABANDON_MS - 60_000 })], unreadable: [] }),
    liveCwds: () => { queried++; return new Set(['/p/a']) },
    readLive: () => marker({ kind: 'stopped', ts: NOW - 1_000 }),
  })
  assert.equal(queried, 1, '有新鮮 marker 就要去問行程表')
  const s = sessions[0]
  assert.equal(s?.lifecycle, 'running')
  assert.equal(s?.lifecycleConfidence, 'high')
})

test('完全沒有 marker 時，行程表照舊只在有新鮮活動時才問', () => {
  // 上一條加進去的條件不能把省下 35.7 ms 那個行為弄丟。
  let queried = 0
  run({
    scan: () => ({ files: [file({ rolloutId: 'r1', mtimeMs: NOW - 5 * 3600_000 })], unreadable: [] }),
    liveCwds: () => { queried++; return new Set<string>() },
    readLive: () => null,
  })
  assert.equal(queried, 0)
})

test('marker 太舊時不會害我們多問一次行程表', () => {
  // 過期的 marker 在 usableMarker 就被擋掉，所以它不算「最近有動靜」。
  let queried = 0
  run({
    scan: () => ({ files: [file({ rolloutId: 'r1', mtimeMs: NOW - 5 * 3600_000 })], unreadable: [] }),
    liveCwds: () => { queried++; return new Set<string>() },
    readLive: () => marker({ kind: 'stopped', ts: NOW - CODEX_ABANDON_MS - 1 }),
  })
  assert.equal(queried, 0)
})

test('running 的 marker 不填 idleSince，它還沒閒下來', () => {
  const { sessions } = run({ readLive: () => marker({ kind: 'running', ts: NOW - 1_000 }) })
  assert.equal(sessions[0]?.idleSince, null)
})

test('marker 太舊時不採信，退回原本的推論', () => {
  // SessionEnd 不觸發（規格 §2.8），所以一個被 kill 掉的 session 會留下
  // 一個永遠不再更新的 running marker。超過窗口就不能再拿它當證據。
  const { sessions } = run({ readLive: () => marker({ kind: 'running', ts: NOW - CODEX_ABANDON_MS - 1 }) })
  assert.equal(sessions[0]?.lifecycleConfidence, 'low')
})

test('degraded 的 marker 不採信，退回原本的推論', () => {
  const { sessions } = run({ readLive: () => marker({ degraded: true, ts: NOW - 1_000 }) })
  assert.equal(sessions[0]?.lifecycleConfidence, 'low')
})

test('別家寫的 marker 不採信', () => {
  // session id 空間不會撞，但這是免費的防線：一個 adapter 欄位對不上的
  // marker 表示某個假設壞了，那時候閉嘴比猜測好。
  const { sessions } = run({ readLive: () => marker({ adapter: 'claude-code', ts: NOW - 1_000 }) })
  assert.equal(sessions[0]?.lifecycleConfidence, 'low')
})

test('沒有 marker 時每一個欄位都與這次改動之前相同', () => {
  const { sessions } = run({ readLive: () => null })
  const s = sessions[0]
  assert.equal(s?.live, null)
  assert.equal(s?.nativeStatus, null)
  assert.equal(s?.idleSince, null)
  assert.equal(s?.lifecycleConfidence, 'low')
})
