import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolvePaths, type HelmPaths } from '../paths.ts'
import { isTailnetIPv4, resolveBindAddress, type BindResult } from '../serve/bind.ts'
import { HELM_SERVE_PORT } from '../serve/config.ts'
import { fetchPeer, type PeerFetchResult } from '../serve/fetch-peer.ts'
import { readPeers, writePeers, type PeerEntry } from '../serve/peers.ts'
import { writeBackup } from '../hook/install.ts'

export interface PeerOverrides {
  home: string
  write: (s: string) => void
  writeErr: (s: string) => void
  /** 注入讓測試不碰網路。 */
  probe: (address: string) => Promise<PeerFetchResult>
  /** 注入讓測試不碰這台機器真的網路介面。 */
  bind: () => BindResult
  now: () => Date
}

type Probe = (address: string) => Promise<PeerFetchResult>
type Write = (s: string) => void
type Bind = () => BindResult

export async function runPeer(
  argv: readonly string[],
  overrides: Partial<PeerOverrides> = {},
): Promise<number> {
  const write = overrides.write ?? ((s: string) => { process.stdout.write(s) })
  const writeErr = overrides.writeErr ?? ((s: string) => { process.stderr.write(s) })
  const paths = resolvePaths(overrides.home === undefined ? {} : { home: overrides.home })
  const probe = overrides.probe ?? ((address: string) => fetchPeer(address, HELM_SERVE_PORT))
  const bind = overrides.bind ?? ((): BindResult => resolveBindAddress())
  const now = overrides.now ?? ((): Date => new Date())

  const [sub = 'list', ...rest] = argv
  if (sub === 'list') return await list(paths, probe, write, writeErr)
  if (sub === 'add') return await add(rest, paths, probe, bind, write, writeErr, now)
  if (sub === 'remove') return remove(rest, paths, write, writeErr, now)
  writeErr(`helm peer 不認得「${sub}」。\n${USAGE}`)
  return 2
}

const USAGE = `用法：
  helm peer                        列出目前的機器，各打一次看通不通
  helm peer add <位址> [--name X]  加一台。不給 --name 就用對方回報的名字
  helm peer remove <名字或位址>    移除一台
`

async function list(paths: HelmPaths, probe: Probe, write: Write, writeErr: Write): Promise<number> {
  const read = readPeers(paths.peersFile)
  if (read.kind === 'invalid') {
    writeErr(`${paths.peersFile} 讀不動：${read.reason}\n`)
    writeErr('下一步：修好那個檔案，或砍掉它重新 helm peer add。\n')
    return 1
  }
  if (read.peers.length === 0) {
    // 沒設定過不是錯誤，但要說得出怎麼開始。
    write('還沒加過其他機器。\n')
    write('下一步：在那台機器上裝好 helm 並跑 helm serve，然後在這裡跑 helm peer add <它的 tailnet 位址>。\n')
    return 0
  }
  let bad = 0
  for (const peer of read.peers) {
    const result = await probe(peer.address)
    if (result.kind === 'ok') {
      // 對方回的名字與設定不符，通常表示位址標錯了：兩台都通，但你以為
      // 在看的是另一台。
      const note = result.payload.host === peer.name ? '' : `（它說它叫 ${result.payload.host}，位址可能標錯了）`
      write(`✓ ${peer.name}  ${peer.address}  通${note}\n`)
    } else {
      bad += 1
      write(`✗ ${peer.name}  ${peer.address}  ${result.reason}\n`)
    }
  }
  return bad === 0 ? 0 : 1
}

