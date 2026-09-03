import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolvePaths } from '../paths.ts'
import {
  APP_PROCESS_PATTERNS, peerChecks, runChecks, serveChecks, sweepStaleLive, type Check,
} from './health.ts'
import type { CheckDeps } from './health.ts'
import type { Board } from '../board.ts'
import type { SessionState } from '../types.ts'
import { fakePrefs, NO_PREFS } from './test-prefs.ts'
import { installHook } from './install.ts'
import { tempDir } from '../temp-dir.ts'
import { addHelmCodexHooks } from './codex-hooks.ts'
import { buildHookCommand } from './snippet.ts'

const NOW = Date.UTC(2026, 7, 11, 12, 0, 0)
const DAY = 86_400_000

const sess = (over: Partial<SessionState>): SessionState => ({
  adapterId: 'claude-code', sessionId: 's', cwd: '/p', pid: null, procStart: null,
  startedAt: 0, updatedAt: NOW, nativeStatus: null, kind: 'interactive', name: '',
  origin: 'interactive',
  transcriptPath: null, transcriptMtimeMs: null, lifecycle: 'ended_clean',
  lifecycleConfidence: 'high', live: null, taskStatus: null, idleSince: null, ...over,
})

const board = (
  sessions: SessionState[] = [],
  over: Partial<Board> = {},
): Board => ({
  projects: sessions.length === 0 ? [] : [{
    path: '/p', name: 'p', pinned: false, lastActivityMs: NOW,
    aggregateStatus: null, sessionCount: sessions.length, sessions,
  }],
  invalid: 0,
  prefsHealth: 'ok' as const, adapterFailures: [], prs: [], prDegraded: null,
  ...over,
})

const HOMES: string[] = []

after(() => {
  for (const h of HOMES) rmSync(h, { recursive: true, force: true })
})

function home(): string {
  const h = tempDir('helm-doctor-')
  HOMES.push(h)
  mkdirSync(join(h, '.claude'), { recursive: true })
  writeFileSync(join(h, '.claude', 'settings.json'), '{}')
  return h
}

/** A body the reader accepts, so the sweep is exercised rather than blocked. */
const marker = (sessionId: string) =>
  JSON.stringify({ sessionId, ts: 0, toolName: 'Bash', summary: 'x' })


/**
 * Both apps are reported as installed by default, and never probed for real.
 * Reading /Applications made every menu-bar and desktop assertion conditional
 * on the machine running the suite — which is to say, on a CI box they
 * asserted nothing at all.
 */
const SCRATCH_HOME = tmpdir()

const INSTALL_DEPS = {
  now: () => 1786000000000,
  repoRoot: fileURLToPath(new URL('../..', import.meta.url)),
  swiftbar: NO_PREFS,
  ubersicht: NO_PREFS,
  swiftbarInstalled: true,
  ubersichtInstalled: true,
}

const checksOf = (home: string, b = board(), extra: CheckDeps = {}) =>
  runChecks(resolvePaths({ home }), b, {
    swiftbar: NO_PREFS,
    ubersicht: NO_PREFS,
    swiftbarInstalled: true,
    ubersichtInstalled: true,
    // 跟 *Installed 同一個理由：不注入的話，測試會隨這台機器此刻有沒有開
    // 那兩個 app 而時綠時紅。個別測試仍可用 extra 覆寫。
    swiftbarRunning: true,
    ubersichtRunning: true,
    // 同樣的理由用在 serve 那四項：不注入的話，每條既有測試都會真的去問
    // 這台機器的 launchctl，以及這台機器真的網路介面。
    serveRecord: null,
    serveAgentLoaded: false,
    serveProbe: () => ({ kind: 'failed' as const, reason: '測試不打真的服務' }),
    serveBind: () => ({ kind: 'failed' as const, reason: '測試不讀真的網路介面', nextStep: '無' }),
    // 與 serveProbe 同一個理由：不注入的話，既有的每一條測試都會拿使用者
    // 設定檔裡的位址去打真的網路。
    peerProbe: () => ({ kind: 'failed' as const, reason: '測試不打真的服務' }),
    ...extra,
  })

const find = (checks: readonly Check[], name: string) =>
  checks.find((c) => c.name.includes(name))

/** 一份真的裝好了 helm hook 的 `~/.codex/hooks.json`，用產生它的函式做出來，
 *  而不是手寫，避免假設定跟真正的形狀走樣。指令本身同理：`hasHelmCodexHook`
 *  認的是 `buildHookCommand` 寫出來的結構指紋。 */
const CODEX_CMD = buildHookCommand('/live', '/err.log', '/repo/src/hook/record.mjs', '/bin/node', 'codex')
const HELM_CODEX_CONFIG = (() => {
  const r = addHelmCodexHooks({}, CODEX_CMD)
  if (r.kind === 'refused') throw new Error(`fixture 建構失敗：${r.reason}`)
  return r.config
})()

test('hook 未安裝時檢查不通過，並告訴使用者怎麼裝', () => {
  const c = find(checksOf(home(), board()), 'hook')
  assert.equal(c?.ok, false)
  assert.match(c?.detail ?? '', /helm install/)
})

test('hook 錯誤紀錄非空時檢查不通過並印出內容', () => {
  // hook 是「絕不靜默吞錯」的唯一豁免，而這裡就是它的補償。
  // 沒有這個檢查，那些錯誤就真的只是被吞掉。
  const h = home()
  mkdirSync(join(h, '.helm'), { recursive: true })
  writeFileSync(join(h, '.helm', 'hook-errors.log'), 'sh: 壞掉了\n')
  const c = find(checksOf(h, board()), '錯誤')
  assert.equal(c?.ok, false)
  assert.match(c?.detail ?? '', /壞掉了/)
})

