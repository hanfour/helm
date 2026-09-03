import { createHash } from 'node:crypto'
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync,
  statSync, writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { HelmPaths } from '../paths.ts'
import { addHelmCodexHooks, hasHelmCodexHook, removeHelmCodexHooks } from './codex-hooks.ts'
import { addHelmHook, hasHelmHook, removeHelmHook } from './settings.ts'
import { buildHookCommand, HOOK_MARKER, shellQuote } from './snippet.ts'
import {
  adoptPluginDir, defaultPluginDir, defaultSwiftBarDeps, PLUGIN_NAME, releasePluginDir,
  resolvePluginDir, type SwiftBarDeps,
} from './swiftbar.ts'
import {
  adoptWidgetDir, defaultUbersichtDeps, defaultWidgetDir, releaseWidgetDir, resolveWidgetDir,
  type UbersichtDeps,
} from './ubersicht.ts'
import type { ScannedDir } from './scan-dir.ts'
import { appInstalled } from './app-present.ts'
import { buildWidget, WIDGET_MARKER, WIDGET_NAME } from './widget.ts'
import {
  AGENT_LABEL, agentLoaded, agentPlistPath, bootoutAgent, renderAgentPlist,
} from '../serve/agent.ts'
import { hasTailnetAddress } from '../serve/bind.ts'

const SWIFTBAR_APP = '/Applications/SwiftBar.app'
const UBERSICHT_APP = '/Applications/Übersicht.app'
const SWIFTBAR_BUNDLE = 'com.ameba.SwiftBar'
const UBERSICHT_BUNDLE = 'tracesOf.Uebersicht'

/**
 * Written into every script helm generates, so uninstall can tell its own
 * files apart from anything that happened to be sitting at the same path.
 * `helm` is also the name of the Kubernetes client, and ~/.local/bin is
 * exactly where a user keeps their own binaries.
 */
const SCRIPT_MARKER = `# ${HOOK_MARKER}`

/** The same marker as a JS comment: an Übersicht widget is an ES module. */
const WIDGET_COMMENT = `// ${WIDGET_MARKER}`

/**
 * Stamped into every generated file so helm can tell "I wrote this and it is
 * untouched" from "I wrote this and the user has since edited it".
 *
 * The marker alone cannot: it sits on line one, nobody deletes it, and the
 * widget's own header invites the user to edit the file. So every edit was
 * being overwritten on the next install — silently, and reported as a
 * successful install.
 */
const HASH_LABEL = 'helm-content'

function stamped(body: string, comment: string): string {
  const digest = createHash('sha256').update(body).digest('hex').slice(0, 16)
  return `${body}${comment} ${HASH_LABEL}:${digest}\n`
}

/**
 * True when the file is byte-for-byte what helm last wrote.
 *
 * A file with no stamp at all was written by a helm from before this existed,
 * so it belongs to helm and may be replaced. That does mean a user who edits
 * the file *and* deletes the stamp line loses their changes — but the stamp
 * sits at the very bottom under its own comment, and someone editing colours
 * or a position has no reason to remove it.
 */
function isUnmodified(path: string): boolean {
  let body: string
  try {
    body = readFileSync(path, 'utf8')
  } catch {
    return false
  }
  const match = new RegExp(`^(?:#|//) ${HASH_LABEL}:([0-9a-f]{16})\\n$`, 'm').exec(body)
  if (match?.[1] === undefined) return true
  const original = body.slice(0, body.length - match[0].length)
  return createHash('sha256').update(original).digest('hex').slice(0, 16) === match[1]
}

export interface InstallDeps {
  now: () => number
  repoRoot: string
  /** Absolute interpreter path; see `nodeInvocation`. */
  nodeBin?: string
  /** Injected so the SwiftBar branches are testable on any machine. */
  swiftbarInstalled?: boolean
  swiftbar?: SwiftBarDeps
  /** Likewise for the desktop widget. */
  ubersichtInstalled?: boolean
  ubersicht?: UbersichtDeps
  /** 與兩個 GUI app 同一個理由：探測真實機器會讓測試隨機器狀態時綠時紅。 */
  codexInstalled?: boolean
  /**
   * 手機看板那一項，理由與上面兩個 `*Installed` 完全相同：不注入的話，
   * install 寫不寫 plist 會取決於跑測試的機器此刻有沒有 tailnet 位址。
   */
  hasTailnetAddress?: boolean
  /**
   * LaunchAgent 此刻載入了沒有。install 用它決定下一步該說 load 還是
   * kickstart，uninstall 用它決定要不要停。注入是為了不去問這台機器的 launchd。
   */
  agentLoaded?: () => boolean
  /** 停掉已載入的 LaunchAgent，回傳有沒有真的停掉。 */
  bootoutAgent?: () => boolean
}

