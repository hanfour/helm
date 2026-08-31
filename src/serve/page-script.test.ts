import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { PAGE_SCRIPT, PAINT_MS, POLL_MS, STALE_MS } from './page.ts'

/**
 * 頁面腳本的行為測試。
 *
 * `page.test.ts` 全部是對輸出字串做比對，包括直接斷言原始碼字面的那種。整段
 * `render`／`esc`／`paintStaleness`／`tick` 從來沒有被執行過，而規格反覆強調
 * 的那件事（拿不到資料時要說出來，不能繼續畫上一份快照）完全活在這段程式碼
 * 裡。這裡用 `node:vm` 加一個 DOM stub 真的跑它。
 */

/** 一個看得出「有沒有 on」的元素。 */
interface StubElement {
  textContent: string
  innerHTML: string
  classList: { add: (c: string) => void; remove: (c: string) => void; contains: (c: string) => boolean }
}

function element(): StubElement {
  const classes = new Set<string>()
  return {
    textContent: '',
    innerHTML: '',
    classList: {
      add: (c) => { classes.add(c) },
      remove: (c) => { classes.delete(c) },
      contains: (c) => classes.has(c),
    },
  }
}

/** 一個真實的時刻。從 0 起算的話，`lastOk === 0`（從沒連上）就分不出來了。 */
const START = 1_786_000_000_000

interface Reply {
  ok: boolean
  status: number
  json: () => Promise<unknown>
  text: () => Promise<string>
}

type Responder = () => Reply

interface Harness {
  els: Record<string, StubElement>
  timers: Array<{ fn: () => unknown; ms: number }>
  /** 每次 fetch 拿到的 AbortSignal.timeout 參數。 */
  timeouts: number[]
  clock: { now: number }
  respond: (r: Responder) => void
  esc: (s: string) => string
  displayName: (s: { id: string; name: string }) => string
  paintStaleness: () => void
  tick: () => Promise<void>
  banner: StubElement
  body: StubElement
}

function ok(payload: unknown): Responder {
  return () => ({
    ok: true,
    status: 200,
    json: () => Promise.resolve(payload),
    text: () => Promise.resolve(''),
  })
}

function fiveHundred(reason: string): Responder {
  return () => ({
    ok: false,
    status: 500,
    json: () => Promise.reject(new Error('不是 JSON')),
    text: () => Promise.resolve(reason),
  })
}

const REFUSED: Responder = () => { throw new Error('ECONNREFUSED') }

function boot(initial: Responder): Harness {
  const els: Record<string, StubElement> = {
    host: element(), meta: element(), banner: element(), body: element(),
  }
  const timers: Array<{ fn: () => unknown; ms: number }> = []
  const timeouts: number[] = []
  const clock = { now: START }
  let responder = initial
  const ctx: Record<string, unknown> = {
    document: { getElementById: (id: string) => els[id] },
    // 只用到 Date.now()，換成一個測試推得動的時鐘。
    Date: { now: () => clock.now },
    setInterval: (fn: () => unknown, ms: number) => { timers.push({ fn, ms }); return timers.length },
    AbortSignal: { timeout: (ms: number) => { timeouts.push(ms); return null } },
    fetch: () => Promise.resolve().then(() => responder()),
  }
  runInNewContext(PAGE_SCRIPT, ctx)
  return {
    els,
    timers,
    timeouts,
    clock,
    respond: (r) => { responder = r },
    esc: ctx['esc'] as (s: string) => string,
    displayName: ctx['displayName'] as (s: { id: string; name: string }) => string,
    paintStaleness: ctx['paintStaleness'] as () => void,
    tick: ctx['tick'] as () => Promise<void>,
    banner: els['banner'] as StubElement,
    body: els['body'] as StubElement,
  }
}

/** 讓腳本載入時自己發的那一次 tick 跑完。 */
function flush(): Promise<void> {
  return new Promise((resolve) => { setImmediate(resolve) })
}

const on = (h: Harness): boolean => h.banner.classList.contains('on')

/** 照實際排程推進時間：每一格 1 秒，跑掉所有到期的 interval。 */
async function advance(h: Harness, fromElapsed: number, toElapsed: number): Promise<number | null> {
  let firstOn: number | null = null
  for (let e = fromElapsed + 1000; e <= toElapsed; e += 1000) {
    h.clock.now = START + e
    for (const timer of h.timers) {
      if (e % timer.ms === 0) await timer.fn()
    }
    if (firstOn === null && on(h)) firstOn = e
  }
  return firstOn
}