test('註冊表有解析失敗時如實回報數量 —— table.ts 承諾過這裡查得到原因', () => {
  const c = find(checksOf(home(), board([], { invalid: 3 })), '解析')
  assert.equal(c?.ok, false)
  assert.match(c?.detail ?? '', /3/)
})

test('偏好檔毀損時回報，並指出原檔被保留在哪', () => {
  const c = find(checksOf(home(), board([], { prefsHealth: 'quarantined' as const, adapterFailures: [], prs: [], prDegraded: null })), '偏好')
  assert.equal(c?.ok, false)
  assert.match(c?.detail ?? '', /corrupt/)
})

test('live 目錄不存在時檢查不通過', () => {
  const c = find(checksOf(home(), board()), 'live')
  assert.equal(c?.ok, false)
})

test('每一項都帶名稱與說明，沒有空欄位', () => {
  const checks = checksOf(home(), board())
  assert.ok(checks.length >= 6)
  assert.ok(checks.every((c) => c.name !== '' && c.detail !== ''))
})

test('清理掉已正常結束的 session 的 live 檔', () => {
  const h = home()
  const live = join(h, '.helm', 'live')
  mkdirSync(live, { recursive: true })
  writeFileSync(join(live, 'done.json'), marker('done'))
  const removed = sweepStaleLive(
    resolvePaths({ home: h }),
    board([sess({ sessionId: 'done', lifecycle: 'ended_clean' })]),
    NOW,
  )
  assert.deepEqual(removed, ['done.json'])
  assert.equal(existsSync(join(live, 'done.json')), false)
})

test('還在跑的 session 的 live 檔不動', () => {
  const h = home()
  const live = join(h, '.helm', 'live')
  mkdirSync(live, { recursive: true })
  writeFileSync(join(live, 'busy.json'), '{}')
  const removed = sweepStaleLive(
    resolvePaths({ home: h }),
    board([sess({ sessionId: 'busy', lifecycle: 'running' })]),
    NOW,
  )
  assert.deepEqual(removed, [])
})

test('中斷的 session 的 live 檔不動 —— 那正是它中斷的證據', () => {
  const h = home()
  const live = join(h, '.helm', 'live')
  mkdirSync(live, { recursive: true })
  writeFileSync(join(live, 'crashed.json'), '{}')
  const removed = sweepStaleLive(
    resolvePaths({ home: h }),
    board([sess({ sessionId: 'crashed', lifecycle: 'crashed' })]),
    NOW,
  )
  assert.deepEqual(removed, [])
})

test('超過 30 天的孤兒 live 檔即使不認得也清掉', () => {
  const h = home()
  const live = join(h, '.helm', 'live')
  mkdirSync(live, { recursive: true })
  const f = join(live, 'orphan.json')
  writeFileSync(f, '{}')
  const old = (NOW - 31 * DAY) / 1000
  utimesSync(f, old, old)
  assert.deepEqual(sweepStaleLive(resolvePaths({ home: h }), board(), NOW), ['orphan.json'])
})

test('認不得但還很新的 live 檔留著 —— 那可能正是當機的唯一證據', () => {
  // 當機的 session 不在註冊表裡，它的 live 檔就是 §6 真值表最後一列賴以判定的
  // 東西。清得太積極等於湮滅證據，而且湮滅之後沒有任何人會發現。
  const h = home()
  const live = join(h, '.helm', 'live')
  mkdirSync(live, { recursive: true })
  writeFileSync(join(live, 'unknown.json'), '{}')
  assert.deepEqual(sweepStaleLive(resolvePaths({ home: h }), board(), NOW), [])
})

test('live 目錄不存在時清理是 no-op', () => {
  assert.deepEqual(sweepStaleLive(resolvePaths({ home: home() }), board(), NOW), [])
})

test('sweepStaleLive 不修改輸入', () => {
  const input = board([sess({ sessionId: 'done' })])
  const snapshot = structuredClone(input)
  sweepStaleLive(resolvePaths({ home: home() }), input, NOW)
  assert.deepEqual(input, snapshot)
})

test('讀不出來的 live 檔即使 session 看起來已結束也不刪 —— 那正是它中斷的證據', () => {
  // 這是整條鏈的最後一環：內容壞掉 → lifecycle 判 ended_clean（現在是低信心）
  // → sweep 看到它在 ended 集合裡 → 刪掉。刪掉之後誤判就永久了，
  // 而磁碟上再也沒有東西可供檢查。
  const h = home()
  const live = join(h, '.helm', 'live')
  mkdirSync(live, { recursive: true })
  writeFileSync(join(live, 'broken.json'), '{寫到一半')
  const removed = sweepStaleLive(
    resolvePaths({ home: h }),
    board([sess({ sessionId: 'broken', lifecycle: 'ended_clean' })]),
    NOW,
  )
  assert.deepEqual(removed, [])
  assert.equal(existsSync(join(live, 'broken.json')), true)
})

test('低信心的 ended_clean 不足以構成刪除的理由', () => {
  const h = home()
  const live = join(h, '.helm', 'live')
  mkdirSync(live, { recursive: true })
  writeFileSync(join(live, 'maybe.json'), JSON.stringify({ sessionId: 'maybe', ts: 0 }))
  const removed = sweepStaleLive(
    resolvePaths({ home: h }),
    board([sess({ sessionId: 'maybe', lifecycle: 'ended_clean', lifecycleConfidence: 'low' })]),
    NOW,
  )
  assert.deepEqual(removed, [])
})

test('超過 30 天的壞檔仍然清得掉 —— 不能無限累積', () => {
  const h = home()
  const live = join(h, '.helm', 'live')
  mkdirSync(live, { recursive: true })
  const f = join(live, 'ancient.json')
  writeFileSync(f, '{壞掉')
  const old = (NOW - 31 * DAY) / 1000
  utimesSync(f, old, old)
  assert.deepEqual(sweepStaleLive(resolvePaths({ home: h }), board(), NOW), ['ancient.json'])
})

