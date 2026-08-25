import { closeSync, openSync, readSync, statSync } from 'node:fs'

/**
 * 32 KB 在這台機器的 898 個 transcript 上命中 898 個，不需要退回檔頭。
 *
 * 8 KB 只命中 705 個，而且整體更慢（68.3 ms 對 52.9 ms）：那 157 次退回檔頭
 * 的讀取要跨過第一行的 attachment，byte 位置 p90 是 153 KB。
 */
const WINDOW_BYTES = 32 * 1024

/**
 * 一個 transcript 的頂層 `entrypoint` 欄位，讀不到就是 null。
 *
 * 逐行 `JSON.parse` 而不是拿正則掃位元組。正則今天在這台機器上 0 次誤中，但
 * 那是意外不是設計：使用者對話內容裡的引號在 JSON 行裡是跳脫的 `\"`，所以
 * `"entrypoint"` 對不上。會中的是同一行裡另一個沒跳脫的 `entrypoint` 鍵，例如
 * 工具呼叫的參數，而 helm 自己的 session 正好在討論這個欄位。
 *
 * 讀檔尾不讀檔頭：`entrypoint` 幾乎都落在第 2 或第 3 行，但要讀到它的 byte
 * 位置中位是 4.5 KB、p90 是 153 KB、最大 3.9 MB，因為第一行常是一整包
 * attachment。檔尾的行是一般對話行，小得多。
 */
export function readEntrypoint(path: string): string | null {
  let fd: number | null = null
  try {
    fd = openSync(path, 'r')
    const size = statSync(path).size
    if (size === 0) return null
    const start = Math.max(0, size - WINDOW_BYTES)
    const length = size - start
    const buf = Buffer.allocUnsafe(length)
    const read = readSync(fd, buf, 0, length, start)
    const lines = buf.toString('utf8', 0, read).split('\n')
    // 窗口不是從第 0 個位元組開始時，第一段一定是被切一半的行。
    for (const raw of start > 0 ? lines.slice(1) : lines) {
      const value = entrypointOf(raw)
      if (value !== null) return value
    }
    return null
  } catch {
    // 檔案在 readdir 與這裡之間被刪掉、權限不足、或路徑根本不存在。這些都是
    // 「這個 session 判斷不出來」，不是要讓整個看板倒下的事。
    return null
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

function entrypointOf(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const value = (parsed as Record<string, unknown>)['entrypoint']
  return typeof value === 'string' && value !== '' ? value : null
}
