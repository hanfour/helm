import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { currentPrefs, runStatus } from './status.ts'
import { captureSync, scaffoldHome, SCRATCH } from './test-helpers.ts'

after(SCRATCH.cleanup)

const ID = 'aaaa1111-0000-1111-2222-333344445555'

const home = () => scaffoldHome([{ project: 'proj', sessions: [{ id: ID }] }])

test('helm status 印出看板並回傳 0', () => {
  // --all：這個 fixture 的 session 沒有 pid，所以沒有註冊表可讀，判定成
  // 「已結束」。單一個全結束的專案不加 --all 會被摺進「另外 1 個專案都
  // 結束了」那一行，看不到 proj 這個名字，也看不到「1 個 session」。
  const r = captureSync(home(), () => runStatus(['--no-color', '--all']))
  assert.equal(r.code, 0)
  assert.match(r.out, /proj/)
  assert.match(r.out, /1 個 session/)
})

test('--json 輸出可解析，且帶著看板的完整結構', () => {
  const r = captureSync(home(), () => runStatus(['--json']))
  assert.equal(r.code, 0)
  const board = JSON.parse(r.out) as {
    projects: { name: string; sessions: unknown[] }[]
    invalid: number
    prefsHealth: string, adapterFailures: [], prs: [], prDegraded: null
  }
  assert.equal(board.projects[0]?.name, 'proj')
  assert.equal(board.projects[0]?.sessions.length, 1)
  assert.equal(board.invalid, 0)
  assert.equal(board.prefsHealth, 'ok')
})

test('--json 的輸出裡沒有 ANSI —— 它是給其他工具吃的', () => {
  const r = captureSync(home(), () => runStatus(['--json']))
  assert.ok(!r.out.includes(String.fromCharCode(27)))
})

test('--no-color 時不含 ANSI', () => {
  const r = captureSync(home(), () => runStatus(['--no-color']))
  assert.ok(!r.out.includes(String.fromCharCode(27)))
})

test('沒有專案時印出提示而不是空白', () => {
  const r = captureSync(scaffoldHome([]), () => runStatus(['--no-color']))
  assert.equal(r.code, 0)
  assert.match(r.out, /沒有找到/)
})

test('NO_COLOR 環境變數也會關掉顏色', () => {
  const previous = process.env['NO_COLOR']
  process.env['NO_COLOR'] = '1'
  try {
    const r = captureSync(home(), () => runStatus([]))
    assert.ok(!r.out.includes(String.fromCharCode(27)))
  } finally {
    if (previous === undefined) delete process.env['NO_COLOR']
    else process.env['NO_COLOR'] = previous
  }
})

test('HELM_FAKE_HOME 設定時，currentPrefs 連 serve 的五個依賴都給安全預設', () => {
  // `agentLoaded`（launchctl）、`resolveBindAddress` 與 `hasTailnetAddress`
  // （兩個都讀這台機器的網路介面）不吃路徑沙箱：HELM_FAKE_HOME 只讓
  // currentPaths() 指向 fixture 目錄，這幾個預設函式完全不看它。這條測試要
  // 抓的回歸是「有人日後把 serve 五項從這個分支拿掉」：拿掉之後，對著
  // fixture home 跑的端對端測試（例如 main.test.ts 的 helm doctor、
  // helm install）就會真的去 fork launchctl 或讀這台機器真的網路介面，並讓
  // 結果隨這台機器在不在 tailnet 上而時綠時紅。`hasTailnetAddress` 是最新
  // 加的一項：install.ts 的 LaunchAgent 分支只看它，不是 serveBind，兩者
  // 漏一個都會讓 helm install 在沙箱裡跑出這台機器真的網路狀態。
  const previous = process.env['HELM_FAKE_HOME']
  process.env['HELM_FAKE_HOME'] = '/fake/home'
  try {
    const prefs = currentPrefs()
    assert.equal(prefs.serveRecord, null)
    assert.equal(prefs.serveAgentLoaded, false)
    assert.equal(prefs.serveProbe?.('100.1.2.3', 7391).kind, 'failed')
    assert.equal(prefs.serveBind?.().kind, 'failed')
    assert.equal(prefs.hasTailnetAddress, false)
  } finally {
    if (previous === undefined) delete process.env['HELM_FAKE_HOME']
    else process.env['HELM_FAKE_HOME'] = previous
  }
})

test('沒有 HELM_FAKE_HOME 時，currentPrefs 不覆寫 serve 依賴 —— 正式路徑要吃到 health.ts／install.ts 自己的真實預設', () => {
  const previous = process.env['HELM_FAKE_HOME']
  delete process.env['HELM_FAKE_HOME']
  try {
    const prefs = currentPrefs()
    assert.equal('serveRecord' in prefs, false, '正式路徑不該假裝有安全預設')
    assert.equal('serveAgentLoaded' in prefs, false)
    assert.equal('hasTailnetAddress' in prefs, false)
  } finally {
    if (previous === undefined) delete process.env['HELM_FAKE_HOME']
    else process.env['HELM_FAKE_HOME'] = previous
  }
})

test('HELM_FAKE_HOME 設定時，currentPrefs 給 codexInstalled 安全預設', () => {
  const previous = process.env['HELM_FAKE_HOME']
  process.env['HELM_FAKE_HOME'] = '/fake/home'
  try {
    assert.equal(currentPrefs().codexInstalled, false)
  } finally {
    if (previous === undefined) delete process.env['HELM_FAKE_HOME']
    else process.env['HELM_FAKE_HOME'] = previous
  }
})

test('沒有 HELM_FAKE_HOME 時，currentPrefs 不覆寫 codexInstalled', () => {
  const previous = process.env['HELM_FAKE_HOME']
  delete process.env['HELM_FAKE_HOME']
  try {
    assert.equal('codexInstalled' in currentPrefs(), false, '正式路徑不該假裝有安全預設')
  } finally {
    if (previous === undefined) delete process.env['HELM_FAKE_HOME']
    else process.env['HELM_FAKE_HOME'] = previous
  }
})

test('HELM_FAKE_HOME 設定時，currentPrefs 給 codexHooksFile 與 codexMarkerSeen 安全預設', () => {
  const previous = process.env['HELM_FAKE_HOME']
  process.env['HELM_FAKE_HOME'] = '/fake/home'
  try {
    assert.equal(currentPrefs().codexHooksFile, null)
    assert.equal(currentPrefs().codexMarkerSeen, false)
  } finally {
    if (previous === undefined) delete process.env['HELM_FAKE_HOME']
    else process.env['HELM_FAKE_HOME'] = previous
  }
})

test('沒有 HELM_FAKE_HOME 時，currentPrefs 不覆寫 codexHooksFile 與 codexMarkerSeen', () => {
  const previous = process.env['HELM_FAKE_HOME']
  delete process.env['HELM_FAKE_HOME']
  try {
    const prefs = currentPrefs()
    assert.equal('codexHooksFile' in prefs, false, '正式路徑不該假裝有安全預設')
    assert.equal('codexMarkerSeen' in prefs, false)
  } finally {
    if (previous === undefined) delete process.env['HELM_FAKE_HOME']
    else process.env['HELM_FAKE_HOME'] = previous
  }
})