test('資料來源整個讀不到時檢查不通過 —— invalid: 0 不代表健康', () => {
  // readRegistry 讀不到目錄時回 invalid: 0，於是主要資料來源最大的失敗模式
  // 對那個以它命名的檢查完全隱形。
  const h = home()
  const sessions = join(h, '.claude', 'sessions')
  mkdirSync(sessions, { recursive: true })
  chmodSync(sessions, 0o000)
  try {
    const c = find(checksOf(h, board()), '資料來源')
    assert.equal(c?.ok, false)
    assert.match(c?.detail ?? '', /sessions/)
  } finally {
    chmodSync(sessions, 0o755)
  }
})

test('live 目錄存在但不可寫時檢查不通過 —— 那正是這一項在講的事', () => {
  const h = home()
  const live = join(h, '.helm', 'live')
  mkdirSync(live, { recursive: true })
  chmodSync(live, 0o500)
  try {
    const c = find(checksOf(h, board()), 'live')
    assert.equal(c?.ok, false)
    assert.match(c?.detail ?? '', /寫/)
  } finally {
    chmodSync(live, 0o755)
  }
})

test('錯誤紀錄寫不進去時檢查不通過 —— 否則 hook 停擺而 doctor 全綠', () => {
  // hook 的錯誤全部導向那個檔案。它本身開不起來時，hook 一個 marker 都寫
  // 不出來，而讀它的檢查必然回報「沒有錯誤」。
  const h = home()
  mkdirSync(join(h, '.helm'), { recursive: true })
  chmodSync(join(h, '.helm'), 0o500)
  try {
    const c = find(checksOf(h, board()), '錯誤紀錄')
    assert.equal(c?.ok, false)
  } finally {
    chmodSync(join(h, '.helm'), 0o755)
  }
})

test('settings.json 解析不了時說的是「讀不到」，而不是「未安裝」', () => {
  // 回報「未安裝」並叫使用者跑 helm install，而 install 會拒絕執行 ——
  // 建議在原地打轉。而且 hook 可能其實裝著，只是檔案被別的工具弄壞了。
  const h = home()
  writeFileSync(join(h, '.claude', 'settings.json'), '{壞掉')
  const c = find(checksOf(h, board()), 'hook')
  assert.equal(c?.ok, false)
  assert.match(c?.detail ?? '', /無法解析/)
  assert.ok(!(c?.detail ?? '').includes('helm install'), '不該叫使用者跑一個會拒絕執行的指令')
})

test('hook 錯誤紀錄的說明要講出檔案在哪、以及可以清掉', () => {
  const h = home()
  mkdirSync(join(h, '.helm'), { recursive: true })
  writeFileSync(join(h, '.helm', 'hook-errors.log'), 'boom\n')
  const c = find(checksOf(h, board()), '錯誤紀錄')
  assert.match(c?.detail ?? '', /hook-errors\.log/)
  assert.match(c?.detail ?? '', /清/)
})

test('SwiftBar plugin 沒有執行權限時檢查不通過 —— SwiftBar 不會跑它', () => {
  const h = home()
  const dir = join(h, 'SwiftBar')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'helm.5s.sh'), '#!/bin/sh\n# HELM_LIVE_MARKER\n')
  chmodSync(join(dir, 'helm.5s.sh'), 0o644)
  const c = find(checksOf(h, board()), 'SwiftBar')
  assert.equal(c?.ok, false)
  assert.match(c?.detail ?? '', /執行權限/)
})

test('SwiftBar 沒裝時檢查不通過，並給出安裝指令', () => {
  const c = find(checksOf(home(), board(), { swiftbarInstalled: false }), 'SwiftBar')
  assert.equal(c?.ok, false)
  assert.match(c?.detail ?? '', /brew install --cask swiftbar/)
})

test('Übersicht 沒裝時檢查不通過，並給出安裝指令', () => {
  const c = find(checksOf(home(), board(), { ubersichtInstalled: false }), 'Übersicht')
  assert.equal(c?.ok, false)
  assert.match(c?.detail ?? '', /brew install --cask ubersicht/)
})

test('widget 不在 Übersicht 掃描的資料夾裡時檢查不通過，並說出它掃的是哪一個', () => {
  // The exact dead end helm keeps producing: file written, checks green,
  // and nothing on screen because the app is looking somewhere else.
  const h = home()
  const elsewhere = join(h, 'somewhere-else')
  const c = find(
    checksOf(h, board(), { ubersicht: fakePrefs({ widgetDir: elsewhere }) }),
    'Übersicht',
  )
  assert.equal(c?.ok, false)
  assert.ok(c?.detail.includes(elsewhere), c?.detail)
})

test('widget 在正確的資料夾裡時檢查通過', () => {
  const h = home()
  const dir = join(h, 'Library', 'Application Support', 'Übersicht', 'widgets')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'helm.jsx'), '// HELM_LIVE_MARKER\n')
  const c = find(checksOf(h, board()), 'Übersicht')
  assert.equal(c?.ok, true, c?.detail)
})

test('已經不存在的檔案不計入「順手清掉 N 個」', () => {
  // rmSync 帶 force 對不存在的檔案也不報錯，用呼叫次數當計數會灌水。
  const h = home()
  const live = join(h, '.helm', 'live')
  mkdirSync(live, { recursive: true })
  mkdirSync(join(live, 'a-directory.json'))
  const old = (NOW - 31 * DAY) / 1000
  utimesSync(join(live, 'a-directory.json'), old, old)
  assert.deepEqual(sweepStaleLive(resolvePaths({ home: h }), board(), NOW), [])
})

