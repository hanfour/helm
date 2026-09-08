import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { collectStatus, currentPrefs, runStatus } from './status.ts'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolvePaths } from '../paths.ts'
import { renderTable } from '../render/table.ts'
import type { MergedPayload } from '../serve/merge.ts'
import type { Board } from '../board.ts'
import { captureAsync, scaffoldHome, SCRATCH } from './test-helpers.ts'

after(SCRATCH.cleanup)

const ID = 'aaaa1111-0000-1111-2222-333344445555'

const home = () => scaffoldHome([{ project: 'proj', sessions: [{ id: ID }] }])

test('helm status 印出看板並回傳 0', async () => {
  // --all：這個 fixture 的 session 沒有 pid，所以沒有註冊表可讀，判定成
  // 「已結束」。單一個全結束的專案不加 --all 會被摺進「另外 1 個專案都
  // 結束了」那一行，看不到 proj 這個名字，也看不到「1 個 session」。
  const r = await captureAsync(home(), () => runStatus(['--no-color', '--all']))
  assert.equal(r.code, 0)
  assert.match(r.out, /proj/)
  assert.match(r.out, /1 個 session/)
})

test('--json 輸出可解析，且帶著看板的完整結構', async () => {
  const r = await captureAsync(home(), () => runStatus(['--json']))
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

test('--json 的輸出裡沒有 ANSI —— 它是給其他工具吃的', async () => {
  const r = await captureAsync(home(), () => runStatus(['--json']))
  assert.ok(!r.out.includes(String.fromCharCode(27)))
})

test('--no-color 時不含 ANSI', async () => {
  const r = await captureAsync(home(), () => runStatus(['--no-color']))
  assert.ok(!r.out.includes(String.fromCharCode(27)))
})

test('沒有專案時印出提示而不是空白', async () => {
  const r = await captureAsync(scaffoldHome([]), () => runStatus(['--no-color']))
  assert.equal(r.code, 0)
  assert.match(r.out, /沒有找到/)
})

test('NO_COLOR 環境變數也會關掉顏色', async () => {
  const previous = process.env['NO_COLOR']
  process.env['NO_COLOR'] = '1'
  try {
    const r = await captureAsync(home(), () => runStatus([]))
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

test('HELM_FAKE_HOME 設定時，currentPrefs 給 codexHooks 與 codexMarkerSeen 安全預設', () => {
  const previous = process.env['HELM_FAKE_HOME']
  process.env['HELM_FAKE_HOME'] = '/fake/home'
  try {
    assert.deepEqual(currentPrefs().codexHooks, { kind: 'none' })
    assert.equal(currentPrefs().codexMarkerSeen, false)
  } finally {
    if (previous === undefined) delete process.env['HELM_FAKE_HOME']
    else process.env['HELM_FAKE_HOME'] = previous
  }
})

test('沒有 HELM_FAKE_HOME 時，currentPrefs 不覆寫 codexHooks 與 codexMarkerSeen', () => {
  const previous = process.env['HELM_FAKE_HOME']
  delete process.env['HELM_FAKE_HOME']
  try {
    const prefs = currentPrefs()
    assert.equal('codexHooks' in prefs, false, '正式路徑不該假裝有安全預設')
    assert.equal('codexMarkerSeen' in prefs, false)
  } finally {
    if (previous === undefined) delete process.env['HELM_FAKE_HOME']
    else process.env['HELM_FAKE_HOME'] = previous
  }
})

function fleetHome(): string {
  const fixture = home()
  mkdirSync(join(fixture, '.helm'), { recursive: true })
  writeFileSync(join(fixture, '.helm', 'peers.json'), JSON.stringify({ peers: [{ name: 'mini', address: '100.64.0.2' }] }))
  writeFileSync(join(fixture, '.helm', 'serve.json'), JSON.stringify({ address: '100.64.0.1', port: 17391, pid: 123, startedAt: 1, host: 'local' }))
  return fixture
}

function fleetPayload(): MergedPayload {
  const payload = {
    host: 'ignored', generatedAt: 4_000_000, invalid: 0, prefsHealth: 'ok' as const, adapterFailures: [],
    projects: [{ name: 'evil\u001b[2J\nh4', pinned: false, lastActivityMs: 3_999_000, sessions: [{
      id: 'peer-id', name: 'original-session', lifecycle: 'running' as const, confidence: 'high' as const,
      nativeStatus: 'idle' as const, idleSince: 4_000_000, origin: 'interactive' as const,
      updatedAt: 3_998_000, live: null, taskStatus: null,
    }] }],
  }
  return { generatedAt: 9_000_000, peersError: null, machines: [
    { name: 'normalized-self', self: true, state: 'ok', ageMs: 0, lastOkAt: 1, error: null,
      payload: { ...payload, projects: [{ ...payload.projects[0]!, name: 'must-not-appear' }] } },
    { name: 'mini', self: false, state: 'ok', ageMs: 12_000, lastOkAt: 8_000_000, error: null, payload },
  ] }
}

test('沒有 peer（缺檔或空清單）時固定輸入逐字相同，完全不 fetch', async (t) => {
  t.mock.method(Date, 'now', () => 5_000_000)
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('不得發出請求') })
  const fixture = home()
  const board = collectStatus(resolvePaths({ home: fixture }), 5_000_000, () => ({ alive: new Map(), unreachable: new Set() }), () => {}, true)
  for (const emptyFile of [false, true]) {
    if (emptyFile) {
      mkdirSync(join(fixture, '.helm'), { recursive: true })
      writeFileSync(join(fixture, '.helm', 'peers.json'), '{"peers":[]}')
    }
    const table = await captureAsync(fixture, () => runStatus(['--all', '--no-color']))
    assert.equal(table.out, renderTable(board, { nowMs: 5_000_000, color: false, all: true }))
    const json = await captureAsync(fixture, () => runStatus(['--all', '--json']))
    assert.equal(json.out, `${JSON.stringify(board, null, 2)}\n`)
    assert.equal(json.err, '')
    assert.equal(Object.hasOwn(JSON.parse(json.out), 'machines'), false)
  }
  assert.equal(fetch.mock.callCount(), 0)
})

test('fleet JSON 保留原字串及完整本機 Board，僅加入 peer machines', async (t) => {
  t.mock.method(Date, 'now', () => 5_000_000)
  const data = fleetPayload()
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, 'http://100.64.0.1:17391/api/fleet?wait=1')
    return Response.json(data)
  })
  const fixture = fleetHome()
  const board = collectStatus(resolvePaths({ home: fixture }), 5_000_000, () => ({ alive: new Map(), unreachable: new Set() }), () => {}, true)
  const json = await captureAsync(fixture, () => runStatus(['--all', '--json']))
  assert.equal(json.code, 0)
  const parsed = JSON.parse(json.out) as Board & { machines: MergedPayload['machines'] }
  assert.deepEqual(parsed.machines, data.machines.filter((m) => !m.self))
  const { machines: _, ...local } = parsed
  assert.deepEqual(local, board)
  assert.ok(Object.hasOwn(local, 'prDegraded'))
  const table = await captureAsync(fixture, () => runStatus(['--all', '--no-color']))
  assert.match(table.out, /proj/)
  assert.match(table.out, /mini  .*12 秒前/)
  assert.doesNotMatch(table.out, /must-not-appear|\u001b|\[2J/)
  assert.match(table.out, /2 個專案/)
  assert.equal(fetch.mock.callCount(), 2)
})

for (const failure of ['connection', 'timeout', 'http', 'schema'] as const) {
  test(`fleet ${failure} 退回本機，JSON 說明只走 stderr，離開碼 0`, async (t) => {
    t.mock.method(globalThis, 'fetch', async () => {
      if (failure === 'connection') throw new Error('connection failed')
      if (failure === 'timeout') throw new DOMException('expired', 'TimeoutError')
      return failure === 'http' ? new Response('', { status: 503 }) : Response.json({ wrong: true })
    })
    const fixture = fleetHome()
    const json = await captureAsync(fixture, () => runStatus(['--json']))
    assert.equal(json.code, 0)
    assert.equal(Object.hasOwn(JSON.parse(json.out), 'machines'), false)
    assert.match(json.err, /只顯示這台：/)
    const table = await captureAsync(fixture, () => runStatus(['--no-color']))
    assert.equal(table.code, 0)
    assert.match(table.out, /只顯示這台：/)
    assert.equal(table.err, '')
  })
}

test('peers 設定壞掉，即使沒有 serve 也說原因且不 fetch', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('不得發出請求') })
  const fixture = home()
  mkdirSync(join(fixture, '.helm'), { recursive: true })
  writeFileSync(join(fixture, '.helm', 'peers.json'), 'broken')
  const json = await captureAsync(fixture, () => runStatus(['--json']))
  assert.equal(json.code, 0)
  assert.equal(Object.hasOwn(JSON.parse(json.out), 'machines'), false)
  assert.match(json.err, /peers.json/)
  const table = await captureAsync(fixture, () => runStatus(['--no-color']))
  assert.match(table.out, /peers.json/)
  assert.equal(fetch.mock.callCount(), 0)
})

test('成功 fleet 的 peersError 在 JSON 模式也不靜默且不污染 stdout', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ...fleetPayload(), peersError: 'config\u001b[2J\nfailed' }))
  const json = await captureAsync(fleetHome(), () => runStatus(['--json']))
  assert.ok(Object.hasOwn(JSON.parse(json.out), 'machines'))
  assert.match(json.err, /config.*failed/)
  assert.doesNotMatch(json.err, /\u001b|\[2J/)
})

test('本機分節採用 fleet payload 的正規化 self 名稱', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json(fleetPayload()))
  const table = await captureAsync(fleetHome(), () => runStatus(['--all', '--no-color']))
  assert.equal(table.out.split('\n')[0], 'normalized-self')
})
