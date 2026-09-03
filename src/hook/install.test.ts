import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolvePaths } from '../paths.ts'
import { installHook, uninstallHook } from './install.ts'
import { hasHelmHook } from './settings.ts'
import { hasHelmCodexHook } from './codex-hooks.ts'
import { fakePrefs, NO_PREFS } from './test-prefs.ts'
import { tempDir } from '../temp-dir.ts'


// Stateless by default: a shared mutable store would let the first test that
// installs leak its PluginDirectory into every test after it.
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))


const DEPS = {
  now: () => 1786000000000,
  repoRoot: '/repo',
  // Both, always. Leaving either out sends that path to the real `defaults`
  // database, which is how a test once overwrote the working SwiftBar plugin
  // in ~/SwiftBar with one pointing at its own fixture.
  swiftbar: NO_PREFS,
  ubersicht: NO_PREFS,
  // serve 那三項的理由完全相同。不注入的話，install 寫不寫 plist 取決於跑測試
  // 的機器此刻有沒有 tailnet 位址，而 uninstall 會去問真的 launchd，最壞的情況
  // 是把使用者此刻正在用的 com.helm.serve 停掉。
  hasTailnetAddress: true,
  agentLoaded: () => false,
  bootoutAgent: () => true,
}

/**
 * Every fixture home, so they can be removed at the end.
 *
 * `mkdtempSync` never cleans up after itself: a full run left about forty of
 * these behind in the OS temp directory, every time.
 */
const HOMES: string[] = []

after(() => {
  for (const h of HOMES) rmSync(h, { recursive: true, force: true })
})

function home(settings?: object): string {
  const h = tempDir('helm-install-')
  HOMES.push(h)
  mkdirSync(join(h, '.claude'), { recursive: true })
  if (settings !== undefined) {
    writeFileSync(join(h, '.claude', 'settings.json'), JSON.stringify(settings, null, 2))
  }
  return h
}

const readSettings = (h: string): unknown =>
  JSON.parse(readFileSync(join(h, '.claude', 'settings.json'), 'utf8'))

test('安裝會寫入 hook 設定', () => {
  const h = home({ theme: 'dark' })
  installHook(resolvePaths({ home: h }), DEPS)
  assert.equal(hasHelmHook(readSettings(h)), true)
})

test('安裝前先備份，備份內容是安裝前的原始檔', () => {
  const h = home({ theme: 'dark' })
  installHook(resolvePaths({ home: h }), DEPS)
  const backups = readdirSync(join(h, '.helm', 'backups'))
  assert.equal(backups.length, 1)
  assert.deepEqual(
    JSON.parse(readFileSync(join(h, '.helm', 'backups', backups[0] as string), 'utf8')),
    { theme: 'dark' },
  )
})

test('安裝會預先建立 live 目錄 —— hook 不建目錄，多一次 spawn 太貴', () => {
  const h = home({})
  installHook(resolvePaths({ home: h }), DEPS)
  assert.ok(statSync(join(h, '.helm', 'live')).isDirectory())
})

test('安裝會寫出可執行的 helm wrapper', () => {
  const h = home({})
  installHook(resolvePaths({ home: h }), DEPS)
  const wrapper = join(h, '.local', 'bin', 'helm')
  assert.match(readFileSync(wrapper, 'utf8'), /exec "\$NODE" --no-warnings '\/repo\/src\/cli\/main\.ts' "\$@"/)
  assert.ok((statSync(wrapper).mode & 0o111) !== 0, 'wrapper 必須可執行')
})

test('settings.json 不存在時視為空設定，仍能安裝', () => {
  const h = home()
  installHook(resolvePaths({ home: h }), DEPS)
  assert.equal(hasHelmHook(readSettings(h)), true)
})

test('settings.json 壞掉時拒絕安裝，不硬蓋掉使用者的檔案', () => {
  // 解析失敗時退成空物件再寫回去，會一口氣毀掉使用者的每一項設定。
  // 拒絕是唯一安全的答案。
  const h = home()
  writeFileSync(join(h, '.claude', 'settings.json'), '{壞掉')
  const report = installHook(resolvePaths({ home: h }), DEPS)
  assert.ok(report.warnings.some((w) => w.includes('無法解析')))
  assert.equal(report.steps.length, 0)
  assert.equal(readFileSync(join(h, '.claude', 'settings.json'), 'utf8'), '{壞掉')
})

test('hooks 是看不懂的形狀時同樣拒絕，並明講原因', () => {
  const h = home({ hooks: 'not an object' })
  const report = installHook(resolvePaths({ home: h }), DEPS)
  assert.ok(report.warnings.some((w) => w.includes('hooks')))
  assert.deepEqual(readSettings(h), { hooks: 'not an object' })
})

test('SwiftBar 未安裝時給出提示但不擋安裝', () => {
  const h = home({})
  const report = installHook(resolvePaths({ home: h }), { ...DEPS, swiftbarInstalled: false })
  assert.ok(report.warnings.some((w) => w.includes('SwiftBar')))
  assert.equal(hasHelmHook(readSettings(h)), true)
})

test('SwiftBar 有裝時一併安裝可執行的 plugin', () => {
  const h = home({})
  installHook(resolvePaths({ home: h }), { ...DEPS, swiftbarInstalled: true })
  const plugin = join(h, 'SwiftBar', 'helm.5s.sh')
  assert.match(readFileSync(plugin, 'utf8'), /helm' menu/)
  assert.ok((statSync(plugin).mode & 0o111) !== 0)
})

test('SwiftBar plugin 走 wrapper 的絕對路徑 —— 它的 PATH 很精簡', () => {
  const h = home({})
  installHook(resolvePaths({ home: h }), { ...DEPS, swiftbarInstalled: true })
  const plugin = join(h, 'SwiftBar', 'helm.5s.sh')
  assert.ok(readFileSync(plugin, 'utf8').includes(join(h, '.local', 'bin', 'helm')))
})

test('沒設定過時把 SwiftBar 指向我們的資料夾 —— 跳過那個只能手動點的對話框', () => {
  const h = home({})
  const sb = fakePrefs()
  const report = installHook(resolvePaths({ home: h }), {
    ...DEPS, swiftbarInstalled: true, swiftbar: sb,
  })
  assert.equal(sb.store['PluginDirectory'], join(h, 'SwiftBar'))
  assert.ok(report.steps.some((s) => s.includes('plugin 資料夾')))
})

test('SwiftBar 已經指向別的資料夾時，plugin 就裝進去那裡', () => {
  // 那是使用者自己選的，helm 沒有立場把它改掉；裝錯地方則是靜默失效。
  const h = home({})
  const sb = fakePrefs({ PluginDirectory: join(h, 'my-plugins') })
  installHook(resolvePaths({ home: h }), {
    ...DEPS, swiftbarInstalled: true, swiftbar: sb,
  })
  assert.ok(existsSync(join(h, 'my-plugins', 'helm.5s.sh')))
  assert.equal(sb.store['PluginDirectory'], join(h, 'my-plugins'), '不該被覆寫')
})

test('解除安裝把 settings.json 還原成安裝前的樣子', () => {
  const original = { theme: 'dark', permissions: { allow: ['Bash(npm test)'] } }
  const h = home(original)
  const paths = resolvePaths({ home: h })
  installHook(paths, DEPS)
  uninstallHook(paths, DEPS)
  assert.deepEqual(readSettings(h), original)
})

test('解除安裝不動別人的 hook', () => {
  const original = {
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'other.js' }] }] },
  }
  const h = home(original)
  const paths = resolvePaths({ home: h })
  installHook(paths, DEPS)
  uninstallHook(paths, DEPS)
  assert.deepEqual(readSettings(h), original)
})

