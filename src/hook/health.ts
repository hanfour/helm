import {
  accessSync, constants, existsSync, readFileSync, readdirSync, rmSync, statSync,
} from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import type { Board } from '../board.ts'
import type { HelmPaths } from '../paths.ts'
import { quarantinePath } from '../projects/prefs.ts'
import { readLiveMarker } from '../reconcile/live.ts'
import { hasHelmHook, helmHookCommand } from './settings.ts'
import { hasHelmCodexHook } from './codex-hooks.ts'
import { HOOK_MARKER } from './snippet.ts'
import { referencedPaths } from './referenced.ts'
import { appInstalled } from './app-present.ts'
import {
  defaultSwiftBarDeps, PLUGIN_NAME, resolvePluginDir, type SwiftBarDeps,
} from './swiftbar.ts'
import { defaultUbersichtDeps, resolveWidgetDir, type UbersichtDeps } from './ubersicht.ts'
import { WIDGET_NAME } from './widget.ts'
import { agentLoaded, AGENT_LABEL } from '../serve/agent.ts'
import { probeServe, type ProbeResult } from '../serve/probe.ts'
import { resolveBindAddress, type BindResult } from '../serve/bind.ts'
import { readServeRecord, type ServeRecord } from '../serve/record.ts'
import { HELM_SERVE_PORT } from '../serve/config.ts'
import { readPeers, type PeersRead } from '../serve/peers.ts'

const ORPHAN_MAX_AGE_MS = 30 * 86_400_000
const ERROR_TAIL_LINES = 5
const SWIFTBAR_APP = '/Applications/SwiftBar.app'
const UBERSICHT_APP = '/Applications/Übersicht.app'
const SWIFTBAR_BUNDLE = 'com.ameba.SwiftBar'
const UBERSICHT_BUNDLE = 'tracesOf.Uebersicht'

export interface Check {
  name: string
  ok: boolean
  /** Always says what to do next when `ok` is false. A finding with no next step is noise. */
  detail: string
}

/**
 * Everything about the two GUI apps that a test needs to control.
 *
 * `*Installed` is injected rather than probed because reading /Applications
 * made each check pass or fail according to what happened to be on the machine
 * running the suite — so on a CI box, the menu-bar and desktop assertions
 * quietly asserted nothing.
 */
export interface CheckDeps {
  swiftbar?: SwiftBarDeps
  ubersicht?: UbersichtDeps
  swiftbarInstalled?: boolean
  ubersichtInstalled?: boolean
  /** Injected for the same reason `*Installed` is — see above. */
  swiftbarRunning?: boolean
  ubersichtRunning?: boolean
  /**
   * serve 那四項檢查會跑 launchctl 與 curl 兩個外部指令，還會讀這台機器的
   * 網路介面。注入的理由與上面 `*Installed` 完全相同：不注入的話，既有的
   * health 與 doctor 測試會在每次執行時真的去問這台機器，結果隨機器狀態
   * 時綠時紅。
   */
  serveRecord?: ServeRecord | null
  serveAgentLoaded?: boolean
  serveProbe?: (address: string, port: number) => ProbeResult
  serveBind?: () => BindResult
  /**
   * `~/.codex/hooks.json` 讀出來的結果。注入的理由與 `*Installed` 相同：
   * 讀真實家目錄會讓這條檢查隨機器狀態時綠時紅。
   */
  codexHooks?: CodexHooksRead
  /** ~/.helm/live 裡有沒有任何一個 adapter 是 codex 的 marker。 */
  codexMarkerSeen?: boolean
  /**
   * `~/.helm/peers.json` 讀出來的結果。注入的理由與 `*Installed` 相同：
   * 讀真實家目錄會讓這條檢查隨機器狀態時綠時紅。
   */
  peers?: PeersRead
  /** 打一台 peer。不注入的話測試會真的去打使用者設定的那些位址。 */
  peerProbe?: (address: string) => ProbeResult
}

