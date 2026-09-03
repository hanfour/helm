import { createHash } from 'node:crypto'
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { runInstall, runUninstall } from './install.ts'
import { captureSync, scaffoldHome, SCRATCH } from './test-helpers.ts'

after(SCRATCH.cleanup)

const FAKE = {
  // 同理，serve 那三項也一律注入：不注入的話 uninstall 會去問這台機器的
  // launchd，而它真的有可能把使用者正在用的 com.helm.serve 停掉。
  hasTailnetAddress: true,
  agentLoaded: () => false,
  bootoutAgent: () => true,
}

const settingsOf = (home: string): unknown =>
  JSON.parse(readFileSync(join(home, '.claude', 'settings.json'), 'utf8'))

function stamped(body: string, comment: '#' | '//'): string {
  const digest = createHash('sha256').update(body).digest('hex').slice(0, 16)
  return `${body}${comment} helm-content:${digest}\n`
}

test('安裝成功回 0 並逐項印出做了什麼', () => {
  const r = captureSync(scaffoldHome([]), () => runInstall([], FAKE))
  assert.equal(r.code, 0)
  assert.match(r.out, /已把 hook 加進/)
  assert.match(r.out, /已建立/)
})

test('settings.json 壞掉時回 1，且不動使用者的檔案', () => {
  const home = scaffoldHome([])
  writeFileSync(join(home, '.claude', 'settings.json'), '{壞掉')
  const r = captureSync(home, () => runInstall([], FAKE))
  assert.equal(r.code, 1)
  assert.match(r.err, /無法解析/)
  assert.equal(readFileSync(join(home, '.claude', 'settings.json'), 'utf8'), '{壞掉')
})

test('解除安裝後 settings.json 與安裝前逐字相同', () => {
  const home = scaffoldHome([])
  writeFileSync(
    join(home, '.claude', 'settings.json'),
    JSON.stringify({ theme: 'dark', permissions: { allow: ['Bash(ls)'] } }, null, 2),
  )
  const before = settingsOf(home)
  captureSync(home, () => runInstall([], FAKE))
  captureSync(home, () => runUninstall([], FAKE))
  assert.deepEqual(settingsOf(home), before)
})

test('輸出告訴使用者怎麼收回 —— 30 秒內要能完全脫身', () => {
  const r = captureSync(scaffoldHome([]), () => runInstall([], FAKE))
  assert.match(r.out, /HELM_OFF=1/)
  assert.match(r.out, /helm uninstall/)
})

test('提醒 hook 要下一個 session 才生效，不讓使用者以為壞掉了', () => {
  const r = captureSync(scaffoldHome([]), () => runInstall([], FAKE))
  assert.match(r.err, /下一個 Claude Code session/)
})

test('解除安裝明講 live 檔與快取沒有被刪掉', () => {
  const home = scaffoldHome([])
  captureSync(home, () => runInstall([], FAKE))
  const r = captureSync(home, () => runUninstall([], FAKE))
  assert.equal(r.code, 0)
  assert.match(r.err, /保留未動/)
})

test('沒裝過就解除安裝回 1 並說明沒事可做', () => {
  const r = captureSync(scaffoldHome([]), () => runUninstall([], FAKE))
  assert.equal(r.code, 1)
  assert.match(r.err, /沒有做任何事/)
})

test('解除安裝的結尾不會叫人再去停用或再解除一次', () => {
  // The closing line was shared with install: after removing everything it
  // still suggested `HELM_OFF=1` to disable the hook and `helm uninstall` to
  // remove it — advice about a state that no longer exists.
  const home = scaffoldHome([])
  captureSync(home, () => runInstall([], FAKE))
  const r = captureSync(home, () => runUninstall([], FAKE))
  assert.doesNotMatch(r.out, /HELM_OFF/, r.out)
  assert.doesNotMatch(r.out, /helm uninstall/, r.out)
  assert.match(r.out, /解除安裝完成/)
})

