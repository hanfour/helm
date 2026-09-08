import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { request, type Server } from 'node:http'
import { NO_PR_REFRESH, runServe, serveBoard } from './serve.ts'
import { readServeRecord } from '../serve/record.ts'
import { API_PATH } from '../serve/config.ts'
import { spawnPrRefresh } from '../remote/spawn.ts'
import { resolvePaths } from '../paths.ts'
import type { Board } from '../board.ts'
import type { SessionState } from '../types.ts'

function tmp(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync('/private/var/tmp/helm-serve-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const BOARD: Board = {
  projects: [], invalid: 0, prefsHealth: 'ok', adapterFailures: [], prs: [], prDegraded: null,
}

/**
 * 一份每個維度都不一樣的 board，給規格 §12 那條交叉比對用。
 *
 * 每個欄位都給不同的值：兩個 session 的 lifecycle、confidence、nativeStatus、
 * origin、updatedAt、live 與 taskStatus 全部不同。都填同一個值的話，一份手抄
 * 的組裝把欄位對錯了照樣會深等成功，那條測試就等於沒測。
 */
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
    transcriptMtimeMs: 2_100,
    idleSince: null,
    lifecycle: 'running',
    lifecycleConfidence: 'high',
    live: {
      sessionId: 'abc-123', ts: 1_900, toolName: 'Bash', summary: 'npm test',
      adapter: 'claude-code', kind: 'running', transcriptPath: '', lastMessage: '', degraded: false,
    },
    taskStatus: 'in_progress',
    ...over,
  }
}

const RICH_BOARD: Board = {
  projects: [
    {
      path: '/Users/someone/work/proj',
      name: 'proj',
      pinned: true,
      lastActivityMs: 2_500,
      aggregateStatus: 'busy',
      sessionCount: 1,
      sessions: [session()],
    },
    {
      path: '/Users/someone/work/other',
      name: 'other',
      pinned: false,
      lastActivityMs: 3_500,
      aggregateStatus: null,
      sessionCount: 1,
      sessions: [session({
        sessionId: 'def-456',
        cwd: '/Users/someone/work/other',
        pid: null,
        name: '',
        origin: 'programmatic',
        nativeStatus: 'idle',
        updatedAt: 3_400,
        lifecycle: 'crashed',
        lifecycleConfidence: 'low',
        live: null,
        taskStatus: null,
      })],
    },
  ],
  invalid: 3,
  prefsHealth: 'quarantined',
  adapterFailures: ['codex: EACCES'],
  prs: [],
  prDegraded: null,
}

/** 兩條路由各自呼叫一次 `Date.now()`，那個欄位本來就不會相等。 */
function withoutGeneratedAt(payload: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...payload }
  delete copy['generatedAt']
  return copy
}

function capture(): { out: string[]; err: string[] } {
  return { out: [], err: [] }
}

test('拿不到 Tailscale 位址時回 1 並說出下一步', async (t) => {
  const home = tmp(t)
  const io = capture()
  const code = await runServe([], {
    home,
    bind: () => ({ kind: 'failed', reason: '沒登入', nextStep: '跑 tailscale status' }),
    board: () => BOARD,
    write: (s) => io.out.push(s),
    writeErr: (s) => io.err.push(s),
  })
  assert.equal(code, 1)
  const err = io.err.join('')
  assert.match(err, /沒登入/)
  assert.match(err, /tailscale status/)
})

test('拿不到位址時不寫 serve.json', async (t) => {
  const home = tmp(t)
  await runServe([], {
    home,
    bind: () => ({ kind: 'failed', reason: 'x', nextStep: 'y' }),
    board: () => BOARD,
    write: () => {},
    writeErr: () => {},
  })
  assert.equal(readServeRecord(join(home, '.helm', 'serve.json')), null)
})

test('綁定成功時寫 serve.json 並印出手機要開的網址', async (t) => {
  const home = tmp(t)
  const io = capture()
  const stop = await runServeForTest(home, io)
  t.after(stop)
  const rec = readServeRecord(join(home, '.helm', 'serve.json'))
  assert.notEqual(rec, null)
  assert.equal(rec?.address, '127.0.0.1')
  assert.equal(rec?.host, 'TESTBOX')
  assert.equal(rec?.pid, process.pid)
  assert.match(io.out.join(''), /http:\/\/127\.0\.0\.1:/)
})

