import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fetchPeer, type Fetcher } from './fetch-peer.ts'
import { PEER_MAX_BYTES } from './config.ts'

const GOOD = {
  host: 'mac-mini',
  generatedAt: 1_756_700_000_000,
  projects: [{
    name: 'masa-performance',
    pinned: false,
    lastActivityMs: 1_756_700_000_000,
    sessions: [{
      id: 'b71c9e42',
      name: '改報表',
      lifecycle: 'running',
      confidence: 'high',
      nativeStatus: 'busy',
      origin: 'interactive',
      updatedAt: 1_756_700_000_000,
      live: { toolName: 'Bash', summary: 'npm test', ts: 1_756_700_000_000 },
      taskStatus: 'in_progress',
    }],
  }],
  adapterFailures: [],
  invalid: 0,
  prefsHealth: 'ok',
}

/** 一個只回這段 body 的 fetcher。 */
function serving(body: string, status = 200): Fetcher {
  return () => Promise.resolve(new Response(body, { status }))
}

test('正常的回應被收下', async () => {
  const r = await fetchPeer('100.64.0.1', 7391, serving(JSON.stringify(GOOD)))
  assert.equal(r.kind, 'ok')
  assert.equal(r.kind === 'ok' ? r.payload.host : '', 'mac-mini')
})

test('範圍外的位址根本不去打', async () => {
  let called = false
  const spy: Fetcher = () => { called = true; return Promise.resolve(new Response('{}')) }
  const r = await fetchPeer('192.168.1.10', 7391, spy)
  assert.equal(called, false, '不該發出任何請求')
  assert.equal(r.kind, 'error')
})

test('打的是 /api/sessions，不是 /api/fleet', async () => {
  // 機器之間問 fleet 會遞迴：A 問 B，B 為了回答又去問 A。
  let seen = ''
  const spy: Fetcher = (url) => { seen = url; return Promise.resolve(new Response(JSON.stringify(GOOD))) }
  await fetchPeer('100.64.0.1', 7391, spy)
  assert.equal(seen, 'http://100.64.0.1:7391/api/sessions')
})

test('不跟重導向', async () => {
  let init: RequestInit | undefined
  const spy: Fetcher = (_url, i) => { init = i; return Promise.resolve(new Response(JSON.stringify(GOOD))) }
  await fetchPeer('100.64.0.1', 7391, spy)
  assert.equal(init?.redirect, 'error')
})

test('連不上是 unreachable，不是 error', async () => {
  const r = await fetchPeer('100.64.0.1', 7391, () => Promise.reject(new Error('connect ECONNREFUSED')))
  assert.equal(r.kind, 'unreachable')
  assert.match(r.kind === 'unreachable' ? r.reason : '', /ECONNREFUSED/)
})

test('逾時是 unreachable，訊息說得出等了多久', async () => {
  const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' })
  const r = await fetchPeer('100.64.0.1', 7391, () => Promise.reject(timeout))
  assert.equal(r.kind, 'unreachable')
  assert.match(r.kind === 'unreachable' ? r.reason : '', /2000 ms/)
})

test('非 200 是 error，不是 unreachable', async () => {
  // 對方有回應，只是算不出狀態。叫使用者去確認那台醒著是白跑一趟。
  const r = await fetchPeer('100.64.0.1', 7391, serving('壞了', 500))
  assert.equal(r.kind, 'error')
  assert.match(r.kind === 'error' ? r.reason : '', /500/)
})

test('回的不是 JSON 是 error', async () => {
  const r = await fetchPeer('100.64.0.1', 7391, serving('<html>'))
  assert.equal(r.kind, 'error')
})

test('形狀不對就整份拒絕，不採用一半', async () => {
  const half = { ...GOOD, projects: [{ name: 'p', sessions: [{ id: 'x', lifecycle: '飛走了', confidence: 'high' }] }] }
  const r = await fetchPeer('100.64.0.1', 7391, serving(JSON.stringify(half)))
  assert.equal(r.kind, 'error')
})

test('舊版少了後來才加的欄位仍然收得下', async () => {
  // mac-mini 上的 helm 是另一次 clone，版本會比這台舊。
  const old = {
    host: 'mac-mini',
    generatedAt: 1,
    projects: [{ name: 'p', sessions: [{ id: 'x', lifecycle: 'running', confidence: 'low' }] }],
  }
  const r = await fetchPeer('100.64.0.1', 7391, serving(JSON.stringify(old)))
  assert.equal(r.kind, 'ok')
  const p = r.kind === 'ok' ? r.payload : null
  assert.deepEqual(p?.adapterFailures, [])
  assert.equal(p?.invalid, 0)
  assert.equal(p?.prefsHealth, 'ok')
  assert.equal(p?.projects[0]?.sessions[0]?.taskStatus, null)
})

test('新版多了這邊還不認得的欄位也收得下', async () => {
  const future = { ...GOOD, somethingNew: 42 }
  const r = await fetchPeer('100.64.0.1', 7391, serving(JSON.stringify(future)))
  assert.equal(r.kind, 'ok')
})

test('超過大小上限的回應被丟掉，而且是整份丟掉', async () => {
  const huge = 'x'.repeat(PEER_MAX_BYTES + 1)
  const r = await fetchPeer('100.64.0.1', 7391, serving(huge))
  assert.equal(r.kind, 'error')
  assert.match(r.kind === 'error' ? r.reason : '', /超過/)
})
