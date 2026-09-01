import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDir } from '../temp-dir.ts'
import { runPeer } from './peer.ts'
import type { PeerFetchResult } from '../serve/fetch-peer.ts'
import type { FleetPayload } from '../serve/payload.ts'

function payloadOf(host: string): FleetPayload {
  return { host, generatedAt: 0, projects: [], adapterFailures: [], invalid: 0, prefsHealth: 'ok' }
}

const REACHABLE = (host: string) => (): Promise<PeerFetchResult> =>
  Promise.resolve({ kind: 'ok', payload: payloadOf(host) })
const DOWN = (): Promise<PeerFetchResult> =>
  Promise.resolve({ kind: 'unreachable', reason: '連不上' })

interface Run {
  code: number
  out: string
  err: string
  home: string
}

async function run(argv: readonly string[], opts: {
  home?: string
  probe?: () => Promise<PeerFetchResult>
  peers?: unknown
} = {}): Promise<Run> {
  const home = opts.home ?? tempDir('helm-peer-')
  if (opts.peers !== undefined) {
    mkdirSync(join(home, '.helm'), { recursive: true })
    writeFileSync(join(home, '.helm', 'peers.json'), JSON.stringify(opts.peers), 'utf8')
  }
  let out = ''
  let err = ''
  const code = await runPeer(argv, {
    home,
    probe: opts.probe ?? REACHABLE('mac-mini'),
    write: (s) => { out += s },
    writeErr: (s) => { err += s },
    now: () => new Date('2026-09-01T12:00:00Z'),
  })
  return { code, out, err, home }
}

function peersOf(home: string): { peers: Array<{ name: string; address: string }> } {
  return JSON.parse(readFileSync(join(home, '.helm', 'peers.json'), 'utf8')) as {
    peers: Array<{ name: string; address: string }>
  }
}

test('add 用對方回的名字', async () => {
  const r = await run(['add', '100.64.0.1'])
  assert.equal(r.code, 0)
  assert.deepEqual(peersOf(r.home).peers, [{ name: 'mac-mini', address: '100.64.0.1' }])
})

test('add 拒絕範圍外的位址，而且說得出下一步', async () => {
  const r = await run(['add', '192.168.1.10'])
  assert.equal(r.code, 2)
  assert.match(r.err, /100\.64\.0\.0\/10/)
  assert.match(r.err, /tailscale ip/)
})

test('add 拒絕主機名', async () => {
  // 名字可以被解析到任何地方，收下它等於讓範圍檢查失去意義。
  const r = await run(['add', 'mac-mini.local'])
  assert.equal(r.code, 2)
})

test('add 在對方不在線時拒絕，並說得出 --name 這條路', async () => {
  const r = await run(['add', '100.64.0.1'], { probe: DOWN })
  assert.equal(r.code, 1)
  assert.match(r.err, /--name/)
})

test('給了 --name 就不需要對方在線', async () => {
  const r = await run(['add', '100.64.0.1', '--name', 'mac-mini'], { probe: DOWN })
  assert.equal(r.code, 0)
  assert.deepEqual(peersOf(r.home).peers, [{ name: 'mac-mini', address: '100.64.0.1' }])
})

test('同一個位址再加一次是改名，不是加第二筆', async () => {
  const r = await run(['add', '100.64.0.1', '--name', '新名字'], {
    peers: { peers: [{ name: '舊名字', address: '100.64.0.1' }] },
  })
  assert.equal(r.code, 0)
  assert.deepEqual(peersOf(r.home).peers, [{ name: '新名字', address: '100.64.0.1' }])
  assert.match(r.out, /舊名字/)
})

test('名字撞到別台就拒絕', async () => {
  // 撞號會讓 helm peer remove <名字> 不知道刪哪一台。
  const r = await run(['add', '100.64.0.2', '--name', 'mac-mini'], {
    peers: { peers: [{ name: 'mac-mini', address: '100.64.0.1' }] },
  })
  assert.equal(r.code, 1)
  assert.match(r.err, /已經有一台/)
})

test('改設定之前先備份', async () => {
  const r = await run(['add', '100.64.0.2', '--name', 'b'], {
    peers: { peers: [{ name: 'a', address: '100.64.0.1' }] },
  })
  assert.match(r.out, /已備份/)
  assert.equal(peersOf(r.home).peers.length, 2)
})

