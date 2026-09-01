import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { z } from 'zod'
import { isTailnetIPv4 } from './bind.ts'

/** 設定檔裡的一台機器。 */
export interface PeerEntry {
  name: string
  address: string
}

/**
 * 讀取的結果只有兩種。
 *
 * 「檔案不存在」歸在 `ok` 的空清單裡：還沒加過機器是正常狀態。「檔案在但
 * 讀不動」必須說出來，靜靜當成空清單會讓使用者看著一個少了半數機器的頁面
 * 而不知道為什麼。
 */
export type PeersRead =
  | { kind: 'ok'; peers: PeerEntry[] }
  | { kind: 'invalid'; reason: string }

const MAX_NAME = 64

const EntrySchema = z.object({
  name: z.string().min(1, '不能是空的').max(MAX_NAME, `不能超過 ${MAX_NAME} 個字`),
  // 只收位址字面值，不收主機名：名字可以被解析到任何地方，收下它等於讓
  // 範圍檢查失去意義。`isTailnetIPv4` 是 `bind.ts` 用來挑綁定位址的同一個
  // 判斷，兩處共用一份，不寫第二份。
  address: z.string().refine(isTailnetIPv4, '不是 100.64.0.0/10 範圍內的 IPv4 位址'),
})

const FileSchema = z.object({ peers: z.array(EntrySchema) })

export function readPeers(file: string): PeersRead {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'ok', peers: [] }
    return { kind: 'invalid', reason: `讀不動：${message(err)}` }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (err) {
    return { kind: 'invalid', reason: `不是合法的 JSON：${message(err)}` }
  }

  const result = FileSchema.safeParse(parsed)
  if (!result.success) return { kind: 'invalid', reason: describe(result.error) }

  const clash = firstClash(result.data.peers)
  if (clash !== null) return { kind: 'invalid', reason: clash }

  return { kind: 'ok', peers: result.data.peers }
}

/** 回傳有沒有寫成功。靜默失敗會讓使用者以為機器加進去了。 */
export function writePeers(file: string, peers: readonly PeerEntry[]): boolean {
  const temp = `${file}.${process.pid}.tmp`
  try {
    // 建目錄也要在 try 裡面。放在外面的話，`~/.helm` 建不起來時這個函式是
    // 往上丟例外而不是回 false，呼叫端那句「檢查 ~/.helm 的權限與剩餘空間」
    // 就永遠印不出來。
    mkdirSync(dirname(file), { recursive: true })
    // 0600：這個檔案記著使用者其他機器的 tailnet 位址，而 ~/.helm 是
    // 世界可讀的。與隔壁 `remote/cache.ts` 的 PR 快取同一個理由。
    writeFileSync(temp, `${JSON.stringify({ peers }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, file)
    return true
  } catch {
    // 清暫存檔自己也可能失敗（路徑上有一段根本不是目錄時 `force` 擋不掉
    // ENOTDIR），而那不該把一次寫入失敗變成往上丟的例外：呼叫端要的是 false
    // 加上它自己準備好的下一步。清不掉的那個檔案在這種情況下也根本沒被建出來。
    try {
      rmSync(temp, { force: true })
    } catch {
      // 沒有別的可做，寫入失敗本身已經由回傳值說出去了。
    }
    return false
  }
}

/**
 * 把 zod 的問題講成使用者改得動的話。
 *
 * `issues[].path` 長這樣：`['peers', 1, 'address']`。直接印 `path.join('.')`
 * 會得到 `peers.1.address`，那要求使用者自己把 0 起算的索引換算成第幾筆。
 */
function describe(error: z.ZodError): string {
  return error.issues.map((issue) => {
    const [, index, field] = issue.path
    return typeof index === 'number' && typeof field === 'string'
      ? `第 ${index + 1} 筆的 ${field}：${issue.message}`
      : `${issue.path.length === 0 ? '整份設定' : issue.path.join('.')}：${issue.message}`
  }).join('；')
}

/**
 * 名字或位址撞號。
 *
 * 名字撞號會讓 `helm peer remove <名字>` 不知道刪哪一台；位址撞號會讓同一台
 * 機器被問兩次，並在頁面上出現兩組一模一樣的內容。
 */
function firstClash(peers: readonly PeerEntry[]): string | null {
  const names = new Set<string>()
  const addresses = new Set<string>()
  for (const peer of peers) {
    if (names.has(peer.name)) return `有兩台叫「${peer.name}」，名字要能認出是哪一台`
    if (addresses.has(peer.address)) return `位址 ${peer.address} 出現兩次`
    names.add(peer.name)
    addresses.add(peer.address)
  }
  return null
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