export interface InstallReport {
  steps: string[]
  warnings: string[]
  /** False when something helm intended to do did not happen. */
  ok: boolean
}

/**
 * The only place helm touches configuration it does not own. Three rules,
 * in order: back up first, append rather than overwrite, and refuse outright
 * anything we cannot read — because writing our hook into a settings.json we
 * failed to parse would destroy every setting the user has.
 */
export function installHook(paths: HelmPaths, deps: InstallDeps): InstallReport {
  const settings = readJsonFile(paths.claudeSettings)
  if (settings === UNREADABLE) {
    return {
      steps: [],
      ok: false,
      warnings: [`${paths.claudeSettings} 無法解析或頂層不是物件，已中止安裝。helm 不會覆寫看不懂的設定檔 —— 請先修好它再重跑。`],
    }
  }

  const nodeBin = deps.nodeBin ?? process.execPath
  const command = buildHookCommand(paths.helmLive, paths.hookErrorsLog, undefined, nodeBin)
  const result = addHelmHook(settings, command)
  if (result.kind === 'refused') {
    return {
      steps: [],
      ok: false,
      warnings: [`${paths.claudeSettings} 的 ${result.reason}，已中止安裝，原檔未動。`],
    }
  }

  const steps: string[] = []
  const warnings: string[] = []
  try {
    apply(paths, deps, result, steps, warnings, nodeBin)
  } catch (err) {
    // The machine may already have been changed by the time we get here.
    // Reporting only the exception would leave the user believing nothing
    // happened — and so not running uninstall — while the hook is live.
    warnings.push(`安裝中途失敗：${err instanceof Error ? err.message : String(err)}`)
    warnings.push('上面列出的步驟已經生效。要收回請執行 helm uninstall，或設 HELM_OFF=1 先停用 hook。')
    return { steps, warnings, ok: false }
  }
  return { steps, warnings, ok: true }
}

