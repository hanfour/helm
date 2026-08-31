import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { NetworkInterfaceInfo } from 'node:os'
import {
  hasTailnetAddress, isTailnetIPv4, resolveBindAddress, TAILNET_IFACE_PREFIX,
} from './bind.ts'

/**
 * 造 `os.networkInterfaces()` 的一筆資料。
 *
 * 每一個維度都是參數：位址、是不是 loopback、走哪個 family。寫死其中任何一個
 * 都會讓某條測試其實沒有在測它宣稱的東西。
 */
const v4 = (address: string, internal = false): NetworkInterfaceInfo => ({
  address,
  netmask: '255.255.255.255',
  family: 'IPv4',
  mac: '00:00:00:00:00:00',
  internal,
  cidr: `${address}/32`,
})

const v6 = (address: string, internal = false): NetworkInterfaceInfo => ({
  address,
  netmask: 'ffff:ffff:ffff:ffff::',
  family: 'IPv6',
  mac: '00:00:00:00:00:00',
  internal,
  cidr: `${address}/64`,
  scopeid: 0,
})

/** 這台機器實測的樣子：Tailscale 在 utun8，家裡的 Wi-Fi 在 en0。 */
const REAL_SHAPE: NodeJS.Dict<NetworkInterfaceInfo[]> = {
  lo0: [v4('127.0.0.1', true), v6('::1', true)],
  en0: [v6('fe80::cf1:dd31:9e4b:f576'), v4('192.168.1.25')],
  utun3: [v6('fe80::ce81:b1c:bd2c:69e')],
  utun8: [
    v6('fe80::3ea6:f6ff:fe00:8f92'),
    v4('100.119.248.33'),
    v6('fd7a:115c:a1e0::6801:f826'),
  ],
}

const NAME = () => 'H4.local'

test('CGNAT 範圍的邊界兩端都要對', () => {
  assert.equal(isTailnetIPv4('100.64.0.0'), true)
  assert.equal(isTailnetIPv4('100.127.255.255'), true)
  assert.equal(isTailnetIPv4('100.119.248.33'), true)
  // 100.64.0.0/10 的下緣與上緣外面各一格。
  assert.equal(isTailnetIPv4('100.63.255.255'), false)
  assert.equal(isTailnetIPv4('100.128.0.1'), false)
})

test('不在範圍裡或根本不是 IPv4 的字串一律 false', () => {
  for (const bad of [
    '192.168.1.25',
    '10.0.0.1',
    '100.6.0.1', // 前綴字串比對會誤收的那一個
    '100.64.0', // 少一段
    '100.64.0.1.5', // 多一段
    '100.999.0.1', // 超過 255
    '100.64.0.a',
    'fd7a:115c:a1e0::6801:f826',
    '',
  ]) {
    assert.equal(isTailnetIPv4(bad), false, `${bad} 不該被當成 tailnet 位址`)
  }
})

test('從真實形狀的介面清單取出 utun 上的 tailnet 位址與機器名', () => {
  const r = resolveBindAddress(() => REAL_SHAPE, NAME)
  assert.equal(r.kind, 'ok')
  if (r.kind !== 'ok') return
  assert.equal(r.address, '100.119.248.33')
  // `.local` 是 mDNS 後綴，使用者認得的名字是去掉它之後的那個。
  assert.equal(r.hostName, 'H4')
})

test('機器名沒有 .local 後綴時原樣保留', () => {
  const r = resolveBindAddress(() => REAL_SHAPE, () => 'workbench')
  assert.equal(r.kind, 'ok')
  if (r.kind !== 'ok') return
  assert.equal(r.hostName, 'workbench')
})

test('讀不到機器名時退回位址本身，不是讓服務起不來', () => {
  const r = resolveBindAddress(() => REAL_SHAPE, () => { throw new Error('EPERM') })
  assert.equal(r.kind, 'ok')
  if (r.kind !== 'ok') return
  assert.equal(r.hostName, '100.119.248.33')
})

test('機器名是空字串或只有 .local 時同樣退回位址，不回空名字', () => {
  for (const raw of ['', '   ', '.local']) {
    const r = resolveBindAddress(() => REAL_SHAPE, () => raw)
    assert.equal(r.kind, 'ok')
    if (r.kind !== 'ok') return
    assert.equal(r.hostName, '100.119.248.33', `${JSON.stringify(raw)} 應該退回位址`)
  }
})

test('完全沒有 CGNAT 位址時失敗，下一步講得出怎麼裝、怎麼登入', () => {
  const r = resolveBindAddress(() => ({
    lo0: [v4('127.0.0.1', true)],
    en0: [v4('192.168.1.25')],
  }), NAME)
  assert.equal(r.kind, 'failed')
  if (r.kind !== 'failed') return
  assert.match(r.reason, /100\.64\.0\.0\/10/)
  assert.match(r.nextStep, /tailscale status/)
  assert.match(r.nextStep, /brew install --cask tailscale/)
})

test('CGNAT 位址落在 en0 上時不綁它，而且說得出看到了什麼', () => {
  // 行動網路分享與部分 ISP 會用 DHCP 發 100.64.0.0/10 的位址到 en0。綁上去
  // 等於把看板開在別人的區網上，那正是規格 §6.1 拒絕 0.0.0.0 的理由。
  const r = resolveBindAddress(() => ({
    lo0: [v4('127.0.0.1', true)],
    en0: [v4('100.88.3.4')],
  }), NAME)
  assert.equal(r.kind, 'failed')
  if (r.kind !== 'failed') return
  assert.match(r.reason, /en0/, '要指名是哪個介面')
  assert.match(r.reason, /100\.88\.3\.4/, '要把看到的位址印出來')
  assert.match(r.nextStep, new RegExp(TAILNET_IFACE_PREFIX))
  assert.match(r.nextStep, /tailscale status/)
})