/** Installs for real, then breaks one thing, so the checks face a real layout. */
function installed(extra: Parameters<typeof installHook>[1] = INSTALL_DEPS): string {
  const h = home()
  installHook(resolvePaths({ home: h }), extra)
  return h
}

test('hook 釘住的 node 不見時檢查不通過 —— 那是版本管理器升級後的常態', () => {
  // Three reviewers found this independently: nvm/brew delete the old image,
  // every artefact keeps pointing at it, the hook and the menu bar die
  // silently, and doctor reports nine green checks. `hook 錯誤紀錄` cannot
  // save it either — the failure happens before record.mjs is ever loaded, so
  // no log line is written and the check says "no errors".
  const h = installed({ ...INSTALL_DEPS, nodeBin: join(SCRATCH_HOME, 'gone', 'node') })
  const c = find(checksOf(h), '執行路徑')
  assert.equal(c?.ok, false, c?.detail)
  assert.match(c?.detail ?? '', /node/)
  assert.match(c?.detail ?? '', /hook|PreToolUse/)
})

test('wrapper 被刪掉時檢查不通過 —— SwiftBar plugin 靠它才跑得起來', () => {
  // Tidying ~/.local/bin is ordinary. The plugin then exits 126 on every
  // refresh while the SwiftBar check stays green, because it only ever
  // verified that the plugin file itself exists and is executable.
  const h = installed()
  rmSync(join(h, '.local', 'bin', 'helm'), { force: true })
  const c = find(checksOf(h), '執行路徑')
  assert.equal(c?.ok, false, c?.detail)
  assert.match(c?.detail ?? '', /helm/)
})

test('進入點不見時檢查不通過 —— repo 搬家就是這樣', () => {
  const h = installed({ ...INSTALL_DEPS, repoRoot: join(SCRATCH_HOME, 'moved-away') })
  const c = find(checksOf(h), '執行路徑')
  assert.equal(c?.ok, false, c?.detail)
  assert.match(c?.detail ?? '', /main\.ts/)
})

test('全部就位時執行路徑這一項通過', () => {
  const c = find(checksOf(installed()), '執行路徑')
  assert.equal(c?.ok, true, c?.detail)
})

test('還沒安裝時執行路徑不報錯 —— 沒東西可檢查不等於壞掉', () => {
  const c = find(checksOf(home()), '執行路徑')
  assert.equal(c?.ok, true, c?.detail)
  assert.match(c?.detail ?? '', /尚未安裝|沒有/)
})

test('錯誤紀錄還不存在時這一項要通過 —— 那正是一切正常的樣子', () => {
  // The check fell back to the parent directory when the log was absent, so a
  // brand-new machine (no ~/.helm yet) was told to go and check the
  // permissions of a directory that does not exist — while `live 目錄` said
  // "run helm install" about the very same state.
  const h = installed()
  assert.equal(existsSync(join(h, '.helm', 'hook-errors.log')), false, '前提：還沒有錯誤')
  const c = find(checksOf(h), '錯誤紀錄')
  assert.equal(c?.ok, true, c?.detail)
})

test('HELM_OFF=1 時如實說 hook 停用中 —— 靜默停用是個陷阱', () => {
  const before = process.env['HELM_OFF']
  process.env['HELM_OFF'] = '1'
  try {
    const c = find(checksOf(home()), '啟用')
    assert.equal(c?.ok, false, c?.detail)
    assert.match(c?.detail ?? '', /HELM_OFF/)
  } finally {
    if (before === undefined) delete process.env['HELM_OFF']
    else process.env['HELM_OFF'] = before
  }
})

test('資料來源還沒建立時算正常 —— Claude Code 第一次跑之前本來就沒有', () => {
  const c = find(checksOf(home()), '資料來源')
  assert.equal(c?.ok, true, c?.detail)
})

test('清掉的數量只算真的刪成功的 —— 用呼叫次數會灌水', () => {
  // `rmSync` with `force` does not complain about a file that vanished
  // between the listing and the delete, so counting attempts reports work
  // that never happened. The existing test only covered the throwing path.
  const h = home()
  const live = join(h, '.helm', 'live')
  mkdirSync(live, { recursive: true })
  const id = 'dddd4444-0000-1111-2222-333344445555'
  const file = join(live, `${id}.json`)
  writeFileSync(file, marker(id))
  const old = (Date.now() - 40 * 86_400_000) / 1000
  utimesSync(file, old, old)

  const first = sweepStaleLive(resolvePaths({ home: h }), board(), Date.now())
  assert.equal(first.length, 1)
  const second = sweepStaleLive(resolvePaths({ home: h }), board(), Date.now())
  assert.deepEqual(second, [], '已經不在的檔案不算數')
})

test('孤兒的年齡界線是 30 天 —— 29 天留著，31 天清掉', () => {
  // Neither side of the boundary was tested, so shrinking it to 3 days passed
  // — and the evidence of a crash would be swept ten times sooner.
  const h = home()
  const live = join(h, '.helm', 'live')
  mkdirSync(live, { recursive: true })
  const write = (id: string, days: number) => {
    const f = join(live, `${id}.json`)
    writeFileSync(f, marker(id))
    const t = (Date.now() - days * 86_400_000) / 1000
    utimesSync(f, t, t)
    return f
  }
  const young = write('eeee5555-0000-1111-2222-333344445555', 29)
  const aged = write('ffff6666-0000-1111-2222-333344445555', 31)

  sweepStaleLive(resolvePaths({ home: h }), board(), Date.now())
  assert.equal(existsSync(young), true, '29 天還不算孤兒')
  assert.equal(existsSync(aged), false, '31 天要清掉')
})