/** Everything that mutates the machine, so the caller can report a partial run. */
function apply(
  paths: HelmPaths,
  deps: InstallDeps,
  result: { kind: 'updated' | 'unchanged'; settings: unknown },
  steps: string[],
  warnings: string[],
  nodeBin: string,
): void {
  // Only the state before helm ever touched the file is worth keeping. A
  // second backup would capture settings.json *with* the hook already in it,
  // and a user restoring "the most recent backup" would get helm back —
  // exactly the opposite of what they asked for. The pid guards against two
  // installs in the same millisecond overwriting each other's copy.
  if (existsSync(paths.claudeSettings) && !hasHelmHook(readJsonFile(paths.claudeSettings))) {
    const stamp = new Date(deps.now()).toISOString().replace(/:/g, '-')
    const backup = join(paths.backupsDir, `settings-${stamp}.${process.pid}.json`)
    mkdirSync(paths.backupsDir, { recursive: true })
    writeBackup(backup, readFileSync(paths.claudeSettings, 'utf8'))
    steps.push(`已備份安裝前的設定到 ${backup}`)
  }

  // The hook must not spawn `mkdir` — measured at 2.5 ms on every single tool
  // call — so the directory has to exist before the first one arrives.
  mkdirSync(paths.helmLive, { recursive: true })
  steps.push(`已建立 ${paths.helmLive}`)

  if (result.kind === 'updated') {
    writeJsonAtomic(paths.claudeSettings, result.settings)
    steps.push(`已把 hook 加進 ${paths.claudeSettings}（其餘設定未動）`)
  } else {
    // Saying "added the hook" here would be a lie, and this is the one command
    // that edits a file helm does not own — the user has to be able to trust
    // every line of its output.
    steps.push(`${paths.claudeSettings} 的 hook 已經是最新的，未改動`)
  }

  const entryRaw = join(deps.repoRoot, 'src/cli/main.ts')
  const entry = shellQuote(entryRaw)
  const wrapper = wrapperPath(paths)
  // `--no-warnings` is not only about speed here. Übersicht turns any byte on
  // stderr into an HTTP 500 and draws the result as an error, even when the
  // JSON on stdout is complete — so one future Node deprecation notice would
  // replace the whole desktop board with a message about a deprecation.
  const wrapperOk = writeOurScript(
    wrapper, `#!/bin/sh\n${nodeInvocation(nodeBin)}\nexec "$NODE" --no-warnings ${entry} "$@"\n`,
  )
  if (wrapperOk) steps.push(`已安裝 ${wrapper}`)
  else if (isSymlink(wrapper)) warnings.push(refusedSymlink(wrapper))
  else warnings.push(`${wrapper} 已經存在且不是 helm 寫的（Kubernetes 的 helm 也叫這個名字），未覆寫。想用 helm 指令請自行改名或換一個位置。`)

  const invocation = { wrapper, wrapperOk, entryRaw, nodeBin }
  // Each integration is isolated. They are independent features, and a
  // read-only SwiftBar folder used to abort `apply()` outright — the desktop
  // widget was never installed, and even the PATH warning went unprinted.
  isolate('SwiftBar', () => installPlugin(paths, deps, invocation, steps, warnings), warnings)
  isolate('Übersicht', () => installWidget(paths, deps, invocation, steps, warnings), warnings)

  // 與兩個 GUI app 一樣獨立處理：~/.codex 不可寫時，不能連帶讓前面已經
  // 完成的步驟變成沒回報。
  isolate('Codex hook', () => {
    if (!(deps.codexInstalled ?? existsSync(paths.codexHome))) {
      warnings.push('沒有偵測到 Codex（找不到 ~/.codex），Codex 的 hook 沒有安裝。裝了 Codex 之後重跑 helm install 即可。')
      return
    }
    const existing = readJsonFile(paths.codexHooksFile)
    if (existing === UNREADABLE) {
      warnings.push(`${paths.codexHooksFile} 無法解析，未改動它。Codex 的 hook 沒有安裝，請先修好那個檔案再重跑 helm install。`)
      return
    }
    const command = buildHookCommand(paths.helmLive, paths.hookErrorsLog, undefined, nodeBin, 'codex')
    const result = addHelmCodexHooks(existing, command)
    if (result.kind === 'refused') {
      warnings.push(`${paths.codexHooksFile} 的 ${result.reason}，未改動它。Codex 的 hook 沒有安裝，請先修好那個檔案再重跑 helm install。`)
      return
    }
    if (result.kind === 'unchanged') {
      steps.push(`${paths.codexHooksFile} 的 hook 已經是最新的，未改動`)
      return
    }
    // 規格 §7 的三條規矩，第一條是先備份。與上面 claudeSettings 那一段完全
    // 同一個判準：只有 helm 還沒碰過的那個狀態值得留，所以已經裝過就不再備份
    // 一次，否則使用者還原「最近一份備份」會把 helm 一起還原回來。
    if (existsSync(paths.codexHooksFile) && !hasHelmCodexHook(existing)) {
      const stamp = new Date(deps.now()).toISOString().replace(/:/g, '-')
      const backup = join(paths.backupsDir, `codex-hooks-${stamp}.${process.pid}.json`)
      mkdirSync(paths.backupsDir, { recursive: true })
      writeBackup(backup, readFileSync(paths.codexHooksFile, 'utf8'))
      steps.push(`已備份安裝前的 Codex hook 設定到 ${backup}`)
    }
    mkdirSync(dirname(paths.codexHooksFile), { recursive: true })
    writeJsonAtomic(paths.codexHooksFile, result.config)
    steps.push(`已把 hook 加進 ${paths.codexHooksFile}（其餘設定未動）`)
    warnings.push('Codex 的 hook 要等下一個 Codex session 啟動才會生效，而且 Codex 會先問你要不要信任它'
      + '（提示寫「Hooks need review」，選項有「Trust all and continue」與「Continue without trusting」）。'
      + '選了不信任的話 hook 不會執行，helm 對 Codex 的判定會留在低信心，helm doctor 的「Codex hook」那一項會說沒有回報過。')
  }, warnings)

  // 與兩個 GUI app 一樣獨立處理：LaunchAgents 目錄不可寫時，不能連帶讓
  // 前面已經完成的步驟變成沒回報。
  isolate(
    'helm serve',
    () => installAgent(paths, deps, { nodeBin, entryRaw }, steps, warnings),
    warnings,
  )

  if (!onPath(dirname(wrapper))) {
    warnings.push(`${dirname(wrapper)} 不在 PATH 上，直接打 helm 會找不到。把它加進 shell 設定即可。`)
  }
  warnings.push('hook 要等下一個 Claude Code session 啟動才會生效。')
}

function isolate(label: string, run: () => void, warnings: string[]): void {
  try {
    run()
  } catch (err) {
    warnings.push(
      `${label} 這部分失敗了：${err instanceof Error ? err.message : String(err)}。`
      + '其餘部分照常安裝完成。',
    )
  }
}

interface Invocation {
  wrapper: string
  wrapperOk: boolean
  /** Unquoted. The widget quotes every argument itself. */
  entryRaw: string
  nodeBin: string
}

