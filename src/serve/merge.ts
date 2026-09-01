import { PEER_ABANDON_MS } from './config.ts'
import type { FleetPayload } from './payload.ts'
import type { PeerSnapshot } from './peer-cache.ts'
import type { PeerEntry } from './peers.ts'

/**
 * 一台機器現在是什麼狀況。
 *
 * `error` 與 `unreachable` 分開，因為使用者的下一步不一樣：前者那台醒著、
 * helm 也在跑，要看的是它的錯誤；後者要看的是那台醒著沒。
 */
export type MachineState = 'ok' | 'error' | 'unreachable'

export interface MergedMachine {
  /** 一律用設定檔裡的名字。問不到的時候也要叫得出名字。 */
  name: string
  self: boolean
  state: MachineState
  /**
   * 這份資料多舊，每一種 `state` 底下都有意義，頁面三種都用得到：
   *
   * - `ok`：手上這份內容是多久以前抓到的，超過門檻就標成警告色
   * - `unreachable`：距離最後一次成功多久，頁面的「最後成功 N 前」就是它。
   *   從沒成功過（`lastOkAt` 是 null）時才是 0
   * - `error`：0。那台有回應，說的是它現在算不出來，沒有一份舊資料在被計時
   *
   * 本機一律 0：每次請求即時算。
   */
  ageMs: number
  /** 最後一次成功的時刻。從沒成功過是 null。 */
  lastOkAt: number | null
  error: string | null
  /** `state` 不是 `ok` 時一律 null，頁面不必再判斷一次能不能用。 */
  payload: FleetPayload | null
}

export interface MergedPayload {
  generatedAt: number
  machines: MergedMachine[]
  /**
   * `peers.json` 讀不動時的原因，正常時是 null。
   *
   * 讀不動時機器清單是空的，而空清單與「這台沒有設定過其他機器」在畫面上
   * 長得一模一樣。不把原因帶出去，使用者會看著一個少了半數機器的頁面而
   * 沒有任何線索。
   */
  peersError: string | null
}

export interface SelfInput {
  name: string
  /** 算不出來時是 null，此時 `error` 要說明原因。 */
  payload: FleetPayload | null
  error: string | null
}

export interface MergeInput {
  self: SelfInput
  peers: readonly { entry: PeerEntry; snapshot: PeerSnapshot }[]
  peersError: string | null
  now: number
}

/**
 * 組出頁面要畫的那一份。三段門檻的判斷全部在這裡。
 *
 * 排序固定：正在看的那台第一，其餘照設定檔的順序。按活躍程度排會讓機器
 * 在畫面上跳來跳去。
 */
export function mergeFleet(input: MergeInput): MergedPayload {
  return {
    generatedAt: input.now,
    machines: [
      selfMachine(input.self, input.now),
      ...input.peers.map((p) => peerMachine(p.entry, p.snapshot, input.now)),
    ],
    peersError: input.peersError,
  }
}

function selfMachine(self: SelfInput, now: number): MergedMachine {
  if (self.payload === null) {
    return {
      name: self.name,
      self: true,
      state: 'error',
      ageMs: 0,
      lastOkAt: null,
      error: self.error ?? '算不出這台機器的狀態',
      payload: null,
    }
  }
  // 本機是每次請求即時算的，所以年齡永遠是 0。
  return { name: self.name, self: true, state: 'ok', ageMs: 0, lastOkAt: now, error: null, payload: self.payload }
}

function peerMachine(entry: PeerEntry, snapshot: PeerSnapshot, now: number): MergedMachine {
  const lastOkAt = snapshot.ok?.at ?? null

  // 最新一次抓取說對方算不出來。那是新資訊，比手上那份舊清單重要：繼續畫
  // 三十秒前的內容，等於用舊資料蓋掉剛收到的壞消息。
  if (snapshot.last?.kind === 'error') {
    return { name: entry.name, self: false, state: 'error', ageMs: 0, lastOkAt, error: snapshot.last.reason, payload: null }
  }

  if (snapshot.ok !== null) {
    // `Math.max(0, ...)` 擋時鐘倒退。負數的年齡會在頁面上變成「-3 秒前」。
    const ageMs = Math.max(0, now - snapshot.ok.at)
    if (ageMs <= PEER_ABANDON_MS) {
      return { name: entry.name, self: false, state: 'ok', ageMs, lastOkAt, error: null, payload: snapshot.ok.payload }
    }
  }

  return {
    name: entry.name,
    self: false,
    state: 'unreachable',
    ageMs: lastOkAt === null ? 0 : Math.max(0, now - lastOkAt),
    lastOkAt,
    error: snapshot.last?.kind === 'unreachable' ? snapshot.last.reason : null,
    payload: null,
  }
}
