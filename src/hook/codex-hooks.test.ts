import { test } from 'node:test'
import assert from 'node:assert/strict'
import { addHelmCodexHooks, hasHelmCodexHook, removeHelmCodexHooks } from './codex-hooks.ts'

const CMD = "exec '/bin/node' --no-warnings '/r.mjs' '/live' '/err.log' 'codex' # HELM_LIVE_MARKER"

test('空設定加進兩個事件', () => {
  const r = addHelmCodexHooks({}, CMD)
  assert.equal(r.kind, 'updated')
  if (r.kind !== 'updated') return
  assert.deepEqual(Object.keys(r.config.hooks).sort(), ['PreToolUse', 'Stop'])
})

test('PreToolUse 帶 matcher 與 async，Stop 不帶 matcher', () => {
  const r = addHelmCodexHooks({}, CMD)
  assert.equal(r.kind, 'updated')
  if (r.kind !== 'updated') return
  const pre = r.config.hooks.PreToolUse?.[0]
  assert.equal(pre?.matcher, '.*')
  assert.equal(pre?.hooks[0]?.async, true)
  assert.equal(pre?.hooks[0]?.type, 'command')
  assert.equal(pre?.hooks[0]?.command, CMD)
  // Stop 沒有工具可以配對，帶 matcher 會被 Codex 當成永遠不匹配。
  assert.equal('matcher' in (r.config.hooks.Stop?.[0] ?? {}), false)
})

test('使用者既有的 hook 一個都不動', () => {
  const mine = {
    hooks: {
      PreToolUse: [{ matcher: '^Bash$', hooks: [{ type: 'command', command: 'my-guard.sh' }] }],
      PostToolUse: [{ matcher: 'apply_patch', hooks: [{ type: 'command', command: 'my-lint.sh' }] }],
    },
  }
  const r = addHelmCodexHooks(mine, CMD)
  assert.equal(r.kind, 'updated')
  if (r.kind !== 'updated') return
  assert.equal(r.config.hooks.PreToolUse?.length, 2)
  assert.equal(r.config.hooks.PreToolUse?.[0]?.hooks[0]?.command, 'my-guard.sh')
  assert.deepEqual(r.config.hooks.PostToolUse, mine.hooks.PostToolUse)
})

test('已經裝過就回 unchanged，不會裝第二份', () => {
  const once = addHelmCodexHooks({}, CMD)
  assert.equal(once.kind, 'updated')
  if (once.kind !== 'updated') return
  const twice = addHelmCodexHooks(once.config, CMD)
  assert.equal(twice.kind, 'unchanged')
  if (twice.kind !== 'unchanged') return
  assert.equal(twice.config.hooks.PreToolUse?.length, 1)
})

test('指令變了就更新那一筆，不是再加一筆', () => {
  const once = addHelmCodexHooks({}, CMD)
  assert.equal(once.kind, 'updated')
  if (once.kind !== 'updated') return
  const newCmd = CMD.replace('/bin/node', '/opt/node')
  const again = addHelmCodexHooks(once.config, newCmd)
  assert.equal(again.kind, 'updated')
  if (again.kind !== 'updated') return
  assert.equal(again.config.hooks.PreToolUse?.length, 1)
  assert.equal(again.config.hooks.PreToolUse?.[0]?.hooks[0]?.command, newCmd)
})

test('hooks 不是物件時拒絕，不覆寫看不懂的設定', () => {
  const r = addHelmCodexHooks({ hooks: 'not an object' }, CMD)
  assert.equal(r.kind, 'refused')
  if (r.kind !== 'refused') return
  assert.match(r.reason, /hooks/)
})

test('PreToolUse 不是陣列時拒絕', () => {
  const r = addHelmCodexHooks({ hooks: { PreToolUse: { bad: true } } }, CMD)
  assert.equal(r.kind, 'refused')
})

test('hasHelmCodexHook 認得自己裝的，也認得沒裝', () => {
  assert.equal(hasHelmCodexHook({}), false)
  const r = addHelmCodexHooks({}, CMD)
  assert.equal(r.kind, 'updated')
  if (r.kind !== 'updated') return
  assert.equal(hasHelmCodexHook(r.config), true)
})

test('只提到 HELM_LIVE_MARKER 的第三方 hook 不算是我們的', () => {
  // 一個問「helm 在收集嗎」的稽核腳本不該被當成 helm 自己的而被刪掉。
  const other = {
    hooks: {
      PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: 'grep HELM_LIVE_MARKER /etc/x' }] }],
    },
  }
  assert.equal(hasHelmCodexHook(other), false)
})

test('移除之後回到原樣，使用者的東西一個不少', () => {
  const mine = {
    hooks: { PreToolUse: [{ matcher: '^Bash$', hooks: [{ type: 'command', command: 'my-guard.sh' }] }] },
  }
  const added = addHelmCodexHooks(mine, CMD)
  assert.equal(added.kind, 'updated')
  if (added.kind !== 'updated') return
  const removed = removeHelmCodexHooks(added.config)
  assert.deepEqual(removed, mine)
})

test('移除一個沒裝過的設定不會壞，也不會憑空生出欄位', () => {
  const mine = { hooks: { PostToolUse: [{ matcher: 'x', hooks: [{ type: 'command', command: 'y' }] }] } }
  assert.deepEqual(removeHelmCodexHooks(mine), mine)
})

test('移除後空掉的事件鍵要一起收掉，不留空陣列', () => {
  const added = addHelmCodexHooks({}, CMD)
  assert.equal(added.kind, 'updated')
  if (added.kind !== 'updated') return
  assert.deepEqual(removeHelmCodexHooks(added.config), { hooks: {} })
})

test('不就地改動傳進來的設定', () => {
  const mine = { hooks: { PreToolUse: [{ matcher: '^Bash$', hooks: [{ type: 'command', command: 'g.sh' }] }] } }
  const before = JSON.stringify(mine)
  addHelmCodexHooks(mine, CMD)
  removeHelmCodexHooks(mine)
  assert.equal(JSON.stringify(mine), before)
})