/**
 * Whether the app is running, matched on its executable path rather than its
 * process name.
 *
 * `pgrep -x Übersicht` finds nothing while Übersicht is running: the process
 * name comes off the filesystem in NFD (`U` + U+0308) and a JS string literal
 * is NFC (U+00DC), so the two never compare equal. Matching a path fragment
 * that starts after the accented character sidesteps normalisation entirely,
 * and the `.app/Contents/MacOS` suffix is stable across /Applications,
 * ~/Applications and Setapp installs — the same reason `appInstalled` stopped
 * checking a hard-coded path.
 *
 * `pgrep` is in the bare PATH SwiftBar's launchd environment provides, so this
 * costs nothing that `helm doctor` was not already able to do.
 */
function appRunning(pattern: string): boolean {
  try {
    execFileSync('pgrep', ['-f', pattern], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000,
    })
    return true
  } catch {
    // `pgrep` exits 1 when nothing matches, which is the answer, not an error.
    return false
  }
}

/**
 * The patterns handed to `pgrep -f`, deliberately free of any non-ASCII
 * character — `Übersicht` is truncated to `bersicht` for exactly that reason.
 * `runChecks` injects the result in tests, so nothing else would notice if
 * somebody "fixed" the spelling; `health.test.ts` asserts the ASCII property.
 */
export const APP_PROCESS_PATTERNS = {
  swiftbar: 'SwiftBar.app/Contents/MacOS',
  ubersicht: 'bersicht.app/Contents/MacOS',
} as const

export function runChecks(paths: HelmPaths, board: Board, deps: CheckDeps = {}): Check[] {
  return [
    hookInstalled(paths),
    hookErrors(paths),
    hookEnabled(),
    liveDir(paths),
    dataSources(paths),
    registryParse(paths, board),
    prefsHealth(paths, board),
    runtimePaths(paths, deps),
    swiftbar(
      paths, deps.swiftbar ?? defaultSwiftBarDeps(),
      deps.swiftbarInstalled ?? appInstalled(SWIFTBAR_APP, SWIFTBAR_BUNDLE),
      deps.swiftbarRunning ?? appRunning(APP_PROCESS_PATTERNS.swiftbar),
    ),
    ubersicht(
      paths, deps.ubersicht ?? defaultUbersichtDeps(),
      deps.ubersichtInstalled ?? appInstalled(UBERSICHT_APP, UBERSICHT_BUNDLE),
      deps.ubersichtRunning ?? appRunning(APP_PROCESS_PATTERNS.ubersicht),
    ),
    ...serveChecks({
      // `??` 在這裡會讓注入的 `null` 落回真實讀取，測試就沒辦法表達
      // 「沒有 serve.json」這個狀態，所以改用 `in` 判斷有沒有被注入過。
      record: 'serveRecord' in deps ? (deps.serveRecord ?? null) : readServeRecord(paths.serveFile),
      loaded: deps.serveAgentLoaded ?? agentLoaded(AGENT_LABEL),
      probe: deps.serveProbe ?? probeServe,
      bind: deps.serveBind ?? (() => resolveBindAddress()),
    }),
    codexHook(
      deps.codexHooks ?? readCodexHooks(paths),
      deps.codexMarkerSeen ?? anyCodexMarker(paths),
      paths.codexHooksFile,
    ),
    ...peerChecks({
      read: deps.peers ?? readPeers(paths.peersFile),
      file: paths.peersFile,
      probe: deps.peerProbe ?? ((address) => probeServe(address, HELM_SERVE_PORT)),
    }),
  ]
}

export interface ServeCheckDeps {
  record: ServeRecord | null
  loaded: boolean
  probe: (address: string, port: number) => ProbeResult
  bind: () => BindResult
}

/** probe 與 bind 的原因有時已經收尾，拼接前統一成一個句號。 */
function withPeriod(text: string): string {
  return `${text.replace(/[。.]+$/u, '')}。`
}

/**
 * serve 的四項檢查。
 *
 * 第一項與第三項讀的都是宣稱，第二項才是實際結果。`serve.json` 在而請求打不
 * 通，說的是服務死了，不是設定壞了。
 */