test('設定檔壞掉時不覆寫它', async () => {
  const home = tempDir('helm-peer-bad-')
  mkdirSync(join(home, '.helm'), { recursive: true })
  writeFileSync(join(home, '.helm', 'peers.json'), '{"peers":[{"name":"x"', 'utf8')
  const r = await run(['add', '100.64.0.1'], { home })
  assert.equal(r.code, 1)
  assert.match(r.err, /先修好/)
  // 看不懂的設定絕不覆寫。
  assert.equal(readFileSync(join(home, '.helm', 'peers.json'), 'utf8'), '{"peers":[{"name":"x"')
})

test('list 在沒有設定時印出加入的指令，不當成錯誤', async () => {
  const r = await run([])
  assert.equal(r.code, 0)
  assert.match(r.out, /helm peer add/)
})

test('list 對每台各打一次', async () => {
  const r = await run(['list'], {
    peers: { peers: [{ name: 'mac-mini', address: '100.64.0.1' }] },
  })
  assert.equal(r.code, 0)
  assert.match(r.out, /通/)
})

test('list 對打不通的機器回非 0，並說出原因', async () => {
  const r = await run(['list'], {
    peers: { peers: [{ name: 'mac-mini', address: '100.64.0.1' }] },
    probe: DOWN,
  })
  assert.equal(r.code, 1)
  assert.match(r.out, /連不上/)
})

test('list 指出對方回的名字與設定不符', async () => {
  const r = await run(['list'], {
    peers: { peers: [{ name: 'mac-mini', address: '100.64.0.1' }] },
    probe: REACHABLE('h4'),
  })
  assert.match(r.out, /位址可能標錯/)
})

test('remove 認名字也認位址', async () => {
  const r = await run(['remove', 'mac-mini'], {
    peers: { peers: [{ name: 'mac-mini', address: '100.64.0.1' }] },
  })
  assert.equal(r.code, 0)
  assert.deepEqual(peersOf(r.home).peers, [])
})

test('remove 一個不在清單裡的東西要說出來', async () => {
  const r = await run(['remove', '不存在'], {
    peers: { peers: [{ name: 'mac-mini', address: '100.64.0.1' }] },
  })
  assert.equal(r.code, 1)
  assert.match(r.err, /沒有/)
})

test('不認得的子指令印用法', async () => {
  const r = await run(['fly'])
  assert.equal(r.code, 2)
  assert.match(r.err, /helm peer add/)
})

test('add 沒給位址時印用法', async () => {
  const r = await run(['add'])
  assert.equal(r.code, 2)
})

test('--name 後面沒接東西時印用法', async () => {
  const r = await run(['add', '100.64.0.1', '--name'])
  assert.equal(r.code, 2)
})

// 以下幾條補在 brief 給的清單之外，蓋住 remove／list 沒被上面測到的分支。

test('remove 沒給東西時印用法', async () => {
  const r = await run(['remove'], {
    peers: { peers: [{ name: 'mac-mini', address: '100.64.0.1' }] },
  })
  assert.equal(r.code, 2)
  assert.match(r.err, /helm peer add/)
})

test('remove 一次給兩個東西時印用法', async () => {
  const r = await run(['remove', 'a', 'b'], {
    peers: { peers: [{ name: 'mac-mini', address: '100.64.0.1' }] },
  })
  assert.equal(r.code, 2)
})

test('list 設定壞掉時說讀不動，並說得出下一步', async () => {
  const home = tempDir('helm-peer-bad-')
  mkdirSync(join(home, '.helm'), { recursive: true })
  writeFileSync(join(home, '.helm', 'peers.json'), '{"peers":[{"name":"x"', 'utf8')
  const r = await run(['list'], { home })
  assert.equal(r.code, 1)
  assert.match(r.err, /讀不動/)
})

test('remove 設定壞掉時說讀不動，不當成清單裡沒有這一台', async () => {
  const home = tempDir('helm-peer-bad-')
  mkdirSync(join(home, '.helm'), { recursive: true })
  writeFileSync(join(home, '.helm', 'peers.json'), '{"peers":[{"name":"x"', 'utf8')
  const r = await run(['remove', 'x'], { home })
  assert.equal(r.code, 1)
  assert.match(r.err, /讀不動/)
})