test('兩種失敗說的不是同一句話，否則使用者分不出是哪一種', () => {
  const none = resolveBindAddress(() => ({ en0: [v4('192.168.1.25')] }), NAME)
  const wrongIface = resolveBindAddress(() => ({ en0: [v4('100.88.3.4')] }), NAME)
  assert.equal(none.kind, 'failed')
  assert.equal(wrongIface.kind, 'failed')
  if (none.kind !== 'failed' || wrongIface.kind !== 'failed') return
  assert.notEqual(none.reason, wrongIface.reason)
})

test('loopback 上的 CGNAT 位址不算，即使介面名字對，而且訊息要說得出看到了什麼', () => {
  const r = resolveBindAddress(() => ({
    [`${TAILNET_IFACE_PREFIX}9`]: [v4('100.100.100.100', true)],
  }), NAME)
  assert.equal(r.kind, 'failed')
  if (r.kind !== 'failed') return
  // 那個位址確實存在，只是被 loopback 條件濾掉，訊息不能說「沒有任何介面
  // 拿到」—— 那句話在這個狀態下是假的。
  assert.match(r.reason, /utun9/, '要指名是哪個介面')
  assert.match(r.reason, /100\.100\.100\.100/, '要把看到的位址印出來')
  assert.doesNotMatch(r.reason, /沒有任何介面/, '位址其實看到了，不能說沒看到')
})

test('只有 IPv6 的 utun 介面不夠：網址列要打的是 IPv4', () => {
  // IPv6 在網址列要用方括號包起來，而這個位址是要唸給人在手機上輸入的。
  const r = resolveBindAddress(() => ({
    utun8: [v6('fd7a:115c:a1e0::6801:f826'), v6('fe80::3ea6:f6ff:fe00:8f92')],
  }), NAME)
  assert.equal(r.kind, 'failed')
  if (r.kind !== 'failed') return
  assert.match(r.reason, /沒有/)
})

test('讀介面丟例外時是失敗，不是崩潰，而且說得出是 Node 層級的問題', () => {
  const r = resolveBindAddress(() => { throw new Error('EMFILE') }, NAME)
  assert.equal(r.kind, 'failed')
  if (r.kind !== 'failed') return
  assert.match(r.reason, /EMFILE/, '原始錯誤要留在訊息裡')
  assert.match(r.nextStep, /networkInterfaces/)
})

test('值不存在的介面鍵不會讓它爆掉', () => {
  // `os.networkInterfaces()` 的型別是 Dict，值可能是 undefined。
  const r = resolveBindAddress(() => ({ utun4: undefined, utun8: [v4('100.119.248.33')] }), NAME)
  assert.equal(r.kind, 'ok')
  if (r.kind !== 'ok') return
  assert.equal(r.address, '100.119.248.33')
})

test('多個 utun 候選時挑帶 Tailscale ULA 的那一個，即使它排在後面', () => {
  // 另一個 VPN 也用 utun、也發 CGNAT 範圍的位址時，光看順序會挑錯。
  const r = resolveBindAddress(() => ({
    utun2: [v4('100.70.0.1')],
    utun8: [v4('100.119.248.33'), v6('fd7a:115c:a1e0::6801:f826')],
  }), NAME)
  assert.equal(r.kind, 'ok')
  if (r.kind !== 'ok') return
  assert.equal(r.address, '100.119.248.33')
})

test('都沒有 ULA 時取介面順序的第一個，不是隨機一個', () => {
  const r = resolveBindAddress(() => ({
    utun2: [v4('100.70.0.1')],
    utun8: [v4('100.119.248.33')],
  }), NAME)
  assert.equal(r.kind, 'ok')
  if (r.kind !== 'ok') return
  assert.equal(r.address, '100.70.0.1')
})

test('hasTailnetAddress 與 resolveBindAddress 是同一條規則', () => {
  // install 判斷「能不能裝 LaunchAgent」與 serve 判斷「能不能綁」走岔的話，
  // 會生出「plist 裝好了、doctor 的 LaunchAgent 那項是綠的、服務永遠起不來」
  // 這個組合 —— 這個 repo 反覆出現的那一種。
  const cases: { name: string; ifaces: () => NodeJS.Dict<NetworkInterfaceInfo[]> }[] = [
    { name: '真實形狀', ifaces: () => REAL_SHAPE },
    { name: '只有 Wi-Fi', ifaces: () => ({ en0: [v4('192.168.1.25')] }) },
    { name: 'CGNAT 在 en0', ifaces: () => ({ en0: [v4('100.88.3.4')] }) },
    { name: '只有 loopback', ifaces: () => ({ lo0: [v4('127.0.0.1', true)] }) },
    { name: 'utun 上只有 IPv6', ifaces: () => ({ utun8: [v6('fd7a:115c:a1e0::1')] }) },
    { name: '空清單', ifaces: () => ({}) },
    { name: '讀取失敗', ifaces: () => { throw new Error('EMFILE') } },
  ]
  for (const c of cases) {
    assert.equal(
      hasTailnetAddress(c.ifaces),
      resolveBindAddress(c.ifaces, NAME).kind === 'ok',
      `${c.name} 兩邊答案不一致`,
    )
  }
})

test('hasTailnetAddress 在有位址時是 true，沒有時是 false', () => {
  assert.equal(hasTailnetAddress(() => REAL_SHAPE), true)
  assert.equal(hasTailnetAddress(() => ({ en0: [v4('192.168.1.25')] })), false)
  assert.equal(hasTailnetAddress(() => { throw new Error('EMFILE') }), false)
})
