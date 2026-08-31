import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { createHelmServer } from './server.ts'
import { API_PATH } from './config.ts'
import type { Board } from '../board.ts'

function emptyBoard(over: Partial<Board> = {}): Board {
  return { projects: [], invalid: 0, prefsHealth: 'ok', adapterFailures: [], prs: [], prDegraded: null, ...over }
}

/** 起在 127.0.0.1 的隨機 port，回傳 base URL 與關閉函式。 */
async function start(t: { after: (fn: () => void | Promise<void>) => void }, deps: Parameters<typeof createHelmServer>[0]) {
  const server = createHelmServer(deps)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>((resolve) => { server.close(() => resolve()) }))
  const { port } = server.address() as AddressInfo
  return `http://127.0.0.1:${port}`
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
