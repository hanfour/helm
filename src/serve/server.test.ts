import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { request } from 'node:http'
import { createHelmServer, isAllowedHost } from './server.ts'
import { API_PATH, FLEET_PATH } from './config.ts'
import type { Board } from '../board.ts'

function emptyBoard(over: Partial<Board> = {}): Board {
  return { projects: [], invalid: 0, prefsHealth: 'ok', adapterFailures: [], prs: [], prDegraded: null, ...over }
}

type Deps = Parameters<typeof createHelmServer>[0]

/**
 * 起在 127.0.0.1 的隨機 port，回傳 base URL 與關閉函式。
 *
 * `bindAddress` 預設就是測試綁的那個位址，否則每一條測試都會撞上 Host 檢查。
 */
async function start(
  t: { after: (fn: () => void | Promise<void>) => void },
  deps: Omit<Deps, 'bindAddress' | 'fleet'> & { bindAddress?: string; fleet?: Deps['fleet'] },
) {
  const server = createHelmServer({
    bindAddress: '127.0.0.1',
    fleet: () => ({ generatedAt: 0, machines: [], peersError: null }),
    ...deps,
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>((resolve) => { server.close(() => resolve()) }))
  const { port } = server.address() as AddressInfo
  return `http://127.0.0.1:${port}`
}

/**
 * 指定 `Host` 標頭發一個 GET。
 *
 * 不能用 `fetch`：undici 會把 `host` 當成禁止覆寫的標頭直接忽略，實測送出去的
 * 仍然是 `127.0.0.1:<port>`，那樣這幾條測試會全部假綠。
 */
function getWithHost(base: string, path: string, host: string): Promise<{ status: number; body: string }> {
  const url = new URL(path, base)
  return new Promise((resolve, reject) => {
    const req = request(
      { hostname: url.hostname, port: url.port, path: url.pathname, method: 'GET', headers: { host } },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => { body += chunk })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
      },
    )
    req.on('error', reject)
    req.end()
  })
}

test('GET /api/sessions 回 JSON payload', async (t) => {
  const base = await start(t, { board: () => emptyBoard(), hostName: 'H4', now: () => 5_000 })
  const r = await fetch(`${base}${API_PATH}`)
  assert.equal(r.status, 200)
  assert.match(r.headers.get('content-type') ?? '', /application\/json/)
  const body = await r.json() as { host: string; generatedAt: number }
  assert.equal(body.host, 'H4')
  assert.equal(body.generatedAt, 5_000)
})

test('GET / 回 HTML', async (t) => {
  const base = await start(t, { board: () => emptyBoard(), hostName: 'H4', now: () => 0 })
  const r = await fetch(base)
  assert.equal(r.status, 200)
  assert.match(r.headers.get('content-type') ?? '', /text\/html/)
  assert.ok((await r.text()).includes('<!doctype html>'))
})

test('其他路徑回 404', async (t) => {
  const base = await start(t, { board: () => emptyBoard(), hostName: 'H4', now: () => 0 })
  assert.equal((await fetch(`${base}/nope`)).status, 404)
})

test('帶 query string 的 API 路徑仍然命中', async (t) => {
  const base = await start(t, { board: () => emptyBoard(), hostName: 'H4', now: () => 0 })
  assert.equal((await fetch(`${base}${API_PATH}?t=1`)).status, 200)
})

test('POST 回 405，不是 404', async (t) => {
  const base = await start(t, { board: () => emptyBoard(), hostName: 'H4', now: () => 0 })
  assert.equal((await fetch(base, { method: 'POST' })).status, 405)
})

test('每次請求都重新問 board，不是啟動時算一次就固定', async (t) => {
  let calls = 0
  const base = await start(t, { board: () => { calls++; return emptyBoard() }, hostName: 'H4', now: () => 0 })
  await fetch(`${base}${API_PATH}`)
  await fetch(`${base}${API_PATH}`)
  assert.equal(calls, 2)
})

test('board 丟例外時回 500 與原因，不是空清單', async (t) => {
  const base = await start(t, {
    board: () => { throw new Error('磁碟壞了') },
    hostName: 'H4',
    now: () => 0,
  })
  const r = await fetch(`${base}${API_PATH}`)
  assert.equal(r.status, 500)
  assert.match(await r.text(), /磁碟壞了/)
})

test('fleet 丟例外時回 500 與原因，不是空看板', async (t) => {
  // 與上一條「board 丟例外」對稱：這裡是連組出一份 payload 都失敗，跟
  // mergeFleet 把某一台標成 error、整份仍然 200 是兩回事，見 FLEET_PATH 的註解。
  const base = await start(t, {
    board: () => emptyBoard(),
    fleet: () => { throw new Error('看板組不起來') },
    hostName: 'H4',
    now: () => 0,
  })
  const r = await fetch(`${base}${FLEET_PATH}`)
  assert.equal(r.status, 500)
  assert.match(await r.text(), /看板組不起來/)
})

test('/api/fleet 只有 wait=1 會把 true 傳給 fleet', async (t) => {
  const seen: boolean[] = []
  const base = await start(t, {
    board: emptyBoard, hostName: 'h4', now: () => 0,
    fleet: (wait) => { seen.push(wait); return { generatedAt: 0, machines: [], peersError: null } },
  })
  for (const query of ['?wait=1', '', '?wait=0', '?wait=true', '?wait=']) {
    const r = await fetch(`${base}${FLEET_PATH}${query}`)
    assert.equal(r.status, 200)
    await r.json()
  }
  assert.deepEqual(seen, [true, false, false, false, false])
})