export function serveChecks(deps: ServeCheckDeps): Check[] {
  const rec = deps.record
  const address = rec?.address ?? null
  const port = rec?.port ?? HELM_SERVE_PORT
  const bound = deps.bind()

  const agent: Check = {
    name: 'helm serve 的 LaunchAgent',
    // 沒有可綁的位址時，install 刻意不寫 plist，這是正常狀態不是故障。
    ok: deps.loaded || bound.kind === 'failed',
    detail: deps.loaded
      ? `${AGENT_LABEL} 已載入`
      : bound.kind === 'failed'
        ? `這台機器沒有 tailnet 位址，所以 LaunchAgent 是刻意沒裝的。下一步：${withPeriod(bound.nextStep)}`
        : `launchctl 沒有列出 ${AGENT_LABEL}。跑 helm install 安裝，或 launchctl load ~/Library/LaunchAgents/${AGENT_LABEL}.plist 手動載入。`,
  }

  const probe = address === null
    ? { kind: 'failed' as const, reason: `沒有 serve.json，不知道服務綁在哪裡。跑 helm install，或手動跑一次 helm serve。` }
    : deps.probe(address, port)
  const reachable: Check = {
    name: 'helm serve 連得上',
    ok: probe.kind === 'ok',
    detail: probe.kind === 'ok'
      ? `${address}:${port} 回了 200`
      : `${withPeriod(probe.reason)}確認 helm serve 在跑：helm serve 手動起一次看它說什麼。`,
  }

  const addrOk = address !== null && bound.kind === 'ok' && bound.address === address
  const addrCheck: Check = {
    // 與規格 §9 判準 3 用同一個說法：「這台機器現在的 tailnet 位址」，不是
    // 「Tailscale 位址」—— 兩者說的是同一件事，但這裡改成跟規格一致的用字。
    name: 'tailnet 位址沒有變',
    ok: addrOk,
    // 沒有 serve.json 時要說「無從比對」，不是「服務綁在（不知道）」—— 後者
    // 描述的是一個不存在的服務的綁定狀態，而那正是這個專案一再犯的錯。
    detail: addrOk
      ? `${address} 仍然是這台機器的位址`
      : bound.kind === 'failed'
        ? `拿不到目前的 Tailscale 位址：${withPeriod(bound.reason)}${withPeriod(bound.nextStep)}`
        : address === null
          ? `沒有 serve.json，不知道服務綁在哪裡，因此無從比對。這台機器現在的位址是 ${bound.address}。跑 helm install，或手動跑一次 helm serve。`
          : `服務綁在 ${address}，但這台機器現在的位址是 ${bound.address}。重跑 helm serve，或 launchctl kickstart -k gui/$(id -u)/${AGENT_LABEL} 讓它重綁。`,
  }

  const url = address === null ? null : `http://${address}:${port}`
  const info: Check = {
    name: '手機要開的網址',
    ok: true,
    detail: url ?? '服務還沒起來，起來之後這裡會印出網址。',
  }

  return [agent, reachable, addrCheck, info]
}

export interface PeerCheckDeps {
  read: PeersRead
  file: string
  probe: (address: string) => ProbeResult
}

/**
 * 其他機器的檢查。每台實際打一次，那是唯一能證明它可用的方式。
 *
 * 「設定裡有這台」與「這台答得出來」是兩件事：位址變了、那台的 helm serve
 * 沒起來、機器睡著，三種情況設定檔看起來都一模一樣。
 */
export function peerChecks(deps: PeerCheckDeps): Check[] {
  if (deps.read.kind === 'invalid') {
    return [{
      name: '其他機器',
      ok: false,
      detail: `${deps.file} 讀不動：${withPeriod(deps.read.reason)}修好那個檔案，或砍掉它重新跑 helm peer add。`,
    }]
  }
  if (deps.read.peers.length === 0) {
    // 沒設定過不是壞掉。這一項綠著，但要說得出怎麼開始。
    return [{
      name: '其他機器',
      ok: true,
      detail: '沒有設定。要把另一台合進來的話：在那台裝好 helm 並跑 helm serve，然後在這裡跑 helm peer add <它的位址>。',
    }]
  }
  return deps.read.peers.map((peer) => {
    const result = deps.probe(peer.address)
    return {
      name: `其他機器：${peer.name}`,
      ok: result.kind === 'ok',
      detail: result.kind === 'ok'
        ? `${peer.address} 通`
        : `${withPeriod(result.reason)}確認那台機器醒著、helm serve 在跑；位址變了的話跑一次 helm peer add 重新加。`,
    }
  })
}

