import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolvePaths } from '../paths.ts'
import { LOCAL_FLEET_MAX_BYTES, LOCAL_FLEET_TIMEOUT_MS } from '../serve/config.ts'
import type { Fetcher } from '../serve/fetch-peer.ts'
import { fetchLocalFleet, type FleetSourceResult } from './fleet-source.ts'

const MERGED = {
  generatedAt: 1000,
  machines: [{ name: 'h4', self: true, state: 'ok', ageMs: 0, lastOkAt: 1000, error: null,
    payload: { host: 'H4', generatedAt: 1000, projects: [], adapterFailures: [], invalid: 0, prefsHealth: 'ok' } }],
  peersError: null,
}
const RECORD = { address: '100.64.0.1', port: 7391, pid: 1, startedAt: 0, host: 'H4' }
const serving = (value: unknown): Fetcher => async () => new Response(JSON.stringify(value))
function reason(r: FleetSourceResult): string {
  assert.equal(r.kind, 'unavailable')
  return r.kind === 'unavailable' ? r.reason : ''
}

test('本機 fleet source（全部 fetch 注入）', async (t) => {
  const home = mkdtempSync('/private/var/tmp/helm-fleet-src-')
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const paths = { ...resolvePaths({ home }), serveFile: join(home, 'serve.json') }
  await t.test('沒有紀錄或紀錄損壞不發請求', async () => {
    const fetch: Fetcher = async () => { assert.fail('不應發請求') }
    assert.match(reason(await fetchLocalFleet(paths, { fetch })), /helm serve/u)
    for (const raw of ['{', '{}']) {
      writeFileSync(paths.serveFile, raw)
      assert.match(reason(await fetchLocalFleet(paths, { fetch })), /helm serve/u)
    }
  })
  writeFileSync(paths.serveFile, JSON.stringify(RECORD))
  await t.test('合法資料原樣返回，使用紀錄位址、wait=1、不重導向', async () => {
    const fetch: Fetcher = async (url, init) => {
      assert.equal(url, 'http://100.64.0.1:7391/api/fleet?wait=1')
      assert.equal(init.redirect, 'error')
      assert.equal(init.cache, 'no-store')
      assert.ok(init.signal instanceof AbortSignal)
      return new Response(JSON.stringify(MERGED))
    }
    assert.deepEqual(await fetchLocalFleet(paths, { fetch }), { kind: 'ok', merged: MERGED })
  })
  await t.test('200 的外層與內層錯誤形狀均拒絕', async () => {
    for (const value of [{ hello: 'world' }, { ...MERGED, peersError: undefined },
      { ...MERGED, machines: [{ ...MERGED.machines[0], state: 'bad' }] },
      { ...MERGED, machines: [{ ...MERGED.machines[0], payload: {} }] }]) {
      assert.match(reason(await fetchLocalFleet(paths, { fetch: serving(value) })), /不是 helm 的格式/u)
    }
  })
  await t.test('空清單與無 payload 的錯誤機器仍是合法資料', async () => {
    for (const value of [{ ...MERGED, machines: [] }, { ...MERGED, peersError: '讀不到', machines: [
      { name: 'peer', self: false, state: 'unreachable', ageMs: 0, lastOkAt: null, error: 'offline', payload: null },
    ] }]) assert.equal((await fetchLocalFleet(paths, { fetch: serving(value) })).kind, 'ok')
  })
  await t.test('非 200、非法 JSON、連線及串流錯誤不丟出', async () => {
    for (const status of [201, 302, 500]) {
      assert.match(reason(await fetchLocalFleet(paths, { fetch: async () => new Response('bad', { status }) })), new RegExp(String(status)))
    }
    assert.match(reason(await fetchLocalFleet(paths, { fetch: async () => new Response('<html>') })), /JSON/u)
    assert.match(reason(await fetchLocalFleet(paths, { fetch: async () => {
      throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') })
    } })), /ECONNREFUSED/u)
    assert.match(reason(await fetchLocalFleet(paths, { fetch: async () => new Response(new ReadableStream({
      start(c) { c.error(new Error('body failed')) },
    })) })), /body failed/u)
  })
  await t.test('上限按 byte 累計，不相信 content-length，超限取消串流', async () => {
    let cancelled = false
    let pulls = 0
    const fetch: Fetcher = async () => new Response(new ReadableStream({
      pull(c) { pulls++; c.enqueue(new Uint8Array(1024 * 1024)) },
      cancel() { cancelled = true },
    }), { headers: { 'content-length': '1' } })
    assert.match(reason(await fetchLocalFleet(paths, { fetch })), /超過/u)
    assert.ok(cancelled)
    assert.ok(pulls <= LOCAL_FLEET_MAX_BYTES / (1024 * 1024) + 2)
  })
  await t.test('剛好合併上限的合法 JSON 可接受', async () => {
    const raw = JSON.stringify(MERGED)
    const fetch: Fetcher = async () => new Response(raw + ' '.repeat(LOCAL_FLEET_MAX_BYTES - Buffer.byteLength(raw)))
    assert.equal((await fetchLocalFleet(paths, { fetch })).kind, 'ok')
  })
  await t.test('5 秒逾時涵蓋 headers 之後的 body 讀取', async () => {
    assert.equal(LOCAL_FLEET_TIMEOUT_MS, 5000)
    const start = Date.now()
    const keepAlive = setInterval(() => {}, 1000)
    try {
      const fetch: Fetcher = async (_url, init) => new Response(new ReadableStream({
        start(c) {
          init.signal!.addEventListener('abort', () => c.error(init.signal!.reason), { once: true })
        },
      }))
      assert.match(reason(await fetchLocalFleet(paths, { fetch })), /5000 ms/u)
      assert.ok(Date.now() - start >= 4500)
    } finally { clearInterval(keepAlive) }
  })
})
