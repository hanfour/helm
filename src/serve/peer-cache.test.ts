import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPeerCache } from './peer-cache.ts'
import { POLL_MS, STALE_MS } from './config.ts'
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
  // `triedAt` 改成發出請求時就記之後，這條測的仍然是同一件事：門檻是「距離
  // 上一次嘗試不到一個輪詢週期」。差別只在那個時刻現在是發出的時刻。這裡
  // 的 stub 是同步回覆（往返 0），兩種記法在這條上得出的數字一樣；真正分得
  // 出來的是下面那條連續五輪、往返 50 ms 的測試。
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

test('抓取進行中移除機器時，晚回的結果也不會寫回快取', async () => {
  let resolve = (_r: PeerFetchResult): void => {}
  const cache = createPeerCache({
    fetch: () => new Promise<PeerFetchResult>((r) => { resolve = r }),
    now: () => 0,
  })
  cache.refreshIfStale(ONE, 0)
  cache.refreshIfStale([], 1)
  resolve({ kind: 'ok', payload: PAYLOAD })
  await cache.settled()
  assert.deepEqual(cache.snapshot('100.64.0.1'), { ok: null, last: null, triedAt: 0 })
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

test('連續五輪、每輪往返 50 ms，年齡不會爬進警告區', async () => {
  // 回來才記 `triedAt` 的話，那個時刻比實際嘗試晚一個往返，而門檻剛好是頁面
  // 的輪詢間隔，於是每隔一次輪詢就被判定成「才剛抓過」而跳過。一台每次都答
  // 得出來的機器因此每 10 秒才刷新一次，年齡爬到 15 秒，約有一半的時間被標成
  // 警告色，而規格 §4.1 說 10 秒以內應該算正常。
  const RTT = 50
  const START = 1_000
  let clock = START
  const cache = createPeerCache({
    fetch: () => {
      const sentAt = clock
      return Promise.resolve().then((): PeerFetchResult => {
        clock = Math.max(clock, sentAt + RTT)
        return { kind: 'ok', payload: PAYLOAD }
      })
    },
    now: () => clock,
  })

  let worst = 0
  for (let round = 0; round < 5; round += 1) {
    const at = START + round * POLL_MS
    clock = at
    cache.refreshIfStale(ONE, at)
    // 頁面就是這樣用的：排了背景抓取之後，立刻拿手上這份回應這次請求。
    const ok = cache.snapshot('100.64.0.1').ok
    if (ok !== null) {
      // 使用者看到的年齡是伺服器算的這一個，加上頁面自己走掉的時間：
      // `paintAges` 每秒加一次，到下一次輪詢為止最多加滿一個輪詢週期。
      worst = Math.max(worst, at - ok.at + POLL_MS)
    }
    await cache.settled()
  }
  assert.ok(worst <= STALE_MS, `年齡爬到 ${worst} ms，超過 ${STALE_MS} ms 就被標成警告色`)
})

test('多輪抓取之後追蹤結構不會一直長大', async () => {
  // `helm serve` 在 LaunchAgent 底下 24 小時常駐，而清空那個結構的
  // `settled()` 只有測試會呼叫。每 5 秒漏一個 promise，一天就是一萬七千個。
  const f = stub([{ kind: 'ok', payload: PAYLOAD }])
  let clock = 1_000
  const cache = createPeerCache({ fetch: f.fetch, now: () => clock })
  for (let round = 0; round < 20; round += 1) {
    clock = 1_000 + round * POLL_MS
    cache.refreshIfStale(ONE, clock)
    assert.equal(cache.pendingCount(), 1, '抓取進行中時它應該數得到，否則這條測試是空的')
    await cache.settled()
    assert.equal(cache.pendingCount(), 0, `第 ${round + 1} 輪之後還留著沒清掉的抓取`)
  }
  assert.equal(f.calls(), 20)
})

test('記錄結果那一步自己壞掉時說出來，不是變成沒人接的 rejection', async () => {
  // `deps.now()` 在這裡代表記錄那一步：它丟例外時，那條 promise 沒有人接就會
  // 變成 unhandled rejection，而在常駐行程裡那足以讓整個 helm serve 被結束掉。
  const lines: string[] = []
  const cache = createPeerCache({
    fetch: () => Promise.resolve({ kind: 'ok', payload: PAYLOAD }),
    now: () => { throw new Error('時鐘壞了') },
    reportError: (line) => { lines.push(line) },
  })
  cache.refreshIfStale(ONE, 1_000)
  await cache.settled()
  assert.match(lines.join(''), /時鐘壞了/)
  assert.match(lines.join(''), /100\.64\.0\.1/)
  assert.equal(cache.pendingCount(), 0)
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

test('refreshIfStale 回傳本輪相關的 promise，不含之後才排進來的', async () => {
  // 這是 CLI 等待的上界所在。settled() 會等到 pending 真的空掉，所以頁面
  // 在 CLI 等待期間排進來的工作會把 CLI 一起拖著。
  const gate: Array<() => void> = []
  const cache = createPeerCache({
    fetch: () => new Promise<PeerFetchResult>((resolve) => {
      gate.push(() => { resolve({ kind: 'ok', payload: PAYLOAD }) })
    }),
    now: () => 1_000,
  })

  const first = cache.refreshIfStale([{ name: 'a', address: '100.64.0.1' }], 1_000)
  assert.equal(first.length, 1)

  // 另一台在第一輪之後才被加進清單，等同頁面在 CLI 等待期間排進新的。
  cache.refreshIfStale(
    [{ name: 'a', address: '100.64.0.1' }, { name: 'b', address: '100.64.0.2' }],
    1_000,
  )
  assert.equal(cache.pendingCount(), 2)

  // 只放行第一台，等第一輪回傳的那一組。第二台仍然卡著。
  gate[0]?.()
  await Promise.allSettled(first)
  assert.equal(cache.pendingCount(), 1)

  gate[1]?.()
  await cache.settled()
})

test('已經在跑的抓取也會出現在回傳裡', async () => {
  // 頁面剛排了一個，CLI 接著進來。CLI 要等的是那份資料變新，不是「我這輪
  // 有沒有排到東西」，所以已經在跑的那個也算本輪相關。
  const gate: Array<() => void> = []
  const cache = createPeerCache({
    fetch: () => new Promise<PeerFetchResult>((resolve) => {
      gate.push(() => { resolve({ kind: 'ok', payload: PAYLOAD }) })
    }),
    now: () => 1_000,
  })
  const peers = [{ name: 'a', address: '100.64.0.1' }]

  const page = cache.refreshIfStale(peers, 1_000)
  assert.equal(page.length, 1)

  // 同一輪內再問一次：不會重複排（inFlight 擋著），但仍要拿得到那個 promise。
  const cli = cache.refreshIfStale(peers, 1_000)
  assert.equal(cli.length, 1)
  assert.equal(cache.pendingCount(), 1)

  gate[0]?.()
  await Promise.allSettled(cli)
  assert.equal(cache.pendingCount(), 0)
})