test('錯誤紀錄印出最後 5 行 —— 少了就看不出模式', () => {
  const h = home()
  mkdirSync(join(h, '.helm'), { recursive: true })
  const lines = Array.from({ length: 12 }, (_, i) => `error-${i}`)
  writeFileSync(join(h, '.helm', 'hook-errors.log'), `${lines.join('\n')}\n`)
  const c = find(checksOf(h), '錯誤紀錄')
  assert.ok(c?.detail.includes('error-11'), c?.detail)
  assert.ok(c?.detail.includes('error-7'), `要有五行：${c?.detail}`)
  assert.ok(!c?.detail.includes('error-6'), `不該超過五行：${c?.detail}`)
})

test('還沒安裝時錯誤紀錄不報錯 —— 別叫使用者去檢查不存在的目錄的權限', () => {
  // `canWriteTo` fell back to the parent directory, which does not exist
  // before `helm install` has ever run. So a brand-new machine got 「檢查
  // ~/.helm 的權限」while `live 目錄` said 「執行 helm install」about the
  // very same state — two checks contradicting each other.
  const h = home()
  assert.equal(existsSync(join(h, '.helm')), false, '前提：還沒安裝')
  const c = find(checksOf(h), '錯誤紀錄')
  assert.equal(c?.ok, true, c?.detail)
  assert.doesNotMatch(c?.detail ?? '', /權限/)
})

test('目錄少了執行權限時算不可寫 —— 建檔需要 w 加 x', () => {
  // `canWrite` only asked for W_OK. A directory with w but not x reports
  // writable and then fails with EACCES on the first write.
  const h = home()
  const live = join(h, '.helm', 'live')
  mkdirSync(live, { recursive: true })
  chmodSync(live, 0o600)
  try {
    const c = find(checksOf(h), 'live 目錄')
    assert.equal(c?.ok, false, c?.detail)
  } finally {
    chmodSync(live, 0o700)
  }
})

test('widget 被別人的檔案佔住時 doctor 也要說不通過 —— 不能跟 install 講相反的話', () => {
  // install refuses to overwrite and warns; doctor only checked that a file
  // called helm.jsx exists, so it reported ✓ for the same state.
  const h = home()
  const dir = join(h, 'Library', 'Application Support', 'Übersicht', 'widgets')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'helm.jsx'), 'export const command = "somebody else"\n')
  const c = find(checksOf(h), 'Übersicht')
  assert.equal(c?.ok, false, c?.detail)
  assert.match(c?.detail ?? '', /不是 helm/)
})

test('SwiftBar plugin 被別人的檔案佔住時同理', () => {
  const h = home()
  const dir = join(h, 'SwiftBar')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'helm.5s.sh'), '#!/bin/sh\necho somebody else\n')
  chmodSync(join(dir, 'helm.5s.sh'), 0o755)
  const c = find(checksOf(h), 'SwiftBar')
  assert.equal(c?.ok, false, c?.detail)
  assert.match(c?.detail ?? '', /不是 helm/)
})

test('Codex 的資料來源也要檢查 —— 讀不到時不能說「皆可讀取」', () => {
  // P4 加了第二個主要資料來源，卻沒加進這個檢查的陣列。
  // dataSources 的 docstring 正是為這件事寫的：最大的失敗對同名的檢查
  // 是不可見的。
  const h = home()
  const codex = join(h, '.codex', 'sessions')
  mkdirSync(codex, { recursive: true })
  chmodSync(codex, 0o000)
  try {
    const c = find(checksOf(h), '資料來源')
    assert.equal(c?.ok, false, c?.detail)
    assert.match(c?.detail ?? '', /codex/i)
  } finally {
    chmodSync(codex, 0o700)
  }
})

test('解析失敗的來源要說對 —— Codex 的錯不能算在 ~/.claude 頭上', () => {
  // registry.ts 把兩個 adapter 的 invalid 加總，但這個檢查寫死了
  // paths.claudeSessions 與 Claude Code 的成因，於是使用者被指去一個
  // 完全正常的目錄找一個不在那裡的檔案。
  const c = find(checksOf(home(), board([], { invalid: 1 })), '解析')
  assert.equal(c?.ok, false)
  assert.match(c?.detail ?? '', /codex|來源/i, c?.detail)
})

test('SwiftBar 沒在跑時檢查不通過 —— 檔案齊全但選單列是空的', () => {
  // swiftbar() 的註解說它要防的是「plugin installed, executable, and the menu
  // bar still empty」。app 沒在跑會造成一模一樣的結果，而 doctor 全綠。
  const h = home()
  const dir = join(h, 'SwiftBar')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'helm.5s.sh'), `#!/bin/sh\n# HELM_LIVE_MARKER\n`, { mode: 0o755 })
  const c = find(checksOf(h, board(), { swiftbarRunning: false }), 'SwiftBar')
  assert.equal(c?.ok, false, JSON.stringify(c))
  assert.match(c?.detail ?? '', /沒在跑|未啟動/, c?.detail)
})

test('Übersicht 沒在跑時同理', () => {
  const h = home()
  const dir = join(h, 'Library', 'Application Support', 'Übersicht', 'widgets')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'helm.jsx'), `// HELM_LIVE_MARKER\n`)
  const c = find(checksOf(h, board(), { ubersichtRunning: false }), 'Übersicht')
  assert.equal(c?.ok, false, JSON.stringify(c))
  assert.match(c?.detail ?? '', /沒在跑|未啟動/, c?.detail)
})

test('在跑的時候不因此扣分', () => {
  const h = home()
  const dir = join(h, 'SwiftBar')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'helm.5s.sh'), `#!/bin/sh\n# HELM_LIVE_MARKER\n`, { mode: 0o755 })
  const c = find(checksOf(h, board(), { swiftbarRunning: true }), 'SwiftBar')
  assert.equal(c?.ok, true, JSON.stringify(c))
})