test('起起來之後真的回得了 API', async (t) => {
  const home = tmp(t)
  const io = capture()
  const stop = await runServeForTest(home, io)
  t.after(stop)
  const rec = readServeRecord(join(home, '.helm', 'serve.json'))
  const r = await fetch(`http://127.0.0.1:${rec?.port}${API_PATH}`)
  assert.equal(r.status, 200)
  assert.equal((await r.json() as { host: string }).host, 'TESTBOX')
})

test('真的跑起來的服務會擋掉 Host 不對的請求', async (t) => {
  // Host 檢查是 DNS rebinding 的唯一防線，所以要驗它在真的 `helm serve` 起的
  // 那個 server 上生效，不只在 createHelmServer 的單元測試裡。
  const home = tmp(t)
  const io = capture()
  const stop = await runServeForTest(home, io)
  t.after(stop)
  const rec = readServeRecord(join(home, '.helm', 'serve.json'))
  const status = await new Promise<number>((resolve, reject) => {
    // 不能用 fetch：undici 會忽略覆寫 `host` 的嘗試，送出去的仍是真的位址。
    const req = request({
      hostname: '127.0.0.1', port: rec?.port, path: API_PATH, method: 'GET',
      headers: { host: 'evil.example.com' },
    }, (res) => { res.resume(); resolve(res.statusCode ?? 0) })
    req.on('error', reject)
    req.end()
  })
  assert.equal(status, 403)
})

test('listen 成功後 server 真的發生錯誤會寫進 writeErr，不會被靜默吞掉', async (t) => {
  // brief 給的 runServe 用 `server.once('error', reject)` 只處理啟動期的失敗；
  // listen 成功後那個 listener 若沒被換掉，之後真的發生的執行期錯誤會去
  // reject 一個早就 resolve 掉的 Promise，等於錯誤被靜默吞掉。這條測試釘住
  // 「listen 成功後必須換上執行期的 handler」這件事。
  const home = tmp(t)
  const io = capture()
  const servers: Server[] = []
  const stops: Array<() => Promise<void>> = []
  await runServe([], {
    home,
    port: 0,
    bind: () => ({ kind: 'ok', address: '127.0.0.1', hostName: 'TESTBOX' }),
    board: () => BOARD,
    write: (s) => io.out.push(s),
    writeErr: (s) => io.err.push(s),
    onListening: (stop, server) => { stops.push(stop); servers.push(server) },
  })
  t.after(async () => { for (const stop of stops) await stop() })

  servers[0]?.emit('error', new Error('模擬執行期錯誤'))

  assert.match(io.err.join(''), /模擬執行期錯誤/)
})

test('不吃參數：未知參數要回一行錯誤，不是照常起在 7391', async (t) => {
  // `helm serve --port 8080` 被靜默吃掉，使用者以為換了 port，實際沒有。
  const home = tmp(t)
  const io = capture()
  let bound = false
  const code = await runServe(['--port', '8080'], {
    home,
    bind: () => { bound = true; return { kind: 'ok', address: '127.0.0.1', hostName: 'TESTBOX' } },
    board: () => BOARD,
    write: (s) => io.out.push(s),
    writeErr: (s) => io.err.push(s),
  })
  assert.notEqual(code, 0)
  assert.equal(bound, false, '參數不對就不該連 Tailscale 都去問')
  assert.match(io.err.join(''), /--port 8080/)
  assert.match(io.err.join(''), /helm help/)
})

test('--help 也不會被靜默吃掉', async (t) => {
  const io = capture()
  const code = await runServe(['--help'], {
    home: tmp(t),
    bind: () => ({ kind: 'ok', address: '127.0.0.1', hostName: 'TESTBOX' }),
    board: () => BOARD,
    write: (s) => io.out.push(s),
    writeErr: (s) => io.err.push(s),
  })
  assert.notEqual(code, 0)
  assert.match(io.err.join(''), /helm help/)
})

