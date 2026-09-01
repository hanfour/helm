import type { LiveMarker, SessionState } from '../../types.ts'
import { CODEX_ABANDON_MS, decideCodexLifecycle, type CodexEnding } from '../../reconcile/lifecycle.ts'
import { readLiveMarker } from '../../reconcile/live.ts'
import { loadMetaCache, resolveMeta, type RolloutMeta } from './meta.ts'
import { liveCodexCwds, matchesLive } from './processes.ts'
import { readEnding } from './ending.ts'
import { scanRolloutsDetailed, type RolloutFile, type ScanResult } from './scan.ts'

export const CODEX_ADAPTER_ID = 'codex'

export interface CodexOptions {
  sessionsDir: string
  cacheFile: string
  windowDays: number
  nowMs: number
  /** Project paths exempt from the activity window, i.e. pinned ones. */
  alwaysInclude?: readonly string[]
  /** ~/.helm/live，marker 就放在這裡，與 Claude Code 共用。 */
  liveDir: string
}

export interface CodexDeps {
  scan: (sessionsDir: string, sinceMs: number) => ScanResult
  meta: (file: RolloutFile) => RolloutMeta | null
  liveCwds: () => Set<string>
  /** How the newest rollout's log ends. Only consulted when no process is live. */
  ending: (path: string) => CodexEnding
  /**
   * 這個 session 的 live marker，沒有就是 null。注入的理由與其他幾個相同：
   * 測試不該碰真實的 ~/.helm。
   */
  readLive: (sessionId: string) => LiveMarker | null
  flush: () => void
}

export interface CodexResult {
  sessions: SessionState[]
  /** Rollouts helm could not read. Surfaced, never swallowed. */
  invalid: number
  /** Set when a directory exists but could not be read. */
  failure?: string
}

export function defaultCodexDeps(cacheFile: string, liveDir: string): CodexDeps {
  const cache = loadMetaCache(cacheFile)
  return {
    scan: scanRolloutsDetailed,
    meta: (file) => resolveMeta(file, cache),
    liveCwds: () => liveCodexCwds(),
    ending: readEnding,
    readLive: (sessionId) => readLiveMarker(liveDir, sessionId),
    flush: () => cache.flush(),
  }
}

/**
 * Every Codex session with recent activity, as `SessionState`.
 *
 * Unlike Claude Code this returns fully reconciled state rather than raw
 * discoveries: Codex has no registry to cross-check, so there is nothing for
 * a separate reconcile pass to add. When a live marker exists it settles the
 * verdict outright (high confidence); otherwise the verdict falls out of the
 * process table and the newest mtime, same as before markers existed.
 *
 * **Rollout files are grouped by session id, not taken one per row.** One
 * session spans several rollouts as it continues and forks; measured here,
 * 192 files are 86 sessions and the largest single session has 33 files.
 * Emitting one row per file would draw that project 33 times.
 */
