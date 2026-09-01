import { homedir } from 'node:os'
import { join } from 'node:path'

export interface HelmPaths {
  home: string
  claudeHome: string
  claudeSessions: string
  claudeProjects: string
  claudeSettings: string
  helmHome: string
  helmLive: string
  helmBriefs: string
  cacheFile: string
  prefsFile: string
  hookErrorsLog: string
  backupsDir: string
  /** ~/.codex，用來判斷這台機器有沒有裝 Codex。 */
  codexHome: string
  /** ~/.codex/hooks.json，user 層級，裝一次全機器生效（規格 §2.7）。 */
  codexHooksFile: string
  /** ~/.helm/serve.json，helm serve 啟動時寫，doctor 讀。 */
  serveFile: string
  /** ~/.helm/peers.json，要合併進看板的其他機器。 */
  peersFile: string
  /** ~/Library/LaunchAgents，helm serve 的 plist 放這裡。 */
  launchAgentsDir: string
}

export interface PathOverrides {
  home?: string
  claudeHome?: string
  helmHome?: string
}

/** Derive every path helm touches from at most three anchors. */
export function resolvePaths(overrides: PathOverrides = {}): HelmPaths {
  const home = overrides.home ?? homedir()
  const claudeHome = overrides.claudeHome ?? join(home, '.claude')
  const helmHome = overrides.helmHome ?? join(home, '.helm')
  return {
    home,
    claudeHome,
    claudeSessions: join(claudeHome, 'sessions'),
    claudeProjects: join(claudeHome, 'projects'),
    claudeSettings: join(claudeHome, 'settings.json'),
    helmHome,
    helmLive: join(helmHome, 'live'),
    helmBriefs: join(helmHome, 'briefs'),
    cacheFile: join(helmHome, 'cache.json'),
    prefsFile: join(helmHome, 'projects.json'),
    hookErrorsLog: join(helmHome, 'hook-errors.log'),
    backupsDir: join(helmHome, 'backups'),
    codexHome: join(home, '.codex'),
    codexHooksFile: join(home, '.codex', 'hooks.json'),
    serveFile: join(helmHome, 'serve.json'),
    peersFile: join(helmHome, 'peers.json'),
    launchAgentsDir: join(home, 'Library', 'LaunchAgents'),
  }
}