test('沒裝的時候講的是沒裝，不是沒在跑', () => {
  // 一個沒裝的 app 當然沒在跑。先講「沒在跑、去啟動它」會把人送錯方向。
  const c = find(checksOf(home(), board(), {
    swiftbarInstalled: false, swiftbarRunning: false,
  }), 'SwiftBar')
  assert.equal(c?.ok, false)
  assert.match(c?.detail ?? '', /未安裝/, c?.detail)
  assert.doesNotMatch(c?.detail ?? '', /沒在跑/, c?.detail)
})

test('丟給 pgrep 的樣式必須是純 ASCII —— 行程名是 NFD，字面值是 NFC', () => {
  // 實測 2026-08-13：Übersicht 正在跑（pid 69123），而 `pgrep -x Übersicht`
  // 找不到它。行程名從檔案系統來是 NFD（55 cc 88 = U + U+0308），JS 字面值
  // 是 NFC（c3 9c = U+00DC），兩者永遠比不相等。所以樣式裡不能有非 ASCII。
  //
  // 這條測試存在是因為 runChecks 在測試裡注入 *Running，預設路徑一次都不會
  // 跑到 —— 有人把 'bersicht' 改回 'Übersicht'，其他測試全都不會紅。
  for (const [app, pattern] of Object.entries(APP_PROCESS_PATTERNS)) {
    assert.match(pattern, /^[\x20-\x7e]+$/, `${app} 的樣式含非 ASCII：${JSON.stringify(pattern)}`)
    assert.equal(pattern, pattern.normalize('NFD'), `${app} 的樣式在 NFD 下會變形`)
    assert.match(pattern, /\.app\/Contents\/MacOS$/, `${app} 要比對執行檔路徑而非行程名`)
  }
})

const SERVE_DEPS_OK = {
  record: { address: '100.1.2.3', port: 7391, pid: 1, startedAt: 0, host: 'H4' },
  loaded: true,
  probe: () => ({ kind: 'ok' as const }),
  bind: () => ({ kind: 'ok' as const, address: '100.1.2.3', hostName: 'H4' }),
}

test('serve 一切正常時四項全綠', () => {
  const checks = serveChecks(SERVE_DEPS_OK)
  assert.equal(checks.length, 4)
  assert.equal(checks.every((c) => c.ok), true)
})

test('沒有 serve.json 時說沒安裝，並給下一步', () => {
  const checks = serveChecks({ ...SERVE_DEPS_OK, record: null })
  const failed = checks.filter((c) => !c.ok)
  assert.notEqual(failed.length, 0)
  assert.match(failed.map((c) => c.detail).join(''), /helm install/)
})

test('plist 沒載入時那一項是紅的', () => {
  const c = serveChecks({ ...SERVE_DEPS_OK, loaded: false }).find((x) => x.name.includes('LaunchAgent'))
  assert.equal(c?.ok, false)
})

test('沒有 tailnet 位址時 LaunchAgent 是刻意沒裝的，並給 Tailscale 下一步', () => {
  const nextStep = '開著 Tailscale 跑一次 tailscale status'
  const c = serveChecks({
    ...SERVE_DEPS_OK,
    loaded: false,
    bind: () => ({ kind: 'failed' as const, reason: '沒有位址', nextStep }),
  }).find((x) => x.name.includes('LaunchAgent'))
  assert.equal(c?.ok, true)
  assert.doesNotMatch(c?.detail ?? '', /跑 helm install/)
  assert.match(c?.detail ?? '', new RegExp(nextStep))
})

test('打不通時那一項是紅的，即使 plist 有載入', () => {
  const checks = serveChecks({ ...SERVE_DEPS_OK, probe: () => ({ kind: 'failed' as const, reason: '連不上' }) })
  const c = checks.find((x) => x.name.includes('連得上'))
  assert.equal(c?.ok, false)
  assert.match(c?.detail ?? '', /連不上/)
})

test('serve 失敗原因已有句號時不會拼出兩個句號', () => {
  const c = serveChecks({
    ...SERVE_DEPS_OK,
    probe: () => ({ kind: 'failed' as const, reason: '連不上。' }),
  }).find((x) => x.name.includes('連得上'))
  assert.doesNotMatch(c?.detail ?? '', /。。/)
})

test('Tailscale 位址變了要指出來，即使服務還打得通', () => {
  const checks = serveChecks({
    ...SERVE_DEPS_OK,
    bind: () => ({ kind: 'ok' as const, address: '100.9.9.9', hostName: 'H4' }),
  })
  const c = checks.find((x) => x.name.includes('位址'))
  assert.equal(c?.ok, false)
  assert.match(c?.detail ?? '', /100\.9\.9\.9/)
  assert.match(c?.detail ?? '', /100\.1\.2\.3/)
})

test('沒有 serve.json 時位址那一項說的是「無從比對」，不是「綁在（不知道）」', () => {
  // 原本會印「服務綁在（不知道），但這台機器現在的位址是 X。重跑 helm serve」
  // —— 那描述的是一個不存在的服務的綁定狀態。
  const c = serveChecks({ ...SERVE_DEPS_OK, record: null }).find((x) => x.name.includes('位址'))
  assert.equal(c?.ok, false)
  assert.equal(c?.detail.includes('不知道）'), false, c?.detail)
  assert.match(c?.detail ?? '', /serve\.json/)
  assert.match(c?.detail ?? '', /100\.1\.2\.3/, '現在的位址仍然要印出來')
})

test('打得通但 plist 沒載入時，以打得通為準說服務活著', () => {
  const checks = serveChecks({ ...SERVE_DEPS_OK, loaded: false })
  const c = checks.find((x) => x.name.includes('連得上'))
  assert.equal(c?.ok, true)
})

