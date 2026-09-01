import { isTailnetIPv4 } from './bind.ts'
import { API_PATH, PEER_MAX_BYTES, PEER_TIMEOUT_MS } from './config.ts'
import { FleetPayloadSchema, type FleetPayload } from './payload.ts'

/**
 * 抓一台機器的三種結果。
 *
 * `error` 與 `unreachable` 的分界是使用者的下一步：對方有回應但內容不能用，
 * 要看的是那台的錯誤；根本沒接上，要看的是那台醒著沒。分錯會讓頁面給出一個
 * 白跑一趟的建議。
 */
export type PeerFetchResult =
  | { kind: 'ok'; payload: FleetPayload }
  | { kind: 'error'; reason: string }
  | { kind: 'unreachable'; reason: string }

/** 注入讓測試不碰網路。簽章與全域 `fetch` 相容。 */
export type Fetcher = (url: string, init: RequestInit) => Promise<Response>

/** 回應大到超出上限。用一個自己的類別，才分得出它與網路錯誤。 */
class TooBig extends Error {}

export async function fetchPeer(
  address: string,
  port: number,
  fetcher: Fetcher = globalThis.fetch,
): Promise<PeerFetchResult> {
  // 護欄放在真的發請求的這一層，不是靠「呼叫端只傳 tailnet 位址」這個約定。
  // `peers.ts` 讀取時已經驗過一次，這是第二道：約定在別人改程式的那一天
  // 就沒了，而這個檢查便宜到沒有理由不放在傷害發生的位置。
  if (!isTailnetIPv4(address)) {
    return { kind: 'error', reason: `${address} 不在 tailnet 範圍（100.64.0.0/10），沒有去打` }
  }

  // 問的是 API_PATH 不是 FLEET_PATH：那條路徑不會再往外問任何人，所以
  // 「每台都是聚合器」不會轉成無限迴圈。
  const url = `http://${address}:${port}${API_PATH}`

  let res: Response
  try {
    res = await fetcher(url, {
      // 對方回一個 302 就能把 helm 導去範圍外的任何 URL，上面那道檢查等於沒做。
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(PEER_TIMEOUT_MS),
    })
  } catch (err) {
    return { kind: 'unreachable', reason: reasonOf(err) }
  }

  if (!res.ok) return { kind: 'error', reason: `回了 HTTP ${res.status}${await bodyNote(res)}` }

  let text: string
  try {
    text = await readCapped(res)
  } catch (err) {
    return err instanceof TooBig
      ? { kind: 'error', reason: `回應超過 ${PEER_MAX_BYTES} bytes 的上限，整份沒有收下` }
      : { kind: 'unreachable', reason: reasonOf(err) }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { kind: 'error', reason: '回的不是合法的 JSON' }
  }

  const result = FleetPayloadSchema.safeParse(parsed)
  if (!result.success) {
    // 一份形狀不對的 payload 沒有理由相信它其中一半。
    const first = result.error.issues[0]
    const where = first === undefined ? '未知' : `${first.path.join('.')} ${first.message}`
    return { kind: 'error', reason: `回的形狀不對：${where}` }
  }
  return { kind: 'ok', payload: result.data }
}

/**
 * 邊讀邊數，超過上限就中止。
 *
 * 不靠 `content-length`：那個標頭是對方寫的，一個被入侵的 peer 可以填一個
 * 小數字再送無限長的內容。也不先 `res.text()` 再量長度，那時記憶體已經吃掉了。
 */
async function readCapped(res: Response): Promise<string> {
  const body = res.body
  // 沒有 body 的回應在這條路徑上不該出現。當成空字串讓下一步的 JSON 解析
  // 去說「不是合法的 JSON」，比在這裡多開一個分支清楚。
  if (body === null) return ''
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > PEER_MAX_BYTES) {
      await reader.cancel()
      throw new TooBig()
    }
    chunks.push(value)
  }
  return new TextDecoder().decode(joined(chunks, total))
}

/** 把讀到的分段接成一段。建一個新的 buffer，不動傳進來的那些。 */
function joined(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total)
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.length
  }
  return out
}

/**
 * 非 200 時從 body 帶回來的字數上限。
 *
 * 這句話要印在 `helm peer` 的一行裡與頁面的括號裡，對方回一整頁 HTML 時
 * 不能整片貼上去。
 */
const REASON_CHARS = 200

/**
 * 把對方寫在 body 裡的話帶回來，前面加一個冒號；沒有可帶的就回空字串。
 *
 * 只留狀態碼的話，403 就只剩一個數字，而它 body 裡那句「helm serve 只接受
 * 打到 100.64.0.9 或 mac-mini 的請求」是整條路徑上唯一說得出怎麼修的字。
 */
async function bodyNote(res: Response): Promise<string> {
  let text: string
  try {
    text = await readCapped(res)
  } catch {
    // body 讀不到或超過上限時只剩狀態碼可說。這不是把錯誤吞掉：狀態碼本身
    // 照樣回得去，而讀不到 body 時能補的資訊本來就是零。
    return ''
  }
  const line = text.replace(/\s+/g, ' ').trim()
  if (line === '') return ''
  return line.length <= REASON_CHARS ? `：${line}` : `：${line.slice(0, REASON_CHARS)}…`
}

function reasonOf(err: unknown): string {
  // `AbortSignal.timeout` 中止時丟的是一個 name 為 TimeoutError 的
  // DOMException，它的 message 只說「The operation was aborted」，沒說等多久。
  if (err instanceof Error && err.name === 'TimeoutError') {
    return `超過 ${PEER_TIMEOUT_MS} ms 沒有回應`
  }
  if (!(err instanceof Error)) return String(err)
  // Node 的 fetch 連線失敗時丟的是 `TypeError: fetch failed`，那句話對使用者
  // 沒有任何用處：真正的原因（connect ECONNREFUSED 100.64.0.1:7391）在 `cause`
  // 那一層。這個字串會出現在 `helm peer add` 打錯位址的第一句，而那個指令的
  // 整個存在理由就是讓位址打錯在按下 enter 的當下講清楚。
  const cause = causeOf(err.cause)
  return cause === null ? err.message : `${err.message}：${cause}`
}

/** 往 `cause` 走一層。走不出東西時回 null，讓呼叫端維持原本那句。 */
function causeOf(cause: unknown): string | null {
  // 一個名字同時有 A 與 AAAA 兩筆時，Node 把兩次連線失敗包成 AggregateError，
  // 而它自己的 message 是空的，有用的東西在 `errors` 裡。
  if (cause instanceof AggregateError) {
    const first: unknown = cause.errors[0]
    return first === undefined ? textOf(cause) : causeOf(first)
  }
  if (cause instanceof Error) return textOf(cause)
  if (typeof cause === 'string') return cause.trim() === '' ? null : cause.trim()
  return null
}

/**
 * 一個 Node 的系統錯誤講成一句話。
 *
 * `message` 通常已經含著 code（`connect ECONNREFUSED 100.64.0.1:7391`），
 * 沒含的時候才補上：那是使用者拿去搜尋的關鍵字。
 */
function textOf(err: Error): string | null {
  const raw = (err as NodeJS.ErrnoException).code
  const code = typeof raw === 'string' && raw !== '' ? raw : null
  const message = err.message.trim()
  if (message === '') return code
  return code !== null && !message.includes(code) ? `${message}（${code}）` : message
}