test('serve 的 board 不 fork PR 更新 —— 這份 payload 根本不帶 prs', async (t) => {
  // 頻率被 lock 與 attempt 檔壓著，不會失控，但觸發者是一個遠端請求，
  // 而這是一個 24 小時常駐的行程。
  const calls: unknown[][] = []
  const fake = ((...args: unknown[]) => {
    calls.push(args)
    // 真的呼叫它一次：collectStatus 在快取過期時就是這樣呼叫的。
    ;(args[3] as () => void)()
    return BOARD
  }) as never
  serveBoard(resolvePaths({ home: tmp(t) }), fake)
  const refresh = calls[0]?.[3]
  assert.equal(refresh, NO_PR_REFRESH)
  assert.notEqual(refresh, spawnPrRefresh, '不能是真的那一個')
})

/**
 * 起一個真的在聽的 serve，綁 127.0.0.1 與隨機 port，回傳關閉函式。
 *
 * port 傳 0 讓作業系統挑：測試固定用 7391 的話，本機真的跑著 helm serve 時
 * 整組測試會失敗，而失敗原因看起來會像程式壞了。
 */
async function runServeForTest(home: string, io: { out: string[]; err: string[] }) {
  // 用陣列而不是 `let stop: Fn | null`：TypeScript 不會為 callback 裡的賦值
  // 做 narrowing，之後的 `stop !== null` 會被判成永遠為 false 而報錯。
  const stops: Array<() => Promise<void>> = []
  await runServe([], {
    home,
    port: 0,
    bind: () => ({ kind: 'ok', address: '127.0.0.1', hostName: 'TESTBOX' }),
    board: () => BOARD,
    write: (s) => io.out.push(s),
    writeErr: (s) => io.err.push(s),
    onListening: (stop) => { stops.push(stop) },
  })
  return async () => { for (const stop of stops) await stop() }
}

/** 這個檔案既有的 `tmp(t)` 與 `BOARD`，加上一個算 base URL 的小工具。 */
function baseOf(server: Server): string {
  const addr = server.address()
  return `http://127.0.0.1:${typeof addr === 'object' && addr !== null ? addr.port : 0}`
}

/**
 * 起一個帶 `fleet` 路由的 serve，回傳 base URL。
 *
 * `onListening` 故意不是 async：`runServe` 呼叫它之後不會等它，只會立刻
 * `return 0`（見 `runServe` 尾端）。如果把斷言放進一個 async 的 onListening
 * 裡，斷言失敗會變成一個沒人接的 rejected promise，而伺服器沒有機會被關掉，
 * 那個 listening socket 會讓 `node --test` 的這個檔案永遠不結束（`--test-
 * timeout=0`）。跟既有的 `runServeForTest` 用同一個模式：這裡只接手
 * server，實際發請求與斷言留在 test body 裡，用 `t.after` 保證一定關得掉。
 */
async function startFleetServe(
  t: { after: (fn: () => void | Promise<void>) => void },
  home: string,
  overrides: Parameters<typeof runServe>[1] = {},
): Promise<string> {
  const stops: Array<() => Promise<void>> = []
  let server: Server | undefined
  const code = await runServe([], {
    home,
    port: 0,
    bind: () => ({ kind: 'ok', address: '127.0.0.1', hostName: 'h4' }),
    board: () => BOARD,
    write: () => {},
    writeErr: () => {},
    ...overrides,
    onListening: (stop, srv) => { stops.push(stop); server = srv },
  })
  t.after(async () => { for (const stop of stops) await stop() })
  assert.equal(code, 0)
  if (server === undefined) throw new Error('onListening 沒被呼叫到，server 沒起來')
  return baseOf(server)
}

/**
 * 等到 `check` 回傳 true，或是超過時限就丟例外。
 *
 * 背景抓取多快落地取決於機器當下的負荷，固定的 `setTimeout(20)` 在整組
 * 測試套件一起跑、CPU 被大量平行的測試檔案瓜分時不保證來得及；輪詢才不會
 * 因為單純跑得比較忙就假性失敗。
 */
async function waitUntil(check: () => Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await check()) return
    if (Date.now() > deadline) throw new Error(`等過 ${timeoutMs}ms 條件仍未成立`)
    await new Promise((r) => setTimeout(r, 5))
  }
}