/**
 * Codex 的 hook 有沒有在運作。
 *
 * 判準是「有沒有 marker」而不是「檔案在不在」，因為那兩件事會分開：裝在
 * Codex 不讀的位置、信任流程沒走完、使用者只用 `codex exec`（實測不執行
 * hook，規格 §2.4），這三種在檔案層面完全看不出差別，而它們的後果都是
 * 「helm 對 Codex 的判定悄悄退回低信心」。
 */
function codexHook(read: CodexHooksRead, markerSeen: boolean, file: string): Check {
  const name = 'Codex hook'
  if (read.kind === 'none') {
    return { name, ok: true, detail: '沒有偵測到 Codex，這一項不適用' }
  }
  // 「讀不到」與「沒安裝」曾經被混成同一件事，於是 doctor 說「沒有安裝，跑
  // helm install」，而 install 對同一個檔案回的是「無法解析，未改動它」：
  // doctor 指的下一步治不好它自己指名的病。
  if (read.kind === 'unreadable') {
    return {
      name,
      ok: false,
      detail: `${file} 讀不到或解析不出一個物件（helm install 也會因為同一個理由拒絕改它）。`
        + '先修好那個檔案，或把它移開讓 helm 重新產生，再跑 helm install。',
    }
  }
  const config = read.config
  if (!hasHelmCodexHook(config)) {
    return {
      name,
      ok: false,
      detail: '沒有安裝。跑 helm install 之後，Codex 的判定才會從低信心變成高信心。',
    }
  }
  if (!markerSeen) {
    return {
      name,
      ok: false,
      detail: '已安裝，但沒有任何 Codex session 回報過。開一個 Codex session 做一件事，再跑一次 doctor。'
        + '仍然沒有的話，可能是 Codex 沒讀到那份設定、信任流程還沒完成、或你用的是 codex exec（那個模式不執行 hook）。',
    }
  }
  return { name, ok: true, detail: 'Codex session 有回報' }
}

/**
 * `~/.codex/hooks.json` 的三種可分辨結果。
 *
 * 三種的下一步都不一樣，所以它們不能塌成同一個值：沒有 Codex 是「這一項不
 * 適用」，讀不到是「先去修那個檔案」，讀得到才輪到「裝了沒、跑過沒」。
 */
export type CodexHooksRead =
  | { kind: 'none' }
  | { kind: 'unreadable' }
  | { kind: 'content'; config: unknown }

function readCodexHooks(paths: HelmPaths): CodexHooksRead {
  if (!existsSync(paths.codexHome)) return { kind: 'none' }
  // 檔案還不存在是「還沒裝」，不是「壞掉」，而空物件正好就是那個意思。
  if (!existsSync(paths.codexHooksFile)) return { kind: 'content', config: {} }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(paths.codexHooksFile, 'utf8'))
  } catch {
    // 語法錯誤與權限讀不到都落在這裡。兩者 doctor 能給的下一步相同：這個
    // 檔案要先能讀、能解析，install 才動得了它。
    return { kind: 'unreadable' }
  }
  // 判準與 install 的 `readJsonFile` 同一條：解析得出來不等於合得進去。
  // 內容剛好是 JSON 字面值 `null` 的檔案曾經一路走到「沒有偵測到 Codex」
  // 那個綠燈，用一句「這一項不適用」蓋住一個壞掉的檔案。
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    ? { kind: 'content', config: parsed }
    : { kind: 'unreadable' }
}

/** ~/.helm/live 裡有沒有任何一個 Codex 寫的 marker。 */
function anyCodexMarker(paths: HelmPaths): boolean {
  try {
    return readdirSync(paths.helmLive)
      .filter((f) => f.endsWith('.json'))
      .some((f) => {
        try {
          return JSON.parse(readFileSync(join(paths.helmLive, f), 'utf8'))?.adapter === 'codex'
        } catch {
          return false
        }
      })
  } catch {
    return false
  }
}

/**
 * `readRegistry` returns `invalid: 0` when it cannot read the directory at
 * all, so the largest possible failure of the primary data source is invisible
 * to the check named after it. This one asks the filesystem directly.
 */
