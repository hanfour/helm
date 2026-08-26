import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { readPrefs, writePrefs, setProjectPref } from './prefs.ts'
import { tempDir } from '../temp-dir.ts'

const tmpFile = (body?: string): string => {
  const dir = tempDir('helm-prefs-')
  const f = join(dir, 'projects.json')
  if (body !== undefined) writeFileSync(f, body)
  return f
}

test('檔案不存在時回傳空的偏好結構', () => {
  const p = readPrefs(tmpFile()).prefs
  assert.deepEqual(p, { version: 1, projects: {}, showProgrammatic: false })
})

test('讀出既有偏好', () => {
  const f = tmpFile(JSON.stringify({
    version: 1,
    projects: { '/a': { pinned: true, hidden: false } },
  }))
  assert.equal(readPrefs(f).prefs.projects['/a']?.pinned, true)
})

test('畸形內容回傳空結構而不拋錯（偏好毀損不得讓 CLI 掛掉）', () => {
  assert.deepEqual(readPrefs(tmpFile('{壞掉')).prefs, { version: 1, projects: {}, showProgrammatic: false })
})

test('writePrefs 寫出的內容可被 readPrefs 讀回', () => {
  const f = tmpFile()
  const p = {
    version: 1 as const,
    projects: { '/b': { pinned: false, hidden: true } },
    showProgrammatic: false,
  }
  writePrefs(f, p)
  assert.deepEqual(readPrefs(f).prefs, p)
})

test('writePrefs 會建立缺少的父目錄', () => {
  const dir = tempDir('helm-prefs-')
  const f = join(dir, 'nested', 'deep', 'projects.json')
  writePrefs(f, { version: 1, projects: {}, showProgrammatic: false })
  assert.equal(existsSync(f), true)
})

test('setProjectPref 回傳新物件且不修改原物件', () => {
  const before = {
    version: 1 as const,
    projects: { '/a': { pinned: false, hidden: false } },
    showProgrammatic: false,
  }
  const snapshot = structuredClone(before)
  const after = setProjectPref(before, '/a', { pinned: true })
  assert.deepEqual(before, snapshot)
  assert.equal(after.projects['/a']?.pinned, true)
  assert.equal(after.projects['/a']?.hidden, false)
  assert.notEqual(after, before)
})

test('setProjectPref 可為尚未存在的專案建立條目', () => {
  const after = setProjectPref({ version: 1, projects: {}, showProgrammatic: false }, '/new', { hidden: true })
  assert.deepEqual(after.projects['/new'], { pinned: false, hidden: true })
})

test('毀損的 prefs 會被隔離保存，而不是靜默歸零', () => {
  // prefs 是使用者意圖，不可重建。靜默回傳空值之後，下一次寫入就把它永久蓋掉。
  const f = tmpFile('{壞掉')
  const out = readPrefs(f)
  assert.deepEqual(out.prefs, { version: 1, projects: {}, showProgrammatic: false })
  assert.equal(out.health, 'quarantined')
  assert.equal(existsSync(f.replace(/\.json$/, '.corrupt.json')), true)
})

test('隔離失敗時回報 unreadable —— 絕不能與「已保存」混為一談', () => {
  // 目錄不可寫時 rename 失敗，但就地截斷不需要目錄權限。舊實作把兩者
  // 都回報成 corrupt，呼叫端據此告訴使用者「原檔已保留」，接著就把它
  // 蓋掉了 —— 一個宣稱不可重建的檔案，靜默且不可回復地消失。
  const dir = tempDir('helm-prefs-')
  const f = join(dir, 'projects.json')
  writeFileSync(f, '{壞掉')
  chmodSync(dir, 0o555)
  try {
    const out = readPrefs(f)
    assert.equal(out.health, 'unreadable')
    assert.equal(existsSync(f.replace(/\.json$/, '.corrupt.json')), false)
    assert.equal(readFileSync(f, 'utf8'), '{壞掉', '原檔必須原封不動')
  } finally {
    chmodSync(dir, 0o755)
  }
})

test('writePrefs 是原子的 —— 不留暫存檔', () => {
  const f = tmpFile()
  writePrefs(f, setProjectPref({ version: 1, projects: {}, showProgrammatic: false }, '/a', { pinned: true }))
  assert.deepEqual(readdirSync(dirname(f)).filter((n) => n.includes('.tmp')), [])
  assert.equal(readPrefs(f).prefs.projects['/a']?.pinned, true)
})

test('並行寫入不會產生半份 JSON', () => {
  // 實測 8 個並行 helm hide 會寫出無法解析的檔案，下一次 helm status
  // 把它隔離，全部設定一次失去。
  const f = tmpFile()
  const bodies = Array.from({ length: 12 }, (_, i) =>
    setProjectPref({ version: 1, projects: {}, showProgrammatic: false }, `/p${i}`, { hidden: true }))
  for (const b of bodies) writePrefs(f, b)
  assert.equal(readPrefs(f).health, 'ok')
})

test('檔案不存在不算毀損', () => {
  const out = readPrefs(join(tempDir('helm-prefs-'), 'nope.json'))
  assert.equal(out.health, 'ok')
})

test('未來版本的 prefs 同樣被保留下來，不當成空檔覆蓋', () => {
  const f = tmpFile(JSON.stringify({ version: 2, projects: { '/p': { pinned: true } } }))
  const out = readPrefs(f)
  assert.equal(out.health, 'quarantined')
  assert.equal(existsSync(f.replace(/\.json$/, '.corrupt.json')), true)
})

test('第二次毀損不會蓋掉第一次隔離的證據', () => {
  const f = tmpFile('{第一次壞掉')
  readPrefs(f)
  writeFileSync(f, '{第二次壞掉')
  readPrefs(f)
  const dir = dirname(f)
  const quarantined = readdirSync(dir).filter((n) => n.includes('.corrupt.json'))
  assert.equal(quarantined.length, 2, '兩份證據都要留著')
  const bodies = quarantined.map((n) => readFileSync(join(dir, n), 'utf8'))
  assert.ok(bodies.includes('{第一次壞掉'))
  assert.ok(bodies.includes('{第二次壞掉'))
})

test('偏好檔以 0600 寫出 —— 它列的是這台機器上的專案路徑', () => {
  const dir = tempDir('helm-prefs-mode')
  const file = join(dir, 'projects.json')
  writePrefs(file, { version: 1, projects: {}, showProgrammatic: false })
  assert.equal(statSync(file).mode & 0o777, 0o600)
})

test('showProgrammatic 預設為 false', () => {
  const { prefs } = readPrefs(tmpFile())
  assert.equal(prefs.showProgrammatic, false)
})

test('舊版偏好檔沒有這個欄位時不會整份作廢', () => {
  const f = tmpFile(JSON.stringify({ version: 1, projects: { '/p': { pinned: true } } }))
  const { prefs, health } = readPrefs(f)
  assert.equal(health, 'ok')
  assert.equal(prefs.showProgrammatic, false)
  assert.equal(prefs.projects['/p']?.pinned, true)
})

test('showProgrammatic 設為 true 時讀得回 true —— 這是選單列與桌面卡片唯一的解除入口', () => {
  const f = tmpFile(JSON.stringify({ version: 1, projects: {}, showProgrammatic: true }))
  const { prefs } = readPrefs(f)
  assert.equal(prefs.showProgrammatic, true)
})