test('沒有 tailnet 位址時移除既有 LaunchAgent，並在輸出裡說明', () => {
  const home = scaffoldHome([])
  const plist = join(home, 'Library', 'LaunchAgents', 'com.helm.serve.plist')
  mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true })
  writeFileSync(plist, '舊的 plist', 'utf8')
  const r = captureSync(home, () => runInstall([], { ...FAKE, hasTailnetAddress: false }))
  assert.equal(r.code, 0)
  assert.equal(existsSync(plist), false)
  assert.match(r.out, /已移除既有的 LaunchAgent/)
  assert.match(r.err, /既有的 LaunchAgent/)
})

test('沒有 tailnet 位址且 job 已載入時先 bootout 再移除 LaunchAgent', () => {
  const home = scaffoldHome([])
  const plist = join(home, 'Library', 'LaunchAgents', 'com.helm.serve.plist')
  mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true })
  writeFileSync(plist, '舊的 plist', 'utf8')
  let booted = 0
  let plistWasPresent = false
  const r = captureSync(home, () => runInstall([], {
    ...FAKE,
    hasTailnetAddress: false,
    agentLoaded: () => true,
    bootoutAgent: () => {
      booted += 1
      plistWasPresent = existsSync(plist)
      return true
    },
  }))
  assert.equal(r.code, 0)
  assert.equal(booted, 1)
  assert.equal(plistWasPresent, true, '應先停止 job 再刪 plist')
  assert.equal(existsSync(plist), false)
})

test('uninstall 不刪機器清單', () => {
  // 它跟 projects.json 一樣是使用者的資料。服務收掉之後機器清單沒有理由
  // 跟著消失，而重新加回來要一台一台打字。
  const home = scaffoldHome([])
  mkdirSync(join(home, '.helm'), { recursive: true })
  const file = join(home, '.helm', 'peers.json')
  writeFileSync(file, '{"peers":[{"name":"mac-mini","address":"100.64.0.1"}]}', 'utf8')
  captureSync(home, () => runUninstall([], FAKE))
  assert.equal(existsSync(file), true)
})

test('install 清掉自己裝過的 SwiftBar plugin 與 Übersicht widget', () => {
  const home = scaffoldHome([])
  const plugin = join(home, 'SwiftBar', 'helm.5s.sh')
  const widget = join(home, 'Library', 'Application Support', 'Übersicht', 'widgets', 'helm.jsx')
  mkdirSync(dirname(plugin), { recursive: true })
  mkdirSync(dirname(widget), { recursive: true })
  writeFileSync(plugin, stamped('#!/bin/sh\necho x\n', '#'), 'utf8')
  writeFileSync(widget, stamped('export const x = 1\n', '//'), 'utf8')

  const r = captureSync(home, () => runInstall([], FAKE))

  assert.equal(existsSync(plugin), false)
  assert.equal(existsSync(widget), false)
  assert.match(r.out, /helm\.5s\.sh/)
  assert.match(r.out, /helm\.jsx/)
  assert.match(r.err, /自訂掃描位置.*舊版未標記檔案/)
})

test('install 不動沒有標記的檔案', () => {
  const home = scaffoldHome([])
  const plugin = join(home, 'SwiftBar', 'helm.5s.sh')
  mkdirSync(dirname(plugin), { recursive: true })
  writeFileSync(plugin, '#!/bin/sh\necho 這是別人寫的\n', 'utf8')

  captureSync(home, () => runInstall([], FAKE))

  assert.equal(existsSync(plugin), true)
})

test('看板檔案都不在時，install 不提它們的檔名', () => {
  const r = captureSync(scaffoldHome([]), () => runInstall([], FAKE))
  assert.doesNotMatch(r.out, /helm\.5s\.sh|helm\.jsx/)
  assert.doesNotMatch(r.err, /helm\.5s\.sh|helm\.jsx/)
})
