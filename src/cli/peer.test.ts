import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDir } from '../temp-dir.ts'
import { runPeer } from './peer.ts'
import type { PeerFetchResult } from '../serve/fetch-peer.ts'
import type { FleetPayload } from '../serve/payload.ts'
import type { BindResult } from '../serve/bind.ts'

function payloadOf(host: string): FleetPayload {
  return { host, generatedAt: 0, projects: [], adapterFailures: [], invalid: 0, prefsHealth: 'ok' }
}

const REACHABLE = (host: string) => (): Promise<PeerFetchResult> =>
  Promise.resolve({ kind: 'ok', payload: payloadOf(host) })
const DOWN = (): Promise<PeerFetchResult> =>
  Promise.resolve({ kind: 'unreachable', reason: '連不上' })
const ANSWERING_BADLY = (): Promise<PeerFetchResult> =>
  Promise.resolve({ kind: 'error', reason: '回了 HTTP 403：helm serve 只接受打到 100.64.0.9 的請求' })

/**
 * 這台機器自己的位址。測試一律注入，不去讀跑測試那台機器真的網路介面：
 * 讀真的介面會讓「加自己會被擋掉」這條測試取決於開發機當下的 tailnet 位址。
 */
const SELF: BindResult = { kind: 'ok', address: '100.64.0.99', hostName: 'h4' }

interface Run {
  code: number
  out: string
  err: string
  home: string
}