function dataSources(paths: HelmPaths): Check {
  // Codex is a primary data source too since P4. Leaving it out reproduced
  // exactly what this check's docstring warns about: `~/.codex` unreadable,
  // half the board silently gone, and this check reporting 「皆可讀取」.
  const codexSessions = join(paths.home, '.codex', 'sessions')
  const unreadable = [paths.claudeSessions, paths.claudeProjects, codexSessions].filter(
    (d) => existsSync(d) && !canRead(d),
  )
  if (unreadable.length > 0) {
    return {
      name: '資料來源',
      ok: false,
      detail: `讀不到 ${unreadable.join('、')}，看板會是空的但不會報錯。檢查權限。`,
    }
  }
  const missing = [paths.claudeSessions, paths.claudeProjects].filter((d) => !existsSync(d))
  return missing.length === 0
    ? { name: '資料來源', ok: true, detail: '皆可讀取' }
    : {
      name: '資料來源',
      ok: true,
      detail: `${missing.join('、')} 尚不存在 —— Claude Code 還沒建立它們，屬正常。`,
    }
}

function hookInstalled(paths: HelmPaths): Check {
  const settings = readJson(paths.claudeSettings)
  // "Cannot read the file" is not "the hook is not installed". Saying the
  // latter sends the user to `helm install`, which refuses to run on an
  // unparseable settings.json — advice that walks in a circle. The hook may
  // well be installed and another tool may have broken the file.
  if (settings === UNREADABLE) {
    return {
      name: 'PreToolUse hook',
      ok: false,
      detail: `${paths.claudeSettings} 無法解析，因此無從得知 hook 是否安裝。先修好那個檔案。`,
    }
  }
  const ok = hasHelmHook(settings)
  return {
    name: 'PreToolUse hook',
    ok,
    detail: ok
      ? '已安裝'
      : '未安裝，因此看不到「此刻正在跑什麼」。執行 helm install 安裝。',
  }
}

/**
 * The hook is the project's single exemption from "never swallow errors"
 * (spec §12) — it runs on the critical path and must stay silent there. This
 * check is the compensation that makes the exemption honest; without it those
 * errors really would just vanish.
 */
function hookErrors(paths: HelmPaths): Check {
  // The log being unwritable is worse than the log having contents: every hook
  // error lands there, so if it cannot be opened the hook writes nothing at
  // all — and this very check would report "no errors" while the board stays
  // permanently empty.
  // A machine where helm has never been installed has no ~/.helm at all, and
  // that is not a permissions problem. Reporting one sent the user to check
  // the permissions of a directory that does not exist, while `live 目錄` was
  // telling them to run `helm install` about the very same state.
  if (!existsSync(paths.helmHome)) {
    return { name: 'hook 錯誤紀錄', ok: true, detail: '沒有錯誤（helm 尚未安裝）' }
  }
  if (!canWriteTo(paths.hookErrorsLog)) {
    return {
      name: 'hook 錯誤紀錄',
      ok: false,
      detail: `${paths.hookErrorsLog} 寫不進去，hook 會完全停擺而且不會留下任何線索。檢查 ${paths.helmHome} 的權限。`,
    }
  }
  const lines = readLines(paths.hookErrorsLog)
  if (lines.length === 0) return { name: 'hook 錯誤紀錄', ok: true, detail: '沒有錯誤' }
  const tail = lines.slice(-ERROR_TAIL_LINES).map((l) => `    ${l}`).join('\n')
  return {
    name: 'hook 錯誤紀錄',
    ok: false,
    detail: `${paths.hookErrorsLog} 有 ${lines.length} 行錯誤，最後 ${Math.min(lines.length, ERROR_TAIL_LINES)} 行：\n${tail}\n    處理完可直接清掉這個檔案。`,
  }
}

/** The kill switch is a feature, but a silently-disabled hook is a trap. */
function hookEnabled(): Check {
  const off = process.env['HELM_OFF'] === '1'
  return {
    name: 'hook 啟用狀態',
    ok: !off,
    detail: off ? 'HELM_OFF=1，hook 目前完全不採集。取消該環境變數即可恢復。' : '啟用中',
  }
}