/**
 * The desktop half of the board, for people who never find a menu bar item
 * among twenty others. Übersicht draws a shell command's output straight onto
 * the wallpaper, which is exactly the shape helm already produces.
 */
function installPlugin(
  paths: HelmPaths,
  deps: InstallDeps,
  invocation: Invocation,
  steps: string[],
  warnings: string[],
): void {
  if (!(deps.swiftbarInstalled ?? appInstalled(SWIFTBAR_APP, SWIFTBAR_BUNDLE))) {
    warnings.push('找不到 SwiftBar，選單列看板尚未啟用。安裝方式：brew install --cask swiftbar，裝好後重跑 helm install。')
    return
  }
  const swiftbar = deps.swiftbar ?? defaultSwiftBarDeps()
  // Install into the folder SwiftBar actually scans. Putting the plugin
  // anywhere else is the silent dead end this whole path guards against:
  // every file in place, every check green, and an empty menu bar.
  const scan = resolvePluginDir(paths, swiftbar)
  if (!usable(scan, warnings)) return
  const plugin = join(scan.dir, PLUGIN_NAME)
  // Absolute path: SwiftBar runs plugins with a minimal PATH that will not
  // contain ~/.local/bin. Falls back to the entry point directly when the
  // wrapper is somebody else's file.
  const body = invocation.wrapperOk
    ? `#!/bin/sh\nexec ${shellQuote(invocation.wrapper)} menu\n`
    : `#!/bin/sh\n${nodeInvocation(invocation.nodeBin)}\nexec "$NODE" ${shellQuote(invocation.entryRaw)} menu\n`
  if (writeOurScript(plugin, body)) {
    steps.push(`已安裝 SwiftBar plugin：${plugin}`)
  } else {
    warnings.push(refusal(plugin))
  }
  // Writing this before SwiftBar's first launch skips its folder picker —
  // a manual, GUI-only step helm cannot perform, and one that hides the
  // failure completely when it is left undone.
  if (scan.adoptable) {
    adoptPluginDir(scan.dir, swiftbar)
    steps.push(`已把 SwiftBar 的 plugin 資料夾設為 ${scan.dir}`)
  }
}

/** Narrows to a writable folder, pushing the resolution's warning if not. */
function usable(scan: ScannedDir, warnings: string[]): scan is ScannedDir & { dir: string } {
  if (scan.warning !== null) warnings.push(scan.warning)
  return scan.dir !== null
}

function installWidget(
  paths: HelmPaths,
  deps: InstallDeps,
  invocation: Invocation,
  steps: string[],
  warnings: string[],
): void {
  if (!(deps.ubersichtInstalled ?? appInstalled(UBERSICHT_APP, UBERSICHT_BUNDLE))) {
    warnings.push('找不到 Übersicht，桌面看板尚未啟用。安裝方式：brew install --cask ubersicht，裝好後重跑 helm install。')
    return
  }
  const ubersicht = deps.ubersicht ?? defaultUbersichtDeps()
  const scan = resolveWidgetDir(paths, ubersicht)
  if (!usable(scan, warnings)) return
  const widget = join(scan.dir, WIDGET_NAME)
  // Same fallback as the SwiftBar plugin: when ~/.local/bin/helm belongs to
  // somebody else, call the entry point directly rather than draw nothing.
  // The wrapper carries the `[ -x "$NODE" ] || NODE=node` fallback, so going
  // through it is also the way the widget survives a Node upgrade. Without a
  // wrapper there is nowhere to put a fallback in a single argv, so helm
  // writes a tiny shim of its own next to the widget rather than pinning an
  // absolute path with no way out.
  const shim = join(paths.helmHome, 'run-helm.sh')
  const argv = invocation.wrapperOk
    ? [invocation.wrapper, 'status', '--json']
    : writeOurScript(
      shim,
      `#!/bin/sh\n${nodeInvocation(invocation.nodeBin)}\n`
      + `exec "$NODE" --no-warnings ${shellQuote(invocation.entryRaw)} "$@"\n`,
    )
      ? [shim, 'status', '--json']
      : [invocation.nodeBin, invocation.entryRaw, 'status', '--json']
  // 0644, not 0755: a widget is a module Übersicht imports, not a program it
  // runs, and an executable bit here would only be noise.
  if (writeOurFile(widget, stamped(buildWidget(argv), '//'), 0o644)) {
    steps.push(`已安裝桌面 widget：${widget}`)
  } else {
    warnings.push(refusal(widget))
  }
  warnings.push(
    '桌面 widget 要能用滑鼠拖曳，需要在 Übersicht 偏好裡開啟 Enable interaction。'
    + '開了之後 widget 那塊區域會擋住底下桌面圖示的點擊 —— 這是它的代價，由你決定。',
  )
  if (scan.adoptable) {
    adoptWidgetDir(scan.dir, ubersicht)
    steps.push(`已把 Übersicht 的 widget 資料夾設為 ${scan.dir}`)
    // Übersicht fixes the folder as an argv at launch, so a running instance
    // is still scanning the old one. helm warns about the hook needing a new
    // session; this deserves the same.
    warnings.push('Übersicht 啟動時就把 widget 資料夾固定住了，請重新啟動它才會看到桌面看板。')
  }
}

