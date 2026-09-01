import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  addHelmCodexHooks, hasHelmCodexHook, removeHelmCodexHooks,
  type CodexConfig, type CodexHookGroup,
} from './codex-hooks.ts'
import { buildHookCommand, HOOK_MARKER } from './snippet.ts'

/**
 * 用真正產生指令的那個函式做出來，不是手寫。
 *
 * `isHelmGroup` 認的是這串指令的結構指紋（`COMMAND_SIGNS`），手寫一份湊得過
 * 檢查的假指令，就等於在測一個跟 install 實際寫出來的東西不一樣的形狀。
 */
const CMD = buildHookCommand('/live', '/err.log', '/repo/src/hook/record.mjs', '/bin/node', 'codex')

/**
 * 設定裡的事件對應到哪幾個 group。
 *
 * `CodexConfig` 底下的值刻意是 `unknown`：helm 只驗 `PreToolUse` 與 `Stop`，
 * 其餘一律原樣帶過，所以型別上不能假裝每個事件都是已知形狀。測試要斷言內容
 * 就得自己轉型，而轉型的那一刻正是「我知道我在假設什麼」的地方。
 */
function groupsOf(config: CodexConfig, event: string): CodexHookGroup[] {
  const hooks = config['hooks']
  assert.ok(hooks !== null && typeof hooks === 'object', 'hooks 應該是物件')
  return ((hooks as Record<string, unknown>)[event] ?? []) as CodexHookGroup[]
}

function eventsOf(config: CodexConfig): string[] {
  const hooks = config['hooks']
  assert.ok(hooks !== null && typeof hooks === 'object', 'hooks 應該是物件')
  return Object.keys(hooks as Record<string, unknown>)
}

test('空設定加進兩個事件', () => {
  const r = addHelmCodexHooks({}, CMD)
  assert.equal(r.kind, 'updated')
  if (r.kind !== 'updated') return
  assert.deepEqual(eventsOf(r.config).sort(), ['PreToolUse', 'Stop'])
})

test('PreToolUse 帶 matcher 與 async，Stop 不帶 matcher', () => {
  const r = addHelmCodexHooks({}, CMD)
  assert.equal(r.kind, 'updated')
  if (r.kind !== 'updated') return
  const pre = groupsOf(r.config, 'PreToolUse')[0]
  assert.equal(pre?.matcher, '.*')
  assert.equal(pre?.hooks[0]?.async, true)
  assert.equal(pre?.hooks[0]?.type, 'command')
  assert.equal(pre?.hooks[0]?.command, CMD)
  // Stop 沒有工具可以配對，帶 matcher 會被 Codex 當成永遠不匹配。
  assert.equal('matcher' in (groupsOf(r.config, 'Stop')[0] ?? {}), false)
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
  assert.equal(groupsOf(r.config, 'PreToolUse').length, 2)
  assert.equal(groupsOf(r.config, 'PreToolUse')[0]?.hooks[0]?.command, 'my-guard.sh')
  assert.deepEqual(groupsOf(r.config, 'PostToolUse'), mine.hooks.PostToolUse)
})

test('已經裝過就回 unchanged，不會裝第二份', () => {
  const once = addHelmCodexHooks({}, CMD)
  assert.equal(once.kind, 'updated')
  if (once.kind !== 'updated') return
  const twice = addHelmCodexHooks(once.config, CMD)
  assert.equal(twice.kind, 'unchanged')
  if (twice.kind !== 'unchanged') return
  assert.equal(groupsOf(twice.config, 'PreToolUse').length, 1)
})

