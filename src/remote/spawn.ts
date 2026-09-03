import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { HelmPaths } from '../paths.ts'

const ENTRY = fileURLToPath(new URL('../cli/main.ts', import.meta.url))

/**
 * 常見套件管理器放置 `gh` 的目錄，依搜尋順序排列。
 *
 * `buildRefreshEnv` 只供 `helm status` 與 `helm sessions` 觸發的背景 PR 更新使用，
 * `helm serve` 傳入 `NO_PR_REFRESH`，不會走這個子行程。呼叫端通常會帶著使用者的
 * shell PATH，但 wrapper 或其他執行環境可能沒有 PATH，或只有系統目錄，所以先
 * 保留原本的 PATH，沒有時使用 `/usr/bin:/bin:/usr/sbin:/sbin`，再補上這些目錄。
 *
 * `pgrep` 和 `lsof` 不需要補充，兩者都在系統 PATH 裡。
 */
const TOOL_DIRS = [
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/opt/local/bin',
]

export function buildRefreshEnv(
  base: NodeJS.ProcessEnv,
  fakeHome?: string,
): NodeJS.ProcessEnv {
  const current = (base['PATH'] ?? '/usr/bin:/bin:/usr/sbin:/sbin').split(':').filter((p) => p !== '')
  const missing = TOOL_DIRS.filter((dir) => !current.includes(dir))
  return {
    ...base,
    PATH: [...current, ...missing].join(':'),
    // The child re-derives its own paths, so the sandbox has to be handed
    // across explicitly — without it a test running against a fixture home
    // forks a real `gh` and overwrites the user's real ~/.helm/prs.json.
    ...(fakeHome === undefined ? {} : { HELM_FAKE_HOME: fakeHome }),
  }
}

export function refreshArgs(entry: string = ENTRY): string[] {
  return ['--no-warnings', entry, 'pr-refresh']
}

/**
 * Starts `helm pr-refresh` and forgets about it.
 *
 * `helm serve` passes `NO_PR_REFRESH`; this background refresh is triggered by
 * one-shot terminal commands such as `helm status` and `helm sessions`. The
 * `gh` sweep takes a few seconds, so a child inheriting the user's terminal
 * pipes would keep the parent command from returning its prompt immediately.
 * `detached`, `unref`, and `stdio: 'ignore'` are required together so the
 * parent can finish while the background refresh continues.
 *
 * The interpreter is `process.execPath` rather than `node`, so it keeps using
 * the binary that launched this command even when the inherited PATH is minimal.
 */
/** Returns whether a process was actually started. */
export function spawnPrRefresh(paths: HelmPaths): boolean {
  // 測試執行時不能讓這裡 fork 真實的 `gh` 並寫入使用者的 `~/.helm/prs.json`。
  // 護欄放在實際建立子行程的地方，這樣所有呼叫端都會受到保護。
  if (process.env['HELM_NO_REAL_PREFS'] === '1') return false

  const child = spawn(process.execPath, refreshArgs(), {
    detached: true,
    stdio: 'ignore',
    env: buildRefreshEnv(process.env, process.env['HELM_FAKE_HOME'] ?? paths.home),
  })
  // `spawn` reports failure asynchronously. Without this listener Node throws
  // on the unhandled 'error' event and takes `helm status` down with it — the
  // caller's try/catch only ever covered the synchronous path.
  child.on('error', () => {
    // A refresh that could not start is a stale PR row and nothing else.
  })
  child.unref()
  return true
}
