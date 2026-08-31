import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_LABEL, agentLoaded, renderAgentPlist } from './agent.ts'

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