export function discoverCodex(opts: CodexOptions, deps: CodexDeps): CodexResult {
  const sinceMs = opts.nowMs - opts.windowDays * 86_400_000
  const always = new Set(opts.alwaysInclude ?? [])

  let scanned: ScanResult
  try {
    scanned = deps.scan(opts.sessionsDir, earliest(sinceMs, always.size > 0))
  } catch {
    // Not having Codex, or an unreadable ~/.codex, must not take the board
    // down — the Claude Code half is entirely independent of it.
    return { sessions: [], invalid: 0, failure: `讀不到 ${opts.sessionsDir}` }
  }
  const files = scanned.files

  const groups = new Map<string, { cwd: string; isExec: boolean; files: RolloutFile[] }>()
  let invalid = 0
  for (const file of files) {
    const meta = deps.meta(file)
    if (meta === null) {
      invalid++
      continue
    }
    const group = groups.get(meta.sessionId)
    if (group === undefined) groups.set(meta.sessionId, { cwd: meta.cwd, isExec: meta.isExec, files: [file] })
    else group.files.push(file)
  }

  // Only sessions written to within the abandon window can be running, so
  // there is nothing to ask the process table about unless one exists. That
  // saves the 35.7 ms `pgrep` costs even when no Codex is running — 18% of the
  // budget — and it is also the correct reading: a session last touched six
  // days ago does not become "running" because some *other* codex now happens
  // to be in the same directory.
  const recent = [...groups.values()].some(
    ({ files: group }) => opts.nowMs - newestOf(group).mtimeMs <= CODEX_ABANDON_MS,
  )
  const liveCwds = recent ? deps.liveCwds() : new Set<string>()
  const sessions = [...groups.entries()].flatMap(([sessionId, { cwd, isExec, files: group }]): SessionState[] => {
    const newest = newestOf(group)
    const updatedAt = newest.mtimeMs
    // The window was widened above so pinned projects could survive the scan;
    // everything else outside it is dropped here, where the cwd is known.
    if (updatedAt < sinceMs && !always.has(cwd)) return []

    // 兩層判定的第一層。marker 是被告知的事實，推論是猜的，能問就不要猜。
    const live = usableMarker(deps.readLive(sessionId), opts.nowMs)
    const cwdHasProcess = matchesLive(liveCwds, cwd)
    const verdict = live === null
      ? decideCodexLifecycle({
          cwdHasProcess,
          lastEventMs: updatedAt,
          nowMs: opts.nowMs,
          // Read lazily: a session with a live process is running whatever its log
          // says, so asking would be an open() per session for nothing. The newest
          // rollout is the one that matters — a session spans up to 33 files here,
          // and how an older one ended says nothing about now.
          endedWith: cwdHasProcess ? 'unknown' : deps.ending(newest.path),
          isExec,
        })
      // 有 marker 就是有 hook 在回報，而 hook 只在 session 活著時寫得出東西。
      // running 與 stopped 都表示這個 session 還在，差別在它此刻忙不忙。
      : { lifecycle: 'running' as const, confidence: 'high' as const }
    return [{
      adapterId: CODEX_ADAPTER_ID,
      sessionId,
      cwd,
      // No PID registry exists for Codex (spec §5.3), so there is nothing
      // honest to put here.
      pid: null,
      procStart: null,
      startedAt: Math.min(...group.map((f) => f.startedAt)),
      updatedAt,
      // marker 說它此刻在跑哪個工具，那比從行程表比對 cwd 準：後者只知道
      // 「這個目錄底下有一個 codex」，不知道是不是這一個 session。
      nativeStatus: live === null ? null : (live.kind === 'running' ? 'busy' : 'idle'),
      // Stop 是一個 turn 結束，那個時刻就是它閒下來的時刻。這是 done 狀態
      // 唯一誠實的依據，Claude Code 那邊是從 registry 的 statusUpdatedAt 來的。
      idleSince: live?.kind === 'stopped' ? live.ts : null,
      // `isExec` 讀不到時 `meta.ts` 已經 degrade 成 false，方向與 Claude Code
      // 那邊的 fail-open 一致：判斷不出來就當成使用者開的，列出來。
      origin: isExec ? 'programmatic' : 'interactive',
      kind: 'interactive',
      name: '',
      transcriptPath: newest.path,
      transcriptMtimeMs: updatedAt,
      lifecycle: verdict.lifecycle,
      lifecycleConfidence: verdict.confidence,
      live,
      // adapter 產不出這個值（它來自簡報快取），所以一律填 null，由
      // attachTaskStatus 在 collectStatus 裡補上。
      taskStatus: null,
    }]
  })

  deps.flush()
  return {
    sessions,
    invalid,
    // An unreadable directory is a piece of the board missing, and the user
    // has to be told which piece.
    ...(scanned.unreadable.length === 0
      ? {}
      : { failure: `讀不到 ${scanned.unreadable.join('、')}，這些目錄底下的 session 不會出現在看板上` }),
  }
}

function newestOf(group: readonly RolloutFile[]): RolloutFile {
  return group.reduce((a, b) => (b.mtimeMs > a.mtimeMs ? b : a))
}

/**
 * Pinned projects are exempt from the activity window (spec §7), but the scan
 * filters on mtime before any cwd is known — so when anything is pinned the
 * scan has to look further back and the filtering happens after grouping.
 */
function earliest(sinceMs: number, hasPinned: boolean): number {
  return hasPinned ? 0 : sinceMs
}

/**
 * 這個 marker 現在還能不能當證據。
 *
 * 三種情況不能：讀壞了（degraded）、不是這一家寫的、以及太舊。太舊那一條
 * 是必要的，因為 Codex 的 `SessionEnd` 不觸發（規格 §2.8）：一個被 kill 掉
 * 的 session 會留下一個永遠不再更新的 running marker，而那份 marker 會讓
 * helm 一直說它在跑。窗口沿用 `CODEX_ABANDON_MS`，與推論那一層同一個尺度。
 */
function usableMarker(marker: LiveMarker | null, nowMs: number): LiveMarker | null {
  if (marker === null || marker.degraded) return null
  if (marker.adapter !== 'codex') return null
  return Math.max(0, nowMs - marker.ts) <= CODEX_ABANDON_MS ? marker : null
}
