import { hostname, networkInterfaces, type NetworkInterfaceInfo } from 'node:os'

export type BindResult =
  | { kind: 'ok'; address: string; hostName: string }
  | { kind: 'failed'; reason: string; nextStep: string }

/**
 * 讀這台機器的網路介面。注入讓測試不碰真的介面清單。
 *
 * 形狀就是 `os.networkInterfaces()` 的回傳型別：介面名稱對到位址陣列，而某個
 * 名稱可能不存在，所以值是 optional。
 */
export type InterfaceReader = () => NodeJS.Dict<NetworkInterfaceInfo[]>

/** 讀這台機器的名字。注入的理由相同：不讓測試取決於跑測試的機器叫什麼。 */
export type HostNameReader = () => string

/**
 * tailnet 位址的範圍：100.64.0.0/10，也就是 100.64.x.x 到 100.127.x.x。
 *
 * 這裡不跑 `tailscale status --json`。Tailscale.app 的那支執行檔是 GUI app 的
 * wrapper：launchd 啟動的行程沒有連上 GUI session，它拿不到 tailscaled 的狀態，
 * 而且用 exit code 0 回報這個失敗（實測見規格 §14）。`execFileSync` 因此不會
 * 丟例外，只會拿到一段不是 JSON 的英文錯誤字串，結果是 `helm serve` 在它自己
 * 宣稱的部署方式底下永遠起不來。讀網路介面是純 Node，不需要 PATH、不需要
 * 外部指令、不需要 GUI session。
 */
const TAILNET_FIRST_OCTET = 100
const TAILNET_SECOND_OCTET_MIN = 64
const TAILNET_SECOND_OCTET_MAX = 127

/**
 * tailnet 位址必須落在這個前綴的介面上。
 *
 * 只看 100.64.0.0/10 不夠：那個範圍是 RFC 6598 配給電信業者 NAT 的，行動網路
 * 分享與部分 ISP 會透過 DHCP 把這種位址發到 `en0`。綁到那種位址等於把看板開
 * 在別人的區網上，而規格 §6.1 明文禁止的正是這件事（「不退回綁 0.0.0.0」）。
 *
 * macOS 上 Tailscale 一定建立一個 utun 介面：App Store 版與官網版走
 * NetworkExtension，開源的 tailscaled 走 TUN device，兩者都是 utun。加上這個
 * 條件只會讓候選變少，不會讓 helm 挑到一個原本不會挑的位址：最壞的情況是
 * 拒絕啟動，而那是一個會說話的失敗（見 `noTailnetAddress`），不是靜默地把
 * 看板開到不該開的網路上。
 */
export const TAILNET_IFACE_PREFIX = 'utun'

/**
 * Tailscale 配發的 IPv6 ULA 前綴（`fd7a:115c:a1e0::/48`）。
 *
 * 只拿來在多個候選之間排序，不當必要條件：tailnet 可以關掉 IPv6，把它列為
 * 必要條件會製造一個新的假失敗。
 */
const TAILSCALE_ULA_PREFIX = 'fd7a:115c:a1e0:'

/** 一個通過篩選的候選位址。 */
interface TailnetCandidate {
  readonly iface: string
  readonly address: string
  /** 同一個介面上是否也有 Tailscale 的 IPv6 ULA。 */
  readonly hasTailscaleUla: boolean
}

/** 落在 CGNAT 範圍但被介面名稱擋掉的位址，只拿來寫失敗訊息。 */
interface RejectedAddress {
  readonly iface: string
  readonly address: string
}

/**
 * 這個字串是不是 100.64.0.0/10 範圍內的 IPv4。
 *
 * 自己拆而不是比對前綴字串：`'100.6'` 開頭的比對會把 `100.6.0.1` 也收進來，
 * 而那個位址不在這個範圍裡。
 */
export function isTailnetIPv4(address: string): boolean {
  const parts = address.split('.')
  if (parts.length !== 4) return false
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false
    if (Number(part) > 255) return false
  }
  const first = Number(parts[0])
  const second = Number(parts[1])
  return first === TAILNET_FIRST_OCTET
    && second >= TAILNET_SECOND_OCTET_MIN
    && second <= TAILNET_SECOND_OCTET_MAX
}

function isIPv4(info: NetworkInterfaceInfo): boolean {
  // Node 24 的 `family` 是 `'IPv4'`／`'IPv6'`，但 Node 18 早期版本一度改成數字
  // 4／6。位址本身的形狀才是這裡真正在意的事，所以直接看位址。
  return isTailnetIPv4(info.address) && info.family === 'IPv4'
}

/**
 * 掃過所有介面，分成「可以綁的」與「在 CGNAT 範圍但介面名稱不對的」。
 *
 * 第二類不是丟掉就算：它是「這台機器接在行動網路分享上」與「Tailscale 沒
 * 開」兩種情況的分辨依據，失敗訊息要說得出是哪一種。
 */
function collectCandidates(ifaces: NodeJS.Dict<NetworkInterfaceInfo[]>): {
  accepted: readonly TailnetCandidate[]
  rejected: readonly RejectedAddress[]
} {
  const accepted: TailnetCandidate[] = []
  const rejected: RejectedAddress[] = []
  for (const [iface, list] of Object.entries(ifaces)) {
    if (list === undefined) continue
    // `internal` 是 loopback。127.x 不在 CGNAT 範圍裡，但把條件寫出來比依賴
    // 那個巧合安全。
    const usable = list.filter((info) => !info.internal && isIPv4(info))
    if (usable.length === 0) continue
    if (!iface.startsWith(TAILNET_IFACE_PREFIX)) {
      for (const info of usable) rejected.push({ iface, address: info.address })
      continue
    }
    const hasTailscaleUla = list.some((info) => info.address.startsWith(TAILSCALE_ULA_PREFIX))
    for (const info of usable) accepted.push({ iface, address: info.address, hasTailscaleUla })
  }
  return { accepted, rejected }
}