function payload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    host: 'H4',
    generatedAt: START,
    projects: [{
      name: 'proj',
      pinned: false,
      lastActivityMs: START,
      sessions: [{
        id: 'abc-123',
        name: 'proj-01',
        lifecycle: 'running',
        confidence: 'high',
        nativeStatus: 'busy',
        origin: 'interactive',
        updatedAt: START,
        live: { toolName: 'Bash', summary: 'npm test', ts: START },
        taskStatus: null,
      }],
    }],
    adapterFailures: [],
    invalid: 0,
    prefsHealth: 'ok',
    ...over,
  }
}

test('收到 200 之後畫出內容，而且不顯示橫幅', async () => {
  const h = boot(ok(payload()))
  await flush()
  assert.equal(on(h), false, h.banner.textContent)
  assert.equal(h.els['host']?.textContent, 'H4')
  assert.ok(h.body.innerHTML.includes('proj-01'), h.body.innerHTML)
  assert.ok(h.body.innerHTML.includes('npm test'), h.body.innerHTML)
})

test('連續收不到超過門檻就顯示橫幅，並說出最後一次是什麼時候', async () => {
  const h = boot(ok(payload()))
  await flush()
  h.respond(REFUSED)
  await advance(h, 0, STALE_MS + PAINT_MS)
  assert.equal(on(h), true)
  assert.match(h.banner.textContent, /連不上 helm/)
  assert.match(h.banner.textContent, /最後一次收到資料/)
})

test('斷線橫幅落在 10 到 11 秒，不是 15 秒（規格 §15 判準 3）', async () => {
  // 只在 tick 尾端評估過期的話，這個條件只會在 t=5、10、15 被檢查，實際落點
  // 永遠是 15 秒。這條測試是那個判準唯一的證據。
  const h = boot(ok(payload()))
  await flush()
  h.respond(REFUSED)
  const firstOn = await advance(h, 0, 20_000)
  assert.notEqual(firstOn, null, '20 秒內都沒顯示斷線')
  assert.ok((firstOn ?? 0) >= STALE_MS, `不該早於門檻：${String(firstOn)} ms`)
  assert.ok(
    (firstOn ?? 0) <= STALE_MS + PAINT_MS,
    `橫幅落在 ${String(firstOn)} ms，判準 3 要求兩個輪詢週期內`,
  )
  assert.ok((firstOn ?? 0) < POLL_MS * 3, '這正是只靠輪詢評估時的 15 秒落點')
})

test('每次 fetch 都設逾時上限，不會有一個永遠不回來的請求擋住判定', async () => {
  // 原本這件事是靠 `renderPage().includes('AbortSignal.timeout(POLL_MS)')`
  // 斷言的 —— 那條測的是原始碼的字面，不是行為。
  const h = boot(ok(payload()))
  await flush()
  assert.deepEqual(h.timeouts, [POLL_MS])
  await h.tick()
  assert.deepEqual(h.timeouts, [POLL_MS, POLL_MS])
})

test('paintStaleness 有自己的 interval，不是掛在輪詢上', async () => {
  const h = boot(ok(payload()))
  await flush()
  const paint = h.timers.find((x) => x.fn === h.paintStaleness)
  assert.notEqual(paint, undefined, 'paintStaleness 必須獨立於輪詢')
  assert.equal(paint?.ms, PAINT_MS)
  assert.ok(h.timers.some((x) => x.fn === h.tick && x.ms === POLL_MS), '輪詢本身也要在')
})

test('helm 回 500 時橫幅說的是 helm 給的原因，不是「確認那台 Mac 醒著」', async () => {
  // Mac 醒著、在 tailnet 上、helm serve 也在跑，只是 ~/.claude/projects 讀不到。
  // helm 知道原因、也把它送到了手機上，最後一步不能把它換成三個都不對的下一步。
  const h = boot(ok(payload()))
  await flush()
  h.respond(fiveHundred('helm 算不出這台機器的狀態：EACCES /Users/x/.claude/projects'))
  await h.tick()
  assert.equal(on(h), true)
  assert.match(h.banner.textContent, /EACCES/)
  assert.doesNotMatch(h.banner.textContent, /醒著/, h.banner.textContent)
})