/**
 * 手機看板的常駐服務。
 *
 * 第一件事與隔壁兩個 app 同一個形狀，但問的不是「檔案在不在」而是「現在有
 * 沒有 tailnet 位址」：`serve` 要綁的就是那個位址，綁不到就每次啟動都失敗
 * 退出，而 plist 的 `KeepAlive` 會讓 launchd 一直把它拉回來，持續吃 CPU、
 * 持續把 serve.err.log 撐大。README 把 Tailscale 列為選用，這台機器沒有做錯
 * 任何事。
 *
 * 問位址而不是問檔案，順帶擋掉「裝了 Tailscale 但登出、或退出了 tailnet」
 * 的機器：檔案檢查會放它過，然後它就落進上面那個重啟迴圈。
 */
function installAgent(
  paths: HelmPaths,
  deps: InstallDeps,
  invocation: { nodeBin: string; entryRaw: string },
  steps: string[],
  warnings: string[],
): void {
  if (!(deps.hasTailnetAddress ?? hasTailnetAddress())) {
    const plist = agentPlistPath(paths)
    if (existsSync(plist)) {
      // 只刪 plist 不會停止已載入的 job；先 bootout 才能解除 KeepAlive。
      stopAgent(deps, steps, warnings)
      rmSync(plist, { force: true })
      steps.push(`已移除既有的 LaunchAgent ${plist}`)
      warnings.push(
        '這台機器現在沒有 tailnet 位址（沒有任何 utun 介面拿到 100.64.0.0/10 範圍的 IPv4），'
        + `手機看板尚未啟用，既有的 LaunchAgent ${plist} 已移除，避免每 5 分鐘重啟一個起不來的服務。`
        + '確認 Tailscale 已安裝、已登入且這台機器在 tailnet 上，然後重跑 helm install。'
        + '還沒安裝的話：brew install --cask tailscale。',
      )
    } else {
      warnings.push(
        '這台機器現在沒有 tailnet 位址（沒有任何 utun 介面拿到 100.64.0.0/10 範圍的 IPv4），'
        + '手機看板尚未啟用，LaunchAgent 也不會安裝（裝了只會每 5 分鐘重啟一次，永遠起不來）。'
        + '確認 Tailscale 已安裝、已登入且這台機器在 tailnet 上，然後重跑 helm install。'
        + '還沒安裝的話：brew install --cask tailscale。',
      )
    }
    return
  }
  const plist = agentPlistPath(paths)
  mkdirSync(dirname(plist), { recursive: true })
  writeFileSync(plist, renderAgentPlist({
    nodeBin: invocation.nodeBin,
    entry: invocation.entryRaw,
    logDir: paths.helmHome,
  }), { encoding: 'utf8', mode: 0o644 })
  steps.push(`已寫入 ${plist}`)
  // 已經載入的 job 不會因為 plist 的內容變了就跟著換，而 `launchctl load` 對
  // 它會直接失敗。每一次重裝都是這個情況：plist 指向新的 repo 或新的 Node，
  // 跑著的還是舊的那一份，doctor 三項全綠 —— 跟 plugin 裝到 app 不掃描的
  // 資料夾那次同一個形狀。
  warnings.push(isAgentLoaded(deps)
    ? `helm serve 已經在跑，它讀的還是舊的設定。執行 launchctl kickstart -k gui/$(id -u)/${AGENT_LABEL} 讓它換上剛寫入的這一份。`
    : `helm serve 要 launchctl load ${plist} 或重新登入才會開始跑。`)
}

function isAgentLoaded(deps: InstallDeps): boolean {
  return (deps.agentLoaded ?? (() => agentLoaded(AGENT_LABEL)))()
}

/**
 * 停掉跑著的服務。
 *
 * 刪掉 plist 不會讓已載入的 job 停下來，它會一直服務到下次重開機；而那時
 * `serve.json` 已經被刪了，`doctor` 說「不知道服務綁在哪裡」，手機上的頁面
 * 卻還在正常更新 —— 使用者剛剛才看到「解除安裝完成」。
 *
 * 沒載入就整句不印：helm 手上有 `agentLoaded`，沒有理由用「如果它還在跑」
 * 這種假設句去描述一件它查得到的事。
 */
