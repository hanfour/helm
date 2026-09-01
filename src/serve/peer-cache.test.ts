import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPeerCache } from './peer-cache.ts'
import { POLL_MS } from './config.ts'
import type { PeerFetchResult } from './fetch-peer.ts'
import type { FleetPayload } from './payload.ts'

const PAYLOAD: FleetPayload = {
  host: 'mac-mini',
  generatedAt: 1,
  projects: [],
  adapterFailures: [],
  invalid: 0,
  prefsHealth: 'ok',
}

const ONE = [{ name: 'mac-mini', address: '100.64.0.1' }]

/** 可以逐次指定回什麼、並且數得出被叫了幾次的 fetch。 */
function stub(results: readonly PeerFetchResult[]): {
  fetch: (address: string) => Promise<PeerFetchResult>
  calls: () => number
} {
  let n = 0
  return {
    fetch: () => {
      const r = results[Math.min(n, results.length - 1)]
      n += 1
      return Promise.resolve(r as PeerFetchResult)
    },
    calls: () => n,
  }
}

test('沒抓過的機器回一份空的 snapshot，不是 undefined', () => {
  const s = createPeerCache({ fetch: () => Promise.resolve({ kind: 'ok', payload: PAYLOAD }), now: () => 0 })
    .snapshot('100.64.0.1')
  assert.deepEqual(s, { ok: null, last: null, triedAt: 0 })
})

test('第一次就會去抓，抓到的放進快取', async () => {
  const f = stub([{ kind: 'ok', payload: PAYLOAD }])
  const cache = createPeerCache({ fetch: f.fetch, now: () => 1_000 })
  cache.refreshIfStale(ONE, 1_000)
  await cache.settled()
  const s = cache.snapshot('100.64.0.1')
  assert.deepEqual(s.ok, { payload: PAYLOAD, at: 1_000 })
  assert.equal(s.triedAt, 1_000)
})

test('還沒到下一輪就不重抓', async () => {
  const f = stub([{ kind: 'ok', payload: PAYLOAD }])
  let clock = 1_000
  const cache = createPeerCache({ fetch: f.fetch, now: () => clock })
  cache.refreshIfStale(ONE, clock)
  await cache.settled()
  clock = 1_000 + POLL_MS - 1
  cache.refreshIfStale(ONE, clock)
  await cache.settled()
  assert.equal(f.calls(), 1, '兩個瀏覽器同時開著頁面時，peer 不該被問兩倍頻繁')
})

test('過了一輪就重抓', async () => {
  const f = stub([{ kind: 'ok', payload: PAYLOAD }])
  let clock = 1_000
  const cache = createPeerCache({ fetch: f.fetch, now: () => clock })
  cache.refreshIfStale(ONE, clock)
  await cache.settled()
  clock = 1_000 + POLL_MS
  cache.refreshIfStale(ONE, clock)
  await cache.settled()
  assert.equal(f.calls(), 2)
})

test('同一台的請求還沒回來就不再排一個', async () => {
  let resolve = (_r: PeerFetchResult): void => {}
  let calls = 0
  const cache = createPeerCache({
    fetch: () => {
      calls += 1
      return new Promise<PeerFetchResult>((r) => { resolve = r })
    },
    now: () => 0,
  })
  cache.refreshIfStale(ONE, 0)
  // 一台睡著的機器要等滿逾時，那期間頁面會再問好幾次。
  cache.refreshIfStale(ONE, 10_000)
  cache.refreshIfStale(ONE, 20_000)
  assert.equal(calls, 1)
  resolve({ kind: 'ok', payload: PAYLOAD })
  await cache.settled()
})

test('抓失敗時保留上一次成功的內容', async () => {
  const f = stub([
    { kind: 'ok', payload: PAYLOAD },
    { kind: 'unreachable', reason: '連不上' },
  ])
  let clock = 1_000
  const cache = createPeerCache({ fetch: f.fetch, now: () => clock })
  cache.refreshIfStale(ONE, clock)
  await cache.settled()
  clock = 1_000 + POLL_MS
  cache.refreshIfStale(ONE, clock)
  await cache.settled()
  const s = cache.snapshot('100.64.0.1')
  // 一次失敗就把內容丟掉，網路抖一下畫面就閃。由年齡決定還能不能參考。
  assert.deepEqual(s.ok, { payload: PAYLOAD, at: 1_000 })
  assert.equal(s.last?.kind, 'unreachable')
  assert.equal(s.triedAt, clock)
})

test('從沒成功過時 ok 是 null，但 last 說得出原因', async () => {
  const f = stub([{ kind: 'unreachable', reason: '連不上' }])
  const cache = createPeerCache({ fetch: f.fetch, now: () => 5 })
  cache.refreshIfStale(ONE, 5)
  await cache.settled()
  const s = cache.snapshot('100.64.0.1')
  assert.equal(s.ok, null)
  assert.equal(s.last?.kind, 'unreachable')
})

test('fetch 自己丟例外時也記成一次失敗，不是靜靜什麼都沒發生', async () => {
  const cache = createPeerCache({ fetch: () => Promise.reject(new Error('壞了')), now: () => 5 })
  cache.refreshIfStale(ONE, 5)
  await cache.settled()
  assert.equal(cache.snapshot('100.64.0.1').last?.kind, 'unreachable')
})

test('從清單移除的機器不再留在快取裡', async () => {
  const f = stub([{ kind: 'ok', payload: PAYLOAD }])
  const cache = createPeerCache({ fetch: f.fetch, now: () => 1_000 })
  cache.refreshIfStale(ONE, 1_000)
  await cache.settled()
  cache.refreshIfStale([], 2_000)
  assert.deepEqual(cache.snapshot('100.64.0.1'), { ok: null, last: null, triedAt: 0 })
})

test('時鐘倒退不會把機器卡在永不重抓', async () => {
  const f = stub([{ kind: 'ok', payload: PAYLOAD }])
  let clock = 1_000_000
  const cache = createPeerCache({ fetch: f.fetch, now: () => clock })
  cache.refreshIfStale(ONE, clock)
  await cache.settled()
  // 系統時間被往回調。差值是負的，只看「有沒有超過一輪」會判定成不用抓。
  clock = 500_000
  cache.refreshIfStale(ONE, clock)
  await cache.settled()
  assert.equal(f.calls(), 2)
})