test('解除安裝會移除 wrapper 與 SwiftBar plugin', () => {
  const h = home({})
  const paths = resolvePaths({ home: h })
  installHook(paths, { ...DEPS, swiftbarInstalled: true })
  uninstallHook(paths, DEPS)
  assert.equal(existsSync(join(h, '.local', 'bin', 'helm')), false)
  assert.equal(existsSync(join(h, 'SwiftBar', 'helm.5s.sh')), false)
})

test('解除安裝保留 live 檔與快取 —— 那是使用者的資料，不是我們的殘骸', () => {
  const h = home({})
  const paths = resolvePaths({ home: h })
  installHook(paths, DEPS)
  writeFileSync(join(h, '.helm', 'live', 'x.json'), '{}')
  uninstallHook(paths, DEPS)
  assert.equal(existsSync(join(h, '.helm', 'live', 'x.json')), true)
})

test('沒裝過就解除安裝不丟錯，也不動 settings.json', () => {
  const h = home({ theme: 'dark' })
  uninstallHook(resolvePaths({ home: h }), DEPS)
  assert.deepEqual(readSettings(h), { theme: 'dark' })
})

test('重複安裝只留一份 hook，備份也只留安裝前那一份', () => {
  // 第二份備份會是「已經含 helm hook」的檔案。使用者照直覺還原最新的備份
  // 會讓 helm 又回來 —— 那正好是他想擺脫的東西。
  const h = home({ theme: 'dark' })
  const paths = resolvePaths({ home: h })
  installHook(paths, DEPS)
  installHook(paths, { ...DEPS, now: () => 1786000001000 })
  const settings = readSettings(h) as { hooks: { PreToolUse: unknown[] } }
  assert.equal(settings.hooks.PreToolUse.length, 1)
  const backups = readdirSync(join(h, '.helm', 'backups'))
  assert.equal(backups.length, 1)
  const body = readFileSync(join(h, '.helm', 'backups', backups[0] as string), 'utf8')
  assert.ok(!body.includes('HELM_LIVE_MARKER'), '備份必須是安裝前的乾淨狀態')
})

test('備份檔權限為 0600 —— settings.json 可能含 env 裡的 token', () => {
  const h = home({ env: { SOME_TOKEN: 'secret' } })
  installHook(resolvePaths({ home: h }), DEPS)
  const backups = readdirSync(join(h, '.helm', 'backups'))
  const mode = statSync(join(h, '.helm', 'backups', backups[0] as string)).mode & 0o777
  assert.equal(mode, 0o600)
})

test('安裝是原子的 —— 不留半份 settings.json 也不留暫存檔', () => {
  const h = home({ theme: 'dark' })
  installHook(resolvePaths({ home: h }), DEPS)
  const leftovers = readdirSync(join(h, '.claude')).filter((n) => n.includes('.tmp'))
  assert.deepEqual(leftovers, [])
})

test('既有的同名 helm（例如 Kubernetes 的）不會被覆寫', () => {
  // ~/.local/bin 正是使用者放自己二進位檔的地方，而 Kubernetes 的 helm 同名。
  // 覆寫它、又在 uninstall 時刪掉，會讓使用者永久失去一個我們沒寫的檔案。
  const h = home({})
  const wrapper = join(h, '.local', 'bin', 'helm')
  mkdirSync(dirname(wrapper), { recursive: true })
  writeFileSync(wrapper, '#!/bin/sh\necho "Kubernetes Helm v3.16.2"\n')
  const report = installHook(resolvePaths({ home: h }), DEPS)
  assert.match(readFileSync(wrapper, 'utf8'), /Kubernetes Helm/)
  assert.ok(report.warnings.some((w) => w.includes(wrapper)))
})

test('別人的 helm 存在時仍完成 hook 安裝，不是整個放棄', () => {
  const h = home({})
  const wrapper = join(h, '.local', 'bin', 'helm')
  mkdirSync(dirname(wrapper), { recursive: true })
  writeFileSync(wrapper, '#!/bin/sh\necho other\n')
  installHook(resolvePaths({ home: h }), DEPS)
  assert.equal(hasHelmHook(readSettings(h)), true)
})

