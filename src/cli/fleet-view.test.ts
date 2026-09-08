import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { MergedMachine, MergedPayload } from '../serve/merge.ts'
import type { FleetSession } from '../serve/payload.ts'
import { machineSections } from './fleet-view.ts'

const opts = { color: false, nowMs: 5_000_000, all: false }
function machine(overrides: Partial<MergedMachine> = {}): MergedMachine {
  return {
    name: 'mini', self: false, state: 'ok', ageMs: 12_000, lastOkAt: 8_000_000, error: null,
    payload: {
      host: 'ignored-host', generatedAt: 4_000_000, invalid: 0, prefsHealth: 'ok', adapterFailures: [],
      projects: [{ name: 'remote-project', pinned: false, lastActivityMs: 3_999_000, sessions: [{
        id: 'remote-session', name: 'unused-name', lifecycle: 'running', confidence: 'high',
        nativeStatus: 'idle', idleSince: 4_000_000, origin: 'interactive', updatedAt: 3_998_000,
        live: null, taskStatus: null,
      }] }],
    }, ...overrides,
  }
}
function merged(...machines: MergedMachine[]): MergedPayload {
  return { generatedAt: 9_000_000, machines, peersError: null }
}
function sessionOf(m: MergedMachine): FleetSession {
  return m.payload!.projects[0]!.sessions[0]!
}

test('機器名旁標資料年齡，不採用 payload host', () => {
  assert.match(machineSections(merged(machine()), opts), /mini  .*12 秒前/)
})
test('本機標題不帶年齡', () => {
  assert.equal(machineSections(merged(machine({ self: true, name: 'local' })), opts).split('\n')[0], 'local')
})
test('問不到且曾成功時說最後成功多久前', () => {
  assert.match(machineSections(merged(machine({ state: 'unreachable', ageMs: 180_000, payload: null })), opts), /mini 問不到 · 最後成功 3 分鐘前/)
})
test('從未成功不能編造最後成功時間', () => {
  const out = machineSections(merged(machine({ state: 'unreachable', payload: null, lastOkAt: null })), opts)
  assert.match(out, /還沒問到/)
  assert.doesNotMatch(out, /最後成功/)
})
test('error 印出原因並消毒，不能說問不到', () => {
  const out = machineSections(merged(machine({ state: 'error', payload: null, error: 'broken\u001b[2J\nreason' })), opts)
  assert.match(out, /broken.*reason/)
  assert.doesNotMatch(out, /問不到|\u001b|\[2J/)
})
test('指定算式 4_000_000 + 12_000 = 4_012_000，閒置 12 秒', () => {
  assert.match(machineSections(merged(machine()), opts), /1 個跑完了/)
})
test('跨過實際 30 分鐘窗口仍以各機時鐘排序與統計', () => {
  const m = machine()
  const busy = structuredClone(m.payload!.projects[0]!)
  busy.name = 'busy-project'
  busy.sessions[0]!.nativeStatus = 'busy'
  m.payload!.projects.unshift(busy)
  const out = machineSections(merged(m), { ...opts, nowMs: 8_000_000 })
  assert.ok(out.indexOf('remote-project') < out.indexOf('busy-project'))
  assert.match(out, /跑完了 1・執行中 1/)
  assert.doesNotMatch(out, /等輸入/)
})
test('低信心 ended_clean 統計說沒有動靜', () => {
  const m = machine()
  Object.assign(sessionOf(m), { lifecycle: 'ended_clean', confidence: 'low' })
  assert.match(machineSections(merged(m), opts), /沒有動靜 1/)
  assert.doesNotMatch(machineSections(merged(m), opts), /已結束 1/)
  assert.match(machineSections(merged(m), opts), /另外 1 個專案/)
  assert.match(machineSections(merged(m), { ...opts, all: true }), /remote-project/)
})
test('專案控制字元不能清畫面或偽造分節，原始資料保持不動', () => {
  const m = machine()
  m.payload!.projects[0]!.name = 'evil\u001b[2J\nh4'
  const original = structuredClone(m)
  const out = machineSections(merged(m), opts)
  assert.doesNotMatch(out, /\[2J|\u001b/)
  assert.equal(out.split('\n').filter((line) => line.includes('evil')).length, 1)
  assert.deepEqual(m, original)
})
test('peersError 顯示且消毒', () => {
  const out = machineSections({ ...merged(), peersError: 'config\u001b[2J\nfailed' }, opts)
  assert.match(out, /config.*failed/)
  assert.doesNotMatch(out, /\u001b|\[2J/)
})
test('跨機 count 相加，guess OR，時鐘各自分桶', () => {
  const a = machine()
  const b = machine({ name: 'other', ageMs: 3_000 })
  b.payload!.generatedAt = 90_000_000
  sessionOf(b).idleSince = 89_999_000
  sessionOf(b).confidence = 'low'
  const out = machineSections(merged(a, b), opts)
  assert.match(out, /2 個專案・跑完了 2\?/)
})
test('年齡 10 秒內正常，10 至 60 秒警告，超過 60 秒不畫內容', () => {
  assert.doesNotMatch(machineSections(merged(machine({ ageMs: 10_000 })), opts), /⚠/)
  assert.match(machineSections(merged(machine({ ageMs: 10_001 })), opts), /⚠/)
  assert.match(machineSections(merged(machine({ ageMs: 60_000 })), opts), /remote-project/)
  const out = machineSections(merged(machine({ ageMs: 60_001 })), opts)
  assert.match(out, /問不到/)
  assert.doesNotMatch(out, /remote-project/)
})

test('機器名在所有標題分支移除 CSI 並把換行留在同一行', () => {
  for (const overrides of [
    { state: 'ok', self: true },
    { state: 'ok', self: false },
    { state: 'unreachable', lastOkAt: null },
    { state: 'unreachable', lastOkAt: 1 },
    { state: 'error', error: 'broken' },
  ] satisfies Partial<MergedMachine>[]) {
    const out = machineSections(merged(machine({ ...overrides, name: 'evil\u001b[2J\nfake-heading' })), opts)
    assert.doesNotMatch(out, /\[2J|\u001b/)
    const lines = out.split('\n').filter((line) => /evil|fake-heading/.test(line))
    assert.equal(lines.length, 1)
    assert.ok(lines[0]!.includes('evil␊fake-heading'))
  }
})

test('fleet 統計直接使用 rows 匯出的 SUMMARY_ORDER', () => {
  const source = readFileSync(new URL('./fleet-view.ts', import.meta.url), 'utf8')
  assert.match(source, /import \{[^}]*\bSUMMARY_ORDER\b[^}]*\} from '\.\.\/render\/rows\.ts'/)
  assert.match(source, /const parts = SUMMARY_ORDER\.flatMap\(/)
})