function liveDir(paths: HelmPaths): Check {
  if (!isDir(paths.helmLive)) {
    return {
      name: 'live 目錄',
      ok: false,
      detail: `${paths.helmLive} 不存在，hook 會寫不進去。執行 helm install。`,
    }
  }
  // The failure text has always been "the hook cannot write there", so check
  // that rather than mere existence.
  const writable = canWrite(paths.helmLive)
  return {
    name: 'live 目錄',
    ok: writable,
    detail: writable
      ? paths.helmLive
      : `${paths.helmLive} 不可寫，hook 會寫不進去。檢查它的權限。`,
  }
}

/**
 * Renamed from 「註冊表解析」and no longer names a single directory.
 *
 * `board.invalid` is the sum across adapters (`registry.ts`), so since P4 a
 * torn Codex rollout would produce 「位於 ~/.claude/sessions」— sending the
 * user to a perfectly healthy directory to look for a file that was never
 * there.
 */
function registryParse(paths: HelmPaths, board: Board): Check {
  return {
    name: 'session 記錄解析',
    ok: board.invalid === 0,
    detail: board.invalid === 0
      ? '全部可解析'
      : `有 ${board.invalid} 筆 session 記錄無法解析。來源可能是 ${paths.claudeSessions}`
        + ` 或 ${join(paths.home, '.codex', 'sessions')} —— 多半是格式改了，或檔案正在寫入中。`,
  }
}

function prefsHealth(paths: HelmPaths, board: Board): Check {
  if (board.prefsHealth === 'ok') return { name: '偏好檔', ok: true, detail: '正常' }
  return {
    name: '偏好檔',
    ok: false,
    detail: board.prefsHealth === 'quarantined'
      ? `${paths.prefsFile} 無法解析，原檔已保留為 ${quarantinePath(paths.prefsFile)}。修好後改回檔名即可。`
      : `${paths.prefsFile} 無法解析且搬不開（目錄可能不可寫）。helm 不會寫入它 —— 請自行修好或移走該檔。`,
  }
}

/**
 * Whether the things helm installed can actually run.
 *
 * Every other check verifies that a file helm wrote is present. None of them
 * verified what those files hand off to — the pinned interpreter, the entry
 * point, the wrapper the plugin calls. So a version manager deleting an old
 * Node image, or the user tidying ~/.local/bin, or the repo moving, killed the
 * hook and the menu bar while `helm doctor` reported nine green checks. The
 * `hook 錯誤紀錄` check cannot cover this either: the failure happens before
 * record.mjs is loaded, so nothing is ever written to the log and it reports
 * "no errors" precisely when the hook is dead.
 */
function runtimePaths(paths: HelmPaths, deps: CheckDeps): Check {
  const missing = artefacts(paths, deps).flatMap(({ label, needs }) =>
    needs.filter((p) => !existsSync(p)).map((p) => `${label} 指向的 ${p} 不存在`))

  if (missing.length === 0) {
    return {
      name: '執行路徑',
      ok: true,
      detail: artefacts(paths, deps).length === 0 ? '尚未安裝，沒有需要檢查的路徑。' : '都在',
    }
  }
  return {
    name: '執行路徑',
    ok: false,
    detail: `${missing.join('；')}。`
      + '這通常是 Node 升級刪掉了舊版本，或 repo 搬了位置。重跑 helm install 就會指向新的路徑。',
  }
}

/**
 * install refuses to overwrite a file it did not write and says so; doctor
 * used to check only that a file by that name existed, and reported ✓ for the
 * same state. Two commands describing one situation in opposite terms is worse
 * than either being wrong alone.
 */
function isOurs(file: string): boolean {
  try {
    const body = readFileSync(file, 'utf8')
    return body.includes(`# ${HOOK_MARKER}`) || body.includes(`// ${HOOK_MARKER}`)
  } catch {
    return false
  }
}

function notOurs(name: string, file: string): Check {
  return {
    name,
    ok: false,
    detail: `${file} 不是 helm 寫的，helm install 不會覆寫它，所以看板不會出現。`
      + '想讓 helm 接手，把它改名或刪掉再跑一次 helm install。',
  }
}

interface Artefact {
  label: string
  /** Paths that must exist for this artefact to run at all. */
  needs: string[]
}