test('別人的 helm 存在時，SwiftBar plugin 改為直接呼叫 node，不依賴 wrapper', () => {
  const h = home({})
  const wrapper = join(h, '.local', 'bin', 'helm')
  mkdirSync(dirname(wrapper), { recursive: true })
  writeFileSync(wrapper, '#!/bin/sh\necho other\n')
  installHook(resolvePaths({ home: h }), { ...DEPS, swiftbarInstalled: true })
  const plugin = readFileSync(join(h, 'SwiftBar', 'helm.5s.sh'), 'utf8')
  assert.ok(!plugin.includes(wrapper), '不該指向別人的 helm')
  assert.match(plugin, /main\.ts' menu/)
})

test('uninstall 只刪自己寫的 wrapper', () => {
  const h = home({})
  const wrapper = join(h, '.local', 'bin', 'helm')
  mkdirSync(dirname(wrapper), { recursive: true })
  writeFileSync(wrapper, '#!/bin/sh\necho "Kubernetes Helm v3.16.2"\n')
  const paths = resolvePaths({ home: h })
  installHook(paths, DEPS)
  uninstallHook(paths, DEPS)
  assert.equal(existsSync(wrapper), true, '不是我們寫的就不該刪')
  assert.match(readFileSync(wrapper, 'utf8'), /Kubernetes Helm/)
})

test('uninstall 刪得掉自己寫的 wrapper', () => {
  const h = home({})
  const paths = resolvePaths({ home: h })
  installHook(paths, DEPS)
  const wrapper = join(h, '.local', 'bin', 'helm')
  assert.equal(existsSync(wrapper), true)
  uninstallHook(paths, DEPS)
  assert.equal(existsSync(wrapper), false)
})

test('uninstall 不刪別人的 SwiftBar plugin', () => {
  const h = home({})
  const plugin = join(h, 'SwiftBar', 'helm.5s.sh')
  mkdirSync(dirname(plugin), { recursive: true })
  writeFileSync(plugin, '#!/bin/sh\necho someone elses\n')
  uninstallHook(resolvePaths({ home: h }), DEPS)
  assert.match(readFileSync(plugin, 'utf8'), /someone elses/)
})

test('頂層不是物件的 settings.json 被拒絕，不是被取代', () => {
  // readSettings 花了整段註解說明「絕不退化成空物件再寫回去」，但 JSON.parse
  // 成功而值是陣列/字串/數字時，asRecord 就回 {} 然後照寫。
  for (const body of ['[{"important":"user data"}]', '"just a string"', 'null', '42']) {
    const h = home()
    writeFileSync(join(h, '.claude', 'settings.json'), body)
    const report = installHook(resolvePaths({ home: h }), DEPS)
    assert.equal(report.ok, false, `不該接受：${body}`)
    assert.equal(readFileSync(join(h, '.claude', 'settings.json'), 'utf8'), body)
  }
})

test('中途失敗時仍回報已經做了哪些事', () => {
  // settings.json 已經被改、hook 已經生效之後才丟例外，使用者只看到一行
  // EACCES 就合理判斷「安裝失敗」而不去 uninstall —— 但機器已經被改了。
  const h = home({ theme: 'dark' })
  writeFileSync(join(h, '.local'), 'not a directory')
  const report = installHook(resolvePaths({ home: h }), DEPS)
  assert.equal(report.ok, false)
  assert.ok(report.steps.some((s) => s.includes('已把 hook 加進')), '已完成的步驟必須說出來')
  assert.ok(report.warnings.some((w) => w.includes('helm uninstall')), '要告訴使用者怎麼收回')
  assert.equal(hasHelmHook(readSettings(h)), true)
})

test('已有舊的 helm 條目但 hooks 形狀看不懂時，不謊報成功', () => {
  // repo 搬家後重跑 install「修路徑」，實際上只是把原檔重寫一遍。
  const h = home({
    hooks: {
      PreToolUse: 'not an array',
    },
  })
  const report = installHook(resolvePaths({ home: h }), DEPS)
  assert.equal(report.ok, false)
  assert.ok(report.warnings.some((w) => w.includes('hooks')))
})

test('保留 settings.json 原有的檔案權限', () => {
  // 0600 的檔案裡可能有 env 段的 token，安裝後變 0644 是安全退化。
  const h = home({ env: { SOME_TOKEN: 'secret' } })
  chmodSync(join(h, '.claude', 'settings.json'), 0o600)
  installHook(resolvePaths({ home: h }), DEPS)
  assert.equal(statSync(join(h, '.claude', 'settings.json')).mode & 0o777, 0o600)
})

test('settings.json 是 symlink 時寫進去的是真身，連結本身留著', () => {
  // 用 dotfiles 管理設定是常見做法。把 symlink 換成普通檔會讓 dotfiles
  // 從此永久斷開，而且不會有任何人告訴使用者。
  const h = home()
  const real = join(h, 'dotfiles-settings.json')
  writeFileSync(real, JSON.stringify({ theme: 'dark' }, null, 2))
  symlinkSync(real, join(h, '.claude', 'settings.json'))
  installHook(resolvePaths({ home: h }), DEPS)
  assert.equal(lstatSync(join(h, '.claude', 'settings.json')).isSymbolicLink(), true)
  assert.ok(readFileSync(real, 'utf8').includes('HELM_LIVE_MARKER'), '真身必須被更新')
})

test('保留原本的縮排 —— 不讓一次安裝在 dotfiles 產生整檔 diff', () => {
  const h = home()
  writeFileSync(join(h, '.claude', 'settings.json'), JSON.stringify({ theme: 'dark' }, null, 4))
  const paths = resolvePaths({ home: h })
  installHook(paths, DEPS)
  uninstallHook(paths, DEPS)
  assert.equal(
    readFileSync(join(h, '.claude', 'settings.json'), 'utf8'),
    `${JSON.stringify({ theme: 'dark' }, null, 4)}\n`,
  )
})

test('uninstall 前也會備份 —— 那才是真正在刪東西的那一邊', () => {
  const h = home({ theme: 'dark' })
  const paths = resolvePaths({ home: h })
  installHook(paths, DEPS)
  uninstallHook(paths, DEPS)
  const backups = readdirSync(join(h, '.helm', 'backups'))
  assert.equal(backups.length, 2, '安裝前一份、解除安裝前一份')
  assert.ok(backups.some((n) => n.includes('uninstall')))
})

test('wrapper 用絕對路徑的 node，不依賴 PATH', () => {
  // SwiftBar 等由 Finder／登入項目啟動的 app 拿到的是 launchd 的精簡 PATH，
  // 而所有 Node 版本管理器的 shim 都在家目錄底下 —— 重開機後就找不到。
  const h = home({})
  installHook(resolvePaths({ home: h }), { ...DEPS, nodeBin: '/abs/node' })
  const body = readFileSync(join(h, '.local', 'bin', 'helm'), 'utf8')
  assert.match(body, /NODE='\/abs\/node'/)
  assert.match(body, /exec "\$NODE"/)
})

test('絕對路徑不存在時退回 PATH —— 版本管理器升級會刪掉舊的 image', () => {
  const h = home({})
  installHook(resolvePaths({ home: h }), { ...DEPS, nodeBin: '/abs/node' })
  assert.match(readFileSync(join(h, '.local', 'bin', 'helm'), 'utf8'), /\[ -x "\$NODE" \] \|\| NODE=node/)
})

test('在精簡 PATH 下 wrapper 仍然跑得起來', () => {
  const h = home({})
  installHook(resolvePaths({ home: h }), { ...DEPS, nodeBin: process.execPath, repoRoot: REPO_ROOT })
  const out = execFileSync(join(h, '.local', 'bin', 'helm'), ['help'], {
    encoding: 'utf8',
    // `env` 是整份取代 —— 不把 guard 傳下去的話，子行程裡它是關的，
    // 而那正是兩次污染事故的形狀。目前這條跑的是 helm help（不碰偏好），
    // 但沒有東西保證下一個人不會改成別的指令。
    env: { HOME: h, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HELM_NO_REAL_PREFS: '1' },
  })
  assert.match(out, /helm —/)
})


const UB = (extra: object = {}) => ({ ...DEPS, ubersichtInstalled: true, ...extra })

test('裝了 Übersicht 就寫出桌面 widget', () => {
  const h = home({})
  const ub = fakePrefs()
  const report = installHook(resolvePaths({ home: h }), UB({ ubersicht: ub }))
  const widget = join(h, 'Library', 'Application Support', 'Übersicht', 'widgets', 'helm.jsx')
  assert.equal(existsSync(widget), true, report.warnings.join('\n'))
  assert.match(readFileSync(widget, 'utf8'), /export const command = /)
})

test('widget 走 wrapper 的絕對路徑 —— Übersicht 的 PATH 一樣很精簡', () => {
  const h = home({})
  const ub = fakePrefs()
  installHook(resolvePaths({ home: h }), UB({ ubersicht: ub }))
  const widget = readFileSync(
    join(h, 'Library', 'Application Support', 'Übersicht', 'widgets', 'helm.jsx'), 'utf8',
  )
  assert.ok(widget.includes(join(h, '.local', 'bin', 'helm')))
})

test('Übersicht 已經指定過 widget 資料夾時，裝進它掃描的那一個', () => {
  const h = home({})
  const mine = join(h, 'my-widgets')
  const ub = fakePrefs({ widgetDir: mine })
  installHook(resolvePaths({ home: h }), UB({ ubersicht: ub }))
  assert.equal(existsSync(join(mine, 'helm.jsx')), true)
  assert.equal(ub.store['widgetDir'], mine, '使用者選過的資料夾不該被改掉')
})

test('沒裝 Übersicht 時給出安裝指引，而不是默默跳過', () => {
  const h = home({})
  const report = installHook(resolvePaths({ home: h }), { ...DEPS, ubersichtInstalled: false })
  assert.ok(
    report.warnings.some((w) => w.includes('Übersicht') && w.includes('brew')),
    report.warnings.join('\n'),
  )
})

test('別人的 helm 佔住 wrapper 時，widget 改走 helm 自己的 shim', () => {
  const h = home({})
  const wrapper = join(h, '.local', 'bin', 'helm')
  mkdirSync(dirname(wrapper), { recursive: true })
  writeFileSync(wrapper, '#!/bin/sh\necho "Kubernetes Helm v3.16.2"\n')
  const ub = fakePrefs()
  installHook(resolvePaths({ home: h }), UB({ ubersicht: ub }))
  const widget = readFileSync(
    join(h, 'Library', 'Application Support', 'Übersicht', 'widgets', 'helm.jsx'), 'utf8',
  )
  assert.ok(!widget.includes(wrapper), '不該指向別人的 helm')
  assert.ok(widget.includes(join(h, '.helm', 'run-helm.sh')), widget.slice(0, 300))
})

test('uninstall 刪得掉自己寫的 widget，但不碰別人的', () => {
  const h = home({})
  const ub = fakePrefs()
  const paths = resolvePaths({ home: h })
  const dir = join(h, 'Library', 'Application Support', 'Übersicht', 'widgets')
  installHook(paths, UB({ ubersicht: ub }))
  assert.equal(existsSync(join(dir, 'helm.jsx')), true)

  const theirs = join(dir, 'weather.jsx')
  writeFileSync(theirs, 'export const command = "date"\n')
  uninstallHook(paths, UB({ ubersicht: ub }))
  assert.equal(existsSync(join(dir, 'helm.jsx')), false)
  assert.equal(existsSync(theirs), true, '別人的 widget 不該被刪')
})

test('widget 已存在且不是 helm 寫的就不覆寫', () => {
  const h = home({})
  const dir = join(h, 'Library', 'Application Support', 'Übersicht', 'widgets')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'helm.jsx'), 'export const command = "my own thing"\n')
  const ub = fakePrefs()
  const report = installHook(resolvePaths({ home: h }), UB({ ubersicht: ub }))
  assert.match(readFileSync(join(dir, 'helm.jsx'), 'utf8'), /my own thing/)
  assert.ok(report.warnings.some((w) => w.includes('helm.jsx')), report.warnings.join('\n'))
})

