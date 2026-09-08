import { createServer, type Server, type ServerResponse } from 'node:http'
import type { Board } from '../board.ts'
import { API_PATH, FLEET_PATH } from './config.ts'
import type { MergedPayload } from './merge.ts'
import { renderPage } from './page.ts'
import { toPayload } from './payload.ts'

export interface ServerDeps {
  /** 每次請求呼叫一次。注入讓測試不必碰真實家目錄。 */
  board: () => Board
  /**
   * 合併好的多機看板。
   * `wait` 為 true 時等本輪 peer 抓取完成，給一次性的 CLI 指令用；
   * false 是頁面輪詢，立刻回手上那份。
   *
   * 必填。做成可選的話，「忘了接線」會變成一個空白的頁面而不是一個編不過的
   * 專案，而 `npm test` 不檢查型別，那種漏接不會有任何一條測試抓得到。
   */
  fleet: (wait: boolean) => MergedPayload | Promise<MergedPayload>
  hostName: string
  now: () => number
  /**
   * 服務綁在哪個位址。用來比對 `Host` 標頭，見 `isAllowedHost`。
   *
   * 由呼叫端傳進來而不是問 `server.address()`：路由要在每個請求上比對它，
   * 而 `address()` 在 server 關掉之後回 null。
   */
  bindAddress: string
}

/** 迴圈位址的幾種寫法。只有綁在迴圈上時（測試）才收得到打過來的請求。 */
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]']

/**
 * 這個 `Host` 是不是我們自己。
 *
 * 服務綁在一個可路由的位址上，而瀏覽器的同源政策看的是網域名稱，不是 IP。
 * 攻擊者只要讓 tailnet 上任何一個瀏覽器載入他的頁面，再用 DNS rebinding 把
 * 自己的網域重新指向 `100.x.x.x`，那個頁面就能用同源身分讀走 `/api/sessions`
 * 的全部內容（專案名、session 名、正在跑的指令文字）。CORS 擋不住這個，因為
 * 在瀏覽器眼裡來源根本沒有變，而 port 7391 寫在公開的 repo 裡。
 *
 * 攻擊者能控制的是網域名稱，控制不了 `Host` 要長什麼樣，所以比對 `Host` 就
 * 擋得掉。MagicDNS 的名字一併收下：`<HostName>.<tailnet>.ts.net` 是使用者實際
 * 會打的網址，而那個命名空間由 Tailscale 掌管，不是誰都能註冊來指向這裡。
 */
export function isAllowedHost(header: string | undefined, deps: {
  bindAddress: string
  hostName: string
}): boolean {
  if (header === undefined) return false
  const host = hostOf(header)
  if (host === '') return false
  if (host === deps.bindAddress.toLowerCase()) return true
  if (LOOPBACK.includes(host)) return true
  const name = deps.hostName.toLowerCase()
  return host === name || (host.startsWith(`${name}.`) && host.endsWith('.ts.net'))
}

/** 去掉 port。IPv6 的字面位址在標頭裡是方括號包起來的，那對冒號不能切。 */
function hostOf(header: string): string {
  const h = header.trim().toLowerCase()
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1)
  const colon = h.lastIndexOf(':')
  const host = colon === -1 ? h : h.slice(0, colon)
  return host.replace(/\.$/u, '')
}

/**
 * `/api/sessions` 與 `/api/fleet` 共用的收尾：組出 body 就回 200，組不出來
 * 就回 500。
 *
 * `errorPrefix` 留給呼叫端決定，不合併成同一句：兩條路由的「組不出來」意義
 * 不一樣，`/api/sessions` 是這台機器自己算不出狀態，`/api/fleet` 是連合併
 * 都失敗（`mergeFleet` 已經把「某一台算不出來」吸收掉了，那種情況下這裡
 * 根本不會丟例外，見兩處呼叫端各自的註解）。合併成同一句會讓看的人分不出
 * 是哪一種失敗。
 */
async function respondJson(res: ServerResponse, build: () => unknown | Promise<unknown>, errorPrefix: string): Promise<void> {
  let body: string
  try {
    body = JSON.stringify(await build())
  } catch (err) {
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    res.end(`${errorPrefix}${err instanceof Error ? err.message : String(err)}\n`)
    return
  }
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

/**
 * 唯讀的服務，四條路由。
 *
 * 每次請求即時算，不存快取：一次 `collectStatus` 量到 21 到 46 ms，而頁面
 * 每 5 秒問一次，多疊一層快取只會多一個會過期的東西。
 */
export function createHelmServer(deps: ServerDeps): Server {
  return createServer((req, res) => {
    // 在路由之前。DNS rebinding 打的是 `/api/sessions`，而那條路由的回應
    // 就是這台機器全部的專案名與 session 名。
    if (!isAllowedHost(req.headers.host, deps)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(`helm serve 只接受打到 ${deps.bindAddress} 或 ${deps.hostName} 的請求\n`)
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET, HEAD' })
      res.end('只接受 GET\n')
      return
    }
    // query string 要切掉再比對，否則頁面加上 cache-busting 參數就會掉進 404。
    const path = (req.url ?? '/').split('?')[0]

    if (path === API_PATH) {
      // 空清單會被讀成「這台沒有 session」，那跟「helm 算不出來」是兩件事，
      // 所以錯誤前綴要講的是後者。
      void respondJson(res, () => toPayload(deps.board(), deps.hostName, deps.now()), 'helm 算不出這台機器的狀態：')
      return
    }

    if (path === FLEET_PATH) {
      // 只認 wait=1，供一次性的 CLI 指令等待本輪刷新。
      const wait = new URLSearchParams((req.url ?? '').split('?')[1] ?? '').get('wait') === '1'
      // `deps.fleet()` 丟例外表示連組出一份 payload 都失敗了，那與「某一台
      // 算不出來」不同：後者由 `mergeFleet` 標在那一台上，整份仍然回 200，
      // 走不到這個 catch。
      void respondJson(res, () => deps.fleet(wait), 'helm 組不出這份看板：')
      return
    }

    if (path === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(renderPage())
      return
    }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('沒有這個路徑\n')
  })
}
