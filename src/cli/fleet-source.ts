import type { HelmPaths } from '../paths.ts'
import { FLEET_PATH, LOCAL_FLEET_MAX_BYTES, LOCAL_FLEET_TIMEOUT_MS } from '../serve/config.ts'
import type { Fetcher } from '../serve/fetch-peer.ts'
import type { MergedPayload } from '../serve/merge.ts'
import { MergedPayloadSchema } from '../serve/merged-schema.ts'
import { readServeRecord } from '../serve/record.ts'

export type FleetSourceResult =
  | { kind: 'ok'; merged: MergedPayload }
  | { kind: 'unavailable'; reason: string }

/** 拿不到時讓呼叫端退回本機資料，不讓網路或格式錯誤終止 CLI。 */
export async function fetchLocalFleet(
  paths: HelmPaths,
  deps: { fetch?: Fetcher } = {},
): Promise<FleetSourceResult> {
  try {
    const record = readServeRecord(paths.serveFile)
    if (record === null) return { kind: 'unavailable', reason: '找不到有效的服務紀錄，請先啟動 helm serve' }
    // serve 綁的是紀錄中的 Tailscale 位址，並不聽 loopback。
    const res = await (deps.fetch ?? globalThis.fetch)(`http://${record.address}:${record.port}${FLEET_PATH}?wait=1`, {
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(LOCAL_FLEET_TIMEOUT_MS),
    })
    if (res.status !== 200) {
      // 不讀錯誤 body，狀態碼足以讓 CLI 說明為何退回本機。
      void res.body?.cancel().catch(() => {})
      return { kind: 'unavailable', reason: `回了 HTTP ${res.status}` }
    }
    const text = await readCapped(res)
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return { kind: 'unavailable', reason: '回的不是合法的 JSON' }
    }
    const result = MergedPayloadSchema.safeParse(parsed)
    if (!result.success) return { kind: 'unavailable', reason: '回應不是 helm 的格式' }
    return { kind: 'ok', merged: result.data }
  } catch (err) {
    return { kind: 'unavailable', reason: reasonOf(err) }
  }
}

/** 不信 content-length；邊讀邊數 bytes，超限立即取消。 */
async function readCapped(res: Response): Promise<string> {
  if (res.body === null) return ''
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > LOCAL_FLEET_MAX_BYTES) {
        void reader.cancel().catch(() => {})
        throw new Error(`回應超過 ${LOCAL_FLEET_MAX_BYTES} bytes 的上限，整份沒有收下`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(bytes)
}

function reasonOf(err: unknown): string {
  if (!(err instanceof Error)) return String(err)
  if (err.name === 'TimeoutError') return `超過 ${LOCAL_FLEET_TIMEOUT_MS} ms 沒有回應`
  const cause = err.cause instanceof AggregateError ? err.cause.errors[0] as unknown : err.cause
  const detail = cause instanceof Error ? cause.message || (cause as NodeJS.ErrnoException).code : cause
  return typeof detail === 'string' && detail !== '' ? `${err.message}：${detail}` : err.message
}