test('hook 已經裝過、但 PreToolUse 裡有看不懂的項目時，不得宣稱成功', () => {
  // The guard was `unchanged && !hasHelmHook`, so this half went unprotected:
  // helm's own hook is present, `addHelmHook` refuses because of the unfamiliar
  // neighbour and returns the input untouched, and install reports
  // 「已把 hook 加進…」「安裝完成」while the command still points at the old
  // repo and a node binary that has been deleted. `{type:'prompt'}` is a real
  // shape — settings.ts's own comment says so.
  const h = home({})
  installHook(resolvePaths({ home: h }), DEPS)
  const settings = readSettings(h) as { hooks: { PreToolUse: unknown[] } }
  settings.hooks.PreToolUse.push({ matcher: '*', hooks: [{ type: 'prompt', prompt: 'hi' }] })
  writeFileSync(join(h, '.claude', 'settings.json'), JSON.stringify(settings, null, 2))

  const report = installHook(resolvePaths({ home: h }), { ...DEPS, repoRoot: '/moved' })
  assert.equal(report.ok, false, report.steps.join('\n'))
  assert.ok(
    !report.steps.some((s) => s.includes('hook 加進')),
    `沒改到卻說改了：${report.steps.join('\n')}`,
  )
  assert.ok(report.warnings.some((w) => w.includes('PreToolUse')), report.warnings.join('\n'))
})

test('重複安裝仍然算成功 —— 那是修好路徑的正常做法', () => {
  const h = home({})
  installHook(resolvePaths({ home: h }), DEPS)
  const report = installHook(resolvePaths({ home: h }), DEPS)
  assert.equal(report.ok, true, report.warnings.join('\n'))
  assert.ok(!report.warnings.some((w) => w.includes('形狀')), report.warnings.join('\n'))
})

test('hook 指令用注入的 nodeBin —— 不然那條測試什麼都沒驗', () => {
  // install.ts called buildHookCommand without deps.nodeBin, so the hook was
  // the one artefact whose interpreter could not be overridden, and every
  // assertion about it was testing process.execPath instead.
  const h = home({})
  installHook(resolvePaths({ home: h }), { ...DEPS, nodeBin: '/abs/injected/node' })
  const settings = readSettings(h) as { hooks: { PreToolUse: { hooks: { command: string }[] }[] } }
  const command = settings.hooks.PreToolUse[0]?.hooks[0]?.command ?? ''
  assert.ok(command.includes("'/abs/injected/node'"), command)
})

test('settings.json 的暫存檔從一開始就是原檔的權限，不是先 0644 再改', () => {
  // The file can hold an API token under `env`. Writing it world-readable and
  // chmod-ing afterwards leaves a window — and a predictable filename — for
  // anything else on the machine, and a failed write leaves that copy behind
  // for good.
  const h = home({ theme: 'dark' })
  const file = join(h, '.claude', 'settings.json')
  chmodSync(file, 0o600)
  installHook(resolvePaths({ home: h }), DEPS)
  assert.equal(statSync(file).mode & 0o777, 0o600, '寫完之後權限要保住')
  assert.deepEqual(
    readdirSync(join(h, '.claude')).filter((n) => n.includes('.tmp')),
    [],
    '不留暫存檔',
  )
})

test('新建的 settings.json 不是 world-readable —— 它可能會被放進 token', () => {
  const h = home()
  installHook(resolvePaths({ home: h }), DEPS)
  const mode = statSync(join(h, '.claude', 'settings.json')).mode & 0o777
  assert.equal(mode & 0o077, 0, `其他人不該讀得到：${mode.toString(8)}`)
})

test('備份是原子的 —— 半個備份看起來跟完整備份一模一樣', () => {
  // `settings.json` gets temp+rename; the backup did not. A truncated backup
  // carries the same filename format, so restoring "the earliest one" after a
  // problem hands the user broken JSON.
  const h = home({ theme: 'dark', permissions: { allow: ['Bash(ls)'] } })
  installHook(resolvePaths({ home: h }), DEPS)
  const dir = join(h, '.helm', 'backups')
  assert.deepEqual(readdirSync(dir).filter((n) => n.includes('.tmp')), [], '不留暫存檔')
  for (const name of readdirSync(dir)) {
    assert.doesNotThrow(
      () => JSON.parse(readFileSync(join(dir, name), 'utf8')),
      `${name} 應該是完整的 JSON`,
    )
  }
})

test('目標是 symlink 時不寫也不刪 —— 那會寫到宣告範圍之外', () => {
  // `existsSync` follows links, so a dangling symlink looked like "nothing
  // here": helm wrote through it into the user's own project directory while
  // reporting it had installed ~/.local/bin/helm, and uninstall removed only
  // the link, orphaning the file.
  const h = home({})
  const wrapper = join(h, '.local', 'bin', 'helm')
  const target = join(h, 'elsewhere', 'helm')
  mkdirSync(dirname(wrapper), { recursive: true })
  mkdirSync(dirname(target), { recursive: true })
  symlinkSync(target, wrapper)

  const report = installHook(resolvePaths({ home: h }), DEPS)
  assert.equal(existsSync(target), false, '不該沿著 symlink 寫到別的地方')
  assert.ok(
    report.warnings.some((w) => w.includes(wrapper)),
    `要說出來：${report.warnings.join('\n')}`,
  )
})

test('~/.local/bin 不在 PATH 上時提醒，在的話不囉嗦', () => {
  // `onPath()` returning true unconditionally survived the whole suite: the
  // warning had no test at all, so a user could install and then find that
  // typing `helm` did nothing, with install having said everything was fine.
  const h = home({})
  const bin = join(h, '.local', 'bin')
  const before = process.env['PATH']
  try {
    process.env['PATH'] = '/usr/bin:/bin'
    const off = installHook(resolvePaths({ home: h }), DEPS)
    assert.ok(off.warnings.some((w) => w.includes(bin) && w.includes('PATH')), off.warnings.join('\n'))

    // Trailing slash included, because the comparison resolves paths.
    process.env['PATH'] = `/usr/bin:${bin}/`
    const on = installHook(resolvePaths({ home: h }), DEPS)
    assert.ok(!on.warnings.some((w) => w.includes('PATH')), on.warnings.join('\n'))
  } finally {
    if (before === undefined) delete process.env['PATH']
    else process.env['PATH'] = before
  }
})