/**
 * 從候選裡挑一個。
 *
 * 帶 Tailscale ULA 的介面排前面，其餘維持 `os.networkInterfaces()` 給的順序
 * （macOS 依介面編號排，`Array.prototype.sort` 是穩定排序）。排完取第一個就
 * 夠了：一台機器在同一個 tailnet 上只會有一個 IPv4，會出現第二個候選的唯一
 * 情況是另一個 VPN 也用 utun 且也發 CGNAT 範圍的位址，而那時 ULA 這個條件
 * 正好把 Tailscale 那個挑出來。
 */
function pickCandidate(accepted: readonly TailnetCandidate[]): TailnetCandidate | undefined {
  return [...accepted]
    .sort((a, b) => Number(b.hasTailscaleUla) - Number(a.hasTailscaleUla))[0]
}

function noTailnetAddress(rejected: readonly RejectedAddress[]): BindResult {
  if (rejected.length > 0) {
    const seen = rejected.map((r) => `${r.iface} 上的 ${r.address}`).join('、')
    return {
      kind: 'failed',
      reason: `找到 100.64.0.0/10 範圍的位址（${seen}），但都不在 ${TAILNET_IFACE_PREFIX} 介面上，`
        + 'helm 不把它們當成 tailnet 位址',
      nextStep: '那個範圍同時也是電信業者 NAT 用的，行動網路分享與部分 ISP 會發這種位址，'
        + `綁上去等於把看板開在別人的區網上。macOS 上的 Tailscale 一定會建立一個 ${TAILNET_IFACE_PREFIX} `
        + '介面，請確認它正在執行且已登入：跑 tailscale status 應該列出這台機器。',
    }
  }
  return {
    kind: 'failed',
    reason: '這台機器沒有 tailnet 位址：沒有任何介面拿到 100.64.0.0/10 範圍的 IPv4',
    nextStep: '確認 Tailscale 已安裝、已登入，且這台機器已加入 tailnet。'
      + '開著 Tailscale 跑一次 tailscale status，它應該列出這台機器。'
      + '還沒安裝的話：brew install --cask tailscale。',
  }
}

/**
 * 機器名，只拿來顯示在頁面標題上。
 *
 * `os.hostname()` 在 macOS 上回的是 `H4.local`，去掉 mDNS 的 `.local` 後綴才
 * 是使用者認得的名字。讀不到或讀出空字串時退回位址本身：名字失敗不該讓整個
 * 服務起不來，但頁面標題也不能是一片空白。
 */
function readMachineName(readHostName: HostNameReader, fallback: string): string {
  let raw: string
  try {
    raw = readHostName()
  } catch {
    return fallback
  }
  const trimmed = raw.trim().replace(/\.local\.?$/i, '')
  return trimmed === '' ? fallback : trimmed
}

/**
 * 找出 `helm serve` 要綁的位址。
 *
 * 兩個讀取函式都可以注入，測試因此不必碰這台機器真的網路介面與機器名。
 */
export function resolveBindAddress(
  readInterfaces: InterfaceReader = networkInterfaces,
  readHostName: HostNameReader = hostname,
): BindResult {
  let ifaces: NodeJS.Dict<NetworkInterfaceInfo[]>
  try {
    ifaces = readInterfaces()
  } catch (err) {
    return {
      kind: 'failed',
      reason: `讀不到這台機器的網路介面：${err instanceof Error ? err.message : String(err)}`,
      nextStep: '這是 Node 層級的失敗，不是 Tailscale 的問題。'
        + `跑一次 node -e "console.log(require('node:os').networkInterfaces())" 看它說什麼。`,
    }
  }
  const { accepted, rejected } = collectCandidates(ifaces)
  const chosen = pickCandidate(accepted)
  if (chosen === undefined) return noTailnetAddress(rejected)
  return {
    kind: 'ok',
    address: chosen.address,
    hostName: readMachineName(readHostName, chosen.address),
  }
}

/**
 * 這台機器現在有沒有 tailnet 位址。
 *
 * `install` 用它決定要不要寫 LaunchAgent：拿不到位址的機器上，`serve` 每次
 * 啟動都會失敗退出，而 `KeepAlive` 會讓 launchd 一直把它拉回來。裝一份註定
 * 每 5 分鐘重啟一次的 plist，比不裝更糟。
 *
 * 刻意走 `resolveBindAddress` 而不是另寫一次判斷：「install 認為可以裝」與
 * 「serve 綁得到位址」必須是同一條規則，兩份實作只要有一天走岔，就會生出
 * 「plist 裝好了、doctor 的 LaunchAgent 那項是綠的、服務永遠起不來」這個
 * 組合。機器名這裡用不到，給一個不會丟例外的讀取函式即可。
 *
 * 這也順帶擋掉「裝了 Tailscale 但登出或退出了 tailnet」的機器：那種機器上
 * 檔案都在，但沒有位址可綁。
 */
export function hasTailnetAddress(readInterfaces: InterfaceReader = networkInterfaces): boolean {
  return resolveBindAddress(readInterfaces, () => '').kind === 'ok'
}