test('fleet 回 Promise 時序列化的是它解出來的值，不是空物件', async (t) => {
  const base = await start(t, {
    board: emptyBoard, hostName: 'h4', now: () => 0,
    fleet: () => Promise.resolve({ generatedAt: 7, machines: [], peersError: null }),
  })
  const r = await fetch(`${base}${FLEET_PATH}?wait=1`)
  assert.equal(r.status, 200)
  assert.deepEqual(await r.json(), { generatedAt: 7, machines: [], peersError: null })
})

test('fleet 的 Promise reject 時回 500，行程不掛掉', async (t) => {
  const base = await start(t, {
    board: emptyBoard, hostName: 'h4', now: () => 0,
    fleet: () => Promise.reject(new Error('組不出來')),
  })
  const r = await fetch(`${base}${FLEET_PATH}?wait=1`)
  assert.equal(r.status, 500)
  assert.match(await r.text(), /helm 組不出這份看板：組不出來/u)
  assert.equal((await fetch(`${base}${API_PATH}`)).status, 200)
})

test('頁面路徑不呼叫 board，靜態頁不該被資料錯誤拖垮', async (t) => {
  let calls = 0
  const base = await start(t, {
    board: () => { calls++; throw new Error('壞了') },
    hostName: 'H4',
    now: () => 0,
  })
  assert.equal((await fetch(base)).status, 200)
  assert.equal(calls, 0)
})

test('回應不快取，手機不會拿到舊的一份', async (t) => {
  const base = await start(t, { board: () => emptyBoard(), hostName: 'H4', now: () => 0 })
  const r = await fetch(`${base}${API_PATH}`)
  assert.match(r.headers.get('cache-control') ?? '', /no-store/)
})

test('Host 不是自己時回 403，DNS rebinding 讀不走 session 清單', async (t) => {
  // 攻擊者讓 tailnet 上任何一個瀏覽器（包括使用者自己那支手機）載入他的頁面，
  // 再把自己的網域重新指向 100.x.x.x，同源政策就會放行對 /api/sessions 的讀取。
  // 瀏覽器眼裡來源沒變，所以 CORS 擋不住；能擋的只有 Host。
  const base = await start(t, {
    board: () => emptyBoard({ projects: [{
      path: '/x', name: '機密專案', pinned: false, lastActivityMs: 0,
      aggregateStatus: 'idle', sessionCount: 0, sessions: [],
    }] }),
    hostName: 'H4',
    now: () => 0,
  })
  const r = await getWithHost(base, API_PATH, 'evil.example.com')
  assert.equal(r.status, 403)
  assert.equal(r.body.includes('機密專案'), false, '403 不該連帶洩漏內容')
})

test('Host 檢查擋在路由之前，頁面與 404 也一樣擋', async (t) => {
  const base = await start(t, { board: () => emptyBoard(), hostName: 'H4', now: () => 0 })
  assert.equal((await getWithHost(base, '/', 'evil.example.com')).status, 403)
  assert.equal((await getWithHost(base, '/nope', 'evil.example.com')).status, 403)
})

test('MagicDNS 名字打進來時放行 —— 那是使用者實際會打的網址', async (t) => {
  const base = await start(t, { board: () => emptyBoard(), hostName: 'H4', now: () => 0 })
  assert.equal((await getWithHost(base, API_PATH, 'h4.example-tailnet.ts.net')).status, 200)
})

test('MagicDNS 完整網域結尾有點時也放行', () => {
  assert.equal(
    isAllowedHost('h4.example-tailnet.ts.net.:7391', { bindAddress: '100.1.2.3', hostName: 'H4' }),
    true,
  )
})

test('綁定位址本身的 Host 放行', async (t) => {
  const base = await start(t, { board: () => emptyBoard(), hostName: 'H4', now: () => 0 })
  assert.equal((await fetch(`${base}${API_PATH}`)).status, 200)
})

test('Host 檢查蓋住 /api/fleet，不是只蓋 /api/sessions', async (t) => {
  // 那條路由回的是全部機器的專案名與 session 名，比 /api/sessions 更多，
  // 用 getWithHost 而不是 fetch：fetch 覆寫不了 host 標頭，見檔案開頭的說明。
  const base = await start(t, { board: () => emptyBoard(), hostName: 'H4', now: () => 0 })
  const r = await getWithHost(base, FLEET_PATH, 'evil.example.com')
  assert.equal(r.status, 403)
})

test('isAllowedHost：只放行綁定位址、迴圈與這台的 MagicDNS 名字', () => {
  const deps = { bindAddress: '100.1.2.3', hostName: 'H4' }
  for (const host of [
    '100.1.2.3', '100.1.2.3:7391', 'localhost:7391', '127.0.0.1',
    'h4', 'H4:7391', 'h4.example-tailnet.ts.net:7391', '[::1]', '[::1]:7391',
  ]) {
    assert.equal(isAllowedHost(host, deps), true, `該放行：${host}`)
  }
  for (const host of [
    'evil.example.com', 'evil.example.com:7391', '100.1.2.4', 'h4.evil.com',
    'notH4', 'h4.example.com.ts.net.evil.com', '',
  ]) {
    assert.equal(isAllowedHost(host, deps), false, `該擋掉：${host}`)
  }
  assert.equal(isAllowedHost(undefined, deps), false, '沒有 Host 標頭時不放行')
})