test('uninstall 也清得掉搬家前那個位置的 plugin', () => {
  // Dropping that path from the list survived: someone upgrading from an
  // earlier install keeps a live plugin in ~/Library/Application Support,
  // still running every five seconds after they thought they had removed it.
  const h = home({})
  const paths = resolvePaths({ home: h })
  installHook(paths, DEPS)
  const legacy = join(h, 'Library', 'Application Support', 'SwiftBar', 'helm.5s.sh')
  mkdirSync(dirname(legacy), { recursive: true })
  writeFileSync(legacy, '#!/bin/sh\nexec helm menu\n# HELM_LIVE_MARKER\n')

  uninstallHook(paths, DEPS)
  assert.equal(existsSync(legacy), false, '舊位置的 plugin 也要清掉')
})

test('widget 是 0644，plugin 是 0755 —— 一個是模組，一個是程式', () => {
  const h = home({})
  const ub = fakePrefs()
  installHook(resolvePaths({ home: h }), { ...DEPS, ubersichtInstalled: true, ubersicht: ub })
  const widget = join(h, 'Library', 'Application Support', 'Übersicht', 'widgets', 'helm.jsx')
  assert.equal(statSync(widget).mode & 0o777, 0o644)
  assert.equal(statSync(join(h, 'SwiftBar', 'helm.5s.sh')).mode & 0o777, 0o755)
})

test('新建的 settings.json 用兩空白縮排', () => {
  // The fallback indent had no test, so a fresh install writing 4-space JSON
  // into a file the user keeps in git would go unnoticed.
  const h = home()
  installHook(resolvePaths({ home: h }), DEPS)
  const body = readFileSync(join(h, '.claude', 'settings.json'), 'utf8')
  assert.match(body, /\n {2}"hooks"/, body.slice(0, 120))
})

test('使用者改過 widget 之後，install 保留它並說出來', () => {
  // The file's own second line invites the user to edit it and promises
  // install will not overwrite. `isOurScript` only looked for the marker,
  // which is on line one and nobody deletes — so every edit was silently
  // destroyed, and reported as 「✓ 已安裝桌面 widget」.
  const h = home({})
  const paths = resolvePaths({ home: h })
  const deps = { ...DEPS, ubersichtInstalled: true, ubersicht: fakePrefs() }
  installHook(paths, deps)
  const widget = join(h, 'Library', 'Application Support', 'Übersicht', 'widgets', 'helm.jsx')
  const edited = `${readFileSync(widget, 'utf8')}\n// MY EDIT\n`
  writeFileSync(widget, edited)

  const report = installHook(paths, deps)
  assert.equal(readFileSync(widget, 'utf8'), edited, '改過的內容不該消失')
  assert.ok(
    report.warnings.some((w) => w.includes('helm.jsx') && w.includes('改')),
    report.warnings.join('\n'),
  )
  assert.ok(!report.steps.some((s) => s.includes('已安裝桌面 widget')), report.steps.join('\n'))
})

test('沒改過的 widget 照樣更新 —— 那是修好路徑的方式', () => {
  const h = home({})
  const paths = resolvePaths({ home: h })
  const deps = { ...DEPS, ubersichtInstalled: true, ubersicht: fakePrefs() }
  installHook(paths, deps)
  const report = installHook(paths, { ...deps, repoRoot: '/moved' })
  assert.ok(report.steps.some((s) => s.includes('已安裝桌面 widget')), report.warnings.join('\n'))
})

test('uninstall 保留使用者改過的 widget，並告訴他檔案還在', () => {
  const h = home({})
  const paths = resolvePaths({ home: h })
  const deps = { ...DEPS, ubersichtInstalled: true, ubersicht: fakePrefs() }
  installHook(paths, deps)
  const widget = join(h, 'Library', 'Application Support', 'Übersicht', 'widgets', 'helm.jsx')
  writeFileSync(widget, `${readFileSync(widget, 'utf8')}\n// MY EDIT\n`)

  const report = uninstallHook(paths, deps)
  assert.equal(existsSync(widget), true, '改過的檔案不該被刪')
  assert.ok(report.warnings.some((w) => w.includes(widget)), report.warnings.join('\n'))
})

test('uninstall 把 helm 自己設定的資料夾偏好還原回未設定', () => {
  // install listed 「已把 Übersicht 的 widget 資料夾設為 …」as a step; uninstall
  // said nothing and left it. SwiftBar then points forever at a folder helm
  // created, never asks again on first launch, and shows an empty menu bar
  // with nothing linking it back to helm.
  const h = home({})
  const paths = resolvePaths({ home: h })
  const sb = fakePrefs()
  const ub = fakePrefs()
  const deps = { ...DEPS, ubersichtInstalled: true, swiftbar: sb, ubersicht: ub }
  installHook(paths, deps)
  assert.ok(sb.store['PluginDirectory'], '前提：install 有設定它')

  const report = uninstallHook(paths, deps)
  assert.equal(sb.store['PluginDirectory'], undefined, 'helm 設的就該由 helm 收回')
  assert.equal(ub.store['widgetDir'], undefined)
  assert.ok(report.steps.some((s) => s.includes('資料夾')), report.steps.join('\n'))
})

test('使用者自己選過的資料夾，uninstall 不動它', () => {
  const h = home({})
  const paths = resolvePaths({ home: h })
  const sb = fakePrefs({ PluginDirectory: join(h, 'my-plugins') })
  const deps = { ...DEPS, swiftbar: sb }
  installHook(paths, deps)
  uninstallHook(paths, deps)
  assert.equal(sb.store['PluginDirectory'], join(h, 'my-plugins'), '那是使用者的決定')
})

test('設定完 widget 資料夾要提醒重啟 Übersicht —— 它啟動時就把資料夾固定了', () => {
  const h = home({})
  const report = installHook(resolvePaths({ home: h }), {
    ...DEPS, ubersichtInstalled: true, ubersicht: fakePrefs(),
  })
  assert.ok(
    report.warnings.some((w) => w.includes('Übersicht') && w.includes('重')),
    report.warnings.join('\n'),
  )
})

test('裝了 widget 就要提到拖曳需要 Enable interaction', () => {
  // The drag code is inert unless that global preference is on, and the card
  // looks exactly like something you can drag either way.
  const h = home({})
  const report = installHook(resolvePaths({ home: h }), {
    ...DEPS, ubersichtInstalled: true, ubersicht: fakePrefs(),
  })
  assert.ok(
    report.warnings.some((w) => w.includes('interaction')),
    report.warnings.join('\n'),
  )
})

test('SwiftBar 那一半失敗時，Übersicht 仍然裝得起來 —— 兩者互不相干', () => {
  // `installWidget` sits after the SwiftBar branch inside one try block, so a
  // read-only plugin folder aborted `apply()` and the desktop widget was
  // never installed at all — nor was the PATH warning printed.
  const h = home({})
  const pluginDir = join(h, 'SwiftBar')
  mkdirSync(pluginDir, { recursive: true })
  chmodSync(pluginDir, 0o500)
  try {
    const report = installHook(resolvePaths({ home: h }), {
      ...DEPS, ubersichtInstalled: true, ubersicht: fakePrefs(),
    })
    assert.ok(
      report.warnings.some((w) => w.includes('SwiftBar') || w.includes(pluginDir)),
      `SwiftBar 的失敗要說出來：${report.warnings.join('\n')}`,
    )
    const widget = join(h, 'Library', 'Application Support', 'Übersicht', 'widgets', 'helm.jsx')
    assert.equal(existsSync(widget), true, '另一半不該被連坐')
  } finally {
    chmodSync(pluginDir, 0o700)
  }
})

