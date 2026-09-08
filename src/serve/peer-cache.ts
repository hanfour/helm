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
  /**
   * 最後一次「發出」請求的時刻，不管後來成功還是失敗。0 表示從沒抓過。
   *
   * 記的是發出的時刻不是回來的時刻：回來才記的話它比實際嘗試晚一個往返，
   * 而刷新門檻剛好是頁面的輪詢間隔，於是每隔一次輪詢就會被判定成「才剛抓過」
   * 而跳過，實際刷新週期變成 10 秒。
   */
  triedAt: number
}

export interface PeerCache {
  snapshot(address: string): PeerSnapshot
  /**
   * 該刷新的就在背景抓，不等抓完。順便把已經不在清單裡的機器清掉。
   *
   * 回傳這一輪與這些機器相關、還沒結束的抓取。呼叫端要等資料變新時只等
   * 這一組，不要用 `settled()`：那個會等到 pending 真的空掉，包含別人在
   * 等待期間排進來的，於是沒有上界。
   */
  refreshIfStale(peers: readonly PeerEntry[], now: number): readonly Promise<void>[]
  /** 等目前所有背景抓取結束。只有測試需要這個。 */
  settled(): Promise<void>
  /**
   * 還沒落地的背景抓取有幾個。只有測試需要這個。
   *
   * 存在的理由是它守著一件在生產環境才會發生的事：`helm serve` 是 24 小時
   * 常駐的行程，追蹤結構若只增不減，每 5 秒就漏掉一個 promise。
   */
  pendingCount(): number
}

export interface PeerCacheDeps {
  fetch: (address: string) => Promise<PeerFetchResult>
  now: () => number
  /**
   * 內部錯誤往哪裡說，預設寫 stderr。
   *
   * 這裡說的不是「那台機器抓不到」（那是結果，記在 snapshot 裡），而是記錄
   * 結果這一步本身壞了。沒有人接的話它會變成一個 unhandled rejection，而在
   * 常駐行程裡那足以讓整個 `helm serve` 被 Node 結束掉。
   */
  reportError?: (line: string) => void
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
  // 進行中的請求，位址對到那個還沒結束的 promise。用 Map 不用 Set 是因為
  // 呼叫端要能拿到「這台正在跑的那一個」來等：一次性的 CLI 指令要等的是
  // 資料變新，不是自己這一輪有沒有排到東西。
  const inFlight = new Map<string, Promise<void>>()
  // 還沒落地的背景抓取，每一個在自己結束時把自己移除。用只增不減的陣列
  // 追蹤的話，清空它的唯一路徑（`settled()`）只有測試會走，而這個行程在
  // LaunchAgent 底下一跑就是好幾天。
  const pending = new Set<Promise<void>>()
  let listed = new Set<string>()
  const report = deps.reportError ?? ((line: string) => { process.stderr.write(line) })

  /** 記下發出請求的時刻。內容原封不動：這一輪的結果還沒回來。 */
  function mark(address: string, at: number): void {
    const prev = table.get(address) ?? EMPTY
    table = new Map(table).set(address, { ok: prev.ok, last: prev.last, triedAt: at })
  }

  function record(address: string, result: PeerFetchResult, at: number): void {
    // 回應可能在 remove 之後才回來；未列出的位址不應重新進入快取。
    if (!listed.has(address)) return
    const prev = table.get(address)
    table = new Map(table).set(address, {
      // 失敗時留著上一次成功的內容。
      ok: result.kind === 'ok' ? { payload: result.payload, at } : (prev?.ok ?? null),
      last: result,
      // `triedAt` 是發出請求時 `mark` 寫下的，不能用完成的時刻蓋掉它。
      triedAt: prev?.triedAt ?? at,
    })
  }

  async function attempt(address: string): Promise<void> {
    let result: PeerFetchResult
    try {
      result = await deps.fetch(address)
    } catch (err) {
      // `fetchPeer` 自己會把錯誤轉成結果，走到這裡表示它本身壞了。
      // 靜靜吞掉會讓那台機器永遠停在「還沒問到」而沒有原因可說。
      result = { kind: 'unreachable', reason: `抓取失敗：${messageOf(err)}` }
    }
    record(address, result, deps.now())
  }

  function start(address: string, at: number): Promise<void> {
    // 發出請求的當下就記。重複請求由 `inFlight` 擋，所以早記不會讓請求堆疊。
    mark(address, at)
    const done = attempt(address)
      .catch((err: unknown) => {
        // `attempt` 已經把抓取本身的失敗轉成結果了，走到這裡表示記錄那一步壞了。
        report(`helm serve 記不下 ${address} 的抓取結果：${messageOf(err)}\n`)
      })
      .finally(() => { inFlight.delete(address) })
    inFlight.set(address, done)
    pending.add(done)
    // 結束時把自己移出追蹤。上面已經接住錯誤，這條鏈不會再 reject。
    void done.then(() => { pending.delete(done) })
    return done
  }

  return {
    snapshot(address) {
      return table.get(address) ?? EMPTY
    },

    refreshIfStale(peers, now) {
      listed = new Set(peers.map((p) => p.address))
      // 使用者跑過 `helm peer remove` 之後，那台的快取要跟著走，否則
      // 它會一直留在記憶體裡，而且重新加回來時看到的是一份舊資料。
      table = new Map([...table].filter(([address]) => listed.has(address)))

      const round: Promise<void>[] = []
      for (const peer of peers) {
        const running = inFlight.get(peer.address)
        if (running !== undefined) {
          // 已經在跑的也算本輪相關：等它結束就是等這台的資料變新。
          round.push(running)
          continue
        }
        const snap = table.get(peer.address)
        // 沒有 snapshot 就一定抓。不要拿 `triedAt` 的預設值 0 去比時間差：
        // 那是「從沒抓過」的哨兵值，不是一個真的時刻，而 `now` 剛好接近 0 時
        // （測試裡很常見）那台機器會被判定成「才剛抓過」而永遠不被刷新。
        //
        // `Math.abs` 是為了時鐘倒退：差值變負的話，只比較大小同樣會判定成
        // 才剛抓過。`remote/cache.ts` 的 `shouldRefresh` 是同一個處理。
        if (snap !== undefined && Math.abs(now - snap.triedAt) < POLL_MS) continue

        round.push(start(peer.address, now))
      }
      return round
    },

    async settled() {
      // 一輪等待期間可能又排進新的，所以要等到真的空為止。每個 promise 的
      // 移除是在 `start` 裡先掛上的，所以 `allSettled` 回來時它們已經不在了。
      while (pending.size > 0) await Promise.allSettled([...pending])
    },

    pendingCount() {
      return pending.size
    },
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
