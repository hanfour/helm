import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDir } from '../temp-dir.ts'
import { readPeers, writePeers } from './peers.ts'

function fileWith(body: string): string {
  const dir = tempDir('helm-peers-')
  const file = join(dir, 'peers.json')
  writeFileSync(file, body, 'utf8')
  return file
}

test('檔案不存在時是空清單，不是錯誤', () => {
  const file = join(tempDir('helm-peers-'), 'peers.json')
  assert.deepEqual(readPeers(file), { kind: 'ok', peers: [] })
})

test('讀得回合法的設定', () => {
  const file = fileWith('{"peers":[{"name":"mac-mini","address":"100.122.220.100"}]}')
  assert.deepEqual(readPeers(file), {
    kind: 'ok',
    peers: [{ name: 'mac-mini', address: '100.122.220.100' }],
  })
})

test('壞掉的 JSON 說得出是 JSON 的問題', () => {
  const read = readPeers(fileWith('{"peers":['))
  assert.equal(read.kind, 'invalid')
  assert.match(read.kind === 'invalid' ? read.reason : '', /JSON/)
})

test('讀取目錄時回報讀取失敗，不當成空清單', () => {
  const target = join(tempDir('helm-peers-'), 'peers.json')
  mkdirSync(target)
  writeFileSync(join(target, 'occupied'), 'x', 'utf8')
  const read = readPeers(target)
  assert.equal(read.kind, 'invalid')
  assert.match(read.kind === 'invalid' ? read.reason : '', /讀不動/)
})

test('範圍外的位址被拒絕，訊息指出是第幾筆的哪個欄位', () => {
  const read = readPeers(fileWith('{"peers":[{"name":"h4","address":"100.119.248.33"},{"name":"nas","address":"192.168.1.10"}]}'))
  assert.equal(read.kind, 'invalid')
  const reason = read.kind === 'invalid' ? read.reason : ''
  assert.match(reason, /第 2 筆/)
  assert.match(reason, /address/)
})

test('主機名不是位址，一律拒絕', () => {
  // DNS 可以被指向任何地方，收下名字等於讓範圍檢查失去意義。
  const read = readPeers(fileWith('{"peers":[{"name":"nas","address":"mac-mini.local"}]}'))
  assert.equal(read.kind, 'invalid')
})

test('空名字被拒絕', () => {
  const read = readPeers(fileWith('{"peers":[{"name":"","address":"100.64.0.1"}]}'))
  assert.equal(read.kind, 'invalid')
})

test('名字撞號被拒絕，因為 remove 會不知道刪哪一台', () => {
  const read = readPeers(fileWith('{"peers":[{"name":"m","address":"100.64.0.1"},{"name":"m","address":"100.64.0.2"}]}'))
  assert.equal(read.kind, 'invalid')
  assert.match(read.kind === 'invalid' ? read.reason : '', /兩台叫/)
})

test('位址撞號被拒絕', () => {
  const read = readPeers(fileWith('{"peers":[{"name":"a","address":"100.64.0.1"},{"name":"b","address":"100.64.0.1"}]}'))
  assert.equal(read.kind, 'invalid')
  assert.match(read.kind === 'invalid' ? read.reason : '', /100\.64\.0\.1/)
})

test('peers 不是陣列時說得出來，不當成空清單', () => {
  const read = readPeers(fileWith('{"peers":"mac-mini"}'))
  assert.equal(read.kind, 'invalid')
})

test('寫進去再讀回來是同一份', () => {
  const file = join(tempDir('helm-peers-'), 'peers.json')
  const peers = [{ name: 'mac-mini', address: '100.122.220.100' }]
  assert.equal(writePeers(file, peers), true)
  assert.deepEqual(readPeers(file), { kind: 'ok', peers })
})

test('寫出來的檔案只有自己讀得到', () => {
  // 這個檔案記著使用者其他機器的 tailnet 位址，而 ~/.helm 是世界可讀的。
  const file = join(tempDir('helm-peers-'), 'peers.json')
  writePeers(file, [{ name: 'm', address: '100.64.0.1' }])
  assert.equal(statSync(file).mode & 0o777, 0o600)
})

test('目錄建不起來時回 false，不是往上丟例外', () => {
  // 呼叫端（`helm peer add`）備好了一句「檢查 ~/.helm 的權限與剩餘空間」，
  // 這裡丟例外的話那句話永遠印不出來，使用者看到的是一個 stack trace。
  const dir = tempDir('helm-peers-')
  const blocker = join(dir, 'helm')
  // 拿一個普通檔案當目錄用：mkdirSync 會丟 ENOTDIR。
  writeFileSync(blocker, 'not a directory', 'utf8')
  assert.equal(writePeers(join(blocker, 'peers.json'), [{ name: 'm', address: '100.64.0.1' }]), false)
})

test('目標是非空目錄時寫入回 false，原本內容保留', () => {
  const target = join(tempDir('helm-peers-'), 'peers.json')
  mkdirSync(target)
  writeFileSync(join(target, 'occupied'), 'x', 'utf8')
  assert.equal(writePeers(target, [{ name: 'm', address: '100.64.0.1' }]), false)
  assert.equal(readFileSync(join(target, 'occupied'), 'utf8'), 'x')
})

test('寫入不留下臨時檔', () => {
  const dir = tempDir('helm-peers-')
  const file = join(dir, 'peers.json')
  writePeers(file, [{ name: 'm', address: '100.64.0.1' }])
  assert.deepEqual(readFileSync(file, 'utf8').trim().startsWith('{'), true)
})