test('wrapper 走 --no-warnings —— 任何一個 byte 的 stderr 都會讓桌面變成錯誤卡片', () => {
  // Übersicht's server sets HTTP 500 the moment the child writes anything to
  // stderr, and the client turns that into `render({error})` — even when the
  // JSON on stdout is complete. The hook already passes --no-warnings for
  // speed; the wrapper needs it so a future Node deprecation notice does not
  // replace the whole desktop board with an error message.
  const h = home({})
  installHook(resolvePaths({ home: h }), DEPS)
  const body = readFileSync(join(h, '.local', 'bin', 'helm'), 'utf8')
  assert.match(body, /--no-warnings/, body)
})

test('widget 的 fallback 也有 PATH 退路 —— 註解說跟 plugin 相同就要真的相同', () => {
  // The plugin's fallback goes through `nodeInvocation()` and keeps
  // `[ -x "$NODE" ] || NODE=node`; the widget's argv pinned the absolute path
  // with no way out. After a version manager removes the old image the menu
  // bar recovers and the desktop does not.
  const h = home({})
  const wrapper = join(h, '.local', 'bin', 'helm')
  mkdirSync(dirname(wrapper), { recursive: true })
  writeFileSync(wrapper, '#!/bin/sh\necho "Kubernetes Helm v3.16.2"\n')
  const report = installHook(resolvePaths({ home: h }), {
    ...DEPS, ubersichtInstalled: true, ubersicht: fakePrefs(),
  })
  const widget = readFileSync(
    join(h, 'Library', 'Application Support', 'Übersicht', 'widgets', 'helm.jsx'), 'utf8',
  )
  assert.ok(!widget.includes(wrapper), report.warnings.join('\n'))
  const shim = join(h, '.helm', 'run-helm.sh')
  assert.ok(widget.includes(shim), `widget 應該指向 shim：${widget.slice(0, 300)}`)
  assert.match(readFileSync(shim, 'utf8'), /^\[ -x "\$NODE" \] \|\| NODE=node$/m, 'shim 要帶退路')
  assert.match(readFileSync(shim, 'utf8'), /--no-warnings/)
})

test('uninstall 也清掉 widget 用的 shim', () => {
  const h = home({})
  const paths = resolvePaths({ home: h })
  const wrapper = join(h, '.local', 'bin', 'helm')
  mkdirSync(dirname(wrapper), { recursive: true })
  writeFileSync(wrapper, '#!/bin/sh\necho "Kubernetes Helm v3.16.2"\n')
  const deps = { ...DEPS, ubersichtInstalled: true, ubersicht: fakePrefs() }
  installHook(paths, deps)
  const shim = join(h, '.helm', 'run-helm.sh')
  assert.equal(existsSync(shim), true, '前提：別人的 helm 佔住 wrapper 時會建 shim')

  uninstallHook(paths, deps)
  assert.equal(existsSync(shim), false, 'shim 是 helm 寫的，要清掉')
})

test('資料夾不可用時要說出原因，而不是默默跳過', () => {
  // `resolveScannedDir` produces the explanation; install has to print it.
  // Dropping that one line left the user with an install that reported
  // success and a menu bar that never appeared.
  const h = home({})
  const report = installHook(resolvePaths({ home: h }), {
    ...DEPS,
    swiftbar: { readPref: () => ({ kind: 'set', value: 'relative-path' }), writePref: () => {}, clearPref: () => {} },
  })
  assert.ok(
    report.warnings.some((w) => w.includes('絕對路徑')),
    `要說出為什麼沒裝：${report.warnings.join('\n')}`,
  )
  assert.equal(existsSync(join(h, 'SwiftBar', 'helm.5s.sh')), false)
})

const PLIST = ['Library', 'LaunchAgents', 'com.helm.serve.plist']

test('install 會寫 LaunchAgent 的 plist', () => {
  const h = home()
  const report = installHook(resolvePaths({ home: h }), DEPS)
  assert.equal(existsSync(join(h, ...PLIST)), true)
  assert.match(report.steps.join('\n'), /com\.helm\.serve\.plist/)
})

test('uninstall 會移除 plist 與 serve.json', () => {
  const h = home()
  installHook(resolvePaths({ home: h }), DEPS)
  writeFileSync(
    join(h, '.helm', 'serve.json'),
    '{"address":"1.2.3.4","port":7391,"pid":1,"startedAt":0,"host":"x"}',
  )
  uninstallHook(resolvePaths({ home: h }), DEPS)
  assert.equal(existsSync(join(h, ...PLIST)), false)
  assert.equal(existsSync(join(h, '.helm', 'serve.json')), false)
})

test('uninstall 不刪 live 檔', () => {
  const h = home()
  installHook(resolvePaths({ home: h }), DEPS)
  const live = join(h, '.helm', 'live', 'abc.json')
  writeFileSync(live, '{}')
  uninstallHook(resolvePaths({ home: h }), DEPS)
  assert.equal(existsSync(live), true)
})

test('沒有 tailnet 位址的機器不寫 plist：那份 plist 只會讓 launchd 永遠重啟它', () => {
  // KeepAlive + 每次啟動都拿不到位址而退出 = 無止境的重啟迴圈，持續吃 CPU、
  // 持續把 serve.err.log 撐大，而 README 把 Tailscale 列為選用。
  const h = home()
  const report = installHook(resolvePaths({ home: h }), { ...DEPS, hasTailnetAddress: false })
  assert.equal(existsSync(join(h, ...PLIST)), false)
  const warned = report.warnings.find((w) => w.includes('tailnet'))
  assert.ok(warned !== undefined, report.warnings.join('\n'))
  // 文案要描述實際判斷的東西（有沒有位址），不是「找不到 Tailscale」：裝了
  // Tailscale 但登出的機器也會走到這裡，對他說「去安裝」是錯的。
  assert.match(warned, /100\.64\.0\.0\/10/)
  assert.match(warned, /brew install --cask tailscale/)
  assert.equal(warned.includes('找不到 Tailscale'), false, warned)
})

test('沒有 tailnet 位址也不擋其餘安裝', () => {
  const h = home({})
  const report = installHook(resolvePaths({ home: h }), { ...DEPS, hasTailnetAddress: false })
  assert.equal(report.ok, true, report.warnings.join('\n'))
  assert.equal(hasHelmHook(readSettings(h)), true)
})

test('plist 帶 ThrottleInterval —— 開機時 Tailscale 還沒連上是合理狀態', () => {
  const h = home()
  installHook(resolvePaths({ home: h }), DEPS)
  const plist = readFileSync(join(h, ...PLIST), 'utf8')
  assert.match(plist, /<key>ThrottleInterval<\/key>\s*<integer>(\d+)<\/integer>/)
  const seconds = Number(/<integer>(\d+)<\/integer>/.exec(plist)?.[1] ?? '0')
  assert.ok(seconds >= 60, `10 秒重試一次太密：${seconds}`)
})

test('job 已經載入時給的是 kickstart，不是註定失敗的 load', () => {
  // 重裝之後 plist 換了（repo 搬家、Node 升級），跑著的 job 還是舊的那一份，
  // 而 doctor 三項全綠。這就是「檔案都更新了、檢查全綠、實際跑的是舊的」。
  const h = home()
  const report = installHook(resolvePaths({ home: h }), { ...DEPS, agentLoaded: () => true })
  const serve = report.warnings.filter((w) => w.includes('helm serve'))
  assert.ok(serve.some((w) => w.includes('kickstart')), serve.join('\n'))
  assert.ok(!serve.some((w) => w.includes('launchctl load')), serve.join('\n'))
})

