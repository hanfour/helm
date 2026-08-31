import { createServer, type Server } from 'node:http'
import type { Board } from '../board.ts'
import { API_PATH } from './config.ts'
import { renderPage } from './page.ts'
import { toPayload } from './payload.ts'

export interface ServerDeps {
  /** 每次請求呼叫一次。注入讓測試不必碰真實家目錄。 */
  board: () => Board
  hostName: string
  now: () => number
}

/**
 * 唯讀的服務，三條路由。
 *
 * 每次請求即時算，不存快取：一次 `collectStatus` 量到 21 到 46 ms，而頁面
 * 每 5 秒問一次，多疊一層快取只會多一個會過期的東西。
 */
export function createHelmServer(deps: ServerDeps): Server {
  return createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET, HEAD' })
      res.end('只接受 GET\n')
      return
    }
    // query string 要切掉再比對，否則頁面加上 cache-busting 參數就會掉進 404。
    const path = (req.url ?? '/').split('?')[0]

    if (path === API_PATH) {
      let body: string
      try {
        body = JSON.stringify(toPayload(deps.board(), deps.hostName, deps.now()))
      } catch (err) {
        // 空清單會被讀成「這台沒有 session」，那跟「helm 算不出來」是兩件事。
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        res.end(`helm 算不出這台機器的狀態：${err instanceof Error ? err.message : String(err)}\n`)
        return
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(body)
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
