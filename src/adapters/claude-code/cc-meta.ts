import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { readEntrypoint } from './entrypoint.ts'

interface Entry {
  entrypoint: string
  /** 快取當下的檔案大小。transcript 只會長大，變小代表換了一個檔。 */
  sizeBytes: number
}

export interface EntrypointCache {
  get: (path: string) => Entry | undefined
  set: (path: string, entry: Entry) => void
  flush: () => void
}

/**
 * 獨立的快取檔，不共用 `cache/store.ts`。
 *
 * 那個檔的 `writeCache` 是 read-modify-write 且沒有版本檢查，而它唯一的呼叫端
 * 是一次 57 到 86 秒的 LLM 路徑。讓 `helm menu` 每 5 秒寫同一個檔，會蓋掉剛
 * 產生的簡報。
 *
 * 這裡的快取沒有上限也不會過期，這是對的而不只是圖方便：一份 transcript 的
 * `entrypoint` 跟 `codex/meta.ts` 的 `session_meta` 一樣，寫過就不變。它幾乎
 * 都落在第 2 或第 3 行（見 `entrypoint.ts` 的說明），之後這個 session 不管再
 * 長多少行，這個欄位的值都是同一個。`sizeBytes` 只用來偵測「檔案變小代表換了
 * 一個檔」，不是拿來做過期判斷。
 *
 * **只快取成功。** 讀不到的不記，理由與 `codex/meta.ts` 相同：Claude Code 會
 * 先建檔再寫第一行，一次落在那個窗口的 poll 會讀到半個檔，而把它記起來等於讓
 * 那個 session 永遠判斷不出來。重讀一個真的壞掉的檔每次只花一個 open。
 */
export function loadEntrypointCache(file: string): EntrypointCache {
  const entries = new Map<string, Entry>(Object.entries(readCacheFile(file)))
  let dirty = false

  return {
    get: (path) => entries.get(path),
    set: (path, entry) => {
      entries.set(path, entry)
      dirty = true
    },
    flush: () => {
      // 沒有新東西就不寫。`helm menu` 每 5 秒跑一次，重寫沒變的檔是純耗損。
      if (!dirty) return
      dirty = false
      writeAtomic(file, Object.fromEntries(entries))
    },
  }
}

/** 快取優先，讀不到才開檔。 */
export function resolveEntrypoint(
  path: string,
  sizeBytes: number,
  cache: EntrypointCache,
  read: (p: string) => string | null = readEntrypoint,
): string | null {
  const cached = cache.get(path)
  // 只有變小才作廢：transcript 每一輪都在長，用 mtime 或精確 size 當 key 會讓
  // 命中率變成 0。變小代表這個路徑換了一個檔（被截斷、被換掉）。
  if (cached !== undefined && sizeBytes >= cached.sizeBytes) return cached.entrypoint
  const value = read(path)
  if (value !== null) cache.set(path, { entrypoint: value, sizeBytes })
  return value
}

function readCacheFile(file: string): Record<string, Entry> {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    // 第一次跑時本來就沒有，而壞掉不比沒有更糟：每一筆都能從 transcript 重推。
    return {}
  }
  if (!isRecord(parsed)) return {}
  const out: Record<string, Entry> = {}
  for (const [key, value] of Object.entries(parsed)) {
    if (!isRecord(value)) continue
    const { entrypoint, sizeBytes } = value
    if (typeof entrypoint === 'string' && entrypoint !== '' && typeof sizeBytes === 'number') {
      out[key] = { entrypoint, sizeBytes }
    }
  }
  return out
}

function writeAtomic(file: string, value: unknown): void {
  const temp = `${file}.${process.pid}.tmp`
  try {
    // 0600：這份檔對映這台機器上每一個專案路徑。
    writeFileSync(temp, `${JSON.stringify(value)}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, file)
  } catch {
    // 快取寫不出去只讓下一次 poll 多花 59 到 68 ms（暖跑重讀 entrypoint 的成本，
    // 見 scan.ts 開頭的量測），其他什麼都不影響。
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}