test('job 沒載入時才給 launchctl load', () => {
  const h = home()
  const report = installHook(resolvePaths({ home: h }), { ...DEPS, agentLoaded: () => false })
  const serve = report.warnings.filter((w) => w.includes('helm serve'))
  assert.ok(serve.some((w) => w.includes('launchctl load')), serve.join('\n'))
  assert.ok(!serve.some((w) => w.includes('kickstart')), serve.join('\n'))
})

test('uninstall 會停掉跑著的 job，並且是回報事實而不是假設', () => {
  // 刪掉 plist 不會讓已載入的 job 停下來：它會服務到下次重開機，而 serve.json
  // 已經被刪了，doctor 說不知道服務在哪，手機上的頁面還在更新。
  const h = home()
  const paths = resolvePaths({ home: h })
  installHook(paths, DEPS)
  let booted = 0
  let plistWasPresent = false
  const report = uninstallHook(paths, {
    ...DEPS,
    agentLoaded: () => true,
    bootoutAgent: () => {
      booted++
      plistWasPresent = existsSync(join(h, ...PLIST))
      return true
    },
  })
  assert.equal(booted, 1)
  assert.equal(plistWasPresent, true, '應先停止 job 再刪 plist')
  assert.ok(report.steps.some((s) => s.includes('已停掉') && s.includes('com.helm.serve')), report.steps.join('\n'))
  assert.ok(!report.warnings.some((w) => w.includes('bootout')), report.warnings.join('\n'))
})

test('uninstall 停不掉時退回一句警告，並附上指令', () => {
  const h = home()
  const paths = resolvePaths({ home: h })
  installHook(paths, DEPS)
  const report = uninstallHook(paths, {
    ...DEPS, agentLoaded: () => true, bootoutAgent: () => false,
  })
  assert.ok(!report.steps.some((s) => s.includes('已停掉')), report.steps.join('\n'))
  assert.ok(report.warnings.some((w) => w.includes('bootout')), report.warnings.join('\n'))
})

test('job 沒載入時 uninstall 完全不提 bootout', () => {
  const h = home()
  const paths = resolvePaths({ home: h })
  installHook(paths, DEPS)
  let booted = 0
  const report = uninstallHook(paths, {
    ...DEPS, agentLoaded: () => false, bootoutAgent: () => { booted++; return true },
  })
  assert.equal(booted, 0, '沒載入就不該去停')
  assert.ok(!report.warnings.some((w) => w.includes('bootout')), report.warnings.join('\n'))
  assert.ok(!report.steps.some((s) => s.includes('已停掉')), report.steps.join('\n'))
})

const CODEX_HOOKS = ['.codex', 'hooks.json']

/** 備份目錄可能根本還沒被建立，那與「建立了但沒有 Codex 的備份」是同一個答案。 */
function codexBackups(h: string, prefix = 'codex-hooks-'): string[] {
  const dir = join(h, '.helm', 'backups')
  return existsSync(dir) ? readdirSync(dir).filter((n) => n.startsWith(prefix)) : []
}