const PEER_PAYLOAD = {
  host: 'mac-mini', generatedAt: 0, projects: [],
  adapterFailures: [], invalid: 0, prefsHealth: 'ok' as const,
}

test('wait=1 時等本輪抓取完成才回應', async (t) => {
  const home = tmp(t)
  mkdirSync(join(home, '.helm'), { recursive: true })
  writeFileSync(join(home, '.helm', 'peers.json'),
    JSON.stringify({ peers: [{ name: 'mac-mini', address: '100.64.0.9' }] }), 'utf8')

  const releases: Array<() => void> = []
  const base = await startFleetServe(t, home, {
    peerFetch: () => new Promise((resolve) => {
      releases.push(() => resolve({ kind: 'ok', payload: PEER_PAYLOAD }))
    }),
  })
  let answered = false
  const done = fetch(`${base}/api/fleet?wait=1`, { signal: AbortSignal.timeout(5_000) }).then(async (r) => {
    answered = true
    assert.equal(r.status, 200)
    return r.json() as Promise<{ machines: Array<{ self: boolean; state: string }> }>
  })
  try {
    await waitUntil(async () => releases.length === 1)
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(answered, false, '還沒放行就回應了，表示沒有等')
  } finally {
    for (const release of releases) release()
  }
  const body = await done
  assert.equal(body.machines.find((m) => !m.self)?.state, 'ok')
})

test('不帶 wait 時不等，立刻回手上那份', async (t) => {
  const home = tmp(t)
  mkdirSync(join(home, '.helm'), { recursive: true })
  writeFileSync(join(home, '.helm', 'peers.json'),
    JSON.stringify({ peers: [{ name: 'mac-mini', address: '100.64.0.9' }] }), 'utf8')

  const base = await startFleetServe(t, home, { peerFetch: () => new Promise(() => {}) })
  const r = await fetch(`${base}/api/fleet`, { signal: AbortSignal.timeout(5_000) })
  assert.equal(r.status, 200)
  const body = await r.json() as { machines: Array<{ self: boolean; state: string; lastOkAt: number | null }> }
  const peer = body.machines.find((m) => !m.self)
  assert.equal(peer?.state, 'unreachable')
  assert.equal(peer?.lastOkAt, null)
})

test('等完之後才取時間與收集本機資料，不是等待前那份', async (t) => {
  const home = tmp(t)
  mkdirSync(join(home, '.helm'), { recursive: true })
  writeFileSync(join(home, '.helm', 'peers.json'),
    JSON.stringify({ peers: [{ name: 'mac-mini', address: '100.64.0.9' }] }), 'utf8')

  const releases: Array<() => void> = []
  const collectedAt: number[] = []
  const base = await startFleetServe(t, home, {
    board: () => { collectedAt.push(Date.now()); return BOARD },
    peerFetch: () => new Promise((resolve) => {
      releases.push(() => resolve({ kind: 'ok', payload: PEER_PAYLOAD }))
    }),
  })
  const done = fetch(`${base}/api/fleet?wait=1`, { signal: AbortSignal.timeout(5_000) })
    .then((r) => r.json() as Promise<{ generatedAt: number }>)
  let releasedAt: number
  try {
    await waitUntil(async () => releases.length === 1)
    // 確保放行時間晚於請求開始，避免毫秒精度讓等待前取時間的錯誤通過。
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.deepEqual(collectedAt, [], '等待完成前不該收集本機資料')
    releasedAt = Date.now()
  } finally {
    for (const release of releases) release()
  }
  assert.ok((await done).generatedAt >= releasedAt, '回應的 generatedAt 早於放行時間')
  assert.equal(collectedAt.length, 1)
  assert.ok(collectedAt[0]! >= releasedAt, '本機資料在等待前就收集了')
})

test('/api/fleet 回合併後的形狀', async (t) => {
  const base = await startFleetServe(t, tmp(t))
  const r = await fetch(`${base}/api/fleet`)
  assert.equal(r.status, 200)
  const body = await r.json() as { machines: Array<{ name: string; self: boolean; state: string }> }
  assert.equal(body.machines.length, 1)
  assert.equal(body.machines[0]?.name, 'h4')
  assert.equal(body.machines[0]?.self, true)
  assert.equal(body.machines[0]?.state, 'ok')
})