function artefacts(paths: HelmPaths, deps: CheckDeps): Artefact[] {
  const found: Artefact[] = []

  const command = helmHookCommand(readJson(paths.claudeSettings))
  if (command !== null) {
    // Only the first two: the interpreter and the recorder. The remaining two
    // arguments are the live directory and the error log — output locations,
    // each with its own check, and the log is *meant* to be absent.
    found.push({ label: 'PreToolUse hook', needs: referencedPaths(command).slice(0, 2) })
  }

  const wrapper = wrapperPath(paths)
  pushScript(found, 'helm wrapper', wrapper)

  const plugin = resolvePluginDir(paths, deps.swiftbar ?? defaultSwiftBarDeps()).dir
  if (plugin !== null) pushScript(found, 'SwiftBar plugin', join(plugin, PLUGIN_NAME))

  const widgets = resolveWidgetDir(paths, deps.ubersicht ?? defaultUbersichtDeps()).dir
  if (widgets !== null) pushScript(found, '桌面 widget', join(widgets, WIDGET_NAME))

  return found
}

function pushScript(into: Artefact[], label: string, file: string): void {
  let body: string
  try {
    body = readFileSync(file, 'utf8')
  } catch {
    // Not installed, or not ours to read. Whether the file itself should be
    // there is a different check's job; this one is about what it points at.
    return
  }
  into.push({ label, needs: referencedPaths(body) })
}

function wrapperPath(paths: HelmPaths): string {
  return join(paths.home, '.local', 'bin', 'helm')
}

function swiftbar(paths: HelmPaths, deps: SwiftBarDeps, installed: boolean, running: boolean): Check {
  if (!installed) {
    return {
      name: 'SwiftBar',
      ok: false,
      detail: '未安裝，選單列看板無法運作。brew install --cask swiftbar，裝好後執行 helm install。',
    }
  }
  // Checked against the folder SwiftBar actually scans, not the one helm would
  // have picked. Those differing is precisely the failure that looks like
  // success: plugin installed, executable, and the menu bar still empty.
  const scan = resolvePluginDir(paths, deps)
  if (scan.dir === null) {
    return { name: 'SwiftBar', ok: false, detail: scan.warning ?? '設定讀不到。' }
  }
  const plugin = join(scan.dir, PLUGIN_NAME)
  if (!existsSync(plugin)) {
    return {
      name: 'SwiftBar',
      ok: false,
      detail: `SwiftBar 掃描的是 ${scan.dir}，裡面沒有 helm 的 plugin。執行 helm install。`,
    }
  }
  if (!isOurs(plugin)) return notOurs('SwiftBar', plugin)
  // SwiftBar only runs plugins with the executable bit set, and a plugin that
  // lost it fails silently — the menu bar simply shows nothing.
  const executable = canAccess(plugin, constants.X_OK)
  if (!executable) {
    return {
      name: 'SwiftBar',
      ok: false,
      detail: `${plugin} 沒有執行權限，SwiftBar 不會跑它。chmod +x 或重跑 helm install。`,
    }
  }
  if (!running) return notRunning('SwiftBar', plugin, 'SwiftBar')
  return { name: 'SwiftBar', ok: true, detail: plugin }
}

/**
 * The desktop half. Same failure mode as SwiftBar and checked the same way:
 * against the folder Übersicht actually scans, because a widget written
 * anywhere else leaves every check green and the wallpaper bare.
 */
function ubersicht(paths: HelmPaths, deps: UbersichtDeps, installed: boolean, running: boolean): Check {
  if (!installed) {
    return {
      name: 'Übersicht',
      ok: false,
      detail: '未安裝，桌面看板無法運作。brew install --cask ubersicht，裝好後執行 helm install。',
    }
  }
  const scan = resolveWidgetDir(paths, deps)
  if (scan.dir === null) {
    return { name: 'Übersicht', ok: false, detail: scan.warning ?? '設定讀不到。' }
  }
  const widget = join(scan.dir, WIDGET_NAME)
  if (!existsSync(widget)) {
    return {
      name: 'Übersicht',
      ok: false,
      detail: `Übersicht 掃描的是 ${scan.dir}，裡面沒有 helm 的 widget。執行 helm install。`,
    }
  }
  if (!isOurs(widget)) return notOurs('Übersicht', widget)
  if (!running) return notRunning('Übersicht', widget, 'Übersicht')
  return { name: 'Übersicht', ok: true, detail: widget }
}