test('500 之後又恢復 200，橫幅要收掉', async () => {
  const h = boot(ok(payload()))
  await flush()
  h.respond(fiveHundred('磁碟壞了'))
  await h.tick()
  assert.equal(on(h), true)
  h.respond(ok(payload()))
  await h.tick()
  assert.equal(on(h), false, h.banner.textContent)
})

test('500 的 body 是空的時候退回狀態碼，不是一個空句子', async () => {
  const h = boot(ok(payload()))
  await flush()
  h.respond(() => ({
    ok: false, status: 503, json: () => Promise.reject(new Error('x')), text: () => Promise.resolve('  '),
  }))
  await h.tick()
  assert.match(h.banner.textContent, /503/)
})

test('一次都沒連上時的文案，與曾經連上又斷掉的不同', async () => {
  const h = boot(REFUSED)
  await flush()
  assert.equal(on(h), true)
  assert.match(h.banner.textContent, /確認那台 Mac 醒著/)
  assert.doesNotMatch(h.banner.textContent, /最後一次收到資料/)
})

test('拿不到資料時不清空畫面，舊內容留著由橫幅說明', async () => {
  const h = boot(ok(payload()))
  await flush()
  const drawn = h.body.innerHTML
  h.respond(REFUSED)
  await advance(h, 0, STALE_MS + PAINT_MS)
  assert.equal(h.body.innerHTML, drawn, '空清單會被讀成「這台沒有 session」')
  assert.equal(on(h), true)
})

test('esc 跳脫 &、<、>、雙引號與單引號', () => {
  const h = boot(ok(payload()))
  assert.equal(h.esc('<b>&"\'</b>'), '&lt;b&gt;&amp;&quot;&#39;&lt;/b&gt;')
  assert.equal(h.esc(''), '')
})

test('name 是空字串時退回顯示 session id 前 8 碼', async () => {
  // 已結束的 session 沒有 registry 檔，name 因此是空字串。與
  // src/render/sessions.ts 的終端機規則一致：退回 id 前 8 碼，不是留白。
  const h = boot(ok(payload()))
  assert.equal(h.displayName({ id: 'afa12e56789', name: '' }), 'afa12e56')
})

test('name 有值時照樣顯示 name，不會被 id 蓋掉', async () => {
  const h = boot(ok(payload()))
  assert.equal(h.displayName({ id: 'afa12e56789', name: 'proj-01' }), 'proj-01')
})

test('已結束的 session 沒有 name 時，畫面上顯示的是 id 前 8 碼而不是空白', async () => {
  const p = payload()
  const projects = p['projects'] as Array<{ sessions: Array<Record<string, unknown>> }>
  const session = projects[0]?.sessions[0]
  if (session !== undefined) {
    session['name'] = ''
    session['id'] = 'afa12e56-dead-beef'
  }
  const h = boot(ok(p))
  await flush()
  assert.ok(h.body.innerHTML.includes('afa12e56'), h.body.innerHTML)
  assert.ok(!h.body.innerHTML.includes('class="name"></span>'), h.body.innerHTML)
})

test('session 名帶標籤時不會變成頁面上的元素', async () => {
  const p = payload()
  const projects = p['projects'] as Array<{ sessions: Array<Record<string, unknown>> }>
  const session = projects[0]?.sessions[0]
  if (session !== undefined) session['name'] = '<img src=x onerror=alert(1)>'
  const h = boot(ok(p))
  await flush()
  assert.equal(h.body.innerHTML.includes('<img'), false, h.body.innerHTML)
  assert.ok(h.body.innerHTML.includes('&lt;img'), h.body.innerHTML)
})

test('偏好檔壞掉時頁面說出來 —— 手機是最沒辦法回頭查證的那一個', async () => {
  const h = boot(ok(payload({ prefsHealth: 'quarantined' })))
  await flush()
  assert.match(h.body.innerHTML, /偏好檔/)
  assert.match(h.body.innerHTML, /釘選/)
})

test('偏好檔正常時不顯示那個橫幅', async () => {
  const h = boot(ok(payload()))
  await flush()
  assert.doesNotMatch(h.body.innerHTML, /偏好檔/)
})

test('adapter 失敗與讀不動的 registry 檔照樣會說出來', async () => {
  const h = boot(ok(payload({ adapterFailures: ['codex: EACCES'], invalid: 2 })))
  await flush()
  assert.match(h.body.innerHTML, /codex: EACCES/)
  assert.match(h.body.innerHTML, /2 個 registry/)
})
