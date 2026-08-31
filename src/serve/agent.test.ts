import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_LABEL, agentLoaded, bootoutAgent, renderAgentPlist } from './agent.ts'

const OPTS = { nodeBin: '/usr/local/bin/node', entry: '/Users/x/helm/src/cli/main.ts', logDir: '/Users/x/.helm' }

test('plist 是合法的 XML 開頭', () => {
  assert.match(renderAgentPlist(OPTS), /^<\?xml version="1\.0"/)
})

test('plist 帶 Label、RunAtLoad 與 KeepAlive', () => {
  const p = renderAgentPlist(OPTS)
  assert.ok(p.includes(AGENT_LABEL))
  assert.ok(p.includes('<key>RunAtLoad</key>'))
  assert.ok(p.includes('<key>KeepAlive</key>'))
})

test('plist 呼叫的是 node 與 main.ts serve', () => {
  const p = renderAgentPlist(OPTS)
  assert.ok(p.includes('/usr/local/bin/node'))
  assert.ok(p.includes('/Users/x/helm/src/cli/main.ts'))
  assert.ok(p.includes('<string>serve</string>'))
})

test('plist 把 stdout 與 stderr 導到 helm 自己的目錄', () => {
  const p = renderAgentPlist(OPTS)
  assert.ok(p.includes('/Users/x/.helm/serve.log'))
  assert.ok(p.includes('/Users/x/.helm/serve.err.log'))
})

test('路徑裡的 & 與 < 有跳脫，不會產生壞掉的 XML', () => {
  const p = renderAgentPlist({ ...OPTS, entry: '/Users/a&b/<c>/main.ts' })
  assert.ok(p.includes('/Users/a&amp;b/&lt;c&gt;/main.ts'))
  assert.equal(p.includes('/Users/a&b/'), false)
})

test('launchctl 列出 label 時算已載入', () => {
  assert.equal(agentLoaded(AGENT_LABEL, () => `123\t0\t${AGENT_LABEL}\n`), true)
})

test('launchctl 沒列出時算沒載入', () => {
  assert.equal(agentLoaded(AGENT_LABEL, () => '123\t0\tcom.other.thing\n'), false)
})

test('launchctl 執行失敗時算沒載入，不丟例外', () => {
  assert.equal(agentLoaded(AGENT_LABEL, () => { throw new Error('ENOENT') }), false)
})

test('plist 帶 ThrottleInterval，而且比 launchd 預設的 10 秒久', () => {
  // 沒連上 Tailscale 時 serve 會啟動失敗退出，KeepAlive 讓它馬上再來一次。
  // 開機當下那是合理狀態，10 秒一輪只會把錯誤紀錄撐大。
  const p = renderAgentPlist(OPTS)
  assert.ok(p.includes('<key>ThrottleInterval</key>'))
  const seconds = Number(/<key>ThrottleInterval<\/key>\s*<integer>(\d+)<\/integer>/.exec(p)?.[1] ?? '0')
  assert.ok(seconds > 10, `太密：${seconds}`)
})

test('bootout 成功時回 true，並帶著 label 呼叫 launchctl', () => {
  const seen: string[] = []
  assert.equal(bootoutAgent(AGENT_LABEL, (l) => { seen.push(l) }), false, '護欄開著時一律不執行')
  assert.deepEqual(seen, [], 'HELM_NO_REAL_PREFS=1 時連注入的 exec 都不該被呼叫')
})

test('護欄關掉時才真的執行，成功回 true、失敗回 false', () => {
  // 這個護欄放在會造成傷害的這一層：沒有它，一次 npm test 就能把使用者
  // 此刻正在用的 com.helm.serve 停掉。
  const before = process.env['HELM_NO_REAL_PREFS']
  try {
    delete process.env['HELM_NO_REAL_PREFS']
    const seen: string[] = []
    assert.equal(bootoutAgent(AGENT_LABEL, (l) => { seen.push(l) }), true)
    assert.deepEqual(seen, [AGENT_LABEL])
    assert.equal(bootoutAgent(AGENT_LABEL, () => { throw new Error('not loaded') }), false)
  } finally {
    if (before === undefined) delete process.env['HELM_NO_REAL_PREFS']
    else process.env['HELM_NO_REAL_PREFS'] = before
  }
})
