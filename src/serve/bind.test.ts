import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { parseBindAddress, resolveBindAddress, TAILSCALE_BINS, tailscaleInstalled } from './bind.ts'
import { TOOL_DIRS } from '../remote/spawn.ts'

const OK_JSON = JSON.stringify({
  Self: {
    HostName: 'H4',
    TailscaleIPs: ['100.119.248.33', 'fd7a:115c:a1e0::1'],
  },
})

test('取出第一個 IPv4 與機器名', () => {
  const r = parseBindAddress(OK_JSON)
  assert.equal(r.kind, 'ok')
  if (r.kind !== 'ok') return
  assert.equal(r.address, '100.119.248.33')
  assert.equal(r.hostName, 'H4')
})

test('IPv6 排在前面時仍然取 IPv4', () => {
  const raw = JSON.stringify({ Self: { HostName: 'H4', TailscaleIPs: ['fd7a:115c:a1e0::1', '100.119.248.33'] } })
  const r = parseBindAddress(raw)
  assert.equal(r.kind, 'ok')
  if (r.kind !== 'ok') return
  assert.equal(r.address, '100.119.248.33')
})

test('沒登入時 TailscaleIPs 是空的，要說出下一步', () => {
  const r = parseBindAddress(JSON.stringify({ Self: { HostName: 'H4', TailscaleIPs: [] } }))
  assert.equal(r.kind, 'failed')
  if (r.kind !== 'failed') return
  assert.match(r.nextStep, /tailscale/)
})

test('只有 IPv6 也算失敗，不能拿去綁', () => {
  const r = parseBindAddress(JSON.stringify({ Self: { HostName: 'H4', TailscaleIPs: ['fd7a:115c:a1e0::1'] } }))
  assert.equal(r.kind, 'failed')
})

test('輸出不是 JSON 時失敗，不丟例外', () => {
  const r = parseBindAddress('command not found')
  assert.equal(r.kind, 'failed')
  if (r.kind !== 'failed') return
  assert.match(r.reason, /JSON/)
})

test('沒有 Self 欄位時失敗', () => {
  assert.equal(parseBindAddress(JSON.stringify({ Peer: {} })).kind, 'failed')
})

test('HostName 是空字串時退回位址本身，不回空名字', () => {
  const r = parseBindAddress(JSON.stringify({ Self: { HostName: '', TailscaleIPs: ['100.1.2.3'] } }))
  assert.equal(r.kind, 'ok')
  if (r.kind !== 'ok') return
  assert.equal(r.hostName, '100.1.2.3')
})

test('exec 丟例外時是失敗，不是崩潰', () => {
  const r = resolveBindAddress(() => { throw new Error('ENOENT') })
  assert.equal(r.kind, 'failed')
  if (r.kind !== 'failed') return
  assert.match(r.nextStep, /Tailscale/)
})

test('exec 正常時走 parseBindAddress', () => {
  const r = resolveBindAddress(() => OK_JSON)
  assert.equal(r.kind, 'ok')
})

test('四個位置任何一個有就算裝了，都沒有才算沒裝', () => {
  assert.equal(tailscaleInstalled(() => false), false)
  for (const bin of TAILSCALE_BINS) {
    assert.equal(tailscaleInstalled((p) => p === bin), true, `${bin} 沒被算進去`)
  }
})

test('找 tailscale 的目錄沿用 spawn.ts 的 TOOL_DIRS，不是另抄一份', () => {
  // 規格 §8 明文要求沿用同一份清單。抄成四條完整路徑的話，日後有人往
  // TOOL_DIRS 加一個套件管理員的目錄，這裡不會跟著走。
  for (const dir of TOOL_DIRS) {
    assert.ok(TAILSCALE_BINS.includes(join(dir, 'tailscale')), `${dir} 沒被涵蓋`)
  }
  assert.ok(TAILSCALE_BINS[0]?.includes('Tailscale.app'), 'app bundle 那條要排最前面')
})