function stopAgent(deps: InstallDeps, steps: string[], warnings: string[]): void {
  if (!isAgentLoaded(deps)) return
  if ((deps.bootoutAgent ?? (() => bootoutAgent(AGENT_LABEL)))()) {
    steps.push(`已停掉 ${AGENT_LABEL}，手機上的看板不會再更新`)
    return
  }
  warnings.push(
    `${AGENT_LABEL} 還在跑，helm 停不掉它。`
    + `請自行執行 launchctl bootout gui/$(id -u)/${AGENT_LABEL}，`
    + '否則它會一路服務到下次重開機。',
  )
}

export function uninstallHook(paths: HelmPaths, deps: InstallDeps): InstallReport {
  const steps: string[] = []
  const warnings: string[] = []

  const settings = readJsonFile(paths.claudeSettings)
  if (settings === UNREADABLE) {
    warnings.push(`${paths.claudeSettings} 無法解析，未改動它。hook 設定可能還留著，請自行檢查。`)
  } else if (hasHelmHook(settings)) {
    // Uninstall is the side that deletes, so it gets a backup too. Install had
    // one from the start and this did not, which was exactly backwards.
    const stamp = new Date(deps.now()).toISOString().replace(/:/g, '-')
    const backup = join(paths.backupsDir, `settings-before-uninstall-${stamp}.${process.pid}.json`)
    mkdirSync(paths.backupsDir, { recursive: true })
    writeBackup(backup, readFileSync(paths.claudeSettings, 'utf8'))
    steps.push(`已備份解除安裝前的設定到 ${backup}`)
    writeJsonAtomic(paths.claudeSettings, removeHelmHook(settings))
    steps.push(`已從 ${paths.claudeSettings} 移除 hook`)
  }

  // Codex 的 hooks.json 是使用者的檔案，helm 只拿掉自己那一筆，不刪檔。
  // `removeHelmCodexHooks` 的 refused 分支代表「看不懂這份設定」，這種情況
  // 絕不能寫回去。舊版曾經退化成 `{ hooks: {} }` 再無條件寫回磁碟，等於
  // 把使用者原本的內容整份覆寫掉。
  if (existsSync(paths.codexHooksFile)) {
    const existingCodex = readJsonFile(paths.codexHooksFile)
    if (existingCodex === UNREADABLE) {
      warnings.push(`${paths.codexHooksFile} 無法解析，未改動它。Codex 的 hook 可能還留著，請自行檢查。`)
    } else {
      const removed = removeHelmCodexHooks(existingCodex)
      if (removed.kind === 'refused') {
        warnings.push(`${paths.codexHooksFile} 的 ${removed.reason}，未改動它。Codex 的 hook 可能還留著，請自行檢查。`)
      } else if (hasHelmCodexHook(existingCodex)) {
        // 與 claudeSettings 那一段同一個理由：uninstall 是會刪東西的那一側，
        // 所以它也要有一份備份。
        const stamp = new Date(deps.now()).toISOString().replace(/:/g, '-')
        const backup = join(paths.backupsDir, `codex-hooks-before-uninstall-${stamp}.${process.pid}.json`)
        mkdirSync(paths.backupsDir, { recursive: true })
        writeBackup(backup, readFileSync(paths.codexHooksFile, 'utf8'))
        steps.push(`已備份解除安裝前的 Codex hook 設定到 ${backup}`)
        writeJsonAtomic(paths.codexHooksFile, removed.config)
        steps.push(`已從 ${paths.codexHooksFile} 移除 hook`)
      }
    }
  }

  const swiftbar = deps.swiftbar ?? defaultSwiftBarDeps()
  const ubersicht = deps.ubersicht ?? defaultUbersichtDeps()
  const pluginDir = resolvePluginDir(paths, swiftbar)
  const widgetDir = resolveWidgetDir(paths, ubersicht)

  // plist 與 serve.json 都是 helm 自己的檔案，不走 isOurScript 那條路徑
  // （那是給帶內容雜湊的腳本用的）。serve.json 描述的是一個正在跑的服務，
  // 服務收掉之後留著它，doctor 會拿它去比對一個不存在的東西。
  stopAgent(deps, steps, warnings)
  for (const path of [agentPlistPath(paths), paths.serveFile]) {
    if (!existsSync(path)) continue
    rmSync(path, { force: true })
    steps.push(`已移除 ${path}`)
  }

  // Uninstall must reach every folder helm might have written into, so an
  // unreadable preference falls back to the default here rather than giving
  // up — leaving a live plugin behind is the one thing it must never do.
  for (const path of [
    wrapperPath(paths),
    join(pluginDir.dir ?? defaultPluginDir(paths), PLUGIN_NAME),
    // The pre-rename default, so an install from before this moved still
    // gets cleaned up rather than left running.
    join(paths.home, 'Library', 'Application Support', 'SwiftBar', PLUGIN_NAME),
    join(widgetDir.dir ?? defaultWidgetDir(paths), WIDGET_NAME),
    // Only written when somebody else's `helm` occupies ~/.local/bin, but it
    // is helm's file either way and uninstall must not leave it behind.
    join(paths.helmHome, 'run-helm.sh'),
  ]) {
    if (!isOurScript(path)) continue
    // Written by helm, then edited by the user. Deleting it would throw away
    // work helm's own file header invited them to do.
    if (!isUnmodified(path)) {
      warnings.push(`${path} 你改過了，保留未刪。不需要的話請自行刪除。`)
      continue
    }
    rmSync(path, { force: true })
    steps.push(`已移除 ${path}`)
  }

  // `adoptable` means the app has no setting at all, so there is nothing to
  // hand back. A setting whose value is helm's own default is one helm wrote;
  // anything else was the user's choice and stays exactly as it is.
  if (!pluginDir.adoptable && pluginDir.dir === defaultPluginDir(paths)) {
    releasePluginDir(swiftbar)
    steps.push('已還原 SwiftBar 的 plugin 資料夾設定（那是 helm 安裝時設的）')
  }
  if (!widgetDir.adoptable && widgetDir.dir === defaultWidgetDir(paths)) {
    releaseWidgetDir(ubersicht)
    steps.push('已還原 Übersicht 的 widget 資料夾設定（那是 helm 安裝時設的）')
  }

  // live/ and cache.json stay. They are the user's own history, and deleting
  // them here would turn "stop collecting" into "throw away what you already
  // collected" — a very different thing to agree to.
  warnings.push(`${paths.helmHome} 底下的 live 檔、快取與備份都保留未動，要清掉請自行刪除。`)
  return { steps, warnings, ok: steps.length > 0 }
}

