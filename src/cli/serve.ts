import type { Server } from 'node:http'
import { createHelmServer } from '../serve/server.ts'
import { resolveBindAddress, type BindResult } from '../serve/bind.ts'
import { HELM_SERVE_PORT } from '../serve/config.ts'
import { createPeerCache } from '../serve/peer-cache.ts'
import { fetchPeer, type PeerFetchResult } from '../serve/fetch-peer.ts'
import { readPeers } from '../serve/peers.ts'
import { mergeFleet, type MergedPayload } from '../serve/merge.ts'
import { toPayload, type FleetPayload } from '../serve/payload.ts'
import { writeServeRecord } from '../serve/record.ts'
import { resolvePaths, type HelmPaths } from '../paths.ts'
import { collectStatus } from './status.ts'
import { queryProcesses } from '../adapters/claude-code/processes.ts'
import type { Board } from '../board.ts'

export interface ServeOverrides {
  home: string
  port: number
  bind: () => BindResult
  board: () => Board
  write: (s: string) => void
  writeErr: (s: string) => void
  /**
   * 只有測試會傳。真的去打另一台機器會讓測試隨網路狀態時綠時紅。
   */
  peerFetch: (address: string) => Promise<PeerFetchResult>
  /**
   * 只有測試會傳。給了就代表呼叫端要自己決定何時關掉，`runServe` 立刻返回；
   * 沒給的話這個行程就一直聽下去，那是 LaunchAgent 底下的正常樣子。
   *
   * 第二個參數把 server 本身也交出去，只為了讓測試能在 listen 成功後手動
   * `emit('error', ...)`，驗證執行期錯誤真的會被寫進 stderr 而不是被吞掉。
   */
  onListening: (stop: () => Promise<void>, server: Server) => void
}

/**
 * 常駐服務每次請求算一次狀態，而且明確地不 fork PR 更新。
 *
 * `collectStatus` 結尾會在快取過期時 fork 一個 detached 的 `gh`，但這份
 * payload 根本不帶 `prs` 與 `prDegraded`，那份工作沒有消費者。觸發者是一個
 * 遠端請求，發生在一個 24 小時常駐的行程裡 —— `collectStatus` 的第四個參數
 * 就是為這件事準備的。
 */
export function serveBoard(paths: HelmPaths, collect = collectStatus): Board {
  return collect(paths, Date.now(), queryProcesses, NO_PR_REFRESH)
}

/** 具名，這樣測試看得出 serve 交出去的不是真的那一個。 */
export const NO_PR_REFRESH = (): void => {}

/**
 * `helm serve`：起一個唯讀服務，綁在這台機器的 Tailscale 位址上。
 *
 * 拿不到位址就退出。退回綁 `0.0.0.0` 會把看板開在整個區網上，那是使用者
 * 沒有要求的事。
 */
