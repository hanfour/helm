import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { discoverClaudeCode } from '../adapters/claude-code/discover.ts'
import { defaultCodexDeps, discoverCodex } from '../adapters/codex/discover.ts'
import { collectFromAdapters } from '../adapters/registry.ts'
import { kickRefreshIfStale } from '../remote/kick.ts'
import { prPaths } from '../remote/paths.ts'
import { spawnPrRefresh } from '../remote/spawn.ts'
import { queryProcesses, type ProcessProbe } from '../adapters/claude-code/processes.ts'
import type { Board } from '../board.ts'
import { resolvePaths, type HelmPaths } from '../paths.ts'
import { keepSession } from '../projects/filter-origin.ts'
import { groupIntoProjects } from '../projects/group.ts'
import { ACTIVITY_WINDOW_DAYS } from '../projects/include.ts'
import { readPrefs } from '../projects/prefs.ts'
import { reconcileSessions } from '../reconcile/lifecycle.ts'
import { readLiveMarker } from '../reconcile/live.ts'
import { renderTable } from '../render/table.ts'
import { attachTaskStatus } from './task-status-of.ts'
import type { PrefsIO } from '../hook/defaults.ts'
import type { CodexHooksRead } from '../hook/health.ts'
import { defaultSwiftBarDeps } from '../hook/swiftbar.ts'
import { defaultUbersichtDeps } from '../hook/ubersicht.ts'
import type { BindResult } from '../serve/bind.ts'
import type { ProbeResult } from '../serve/probe.ts'
import type { ServeRecord } from '../serve/record.ts'

/** Fast path: no transcript parsing, no network, no LLM (spec 5.1). */
export function collectStatus(
  paths: HelmPaths,
  nowMs: number,
  probe: ProcessProbe = queryProcesses,
  /**
   * Injected for the same reason `probe` is. Without it, any test calling
   * `collectStatus` against a fixture home forked a real `gh` and overwrote
   * the user's real ~/.helm/prs.json — the fourth incident of this shape in
   * this project.
   */
  spawnRefresh: (paths: HelmPaths) => void = spawnPrRefresh,
  includeAll = false,
): Board {
  const { prefs, health: prefsHealth } = readPrefs(paths.prefsFile)
  // Pinned projects are exempt from the window (spec §7), so each scan has to
  // be told about them; filtering them out afterwards would make that
  // exemption unreachable.
  const alwaysInclude = Object.entries(prefs.projects)
    .filter(([, p]) => p.pinned)
    .map(([path]) => path)

  const { sessions: states, invalid, failures } = collectFromAdapters([
    {
      id: 'claude-code',
      collect: () => {
        const found = discoverClaudeCode(paths, { windowDays: ACTIVITY_WINDOW_DAYS, nowMs, alwaysInclude })
        const probed = probe(found.sessions.flatMap((d) => (d.pid === null ? [] : [d.pid])))
        return {
          sessions: reconcileSessions(found.sessions, {
            probe: probed,
            readLive: (id) => readLiveMarker(paths.helmLive, id),
            transcriptMtimeMs: mtimeMs,
          }),
          invalid: found.invalid,
        }
      },
    },
    {
      id: 'codex',
      collect: () => discoverCodex({
        sessionsDir: join(paths.home, '.codex', 'sessions'),
        cacheFile: join(paths.helmHome, 'codex-meta.json'),
        windowDays: ACTIVITY_WINDOW_DAYS,
        nowMs,
        alwaysInclude,
        liveDir: paths.helmLive,
      }, defaultCodexDeps(join(paths.helmHome, 'codex-meta.json'), paths.helmLive)),
    },
  ])

  // 掛在分組之前，這樣每個呈現面拿到的 session 都已經帶著任務狀態。
  const withTask = attachTaskStatus(states, paths.cacheFile)
  // 過濾在這裡而不在 adapter 裡：`group.ts:26-29` 的註解寫過理由，adapter 要
  // 對使用者偏好保持無知，而 `--all` 就是使用者偏好。兩個 adapter 判斷的欄位
  // 不同，寫進 adapter 會讓它們悄悄分歧。
  const showAll = includeAll || prefs.showProgrammatic
  const visible = withTask.filter((s) => keepSession(s, showAll))

  const projects = groupIntoProjects(visible, {
    prefs,
    nowMs,
    cwdExists: existsSync,
    isGitRepo: (p) => existsSync(join(p, '.git')),
    home: paths.home,
  })
  // Reads a small JSON file and, when it is stale, forks a detached refresh
  // that this process never waits for (spec §10). A `gh` sweep measures 1.9 s
  // against a board that redraws every 5 s; they must never meet.
  const prCache = kickRefreshIfStale(prPaths(paths), nowMs, () => spawnRefresh(paths))
  return {
    projects,
    invalid,
    prefsHealth,
    adapterFailures: failures,
    prs: prCache?.prs ?? [],
    prDegraded: prCache?.degraded ?? null,
  }
}