test('有裝 Codex 時寫進 ~/.codex/hooks.json', () => {
  const h = home()
  mkdirSync(join(h, '.codex'), { recursive: true })
  const report = installHook(resolvePaths({ home: h }), { ...DEPS, codexInstalled: true })
  const written = JSON.parse(readFileSync(join(h, ...CODEX_HOOKS), 'utf8'))
  assert.deepEqual(Object.keys(written.hooks).sort(), ['PreToolUse', 'Stop'])
  assert.match(written.hooks.PreToolUse[0].hooks[0].command, /'codex' # HELM_LIVE_MARKER/)
  assert.match(report.steps.join('\n'), /hooks\.json/)
})

test('沒裝 Codex 時不寫，而且說得出為什麼', () => {
  const h = home()
  const report = installHook(resolvePaths({ home: h }), { ...DEPS, codexInstalled: false })
  assert.equal(existsSync(join(h, ...CODEX_HOOKS)), false)
  assert.match(report.warnings.join('\n'), /Codex/)
})

test('使用者既有的 hooks.json 只被加一筆，其餘原樣', () => {
  const h = home()
  mkdirSync(join(h, '.codex'), { recursive: true })
  const mine = {
    hooks: {
      PreToolUse: [{ matcher: '^Bash$', hooks: [{ type: 'command', command: 'my-guard.sh' }] }],
    },
  }
  writeFileSync(join(h, ...CODEX_HOOKS), JSON.stringify(mine, null, 2))
  installHook(resolvePaths({ home: h }), { ...DEPS, codexInstalled: true })
  const after = JSON.parse(readFileSync(join(h, ...CODEX_HOOKS), 'utf8'))
  assert.equal(after.hooks.PreToolUse.length, 2)
  assert.equal(after.hooks.PreToolUse[0].hooks[0].command, 'my-guard.sh')
})

test('hooks.json 看不懂時不覆寫，改成警告', () => {
  const h = home()
  mkdirSync(join(h, '.codex'), { recursive: true })
  writeFileSync(join(h, ...CODEX_HOOKS), '{ 這不是 JSON')
  const report = installHook(resolvePaths({ home: h }), { ...DEPS, codexInstalled: true })
  assert.equal(readFileSync(join(h, ...CODEX_HOOKS), 'utf8'), '{ 這不是 JSON')
  assert.match(report.warnings.join('\n'), /hooks\.json/)
})

test('uninstall 只移除 helm 那一筆，使用者的留著', () => {
  const h = home()
  mkdirSync(join(h, '.codex'), { recursive: true })
  const mine = {
    hooks: { PreToolUse: [{ matcher: '^Bash$', hooks: [{ type: 'command', command: 'my-guard.sh' }] }] },
  }
  writeFileSync(join(h, ...CODEX_HOOKS), JSON.stringify(mine, null, 2))
  const paths = resolvePaths({ home: h })
  installHook(paths, { ...DEPS, codexInstalled: true })
  uninstallHook(paths, { ...DEPS, codexInstalled: true })
  const after = JSON.parse(readFileSync(join(h, ...CODEX_HOOKS), 'utf8'))
  assert.deepEqual(after, mine)
})

test('uninstall 在 helm 是唯一一筆時，留下一個空的 hooks 物件而不是刪檔', () => {
  const h = home()
  mkdirSync(join(h, '.codex'), { recursive: true })
  const paths = resolvePaths({ home: h })
  installHook(paths, { ...DEPS, codexInstalled: true })
  uninstallHook(paths, { ...DEPS, codexInstalled: true })
  // 那個檔案是使用者的，helm 沒有建立它的所有權，不刪。
  assert.equal(existsSync(join(h, ...CODEX_HOOKS)), true)
  assert.deepEqual(JSON.parse(readFileSync(join(h, ...CODEX_HOOKS), 'utf8')), { hooks: {} })
})

test('uninstall 時 hooks.json 看不懂（形狀不對）不覆寫，改成警告', () => {
  // brief 原本的 Step 4 範例用的是 removeHelmCodexHooks 的舊簽章（直接回傳
  // config，靠呼叫端自己判斷「看不懂」），上一個 task 審查後改成
  // { kind: 'refused', reason } / { kind: 'ok', config }。這裡驗的是新簽章
  // 那一側：JSON 語法沒錯、但 hooks 欄位形狀不是我們認得的（一個字串），
  // 使用者的檔案要一個位元組都不能被動到，且要說得出原因。
  const h = home()
  mkdirSync(join(h, '.codex'), { recursive: true })
  const broken = { hooks: 'not an object' }
  const body = JSON.stringify(broken, null, 2)
  writeFileSync(join(h, ...CODEX_HOOKS), body)
  const report = uninstallHook(resolvePaths({ home: h }), { ...DEPS, codexInstalled: true })
  assert.equal(readFileSync(join(h, ...CODEX_HOOKS), 'utf8'), body, '看不懂的設定不能被寫回去')
  assert.match(report.warnings.join('\n'), /hooks\.json/)
  assert.match(report.warnings.join('\n'), /hooks 不是物件/)
})

test('install 時 hooks.json 形狀不對（JSON 合法）也不覆寫，改成警告', () => {
  // 與上面「JSON 解析不了」那條對稱：這一條走的是 addHelmCodexHooks 的
  // refused 分支，語法沒錯但 hooks 不是我們認得的形狀。兩條都要守，因為
  // 它們在 install 裡是兩段不同的程式碼。
  const h = home()
  mkdirSync(join(h, '.codex'), { recursive: true })
  const body = JSON.stringify({ hooks: 'not an object' }, null, 2)
  writeFileSync(join(h, ...CODEX_HOOKS), body)
  const report = installHook(resolvePaths({ home: h }), { ...DEPS, codexInstalled: true })
  assert.equal(readFileSync(join(h, ...CODEX_HOOKS), 'utf8'), body, '看不懂的設定不能被寫回去')
  assert.match(report.warnings.join('\n'), /hooks 不是物件/)
  assert.deepEqual(codexBackups(h), [], '沒有要改它就不必備份')
})

test('改 hooks.json 之前先備份，內容是安裝前的原始檔', () => {
  const h = home()
  mkdirSync(join(h, '.codex'), { recursive: true })
  const mine = { $schema: 'https://x/schema.json', hooks: {} }
  writeFileSync(join(h, ...CODEX_HOOKS), JSON.stringify(mine, null, 2))
  const report = installHook(resolvePaths({ home: h }), { ...DEPS, codexInstalled: true })
  const backups = codexBackups(h)
  assert.equal(backups.length, 1)
  assert.deepEqual(
    JSON.parse(readFileSync(join(h, '.helm', 'backups', backups[0] as string), 'utf8')),
    mine,
  )
  assert.match(report.steps.join('\n'), /已備份安裝前的 Codex hook 設定/)
})

test('重複安裝不會再備份一次已經含 helm hook 的 hooks.json', () => {
  // 與 settings.json 那一側同一個判準：第二份備份會是「已經裝了 helm」的
  // 狀態，使用者還原最近一份會把 helm 一起還原回來。
  const h = home()
  mkdirSync(join(h, '.codex'), { recursive: true })
  writeFileSync(join(h, ...CODEX_HOOKS), JSON.stringify({ hooks: {} }, null, 2))
  const paths = resolvePaths({ home: h })
  installHook(paths, { ...DEPS, codexInstalled: true })
  // 第二次的指令會不一樣（node 路徑換掉），所以它確實會改寫那個檔案，
  // 只是不該再備份一次。
  installHook(paths, {
    ...DEPS, codexInstalled: true, now: () => 1786000001000, nodeBin: '/opt/node',
  })
  const backups = codexBackups(h)
  assert.equal(backups.length, 1)
  const body = readFileSync(join(h, '.helm', 'backups', backups[0] as string), 'utf8')
  assert.ok(!body.includes('HELM_LIVE_MARKER'), '備份必須是安裝前的乾淨狀態')
})

test('指令沒變的第二次安裝說「已經是最新的」，不會再寫一次檔', () => {
  const h = home()
  mkdirSync(join(h, '.codex'), { recursive: true })
  const paths = resolvePaths({ home: h })
  installHook(paths, { ...DEPS, codexInstalled: true })
  const before = readFileSync(join(h, ...CODEX_HOOKS), 'utf8')
  const report = installHook(paths, { ...DEPS, codexInstalled: true, now: () => 1786000001000 })
  assert.match(report.steps.join('\n'), /hooks\.json 的 hook 已經是最新的/)
  assert.equal(readFileSync(join(h, ...CODEX_HOOKS), 'utf8'), before)
})

test('hooks.json 本來就不存在時不備份，因為沒有東西可以還原', () => {
  const h = home()
  mkdirSync(join(h, '.codex'), { recursive: true })
  installHook(resolvePaths({ home: h }), { ...DEPS, codexInstalled: true })
  assert.deepEqual(codexBackups(h), [])
})

test('uninstall 拿掉 Codex hook 之前也會備份', () => {
  const h = home()
  mkdirSync(join(h, '.codex'), { recursive: true })
  const paths = resolvePaths({ home: h })
  installHook(paths, { ...DEPS, codexInstalled: true })
  const report = uninstallHook(paths, { ...DEPS, codexInstalled: true })
  const backups = codexBackups(h, 'codex-hooks-before-uninstall-')
  assert.equal(backups.length, 1)
  const restored = JSON.parse(readFileSync(join(h, '.helm', 'backups', backups[0] as string), 'utf8'))
  assert.equal(hasHelmCodexHook(restored), true, '備份的是移除前那一份')
  assert.match(report.steps.join('\n'), /已備份解除安裝前的 Codex hook 設定/)
})

test('install 寫進 hooks.json 時，頂層其他鍵一個都不會不見', () => {
  // install 印給使用者看的是「（其餘設定未動）」，這條測試就是那句話的守門人。
  const h = home()
  mkdirSync(join(h, '.codex'), { recursive: true })
  const mine = { $schema: 'https://x/schema.json', version: 2, hooks: {} }
  writeFileSync(join(h, ...CODEX_HOOKS), JSON.stringify(mine, null, 2))
  const paths = resolvePaths({ home: h })
  installHook(paths, { ...DEPS, codexInstalled: true })
  const after = JSON.parse(readFileSync(join(h, ...CODEX_HOOKS), 'utf8'))
  assert.equal(after.$schema, 'https://x/schema.json')
  assert.equal(after.version, 2)
  uninstallHook(paths, { ...DEPS, codexInstalled: true })
  assert.deepEqual(JSON.parse(readFileSync(join(h, ...CODEX_HOOKS), 'utf8')), mine)
})

test('使用者有一個 helm 看不懂的事件時，install 與 uninstall 照樣做得完', () => {
  // 形狀取自實測：Codex 的 prompt 型 hook。這裡守的是「一個 helm 不碰的鍵
  // 不能讓使用者卡死在 install 被拒、uninstall 也被拒」。
  const h = home()
  mkdirSync(join(h, '.codex'), { recursive: true })
  const mine = { hooks: { PostToolUse: [{ hooks: [{ type: 'prompt', prompt: 'hi' }] }] } }
  writeFileSync(join(h, ...CODEX_HOOKS), JSON.stringify(mine, null, 2))
  const paths = resolvePaths({ home: h })
  const report = installHook(paths, { ...DEPS, codexInstalled: true })
  assert.match(report.steps.join('\n'), /已把 hook 加進 .*hooks\.json/)
  const after = JSON.parse(readFileSync(join(h, ...CODEX_HOOKS), 'utf8'))
  assert.equal(hasHelmCodexHook(after), true)
  uninstallHook(paths, { ...DEPS, codexInstalled: true })
  assert.deepEqual(JSON.parse(readFileSync(join(h, ...CODEX_HOOKS), 'utf8')), mine)
})
