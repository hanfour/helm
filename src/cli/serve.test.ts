import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { request, type Server } from 'node:http'
import { NO_PR_REFRESH, runServe, serveBoard } from './serve.ts'
import { readServeRecord } from '../serve/record.ts'
import { API_PATH } from '../serve/config.ts'
import { spawnPrRefresh } from '../remote/spawn.ts'
import { resolvePaths } from '../paths.ts'
import type { Board } from '../board.ts'

function tmp(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync('/private/var/tmp/helm-serve-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const BOARD: Board = {
  projects: [], invalid: 0, prefsHealth: 'ok', adapterFailures: [], prs: [], prDegraded: null,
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