async function add(
  argv: readonly string[],
  paths: HelmPaths,
  probe: Probe,
  bind: Bind,
  write: Write,
  writeErr: Write,
  now: () => Date,
): Promise<number> {
  const parsed = parseAdd(argv)
  if (parsed.kind === 'bad') {
    writeErr(`${parsed.reason}\n${USAGE}`)
    return 2
  }

  if (!isTailnetIPv4(parsed.address)) {
    writeErr(`${parsed.address} 不是 tailnet 位址。\n`)
    writeErr('helm 只連 100.64.0.0/10 範圍內的 IPv4，那是 Tailscale 配發的範圍。主機名一律不收：名字可以被解析到任何地方。\n')
    writeErr('下一步：在那台機器上跑 tailscale ip -4 看它的位址。\n')
    return 2
  }

  if (selfAddress(bind) === parsed.address) {
    writeErr(`${parsed.address} 就是這台機器自己的位址。\n`)
    writeErr('加自己會讓同一台機器在頁面上出現兩次，而且 helm 為了畫這一頁會去問它自己。\n')
    writeErr('下一步：在另一台機器上跑 tailscale ip -4，用它印出來的那個位址。\n')
    return 2
  }

  const read = readPeers(paths.peersFile)
  if (read.kind === 'invalid') {
    // 看不懂的設定絕不覆寫。這次寫下去會把使用者手上那份整份換掉。
    writeErr(`${paths.peersFile} 讀不動：${read.reason}\n`)
    writeErr('下一步：先修好那個檔案，不然這次加進去會把它整份覆寫掉。\n')
    return 1
  }

  let name = parsed.name
  if (name === null) {
    const result = await probe(parsed.address)
    if (result.kind === 'unreachable') {
      writeErr(`問不到 ${parsed.address}：${result.reason}\n`)
      writeErr(`下一步：確認那台機器醒著、helm serve 在跑。那台現在關著的話，用 helm peer add ${parsed.address} --name <你要叫它什麼> 直接加。\n`)
      return 1
    }
    if (result.kind === 'error') {
      // 對方有回應，那台醒著、helm 也在跑，只是這條路徑上答不出一份能用的
      // payload。叫使用者去搖機器是白跑一趟，而整輪其他地方（merge、page、
      // doctor）都把這兩種分開了。
      writeErr(`${parsed.address} 有回應，但它給不出一份能用的狀態：${result.reason}\n`)
      writeErr(`下一步：那台機器醒著、helm serve 也在跑，要看的是它那邊的錯誤，在那台上跑 helm doctor。名字自己取也可以直接加：helm peer add ${parsed.address} --name <你要叫它什麼>。\n`)
      return 1
    }
    name = result.payload.host
    write(`它說它叫 ${name}。\n`)
  }

  const clash = read.peers.find((p) => p.name === name && p.address !== parsed.address)
  if (clash !== undefined) {
    writeErr(`已經有一台叫「${name}」（${clash.address}）。\n`)
    writeErr('下一步：用 --name 給這台另一個名字。名字要能認出是哪一台，helm peer remove 也是用它。\n')
    return 1
  }

  const existing = read.peers.find((p) => p.address === parsed.address)
  if (existing !== undefined && existing.name === name) {
    // 什麼都沒變就不要動設定檔：寫下去會多留一份備份，而「名字從 X 改成 X」
    // 是一句在描述沒發生過的事的話。
    write(`這台已經在清單裡，名字也還是「${name}」，沒有改動。\n`)
    write(countLine(read.peers.length))
    return 0
  }

  const entry: PeerEntry = { name, address: parsed.address }
  const next = existing === undefined
    ? [...read.peers, entry]
    : read.peers.map((p) => (p.address === parsed.address ? entry : p))

  if (!backupThenWrite(paths, next, write, writeErr, now)) return 1

  write(existing === undefined
    ? `加好了：${name} ${parsed.address}\n`
    : `這台已經在清單裡，名字從「${existing.name}」改成「${name}」。\n`)
  write(countLine(next.length))
  return 0
}

function countLine(count: number): string {
  return `目前有 ${count} 台。記得在那台機器上也跑一次 helm peer add，兩邊都加了才是兩邊都看得到。\n`
}

/**
 * 這台機器自己的 tailnet 位址，拿不到時是 null。
 *
 * 拿不到就跳過那個檢查而不是讓整個指令失敗：這台還沒連上 tailnet 時
 * `helm peer add` 仍然該加得成（設定檔與能不能綁位址是兩件事），而這個檢查
 * 擋的是一個一眼看得出來的錯，不是安全邊界。
 */
function selfAddress(bind: Bind): string | null {
  const bound = bind()
  return bound.kind === 'ok' ? bound.address : null
}

