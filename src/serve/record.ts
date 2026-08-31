import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * 正在跑的服務宣稱自己綁在哪裡。
 *
 * `doctor` 拿它跟 Tailscale 目前的位址比對。這只是宣稱，不是證據：檔案還在
 * 而服務已經死掉是常態，所以 `doctor` 另外會實際打一次。
 */
export interface ServeRecord {
  address: string
  port: number
  pid: number
  startedAt: number
  host: string
}

export function writeServeRecord(file: string, record: ServeRecord): void {
  mkdirSync(dirname(file), { recursive: true })
  // temp + rename，與 hook 寫 live 檔同一套：讀的人不會看到寫到一半的檔案。
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, file)
}

export function readServeRecord(file: string): ServeRecord | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const r = parsed as Record<string, unknown>
  // 半份紀錄比沒有紀錄更糟：doctor 會拿一個 undefined 去比對位址並宣告一致。
  if (typeof r['address'] !== 'string' || typeof r['host'] !== 'string') return null
  if (typeof r['port'] !== 'number' || typeof r['pid'] !== 'number' || typeof r['startedAt'] !== 'number') return null
  return {
    address: r['address'],
    port: r['port'],
    pid: r['pid'],
    startedAt: r['startedAt'],
    host: r['host'],
  }
}