test('印出手機要開的網址那一項一定是綠的，它只是資訊', () => {
  const c = serveChecks({ ...SERVE_DEPS_OK, record: null }).find((x) => x.name.includes('網址'))
  assert.equal(c?.ok, true)
})

test('runChecks 用注入的 serve 依賴，不去問這台機器', () => {
  let probed = false
  const checks = checksOf(home(), board(), {
    serveRecord: { address: '100.1.2.3', port: 7391, pid: 1, startedAt: 0, host: 'H4' },
    serveAgentLoaded: true,
    serveProbe: () => { probed = true; return { kind: 'ok' as const } },
    serveBind: () => ({ kind: 'ok' as const, address: '100.1.2.3', hostName: 'H4' }),
  })
  assert.equal(probed, true, '注入的 probe 沒被呼叫，表示 runChecks 走了真實路徑')
  assert.equal(checks.filter((c) => c.name.includes('serve')).every((c) => c.ok), true)
})

test('hooks.json 在而且看得到 Codex marker 時是綠的', () => {
  const c = find(checksOf(home(), board(), {
    codexHooks: { kind: 'content', config: HELM_CODEX_CONFIG },
    codexMarkerSeen: true,
  }), 'Codex hook')
  assert.equal(c?.ok, true)
})

test('hooks.json 在但沒有任何 Codex marker 時是紅的，而且列出三種可能', () => {
  const c = find(checksOf(home(), board(), {
    codexHooks: { kind: 'content', config: HELM_CODEX_CONFIG },
    codexMarkerSeen: false,
  }), 'Codex hook')
  assert.equal(c?.ok, false)
  // 這一項的價值全在於它說得出下一步。裝在 Codex 不讀的位置、信任沒完成、
  // 只用 codex exec，三種情況在檔案層面完全看不出差別。
  assert.match(c?.detail ?? '', /Codex session/)
})

test('hooks.json 不在時說沒裝，下一步是 helm install', () => {
  const c = find(checksOf(home(), board(), {
    codexHooks: { kind: 'content', config: {} },
    codexMarkerSeen: false,
  }), 'Codex hook')
  assert.equal(c?.ok, false)
  assert.match(c?.detail ?? '', /helm install/)
})

test('沒裝 Codex 的機器上不報紅，那不是故障', () => {
  const c = find(checksOf(home(), board(), {
    codexHooks: { kind: 'none' },
    codexMarkerSeen: false,
  }), 'Codex hook')
  assert.equal(c?.ok, true)
  assert.match(c?.detail ?? '', /沒有偵測到 Codex/)
})

test('hooks.json 讀不到時是紅的，而且下一步不是那個一定會被拒的 install', () => {
  // 這裡曾經與「沒安裝」塌成同一個答案，於是 doctor 說「跑 helm install」，
  // 而 install 對同一個檔案回「無法解析，未改動它」：doctor 指的下一步治不
  // 好它自己指名的病。
  const h = home()
  const c = find(checksOf(h, board(), {
    codexHooks: { kind: 'unreadable' },
    codexMarkerSeen: false,
  }), 'Codex hook')
  assert.equal(c?.ok, false)
  assert.match(c?.detail ?? '', /hooks\.json/, '要說出是哪一個檔案')
  assert.match(c?.detail ?? '', /先修好那個檔案/)
})

/**
 * 以下幾條不注入 `codexHooks` 與 `codexMarkerSeen`，跑的是真的
 * `readCodexHooks` 與 `anyCodexMarker`。
 *
 * 那兩個函式原本零測試覆蓋：所有 doctor 測試都注入，所以實際跑在使用者機器
 * 上的那一半沒有守門，而 doctor 的整個價值就在那一半。fixture home 寫在
 * 暫存目錄，一個位元組都不會碰真實的 ~/.codex 或 ~/.helm。
 */
function codexFixture(over: { hooks?: string; marker?: object | null } = {}): string {
  const h = home()
  mkdirSync(join(h, '.codex'), { recursive: true })
  if (over.hooks !== undefined) writeFileSync(join(h, '.codex', 'hooks.json'), over.hooks)
  if (over.marker !== undefined && over.marker !== null) {
    mkdirSync(join(h, '.helm', 'live'), { recursive: true })
    writeFileSync(join(h, '.helm', 'live', 'x.json'), JSON.stringify(over.marker))
  }
  return h
}

const realCodexCheck = (h: string) => find(checksOf(h, board()), 'Codex hook')

test('真的讀檔：hooks.json 裝好了而且有 codex marker 時是綠的', () => {
  const h = codexFixture({
    hooks: JSON.stringify(HELM_CODEX_CONFIG),
    marker: { sessionId: 's', ts: 0, toolName: 'Bash', summary: 'x', adapter: 'codex' },
  })
  const c = realCodexCheck(h)
  assert.equal(c?.ok, true, c?.detail)
})

test('真的讀檔：marker 是別家寫的就不算數', () => {
  const h = codexFixture({
    hooks: JSON.stringify(HELM_CODEX_CONFIG),
    marker: { sessionId: 's', ts: 0, toolName: 'Bash', summary: 'x', adapter: 'claude-code' },
  })
  const c = realCodexCheck(h)
  assert.equal(c?.ok, false)
  assert.match(c?.detail ?? '', /Codex session/)
})

test('真的讀檔：有 ~/.codex 但還沒有 hooks.json 時說沒裝', () => {
  const c = realCodexCheck(codexFixture())
  assert.equal(c?.ok, false)
  assert.match(c?.detail ?? '', /helm install/)
})

test('真的讀檔：沒有 ~/.codex 時這一項不適用', () => {
  const c = realCodexCheck(home())
  assert.equal(c?.ok, true)
  assert.match(c?.detail ?? '', /沒有偵測到 Codex/)
})

