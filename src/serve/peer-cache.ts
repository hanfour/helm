import { POLL_MS } from './config.ts'
import type { PeerFetchResult } from './fetch-peer.ts'
import type { FleetPayload } from './payload.ts'
import type { PeerEntry } from './peers.ts'

/**
 * 一台機器目前手上有的東西。
 *
 * `ok` 與 `last` 分開存是三段門檻的基礎：最新一次抓取失敗時，上一次成功的
 * 內容還在，由年齡決定它還能不能參考。只留最後一次結果的話，網路抖一下
 * 畫面就整組清空。
 */
export interface PeerSnapshot {
  ok: { payload: FleetPayload; at: number } | null
  last: PeerFetchResult | null
  /** 最後一次嘗試的時刻，不管成功失敗。0 表示從沒抓過。 */
  triedAt: number
}

export interface PeerCache {
  snapshot(address: string): PeerSnapshot
  /** 該刷新的就在背景抓，不等抓完。順便把已經不在清單裡的機器清掉。 */
  refreshIfStale(peers: readonly PeerEntry[], now: number): void
  /** 等目前所有背景抓取結束。只有測試需要這個。 */
  settled(): Promise<void>
}

export interface PeerCacheDeps {
  fetch: (address: string) => Promise<PeerFetchResult>
  now: () => number
}

const EMPTY: PeerSnapshot = { ok: null, last: null, triedAt: 0 }

/**
 * peer 的快取，活在 `helm serve` 這個常駐行程的記憶體裡。
 *
 * 刷新由頁面的輪詢觸發（stale-while-revalidate），不另開常駐的定時器：
 * 沒人看頁面時 helm 完全不去打擾其他機器，有人看著時頁面本身就是心跳。
 */
export function createPeerCache(deps: PeerCacheDeps): PeerCache {
  // 每次更新換掉整張表，不改裡面的 snapshot 物件：讀取端拿到的那一份
  // 不會在它腳下變成別的東西。
  let table: ReadonlyMap<string, PeerSnapshot> = new Map()
  // 進行中的請求。這是併發旗標不是資料，所以就地增刪。少了它的話，一台
  // 睡著的機器要等滿 2 秒逾時，那期間每次頁面輪詢都會再排一個請求上去。
  const inFlight = new Set<string>()
  let pending: Promise<unknown>[] = []

  function record(address: string, result: PeerFetchResult, at: number): void {
    const prev = table.get(address)
    table = new Map(table).set(address, {
      // 失敗時留著上一次成功的內容。
      ok: result.kind === 'ok' ? { payload: result.payload, at } : (prev?.ok ?? null),
      last: result,
      triedAt: at,
    })
  }

  return {
    snapshot(address) {
      return table.get(address) ?? EMPTY
    },

    refreshIfStale(peers, now) {
      const listed = new Set(peers.map((p) => p.address))
      // 使用者跑過 `helm peer remove` 之後，那台的快取要跟著走，否則
      // 它會一直留在記憶體裡，而且重新加回來時看到的是一份舊資料。
      table = new Map([...table].filter(([address]) => listed.has(address)))

      for (const peer of peers) {
        if (inFlight.has(peer.address)) continue
        const snap = table.get(peer.address)
        // 沒有 snapshot 就一定抓。不要拿 `triedAt` 的預設值 0 去比時間差：
        // 那是「從沒抓過」的哨兵值，不是一個真的時刻，而 `now` 剛好接近 0 時
        // （測試裡很常見）那台機器會被判定成「才剛抓過」而永遠不被刷新。
        //
        // `Math.abs` 是為了時鐘倒退：差值變負的話，只比較大小同樣會判定成
        // 才剛抓過。`remote/cache.ts` 的 `shouldRefresh` 是同一個處理。
        if (snap !== undefined && Math.abs(now - snap.triedAt) < POLL_MS) continue

        inFlight.add(peer.address)
        const address = peer.address
        pending.push(
          deps.fetch(address)
            .then(
              (result) => { record(address, result, deps.now()) },
              (err: unknown) => {
                // `fetchPeer` 自己會把錯誤轉成結果，走到這裡表示它本身壞了。
                // 靜靜吞掉會讓那台機器永遠停在「還沒問到」而沒有原因可說。
                const reason = err instanceof Error ? err.message : String(err)
                record(address, { kind: 'unreachable', reason: `抓取失敗：${reason}` }, deps.now())
              },
            )
            .finally(() => { inFlight.delete(address) }),
        )
      }
    },

    async settled() {
      // 一輪等待期間可能又排進新的，所以要清到真的空為止。
      while (pending.length > 0) {
        const batch = pending
        pending = []
        await Promise.allSettled(batch)
      }
    },
  }
}