function mtimeMs(path: string): number | null {
  try {
    return statSync(path).mtimeMs
  } catch {
    // File may have been deleted or is otherwise inaccessible between
    // discovery and this stat call; treating it as "no timestamp" lets
    // the caller fall back rather than crash the whole status command.
    return null
  }
}

export function runStatus(argv: readonly string[]): number {
  const now = Date.now()
  const all = argv.includes('--all')
  const result = collectStatus(currentPaths(), now, queryProcesses, spawnPrRefresh, all)
  const output = argv.includes('--json')
    ? `${JSON.stringify(result, null, 2)}\n`
    : renderTable(result, { color: useColor(argv), nowMs: now, all })
  process.stdout.write(output)
  return 0
}

/** HELM_FAKE_HOME lets end-to-end tests drive the real CLI against a fixture. */
export function currentPaths(): HelmPaths {
  const home = process.env['HELM_FAKE_HOME']
  return home === undefined ? resolvePaths() : resolvePaths({ home })
}

/**
 * The two GUI apps' preference domains — sandboxed whenever the home
 * directory is.
 *
 * A fake home looks like isolation but the `defaults` database is shared with
 * the whole machine, so an end-to-end run against a fixture used to read the
 * real SwiftBar folder and install into it. That is the shape of both
 * pollution incidents this project has already had.
 */
export function currentPrefs(): {
  swiftbar: PrefsIO
  ubersicht: PrefsIO
  serveRecord?: ServeRecord | null
  serveAgentLoaded?: boolean
  serveProbe?: (address: string, port: number) => ProbeResult
  serveBind?: () => BindResult
  hasTailnetAddress?: boolean
  codexInstalled?: boolean
  codexHooks?: CodexHooksRead
  codexMarkerSeen?: boolean
} {
  if (process.env['HELM_FAKE_HOME'] === undefined) {
    return { swiftbar: defaultSwiftBarDeps(), ubersicht: defaultUbersichtDeps() }
  }
  const sandboxed: PrefsIO = {
    readPref: () => ({ kind: 'unset' }), writePref: () => {}, clearPref: () => {},
  }
  // `HELM_FAKE_HOME` 只讓 currentPaths() 指向 fixture 目錄，`agentLoaded`
  // （launchctl）、resolveBindAddress／hasTailnetAddress（讀這台機器的網路
  // 介面）這幾個 serve 檢查用的預設函式完全不看路徑，不會因為 fixture home
  // 而被攔下來。跟 gh 那次的教訓（remote/spawn.ts 的 `spawnRefresh` 需要被
  // 明確注入，否則對著 fixture home 跑的測試會 fork 真的 gh 並覆寫使用者
  // 真實的 ~/.helm/prs.json）同一個道理：機器層級的查詢只能在這一層攔，
  // 路徑沙箱攔不到它們。`hasTailnetAddress` 漏掉的話，`src/hook/install.ts`
  // 在 HELM_FAKE_HOME 底下仍會落回讀這台機器真的網路介面，結果隨機器狀態
  // 時綠時紅。
  return {
    swiftbar: sandboxed,
    ubersicht: sandboxed,
    serveRecord: null,
    serveAgentLoaded: false,
    serveProbe: () => ({ kind: 'failed', reason: 'HELM_FAKE_HOME 沙箱環境，不打真的 helm serve' }),
    serveBind: () => ({
      kind: 'failed',
      reason: 'HELM_FAKE_HOME 沙箱環境，不讀這台機器真的網路介面',
      nextStep: '這是端對端測試用的假環境，不需要處理',
    }),
    hasTailnetAddress: false,
    // codexInstalled 的預設探測（`existsSync(paths.codexHome)`）本來就走
    // currentPaths() 推導出來的路徑，所以已經被 fake home 隔開，不像上面
    // 幾項是直接讀這台機器的網路介面或 launchd。這裡仍然給安全預設，是為了
    // 跟其餘欄位一致：往後如果那個探測邏輯改成看機器層級的狀態，這裡不用
    // 記得同步更新，端對端測試也不會因為 fixture 湊巧帶了一個 .codex
    // 目錄而跑出不是測試明確設定的結果。
    codexInstalled: false,
    // 同樣的理由用在 codexHooks 與 codexMarkerSeen：兩個預設探測函式
    // （readCodexHooks、anyCodexMarker）也都是走 currentPaths() 推導出來的
    // 路徑，本來就被 fake home 隔開，這裡給安全預設純粹是為了跟其餘欄位
    // 一致，並避免端對端測試因為 fixture 湊巧留下 Codex 的檔案而跑出不是
    // 測試明確設定的結果。
    codexHooks: { kind: 'none' },
    codexMarkerSeen: false,
  }
}

export function useColor(argv: readonly string[]): boolean {
  if (argv.includes('--no-color')) return false
  if (process.env['NO_COLOR'] !== undefined) return false
  return process.stdout.isTTY === true
}