test('真的讀檔：hooks.json 是壞掉的 JSON 時報紅，不說「沒安裝」', () => {
  const c = realCodexCheck(codexFixture({ hooks: '{ 這不是 JSON' }))
  assert.equal(c?.ok, false)
  assert.match(c?.detail ?? '', /先修好那個檔案/)
})

test('真的讀檔：hooks.json 的內容剛好是 null 時不能報綠', () => {
  // `JSON.parse('null')` 回 null，而 null 曾經是「沒裝 Codex」的代表值，
  // 於是一個壞掉的檔案拿到了一句「這一項不適用」的綠燈。
  const c = realCodexCheck(codexFixture({ hooks: 'null' }))
  assert.equal(c?.ok, false)
  assert.match(c?.detail ?? '', /先修好那個檔案/)
})

test('真的讀檔：hooks.json 是陣列時也報紅，install 同樣合不進去', () => {
  const c = realCodexCheck(codexFixture({ hooks: '[]' }))
  assert.equal(c?.ok, false)
  assert.match(c?.detail ?? '', /先修好那個檔案/)
})

test('真的讀檔：hooks.json 讀不到（權限）時報紅', () => {
  const h = codexFixture({ hooks: JSON.stringify(HELM_CODEX_CONFIG) })
  const file = join(h, '.codex', 'hooks.json')
  chmodSync(file, 0o000)
  try {
    const c = realCodexCheck(h)
    assert.equal(c?.ok, false)
    assert.match(c?.detail ?? '', /先修好那個檔案/)
  } finally {
    chmodSync(file, 0o600)
  }
})

test('真的讀檔：~/.helm/live 底下有壞掉的 marker 檔也不會炸掉這一項', () => {
  const h = codexFixture({ hooks: JSON.stringify(HELM_CODEX_CONFIG) })
  mkdirSync(join(h, '.helm', 'live'), { recursive: true })
  writeFileSync(join(h, '.helm', 'live', 'broken.json'), '{ 壞了')
  writeFileSync(
    join(h, '.helm', 'live', 'good.json'),
    JSON.stringify({ sessionId: 's', ts: 0, toolName: 'Bash', summary: 'x', adapter: 'codex' }),
  )
  const c = realCodexCheck(h)
  assert.equal(c?.ok, true, c?.detail)
})

test('沒有設定其他機器時是綠的，而且說得出怎麼加', () => {
  const checks = peerChecks({
    read: { kind: 'ok', peers: [] },
    file: '/tmp/does-not-matter/peers.json',
    probe: () => ({ kind: 'ok' }),
  })
  assert.equal(checks.length, 1)
  assert.equal(checks[0]?.ok, true)
  assert.match(checks[0]?.detail ?? '', /helm peer add/)
})

test('設定檔讀不動時是紅的，說得出原因與下一步', () => {
  const checks = peerChecks({
    read: { kind: 'invalid', reason: '第 1 筆的 address：不是 100.64.0.0/10 範圍內的 IPv4 位址' },
    file: '/x/peers.json',
    probe: () => ({ kind: 'ok' }),
  })
  assert.equal(checks[0]?.ok, false)
  assert.equal(checks[0]?.name, '其他機器')
  assert.match(checks[0]?.detail ?? '', /第 1 筆/)
  assert.match(checks[0]?.detail ?? '', /helm peer add/)
})

test('每台各一項，通的是綠的', () => {
  const checks = peerChecks({
    read: { kind: 'ok', peers: [{ name: 'mac-mini', address: '100.64.0.1' }] },
    file: '/x/peers.json',
    probe: () => ({ kind: 'ok' }),
  })
  assert.equal(checks.length, 1)
  assert.equal(checks[0]?.ok, true)
  assert.match(checks[0]?.name ?? '', /mac-mini/)
})

test('打不通的機器是紅的，而且說得出位址變了要怎麼辦', () => {
  const checks = peerChecks({
    read: { kind: 'ok', peers: [{ name: 'mac-mini', address: '100.64.0.1' }] },
    file: '/x/peers.json',
    probe: () => ({ kind: 'failed', reason: '連不上 http://100.64.0.1:7391/api/sessions' }),
  })
  assert.equal(checks[0]?.ok, false)
  assert.match(checks[0]?.detail ?? '', /連不上/)
  assert.match(checks[0]?.detail ?? '', /helm peer add/)
})

test('兩台就兩項', () => {
  const checks = peerChecks({
    read: { kind: 'ok', peers: [
      { name: 'a', address: '100.64.0.1' },
      { name: 'b', address: '100.64.0.2' },
    ] },
    file: '/x/peers.json',
    probe: (address) => (address === '100.64.0.1' ? { kind: 'ok' } : { kind: 'failed', reason: '連不上' }),
  })
  assert.deepEqual(checks.map((c) => c.ok), [true, false])
})

test('runChecks 帶得出這幾項，而且不碰真實的網路', () => {
  // 沒有注入的話這條會真的去打使用者機器上設定的那些位址。
  const checks = checksOf(tempDir('helm-peer-checks-'), board(), {
    peers: { kind: 'ok', peers: [{ name: 'mac-mini', address: '100.64.0.1' }] },
    peerProbe: () => ({ kind: 'failed' as const, reason: '連不上' }),
  })
  assert.ok(checks.some((c) => c.name.includes('mac-mini')))
})

test('沒有 peers.json 時不會去打任何位址', () => {
  // 空的 home 底下沒有那個檔案，`readPeers` 回空清單。這條守的是
  // 「helm 不會在使用者沒設定過的情況下主動連出去」。
  let called = 0
  const checks = checksOf(tempDir('helm-peer-none-'), board(), {
    peerProbe: () => { called += 1; return { kind: 'ok' as const } },
  })
  assert.equal(called, 0)
  assert.ok(checks.some((c) => c.name === '其他機器' && c.ok))
})