test('本機算不出來時 /api/fleet 仍然回 200，那一組標成 error', async (t) => {
  const base = await startFleetServe(t, tmp(t), { board: () => { throw new Error('算不出來') } })
  // 一台算不出來不該讓整個頁面沒東西。`/api/sessions` 仍然回 500，
  // 因為問那條的是另一台機器，它需要分辨這兩件事。
  const fleet = await fetch(`${base}/api/fleet`)
  assert.equal(fleet.status, 200)
  const body = await fleet.json() as { machines: Array<{ state: string; error: string | null }> }
  assert.equal(body.machines[0]?.state, 'error')
  assert.match(body.machines[0]?.error ?? '', /算不出來/)

  const sessions = await fetch(`${base}${API_PATH}`)
  assert.equal(sessions.status, 500)
})

test('設定檔裡的機器會被問，結果出現在 /api/fleet', async (t) => {
  const home = tmp(t)
  mkdirSync(join(home, '.helm'), { recursive: true })
  writeFileSync(
    join(home, '.helm', 'peers.json'),
    JSON.stringify({ peers: [{ name: 'mac-mini', address: '100.64.0.9' }] }),
    'utf8',
  )
  const base = await startFleetServe(t, home, {
    peerFetch: () => Promise.resolve({ kind: 'unreachable', reason: '連不上' }),
  })
  // 第一次請求時背景抓取還沒回來，那台會是「還沒問到」。
  await fetch(`${base}/api/fleet`)
  let body: { machines: Array<{ name: string; state: string; error: string | null }> } | undefined
  await waitUntil(async () => {
    const r = await fetch(`${base}/api/fleet`)
    body = await r.json() as typeof body
    return body?.machines[1]?.state === 'unreachable'
  })
  assert.equal(body?.machines.length, 2)
  assert.equal(body?.machines[1]?.name, 'mac-mini')
  assert.equal(body?.machines[1]?.state, 'unreachable')
  assert.equal(body?.machines[1]?.error, '連不上')
})

test('/api/fleet 裡本機那一組與 /api/sessions 回的是同一份，不是第二份手抄的組裝', async (t) => {
  // 規格 §12 的交叉比對。這個專案曾發生過一次：同一個判定被手抄成第二份，
  // 兩個呈現面對同一個 session 說了不同的話。這條測試比較兩條路由的完整
  // 回應，讓第二份組裝一出現就被抓到。
  const base = await startFleetServe(t, tmp(t), { board: () => RICH_BOARD })
  const fleet = await (await fetch(`${base}/api/fleet`)).json() as {
    machines: Array<{ self: boolean; payload: Record<string, unknown> | null }>
  }
  const sessions = await (await fetch(`${base}${API_PATH}`)).json() as Record<string, unknown>

  const mine = fleet.machines[0]
  assert.equal(mine?.self, true)
  const payload = mine?.payload
  assert.notEqual(payload, null)
  if (payload === null || payload === undefined) return

  // 兩份都是空的一樣會深等，所以先確定裡面真的有東西可比。
  assert.equal((payload['projects'] as unknown[]).length, 2)
  assert.deepEqual(payload['projects'], sessions['projects'])
  // `generatedAt` 以外的每個欄位也必須一致：adapterFailures、invalid 與
  // prefsHealth 同樣是「這台機器的狀態」，抄漏一個就會兩邊說不同的話。
  assert.deepEqual(withoutGeneratedAt(payload), withoutGeneratedAt(sessions))
})

test('設定檔壞掉時原因出現在 /api/fleet，本機那一組仍然在', async (t) => {
  const home = tmp(t)
  mkdirSync(join(home, '.helm'), { recursive: true })
  writeFileSync(join(home, '.helm', 'peers.json'), '{"peers":[{"name":"x","address":"192.168.1.1"}]}', 'utf8')
  const base = await startFleetServe(t, home)
  const r = await fetch(`${base}/api/fleet`)
  const body = await r.json() as { machines: unknown[]; peersError: string | null }
  assert.equal(body.machines.length, 1)
  assert.match(body.peersError ?? '', /address/)
})