test('指令變了就更新那一筆，不是再加一筆', () => {
  const once = addHelmCodexHooks({}, CMD)
  assert.equal(once.kind, 'updated')
  if (once.kind !== 'updated') return
  const newCmd = CMD.replace('/bin/node', '/opt/node')
  const again = addHelmCodexHooks(once.config, newCmd)
  assert.equal(again.kind, 'updated')
  if (again.kind !== 'updated') return
  assert.equal(groupsOf(again.config, 'PreToolUse').length, 1)
  assert.equal(groupsOf(again.config, 'PreToolUse')[0]?.hooks[0]?.command, newCmd)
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

test('帶著標記但缺指令指紋的 hook 不算是我們的', () => {
  // COMMAND_SIGNS 與 Claude Code 那一側共用：exec 開頭、--no-warnings、
  // record.mjs 三段都要在，少一段就不是 buildHookCommand 寫出來的東西。
  const other = {
    hooks: { Stop: [{ hooks: [{ type: 'command', command: `echo hi # ${HOOK_MARKER}` }] }] },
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
  assert.equal(removed.kind, 'ok')
  if (removed.kind !== 'ok') return
  assert.deepEqual(removed.config, mine)
})

test('移除一個沒裝過的設定不會壞，也不會憑空生出欄位', () => {
  const mine = { hooks: { PostToolUse: [{ matcher: 'x', hooks: [{ type: 'command', command: 'y' }] }] } }
  const removed = removeHelmCodexHooks(mine)
  assert.equal(removed.kind, 'ok')
  if (removed.kind !== 'ok') return
  assert.deepEqual(removed.config, mine)
})

test('移除後空掉的事件鍵要一起收掉，不留空陣列', () => {
  const added = addHelmCodexHooks({}, CMD)
  assert.equal(added.kind, 'updated')
  if (added.kind !== 'updated') return
  const removed = removeHelmCodexHooks(added.config)
  assert.equal(removed.kind, 'ok')
  if (removed.kind !== 'ok') return
  assert.deepEqual(removed.config, { hooks: {} })
})

test('removeHelmCodexHooks 遇到看不懂的設定拒絕，不偷偷回一份看起來正常的空設定', () => {
  // 這是上一輪審查要修的缺口：refused 分支曾經回傳 `{ hooks: {} }`，
  // 呼叫端拿到手上跟「本來就沒裝」長得一模一樣，分辨不出來。
  const r = removeHelmCodexHooks({ hooks: 'not an object' })
  assert.equal(r.kind, 'refused')
  if (r.kind !== 'refused') return
  assert.match(r.reason, /hooks/)
})

test('hooks.json 頂層不是物件（陣列或字串）時拒絕', () => {
  for (const bad of [[], 'not an object']) {
    const r = addHelmCodexHooks(bad, CMD)
    assert.equal(r.kind, 'refused', `${JSON.stringify(bad)} 應該被拒絕`)
    if (r.kind !== 'refused') continue
    assert.match(r.reason, /頂層/)
  }
})

test('不就地改動傳進來的設定', () => {
  const mine = { hooks: { PreToolUse: [{ matcher: '^Bash$', hooks: [{ type: 'command', command: 'g.sh' }] }] } }
  const before = JSON.stringify(mine)
  addHelmCodexHooks(mine, CMD)
  removeHelmCodexHooks(mine)
  assert.equal(JSON.stringify(mine), before)
})

test('頂層 hooks 以外的鍵原樣保留，install 說的「其餘設定未動」才是真的', () => {
  // 曾經整份重建成 `{ hooks: next }`，這兩個鍵就這樣靜默不見了，而使用者
  // 讀到的是「（其餘設定未動）」。
  const mine = { $schema: 'https://x/schema.json', version: 2, hooks: {} }
  const added = addHelmCodexHooks(mine, CMD)
  assert.equal(added.kind, 'updated')
  if (added.kind !== 'updated') return
  assert.equal(added.config['$schema'], 'https://x/schema.json')
  assert.equal(added.config['version'], 2)

  const removed = removeHelmCodexHooks(added.config)
  assert.equal(removed.kind, 'ok')
  if (removed.kind !== 'ok') return
  assert.deepEqual(removed.config, mine, '裝了再拿掉要回到一模一樣的原樣')
})

test('沒有 hooks 鍵的設定，頂層其他鍵一樣要留著', () => {
  const added = addHelmCodexHooks({ $schema: 'https://x/schema.json' }, CMD)
  assert.equal(added.kind, 'updated')
  if (added.kind !== 'updated') return
  assert.equal(added.config['$schema'], 'https://x/schema.json')
  assert.deepEqual(eventsOf(added.config).sort(), ['PreToolUse', 'Stop'])
})

test('helm 不碰的事件形狀看不懂時，照樣裝得起來也拿得掉', () => {
  // 實跑驗證過的形狀：Codex 的 prompt 型 hook，沒有 command 欄位。每個事件
  // 都驗的話，這一筆會讓 install 與 uninstall 雙雙被拒，而 doctor 只會叫
  // 使用者去跑那個一定會被拒的 install，是一個出不去的死路。
  const mine = { hooks: { PostToolUse: [{ hooks: [{ type: 'prompt', prompt: 'hi' }] }] } }
  const added = addHelmCodexHooks(mine, CMD)
  assert.equal(added.kind, 'updated')
  if (added.kind !== 'updated') return
  assert.equal(hasHelmCodexHook(added.config), true)
  assert.deepEqual(groupsOf(added.config, 'PostToolUse'), mine.hooks.PostToolUse)

  const removed = removeHelmCodexHooks(added.config)
  assert.equal(removed.kind, 'ok')
  if (removed.kind !== 'ok') return
  assert.deepEqual(removed.config, mine)
})

test('helm 不碰的事件根本不是陣列時也一樣過得去', () => {
  const mine = { hooks: { SessionEnd: { 這是: '使用者手寫的東西' } } }
  const added = addHelmCodexHooks(mine, CMD)
  assert.equal(added.kind, 'updated')
  if (added.kind !== 'updated') return
  assert.deepEqual(added.config['hooks'] as Record<string, unknown>, {
    SessionEnd: mine.hooks.SessionEnd,
    PreToolUse: groupsOf(added.config, 'PreToolUse'),
    Stop: groupsOf(added.config, 'Stop'),
  })
  const removed = removeHelmCodexHooks(added.config)
  assert.equal(removed.kind, 'ok')
  if (removed.kind !== 'ok') return
  assert.deepEqual(removed.config, mine)
})

test('使用者把 statusMessage 拿掉之後，helm 仍然認得自己那一筆', () => {
  // statusMessage 是 helm 自己加的裝飾欄位，沒有任何規格保證 Codex 會保留
  // 它。靠它認自己的話：uninstall 會留下一個還在寫 ~/.helm/live 的活 hook，
  // 而下一次 install 會再加一筆重複的。
  const stripped = {
    hooks: {
      PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: CMD, async: true }] }],
      Stop: [{ hooks: [{ type: 'command', command: CMD, async: true }] }],
    },
  }
  assert.equal(hasHelmCodexHook(stripped), true)

  const again = addHelmCodexHooks(stripped, CMD)
  assert.equal(again.kind, 'unchanged', '認得出來就不會再加一筆重複的')

  const removed = removeHelmCodexHooks(stripped)
  assert.equal(removed.kind, 'ok')
  if (removed.kind !== 'ok') return
  assert.deepEqual(removed.config, { hooks: {} }, '拿得掉才不會留下活 hook')
})

test('被搬到別的事件底下的複本也拿得掉', () => {
  // 那仍然是一個會寫 ~/.helm/live 的活 hook，uninstall 留著它是最糟的結果。
  const moved = {
    hooks: { PostToolUse: [{ hooks: [{ type: 'command', command: CMD, async: true }] }] },
  }
  assert.equal(hasHelmCodexHook(moved), true)
  const removed = removeHelmCodexHooks(moved)
  assert.equal(removed.kind, 'ok')
  if (removed.kind !== 'ok') return
  assert.deepEqual(removed.config, { hooks: {} })
})