export async function runServe(
  argv: readonly string[],
  overrides: Partial<ServeOverrides> = {},
): Promise<number> {
  const write = overrides.write ?? ((s: string) => { process.stdout.write(s) })
  const writeErr = overrides.writeErr ?? ((s: string) => { process.stderr.write(s) })
  const paths = resolvePaths(overrides.home === undefined ? {} : { home: overrides.home })
  const port = overrides.port ?? HELM_SERVE_PORT

  // `serve` 一個參數都不吃。默默忽略的話，`helm serve --port 8080` 會照常起在
  // 7391，而使用者以為他換了 port —— 又一個「回報成功但事情沒發生」。
  if (argv.length > 0) {
    writeErr(`helm serve 不接受參數（收到 ${argv.join(' ')}）。port 固定 ${HELM_SERVE_PORT}，說明請跑 helm help。\n`)
    return 2
  }

  const bound = (overrides.bind ?? (() => resolveBindAddress()))()
  if (bound.kind === 'failed') {
    writeErr(`helm serve 起不來：${bound.reason}\n下一步：${bound.nextStep}\n`)
    return 1
  }

  const board = overrides.board ?? (() => serveBoard(paths))

  const cache = createPeerCache({
    // 對方的 port 是固定的 HELM_SERVE_PORT，不是本機這一個：測試會把本機
    // 綁到隨機 port，而那與另一台機器聽在哪無關。
    fetch: overrides.peerFetch ?? ((address) => fetchPeer(address, HELM_SERVE_PORT)),
    now: () => Date.now(),
    // 快取自己壞掉時要看得見。這個行程在 LaunchAgent 底下常駐，stderr 進的是
    // launchd 的 log，那是唯一還查得到的地方。
    reportError: (line) => { writeErr(line) },
  })

  const fleet = async (wait: boolean): Promise<MergedPayload> => {
    // 每次請求重讀。這個檔案只有幾百 bytes，換到的是 `helm peer add` 之後
    // 不必重啟服務。
    const read = readPeers(paths.peersFile)
    const peers = read.kind === 'ok' ? read.peers : []
    const round = cache.refreshIfStale(peers, Date.now())
    if (wait) {
      // 只等本輪；settled() 會連等待期間其他請求排入的工作一起等。
      await Promise.allSettled(round)
    }

    // 等待後才取時間與收集本機資料，避免低估 peer 年齡或把舊資料標成即時。
    const now = Date.now()
    let payload: FleetPayload | null = null
    let error: string | null = null
    try {
      payload = toPayload(board(), bound.hostName, now)
    } catch (err) {
      // 本機算不出來時不整條回 500：另一台機器的內容還是好的，一台壞掉
      // 不該讓另一台也看不到。
      error = err instanceof Error ? err.message : String(err)
    }

    return mergeFleet({
      self: { name: bound.hostName, payload, error },
      peers: peers.map((entry) => ({ entry, snapshot: cache.snapshot(entry.address) })),
      peersError: read.kind === 'invalid' ? read.reason : null,
      now,
    })
  }

  const server = createHelmServer({
    board,
    fleet,
    hostName: bound.hostName,
    bindAddress: bound.address,
    now: () => Date.now(),
  })

  try {
    await new Promise<void>((resolve, reject) => {
      // 具名起來，這樣 listen 成功後可以用同一個參照把它換掉：`once` 只在錯誤
      // 真的發生時才自動移除，listen 成功的路徑上它會一直掛著。
      const handleStartupError = (err: Error): void => { reject(err) }
      server.once('error', handleStartupError)
      server.listen(port, bound.address, () => {
        server.off('error', handleStartupError)
        resolve()
      })
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const busy = /EADDRINUSE/.test(msg)
    writeErr(`helm serve 起不來：無法在 ${bound.address}:${port} 聽（${msg}）\n`)
    writeErr(busy
      ? `下一步：那個 port 已經有人在用。lsof -nP -iTCP:${port} -sTCP:LISTEN 看是誰。\n`
      : '下一步：確認那個位址仍然屬於這台機器，tailscale status 會列出來。\n')
    return 1
  }

  // 服務是常駐的：listen 成功之後，執行期真的發生的 server 錯誤（例如底層
  // socket 出問題）不能被靜默吞掉，得寫進 stderr 讓人看得到。
  server.on('error', (err: Error) => {
    writeErr(`helm serve 執行期發生錯誤：${err.message}\n`)
  })

  const actual = server.address()
  const listeningPort = typeof actual === 'object' && actual !== null ? actual.port : port
  writeServeRecord(paths.serveFile, {
    address: bound.address,
    port: listeningPort,
    pid: process.pid,
    startedAt: Date.now(),
    host: bound.hostName,
  })

  write(`helm serve 起來了，手機開這個網址：http://${bound.address}:${listeningPort}\n`)
  write(`按 Ctrl-C 停止。狀態記在 ${paths.serveFile}。\n`)

  const stop = () => new Promise<void>((resolve) => { server.close(() => resolve()) })
  if (overrides.onListening !== undefined) {
    overrides.onListening(stop, server)
    return 0
  }
  // 沒有測試接手時就一直聽下去。這個 Promise 永遠不 resolve，行程由
  // LaunchAgent 或 Ctrl-C 結束。
  await new Promise<never>(() => {})
  return 0
}