async function run(argv: readonly string[], opts: {
  home?: string
  probe?: () => Promise<PeerFetchResult>
  bind?: () => BindResult
  peers?: unknown
  now?: () => Date
  onWrite?: (line: string) => void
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
    bind: opts.bind ?? ((): BindResult => SELF),
    write: (s) => { out += s; opts.onWrite?.(s) },
    writeErr: (s) => { err += s },
    now: opts.now ?? (() => new Date('2026-09-01T12:00:00Z')),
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

test('同一個位址、同一個名字再加一次時說沒有改動，也不留一份備份', async () => {
  // 「名字從 mac-mini 改成 mac-mini」是一句在描述沒發生過的事的話。
  const r = await run(['add', '100.64.0.1', '--name', 'mac-mini'], {
    peers: { peers: [{ name: 'mac-mini', address: '100.64.0.1' }] },
  })
  assert.equal(r.code, 0)
  assert.match(r.out, /沒有改動/)
  assert.equal(/改成/.test(r.out), false, r.out)
  assert.equal(/已備份/.test(r.out), false, r.out)
  assert.deepEqual(peersOf(r.home).peers, [{ name: 'mac-mini', address: '100.64.0.1' }])
})

test('add 擋掉這台機器自己的位址，並說出理由', async () => {
  // 加自己的話同一台會在頁面上出現兩次，而且 helm 會為了畫這一頁去問它自己。
  const r = await run(['add', '100.64.0.99'])
  assert.equal(r.code, 2)
  assert.match(r.err, /自己的位址/)
  assert.match(r.err, /出現兩次/)
  assert.match(r.err, /tailscale ip -4/)
})

test('拿不到本機位址時跳過那個檢查，不因此加不進去', async () => {
  // 這台還沒連上 tailnet 時 peers.json 照樣該寫得進去：設定檔與能不能綁位址
  // 是兩件事。
  const r = await run(['add', '100.64.0.1', '--name', 'mac-mini'], {
    bind: (): BindResult => ({ kind: 'failed', reason: '沒有 tailnet 位址', nextStep: '開 Tailscale' }),
  })
  assert.equal(r.code, 0)
  assert.deepEqual(peersOf(r.home).peers, [{ name: 'mac-mini', address: '100.64.0.1' }])
})

test('對方有回應但答不出狀態時，不叫使用者去確認那台醒著', async () => {
  // 403 或 500 的時候那台是醒著的、helm 也在跑，叫他去搖機器是白跑一趟。
  const r = await run(['add', '100.64.0.1'], { probe: ANSWERING_BADLY })
  assert.equal(r.code, 1)
  assert.match(r.err, /403/)
  assert.match(r.err, /helm doctor/)
  // 這兩句是「問不到」那一種的文案，不能落到這條路徑上。
  assert.equal(/確認那台機器醒著/.test(r.err), false, r.err)
  assert.equal(/^問不到/.test(r.err), false, r.err)
})

test('問不到的時候仍然是原本那句「確認那台機器醒著」', async () => {
  const r = await run(['add', '100.64.0.1'], { probe: DOWN })
  assert.equal(r.code, 1)
  assert.match(r.err, /確認那台機器醒著/)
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

test('~/.helm 建不起來時印出準備好的那句話，不是一個 stack trace', async (t) => {
  // `writePeers` 的 mkdir 若在 try 外面，這裡會往上丟 ENOENT/EACCES，而下面
  // 這句「檢查權限與剩餘空間」就永遠印不出來。
  const home = tempDir('helm-peer-ro-')
  chmodSync(home, 0o500)
  t.after(() => { chmodSync(home, 0o700) })
  const r = await run(['add', '100.64.0.1', '--name', 'mac-mini'], { home })
  assert.equal(r.code, 1)
  assert.match(r.err, /寫不進/)
  assert.match(r.err, /權限與剩餘空間/)
})

test('備份失敗時回非 0，保留設定並說出下一步', async () => {
  const home = tempDir('helm-peer-backup-fail-')
  const stamp = new Date('2026-09-01T12:00:00Z').toISOString().replace(/[:.]/g, '-')
  const blocked = join(home, '.helm', 'backups', 'peers-' + stamp + '.' + process.pid + '.json')
  mkdirSync(blocked, { recursive: true })
  writeFileSync(join(blocked, 'occupied'), 'x', 'utf8')
  const original = { peers: [{ name: 'mac-mini', address: '100.64.0.1' }] }
  const r = await run(['remove', 'mac-mini'], { home, peers: original })
  assert.equal(r.code, 1)
  assert.match(r.err, /備份失敗/)
  assert.match(r.err, /權限與剩餘空間/)
  assert.deepEqual(peersOf(home).peers, original.peers)
})

test('寫入失敗時回非 0，保留佔位目錄並說出下一步', async () => {
  const home = tempDir('helm-peer-write-fail-')
  const target = join(home, '.helm', 'peers.json')
  const r = await run(['add', '100.64.0.2', '--name', 'b'], {
    home,
    peers: { peers: [{ name: 'a', address: '100.64.0.1' }] },
    onWrite: (line) => {
      if (!line.includes('已備份')) return
      rmSync(target, { recursive: true, force: true })
      mkdirSync(target, { recursive: true })
      writeFileSync(join(target, 'occupied'), 'x', 'utf8')
    },
  })
  assert.equal(r.code, 1)
  assert.match(r.err, /寫不進/)
  assert.match(r.err, /權限與剩餘空間/)
  assert.equal(readFileSync(join(target, 'occupied'), 'utf8'), 'x')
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

test('remove 遇到名字與位址交叉撞號時名字優先，只刪掉名字那一筆', async () => {
  const r = await run(['remove', '100.64.0.5'], {
    peers: {
      peers: [
        { name: '100.64.0.5', address: '100.64.0.2' },
        { name: 'nas', address: '100.64.0.5' },
      ],
    },
  })
  assert.equal(r.code, 0)
  assert.deepEqual(peersOf(r.home).peers, [{ name: 'nas', address: '100.64.0.5' }])
})

test('remove 找不到唯一目標時拒絕，並說明要先修正清單', async () => {
  const r = await run(['remove', '重複'], {
    peers: {
      peers: [
        { name: '重複', address: '100.64.0.1' },
        { name: '重複', address: '100.64.0.2' },
      ],
    },
  })
  assert.equal(r.code, 1)
  assert.match(r.err, /讀不動/)
  assert.match(r.err, /兩台叫/)
  assert.match(r.err, /修好/)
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