/**
 * Everything on disk is right and the board still shows nothing, because the
 * app that draws it is not running. Checked last, so a real installation
 * problem is never reported as「去啟動它」— the same reason the not-installed
 * branch comes first.
 */
function notRunning(name: string, artefact: string, appName: string): Check {
  return {
    name,
    ok: false,
    detail: `${artefact} 裝好了，但 ${appName} 沒在跑，所以畫不出來。開啟 ${appName}（並在它的偏好裡設為開機啟動）。`,
  }
}

/**
 * Spec §4.3. Two rules, and the gap between them is deliberate: a live file
 * whose session helm cannot account for might be the only surviving evidence
 * of a crash (§6's last row), so it is kept until it is old enough to be
 * certainly irrelevant. Sweeping it early would erase that with nobody
 * noticing — the exact failure this whole board exists to prevent.
 */
export function sweepStaleLive(paths: HelmPaths, board: Board, nowMs: number): string[] {
  // High confidence only. A `low` verdict means helm could not actually tell
  // how the session ended, and deleting on a guess makes the guess permanent.
  const ended = new Set(
    board.projects
      .flatMap((p) => p.sessions)
      .filter((s) => s.lifecycle === 'ended_clean' && s.lifecycleConfidence === 'high')
      .map((s) => s.sessionId),
  )
  return listJson(paths.helmLive).flatMap((name) => {
    const file = join(paths.helmLive, name)
    const sessionId = name.slice(0, -'.json'.length)
    const expired = ageOf(file, nowMs) > ORPHAN_MAX_AGE_MS
    // A marker helm cannot read is never deleted on the strength of a verdict
    // that was reached *because* it could not be read. Only sheer age clears
    // it, which still bounds how many can pile up.
    const readable = readLiveMarker(paths.helmLive, sessionId)?.degraded === false
    if (!expired && !(readable && ended.has(sessionId))) return []
    return removeQuietly(file) ? [name] : []
  })
}

function ageOf(file: string, nowMs: number): number {
  try {
    return nowMs - statSync(file).mtimeMs
  } catch {
    // Vanished between listing and stat. Reporting age 0 means "not expired",
    // so it is skipped this round rather than acted on with stale information.
    return 0
  }
}

/**
 * Reports what actually went away. `rmSync` with `force` never errors, so
 * counting its calls would inflate "swept N files" with entries that were
 * already gone — or with ones it silently failed to touch, like a directory
 * that happens to end in .json.
 */
function removeQuietly(file: string): boolean {
  try {
    rmSync(file, { force: true })
    return !existsSync(file)
  } catch {
    // Cleanup is off the critical path. A file we cannot delete is reported as
    // "not deleted" and retried next time, never escalated to the user.
    return false
  }
}

function listJson(dir: string): string[] {
  try {
    return readdirSync(dir).filter((f) => f.endsWith('.json'))
  } catch {
    // No live directory means nothing to sweep — the normal state before
    // `helm install` has ever run.
    return []
  }
}

const UNREADABLE = Symbol('unreadable')

function canRead(path: string): boolean {
  return canAccess(path, constants.R_OK | constants.X_OK)
}

/**
 * Creating a file inside a directory needs both write and execute on it, so
 * `W_OK` alone reports a 0600 directory as writable and the first write then
 * fails with EACCES.
 */
function canWrite(path: string): boolean {
  return existsSync(path) && statSync(path).isDirectory()
    ? canAccess(path, constants.W_OK | constants.X_OK)
    : canAccess(path, constants.W_OK)
}

/** A file helm may not have created yet is writable if its directory is. */
function canWriteTo(file: string): boolean {
  return existsSync(file) ? canWrite(file) : canWrite(dirname(file))
}

function canAccess(path: string, mode: number): boolean {
  try {
    accessSync(path, mode)
    return true
  } catch {
    return false
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** Missing and unparseable are different findings and must not be merged. */
function readJson(file: string): unknown {
  if (!existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return UNREADABLE
  }
}

function readLines(file: string): string[] {
  try {
    return readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() !== '')
  } catch {
    // No log file is the healthy case.
    return []
  }
}
