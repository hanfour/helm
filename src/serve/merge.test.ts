import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mergeFleet } from './merge.ts'
import { PEER_ABANDON_MS } from './config.ts'
import type { FleetPayload } from './payload.ts'
import type { PeerSnapshot } from './peer-cache.ts'

function payload(host: string): FleetPayload {
  return { host, generatedAt: 0, projects: [], adapterFailures: [], invalid: 0, prefsHealth: 'ok' }
}

const ENTRY = { name: 'mac-mini', address: '100.64.0.1' }
const NOW = 1_000_000

function merged(snapshot: PeerSnapshot, now = NOW) {
  return mergeFleet({
    self: { name: 'h4', payload: payload('h4'), error: null },
    peers: [{ entry: ENTRY, snapshot }],
    peersError: null,
    now,
  })
}

test('本機永遠排第一，年齡是 0', () => {
  const m = merged({ ok: null, last: null, triedAt: 0 })
  assert.equal(m.machines[0]?.name, 'h4')
  assert.equal(m.machines[0]?.self, true)
  assert.equal(m.machines[0]?.ageMs, 0)
  assert.equal(m.machines[0]?.state, 'ok')
})

test('本機算不出來時標成 error，其他機器照常顯示', () => {
  const m = mergeFleet({
    self: { name: 'h4', payload: null, error: 'collectStatus 丟了例外' },
    peers: [{ entry: ENTRY, snapshot: { ok: { payload: payload('mac-mini'), at: NOW }, last: { kind: 'ok', payload: payload('mac-mini') }, triedAt: NOW } }],
    peersError: null,
    now: NOW,
  })
  assert.equal(m.machines[0]?.state, 'error')
  assert.equal(m.machines[0]?.error, 'collectStatus 丟了例外')
  assert.equal(m.machines[0]?.payload, null)
  // 一台算不出來不該讓另一台也看不到。
  assert.equal(m.machines[1]?.state, 'ok')
})

test('剛抓到的 peer 是 ok，年齡從抓到的時刻算', () => {
  const at = NOW - 3_000
  const m = merged({ ok: { payload: payload('mac-mini'), at }, last: { kind: 'ok', payload: payload('mac-mini') }, triedAt: at })
  assert.equal(m.machines[1]?.state, 'ok')
  assert.equal(m.machines[1]?.ageMs, 3_000)
  assert.equal(m.machines[1]?.lastOkAt, at)
  assert.equal(m.machines[1]?.payload?.host, 'mac-mini')
})

test('抓取失敗但手上那份還沒過期，內容照顯示', () => {
  const at = NOW - 30_000
  const m = merged({
    ok: { payload: payload('mac-mini'), at },
    last: { kind: 'unreachable', reason: '連不上' },
    triedAt: NOW,
  })
  // 標著 30 秒前的清單沒有說謊，它只是舊。
  assert.equal(m.machines[1]?.state, 'ok')
  assert.equal(m.machines[1]?.ageMs, 30_000)
  assert.notEqual(m.machines[1]?.payload, null)
})

test('剛好在放棄門檻上仍然顯示', () => {
  const at = NOW - PEER_ABANDON_MS
  const m = merged({ ok: { payload: payload('mac-mini'), at }, last: { kind: 'unreachable', reason: 'x' }, triedAt: NOW })
  assert.equal(m.machines[1]?.state, 'ok')
})

test('超過放棄門檻就不顯示內容，但說得出最後一次成功是什麼時候', () => {
  const at = NOW - PEER_ABANDON_MS - 1
  const m = merged({ ok: { payload: payload('mac-mini'), at }, last: { kind: 'unreachable', reason: '連不上' }, triedAt: NOW })
  assert.equal(m.machines[1]?.state, 'unreachable')
  assert.equal(m.machines[1]?.payload, null)
  assert.equal(m.machines[1]?.lastOkAt, at)
  assert.equal(m.machines[1]?.error, '連不上')
})

test('從來沒問到過：lastOkAt 是 null', () => {
  const m = merged({ ok: null, last: { kind: 'unreachable', reason: '連不上' }, triedAt: NOW })
  assert.equal(m.machines[1]?.state, 'unreachable')
  assert.equal(m.machines[1]?.lastOkAt, null)
  assert.equal(m.machines[1]?.payload, null)
})

test('還沒抓過第一輪：也是 unreachable 且 lastOkAt 是 null', () => {
  // 剛啟動與一直問不到，第一次請求時分不出來，使用者要做的事都是再等一下。
  const m = merged({ ok: null, last: null, triedAt: 0 })
  assert.equal(m.machines[1]?.state, 'unreachable')
  assert.equal(m.machines[1]?.lastOkAt, null)
  assert.equal(m.machines[1]?.error, null)
})

test('對方說它算不出來時是 error，不顯示舊內容', () => {
  const m = merged({
    ok: { payload: payload('mac-mini'), at: NOW - 5_000 },
    last: { kind: 'error', reason: '回了 HTTP 500' },
    triedAt: NOW,
  })
  // 對方剛剛才說它算不出來，繼續畫五秒前的清單等於用舊資料蓋掉新的壞消息。
  assert.equal(m.machines[1]?.state, 'error')
  assert.equal(m.machines[1]?.payload, null)
  assert.equal(m.machines[1]?.error, '回了 HTTP 500')
  assert.equal(m.machines[1]?.lastOkAt, NOW - 5_000)
})

test('時鐘倒退不會產生負數年齡', () => {
  const m = merged({ ok: { payload: payload('mac-mini'), at: NOW + 10_000 }, last: { kind: 'ok', payload: payload('mac-mini') }, triedAt: NOW }, NOW)
  assert.equal(m.machines[1]?.ageMs, 0)
})

test('機器照設定檔的順序，不按活躍程度', () => {
  const snap: PeerSnapshot = { ok: null, last: null, triedAt: 0 }
  const m = mergeFleet({
    self: { name: 'h4', payload: payload('h4'), error: null },
    peers: [
      { entry: { name: 'b', address: '100.64.0.2' }, snapshot: snap },
      { entry: { name: 'a', address: '100.64.0.1' }, snapshot: snap },
    ],
    peersError: null,
    now: NOW,
  })
  assert.deepEqual(m.machines.map((x) => x.name), ['h4', 'b', 'a'])
})

test('沒有 peer 時只有本機那一組', () => {
  const m = mergeFleet({ self: { name: 'h4', payload: payload('h4'), error: null }, peers: [], peersError: null, now: NOW })
  assert.equal(m.machines.length, 1)
  assert.equal(m.generatedAt, NOW)
  assert.equal(m.peersError, null)
})

test('設定檔讀不動時原因要帶到頁面上', () => {
  // 靜靜當成空清單的話，使用者看到的是一個少了半數機器的頁面，而畫面上
  // 沒有任何東西說得出為什麼。
  const m = mergeFleet({
    self: { name: 'h4', payload: payload('h4'), error: null },
    peers: [],
    peersError: '第 2 筆的 address：不是 100.64.0.0/10 範圍內的 IPv4 位址',
    now: NOW,
  })
  assert.match(m.peersError ?? '', /第 2 筆/)
  assert.equal(m.machines.length, 1, '本機那一組仍然要在')
})