function remove(
  argv: readonly string[],
  paths: HelmPaths,
  write: Write,
  writeErr: Write,
  now: () => Date,
): number {
  const key = argv[0]
  if (key === undefined || argv.length > 1) {
    writeErr(USAGE)
    return 2
  }
  const read = readPeers(paths.peersFile)
  if (read.kind === 'invalid') {
    writeErr(`${paths.peersFile} 讀不動：${read.reason}\n`)
    writeErr('下一步：修好那個檔案，或砍掉它重新 helm peer add。\n')
    return 1
  }
  const byName = read.peers.filter((p) => p.name === key)
  const byAddress = read.peers.filter((p) => p.address === key)
  const matches = byName.length > 0 ? byName : byAddress
  // 目前這個分支不可達：readPeers 先用 firstClash 保證名字與位址各自全域唯一，
  // matches 又只會取名字或位址其中一邊。仍保留它是因為將來若改動 peers.ts
  // 讓這個保證消失，拒絕比多刪一台便宜，使用者只需再跑一次 helm peer add。
  if (matches.length > 1) {
    const candidates = matches.map((p) => `${p.name}（${p.address}）`).join('、')
    writeErr(`「${key}」對到多台：${candidates}。\n`)
    writeErr('下一步：請用更明確的名字或位址再執行 helm peer remove；目前沒有改動設定。\n')
    return 1
  }
  const target = matches[0]
  if (target === undefined) {
    writeErr(`清單裡沒有「${key}」。跑 helm peer 看目前有哪些。\n`)
    return 1
  }
  const next = read.peers.filter((p) => p !== target)
  if (!backupThenWrite(paths, next, write, writeErr, now)) return 1
  write(`移除了「${key}」，剩 ${next.length} 台。\n`)
  return 0
}

interface ParsedAdd {
  kind: 'ok'
  address: string
  name: string | null
}

function parseAdd(argv: readonly string[]): ParsedAdd | { kind: 'bad'; reason: string } {
  let address: string | null = null
  let name: string | null = null
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? ''
    if (arg === '--name') {
      const value = argv[i + 1]
      if (value === undefined) return { kind: 'bad', reason: '--name 後面要接一個名字' }
      name = value.trim()
      i += 1
      continue
    }
    // 多給一個位置參數通常是打錯了。默默忽略的話使用者會以為它生效了。
    if (address !== null) return { kind: 'bad', reason: `不認得「${arg}」。` }
    address = arg
  }
  if (address === null) return { kind: 'bad', reason: '要給一個位址。' }
  if (name !== null && name === '') return { kind: 'bad', reason: '名字不能是空的。' }
  return { kind: 'ok', address, name }
}

/** 先備份再寫。備份失敗就整個不動，照 install 的規矩。 */
function backupThenWrite(
  paths: HelmPaths,
  peers: readonly PeerEntry[],
  write: Write,
  writeErr: Write,
  now: () => Date,
): boolean {
  if (existsSync(paths.peersFile)) {
    const stamp = now().toISOString().replace(/[:.]/g, '-')
    const backup = join(paths.backupsDir, `peers-${stamp}.${process.pid}.json`)
    try {
      mkdirSync(paths.backupsDir, { recursive: true })
      writeBackup(backup, readFileSync(paths.peersFile, 'utf8'))
      write(`已備份原本的設定到 ${backup}\n`)
    } catch (err) {
      writeErr(`備份失敗，這次不動設定：${err instanceof Error ? err.message : String(err)}\n`)
      writeErr(`下一步：檢查 ${paths.backupsDir} 的權限與剩餘空間。備份沒有成功，設定完全沒有被動過，修好之後重跑一次是安全的。\n`)
      return false
    }
  }
  if (!writePeers(paths.peersFile, peers)) {
    writeErr(`寫不進 ${paths.peersFile}，設定沒有改到。\n`)
    writeErr(`下一步：檢查 ${paths.helmHome} 的權限與剩餘空間。寫入是先寫暫存檔再改名，失敗時暫存檔會被清掉，原本的設定還在。\n`)
    return false
  }
  return true
}