function wrapperPath(paths: HelmPaths): string {
  return join(paths.home, '.local', 'bin', 'helm')
}

/** Compares resolved paths, so a stray trailing slash is not a false warning. */
function onPath(dir: string): boolean {
  const target = resolve(dir)
  return (process.env['PATH'] ?? '')
    .split(':')
    .filter((p) => p !== '')
    .some((p) => resolve(p) === target)
}

/**
 * Pins the interpreter by absolute path, with PATH as a fallback.
 *
 * SwiftBar, and anything else launched from Finder or a login item, inherits
 * launchd's bare PATH — `/usr/bin:/bin:/usr/sbin:/sbin`. Every Node version
 * manager (volta, nvm, fnm) installs its shim under the home directory, so a
 * bare `node` is simply not found there and the menu bar goes blank after the
 * next reboot with nothing to explain why.
 *
 * The fallback matters too: an absolute path breaks when the version manager
 * upgrades Node and removes the old image. `helm doctor` checks the pinned
 * path still exists so that failure is reported rather than discovered.
 */
function nodeInvocation(nodeBin: string): string {
  return `NODE=${shellQuote(nodeBin)}\n[ -x "$NODE" ] || NODE=node`
}

/** Returns false when something helm did not write already occupies the path. */
function writeOurScript(path: string, body: string): boolean {
  return writeOurFile(path, stamped(`${body}${SCRIPT_MARKER}\n`, '#'), 0o755)
}

function writeOurFile(path: string, body: string, mode: number): boolean {
  // `lstat`, not `existsSync`: the latter follows links, so a dangling symlink
  // looked like "nothing here" and helm wrote *through* it into whatever the
  // link pointed at — reporting the link's path as installed, and later
  // removing only the link and orphaning the file it had created.
  if (isSymlink(path)) return false
  if (existsSync(path) && !isOurScript(path)) return false
  // Written by helm, then edited by the user. Their version stays.
  if (existsSync(path) && !isUnmodified(path)) return false
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, body, 'utf8')
  chmodSync(path, mode)
  return true
}

/**
 * Both marker forms are accepted, because helm writes two kinds of file: shell
 * scripts, where the marker is a `#` comment, and an Übersicht widget, which is
 * an ES module where `#` is a syntax error. Requiring the comment prefix — not
 * just the bare word — is what keeps a third-party file that merely mentions
 * helm from being deleted by uninstall.
 */
/** Says which of the three reasons applied, because they need different fixes. */
function refusal(path: string): string {
  if (isSymlink(path)) return refusedSymlink(path)
  if (isOurScript(path)) {
    return `${path} 你改過了，helm 保留你的版本沒有覆寫。`
      + '想換回 helm 產生的版本，把它刪掉再跑一次 helm install。'
  }
  return `${path} 已經存在且不是 helm 寫的，未覆寫。`
}

function refusedSymlink(path: string): string {
  return `${path} 是一個 symlink，helm 不會沿著它寫 —— 那會把檔案放到宣告以外的地方，`
    + '而解除安裝時只刪得掉連結本身。請自行移走它再跑一次 helm install。'
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    // Not there at all, which is the normal case for a fresh install.
    return false
  }
}

function isOurScript(path: string): boolean {
  if (isSymlink(path)) return false
  try {
    const body = readFileSync(path, 'utf8')
    return body.includes(SCRIPT_MARKER) || body.includes(WIDGET_COMMENT)
  } catch {
    // Missing or unreadable: either way it is not a file helm may delete.
    return false
  }
}

/** Distinct from `{}` so the caller can refuse rather than clobber. */
const UNREADABLE = Symbol('unreadable')

/**
 * 讀取並解析一份 helm 不擁有的 JSON 設定檔：`claudeSettings` 與
 * `codexHooksFile` 共用這一份實作。這裡完全不管內容代表什麼，只回答一個
 * 問題：這份東西解析出來的形狀，能不能安全地拿去合併。
 */
function readJsonFile(file: string): unknown {
  if (!existsSync(file)) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    // Deliberately NOT degrading to an empty object. Everywhere else in helm a
    // failed read degrades to "nothing there", but here "nothing there" would
    // be written back over the user's entire configuration.
    return UNREADABLE
  }
  // Parsing successfully is not the same as understanding. An array, a string
  // or a number would sail past the catch above and then be replaced wholesale
  // by an object — the exact outcome the comment there rules out.
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    ? parsed
    : UNREADABLE
}

/**
 * settings.json may hold tokens under `env`; a backup of it deserves the same
 * mode, and the same temp-then-rename that the original write gets.
 *
 * A half-written backup carries exactly the same filename format as a good
 * one, so restoring "the earliest backup" after a problem would hand the user
 * truncated JSON — and nothing in helm checks a backup's integrity.
 */
export function writeBackup(path: string, body: string): void {
  const temp = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(temp, body, { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, path)
  } catch (err) {
    rmSync(temp, { force: true })
    throw err
  }
}

/**
 * Write to a sibling then rename. `writeFileSync` truncates in place, so a
 * crash mid-write would leave the user with a half-written settings.json and
 * a Claude Code that no longer starts cleanly.
 *
 * Three properties of the original are carried across, because rename replaces
 * the inode and would otherwise quietly discard all three:
 *   - the symlink, by resolving it first and writing the real file. Managing
 *     ~/.claude/settings.json from a dotfiles repo is common, and replacing
 *     the link with a plain file severs that for good with no message.
 *   - the mode, so a deliberately 0600 file does not come back 0644.
 *   - the indent, so one install does not rewrite every line of a file the
 *     user keeps in git.
 */
function writeJsonAtomic(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true })
  const target = realPathOf(file)
  const indent = indentOf(target)
  const temp = `${target}.${process.pid}.tmp`
  // The mode goes on at creation, not afterwards. settings.json can hold an
  // API token under `env`; writing it 0644 and chmod-ing later leaves a window
  // — at a completely predictable filename — where anything else on the
  // machine can read it. A new file gets 0600 for the same reason.
  const mode = modeOf(target) ?? 0o600
  try {
    writeFileSync(temp, `${JSON.stringify(value, null, indent)}\n`, { encoding: 'utf8', mode })
    // `mode` is masked by umask on creation, so set it explicitly as well.
    chmodSync(temp, mode)
    renameSync(temp, target)
  } catch (err) {
    // Otherwise a full disk leaves a readable copy of the user's tokens lying
    // in ~/.claude for good, and one more with every retry.
    rmSync(temp, { force: true })
    throw err
  }
}

function realPathOf(file: string): string {
  try {
    return realpathSync(file)
  } catch {
    // Not there yet — writing the path as given is exactly right.
    return file
  }
}

function modeOf(file: string): number | null {
  try {
    return statSync(file).mode & 0o777
  } catch {
    // No original to copy from; the default mode is correct for a new file.
    return null
  }
}

/** Detected rather than assumed, from the first indented line. Defaults to 2. */
function indentOf(file: string): number {
  try {
    const match = readFileSync(file, 'utf8').match(/\n([ ]+)\S/)
    return match?.[1]?.length ?? 2
  } catch {
    return 2
  }
}
