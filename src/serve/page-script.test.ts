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
  /** 掛在 PAINT_MS 那個 interval 上的實際函式：同時重畫年齡與斷線橫幅。 */
  paintTick: () => void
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
    // id 是 render 自己寫進 DOM 的 age-<i> 之類的話，這裡才是真的 DOM 行為：
    // 沒有的話就建一個，不是回 undefined。
    document: { getElementById: (id: string) => (els[id] ??= element()) },
    // 只用到 Date.now()，換成一個測試推得動的時鐘。
    Date: { now: () => clock.now },
    // 頁面用單調計時算「收到這份之後過了多久」，牆鐘被調整時年齡不會跳。
    performance: { now: () => clock.now },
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
    paintTick: ctx['paintTick'] as () => void,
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

/** 一台機器，預設是本機而且一切正常。 */
function machine(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'H4',
    self: true,
    state: 'ok',
    ageMs: 0,
    lastOkAt: START,
    error: null,
    payload: payload(),
    ...over,
  }
}

/** 頁面現在吃的那一層。 */
function fleet(
  machines: readonly Record<string, unknown>[] = [machine()],
  peersError: string | null = null,
): Record<string, unknown> {
  return { generatedAt: START, machines: [...machines], peersError }
}

test('收到 200 之後畫出內容，而且不顯示橫幅', async () => {
  const h = boot(ok(fleet()))
  await flush()
  assert.equal(on(h), false, h.banner.textContent)
  assert.equal(h.els['host']?.textContent, 'H4')
  assert.ok(h.body.innerHTML.includes('proj-01'), h.body.innerHTML)
  assert.ok(h.body.innerHTML.includes('npm test'), h.body.innerHTML)
})

test('連續收不到超過門檻就顯示橫幅，並說出最後一次是什麼時候', async () => {
  const h = boot(ok(fleet()))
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
  const h = boot(ok(fleet()))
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
  const h = boot(ok(fleet()))
  await flush()
  assert.deepEqual(h.timeouts, [POLL_MS])
  await h.tick()
  assert.deepEqual(h.timeouts, [POLL_MS, POLL_MS])
})

test('paintStaleness 有自己的 interval，不是掛在輪詢上', async () => {
  const h = boot(ok(fleet()))
  await flush()
  // 這個 interval 掛的是 paintTick，它同時重畫年齡與斷線橫幅，paintStaleness
  // 是其中一半。與輪詢分開才是這條測試原本要守的事。
  const paint = h.timers.find((x) => x.fn === h.paintTick)
  assert.notEqual(paint, undefined, 'paintStaleness 必須獨立於輪詢')
  assert.equal(paint?.ms, PAINT_MS)
  assert.ok(h.timers.some((x) => x.fn === h.tick && x.ms === POLL_MS), '輪詢本身也要在')
})

test('helm 回 500 時橫幅說的是 helm 給的原因，不是「確認那台 Mac 醒著」', async () => {
  // Mac 醒著、在 tailnet 上、helm serve 也在跑，只是 ~/.claude/projects 讀不到。
  // helm 知道原因、也把它送到了手機上，最後一步不能把它換成三個都不對的下一步。
  const h = boot(ok(fleet()))
  await flush()
  h.respond(fiveHundred('helm 算不出這台機器的狀態：EACCES /Users/x/.claude/projects'))
  await h.tick()
  assert.equal(on(h), true)
  assert.match(h.banner.textContent, /EACCES/)
  assert.doesNotMatch(h.banner.textContent, /醒著/, h.banner.textContent)
})

test('500 之後又恢復 200，橫幅要收掉', async () => {
  const h = boot(ok(fleet()))
  await flush()
  h.respond(fiveHundred('磁碟壞了'))
  await h.tick()
  assert.equal(on(h), true)
  h.respond(ok(fleet()))
  await h.tick()
  assert.equal(on(h), false, h.banner.textContent)
})

test('500 的 body 是空的時候退回狀態碼，不是一個空句子', async () => {
  const h = boot(ok(fleet()))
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
  const h = boot(ok(fleet()))
  await flush()
  const drawn = h.body.innerHTML
  h.respond(REFUSED)
  await advance(h, 0, STALE_MS + PAINT_MS)
  assert.equal(h.body.innerHTML, drawn, '空清單會被讀成「這台沒有 session」')
  assert.equal(on(h), true)
})

test('esc 跳脫 &、<、>、雙引號與單引號', () => {
  const h = boot(ok(fleet()))
  assert.equal(h.esc('<b>&"\'</b>'), '&lt;b&gt;&amp;&quot;&#39;&lt;/b&gt;')
  assert.equal(h.esc(''), '')
})

test('name 是空字串時退回顯示 session id 前 8 碼', async () => {
  // 已結束的 session 沒有 registry 檔，name 因此是空字串。與
  // src/render/sessions.ts 的終端機規則一致：退回 id 前 8 碼，不是留白。
  const h = boot(ok(fleet()))
  assert.equal(h.displayName({ id: 'afa12e56789', name: '' }), 'afa12e56')
})

test('name 有值時照樣顯示 name，不會被 id 蓋掉', async () => {
  const h = boot(ok(fleet()))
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
  const h = boot(ok(fleet([machine({ payload: p })])))
  await flush()
  assert.ok(h.body.innerHTML.includes('afa12e56'), h.body.innerHTML)
  assert.ok(!h.body.innerHTML.includes('class="name"></span>'), h.body.innerHTML)
})

test('session 名帶標籤時不會變成頁面上的元素', async () => {
  const p = payload()
  const projects = p['projects'] as Array<{ sessions: Array<Record<string, unknown>> }>
  const session = projects[0]?.sessions[0]
  if (session !== undefined) session['name'] = '<img src=x onerror=alert(1)>'
  const h = boot(ok(fleet([machine({ payload: p })])))
  await flush()
  assert.equal(h.body.innerHTML.includes('<img'), false, h.body.innerHTML)
  assert.ok(h.body.innerHTML.includes('&lt;img'), h.body.innerHTML)
})

test('偏好檔壞掉時頁面說出來 —— 手機是最沒辦法回頭查證的那一個', async () => {
  const h = boot(ok(fleet([machine({ payload: payload({ prefsHealth: 'quarantined' }) })])))
  await flush()
  assert.match(h.body.innerHTML, /偏好檔/)
  assert.match(h.body.innerHTML, /釘選/)
})

test('偏好檔正常時不顯示那個橫幅', async () => {
  const h = boot(ok(fleet()))
  await flush()
  assert.doesNotMatch(h.body.innerHTML, /偏好檔/)
})

test('adapter 失敗與讀不動的 registry 檔照樣會說出來', async () => {
  const h = boot(ok(fleet([machine({ payload: payload({ adapterFailures: ['codex: EACCES'], invalid: 2 }) })])))
  await flush()
  assert.match(h.body.innerHTML, /codex: EACCES/)
  assert.match(h.body.innerHTML, /2 個 registry/)
})

test('兩台機器各自成一組，順序照伺服器給的', async () => {
  const h = boot(ok(fleet([
    machine(),
    machine({ name: 'mac-mini', self: false, ageMs: 3_000, payload: payload({ host: 'mac-mini' }) }),
  ])))
  await flush()
  assert.match(h.body.innerHTML, /H4[\s\S]*mac-mini/)
  assert.equal(h.els['host']?.textContent, '2 台機器')
})

test('遠端那一組標得出資料多舊，本機那一組不標', async () => {
  const h = boot(ok(fleet([
    machine(),
    machine({ name: 'mac-mini', self: false, ageMs: 3_000, payload: payload({ host: 'mac-mini' }) }),
  ])))
  await flush()
  // 本機是每次請求即時算的，標一個年齡只會讓人以為它也可能是舊的。
  assert.equal(h.els['age-0']?.textContent, '')
  assert.equal(h.els['age-1']?.textContent, '3 秒前')
})

test('年齡自己會走，不必等下一次輪詢', async () => {
  const h = boot(ok(fleet([
    machine(),
    machine({ name: 'mac-mini', self: false, ageMs: 3_000, payload: payload({ host: 'mac-mini' }) }),
  ])))
  await flush()
  await advance(h, 0, 4_000)
  // 3 秒（伺服器抓到時的年紀）加上 4 秒（頁面收到之後過的時間）。
  assert.equal(h.els['age-1']?.textContent, '7 秒前')
})

test('超過門檻的年齡標成警告樣式', async () => {
  const h = boot(ok(fleet([
    machine(),
    machine({ name: 'mac-mini', self: false, ageMs: STALE_MS + 1, payload: payload({ host: 'mac-mini' }) }),
  ])))
  await flush()
  assert.equal(h.els['age-1']?.classList.contains('stale'), true)
  assert.equal(h.els['age-0']?.classList.contains('stale'), false)
})

test('問不到的機器不顯示上一份清單', async () => {
  const h = boot(ok(fleet([
    machine(),
    machine({ name: 'mac-mini', self: false, state: 'unreachable', ageMs: 200_000, lastOkAt: START - 200_000, error: '連不上', payload: null }),
  ])))
  await flush()
  assert.match(h.els['age-1']?.textContent ?? '', /問不到/)
  assert.match(h.els['age-1']?.textContent ?? '', /最後成功/)
  assert.match(h.body.innerHTML, /helm serve 在跑/)
})

test('從沒問到過的機器說的是還沒問到，不是最後成功', async () => {
  const h = boot(ok(fleet([
    machine(),
    machine({ name: 'mac-mini', self: false, state: 'unreachable', ageMs: 0, lastOkAt: null, error: null, payload: null }),
  ])))
  await flush()
  assert.equal(h.els['age-1']?.textContent, '還沒問到')
})

test('對方算不出來時說的是它的原因，不是叫人去確認機器醒著', async () => {
  const h = boot(ok(fleet([
    machine(),
    machine({ name: 'mac-mini', self: false, state: 'error', error: '回了 HTTP 500', payload: null }),
  ])))
  await flush()
  // 那台醒著、helm 也在跑，叫使用者去搖它是白跑一趟。
  assert.match(h.body.innerHTML, /HTTP 500/)
  assert.equal(/helm serve 在跑/.test(h.body.innerHTML), false)
})

test('本機算不出來時另一台照樣顯示', async () => {
  const h = boot(ok(fleet([
    machine({ state: 'error', error: 'collectStatus 丟了例外', payload: null }),
    machine({ name: 'mac-mini', self: false, payload: payload({ host: 'mac-mini' }) }),
  ])))
  await flush()
  assert.match(h.body.innerHTML, /collectStatus/)
  assert.match(h.body.innerHTML, /proj/)
})

test('沒有 session 的機器說得出來，與問不到長得不一樣', async () => {
  const h = boot(ok(fleet([machine({ payload: payload({ projects: [] }) })])))
  await flush()
  assert.match(h.body.innerHTML, /沒有 session/)
  assert.equal(/helm serve 在跑/.test(h.body.innerHTML), false)
})

test('機器清單讀不動時說出原因，本機那一組照樣畫', async () => {
  const h = boot(ok(fleet([machine()], '第 2 筆的 address：不是 100.64.0.0/10 範圍內的 IPv4 位址')))
  await flush()
  assert.match(h.body.innerHTML, /第 2 筆/)
  assert.match(h.body.innerHTML, /proj/)
})

test('機器名裡的 HTML 被跳脫', async () => {
  // 這個名字來自設定檔，而 peer 的專案名與 session 名來自另一台機器。
  const h = boot(ok(fleet([machine({ name: '<img src=x onerror=alert(1)>' })])))
  await flush()
  assert.equal(h.body.innerHTML.includes('<img'), false)
  assert.match(h.body.innerHTML, /&lt;img/)
})

/*
 * 四種畫面必須彼此分得開。
 *
 * 「正在問」是這一輪還沒問到（`error` 是 null），與「問不到」（真的觀察到失敗）
 * 是兩件事：規格 §3.3 說沒人看頁面時 helm 不去打擾別台，所以隔十分鐘再打開這
 * 一頁，手上那份一定是舊的，而那台機器可能一路都好好的。下面四條各驗一種畫面
 * 說了自己該說的話，而且沒有說到另外三種的話。
 */

/** 一台這一輪還沒問到的遠端機器，舊到已經超過放棄門檻。 */
function silent(over: Record<string, unknown> = {}): Record<string, unknown> {
  return machine({
    name: 'mac-mini',
    self: false,
    state: 'unreachable',
    ageMs: 600_000,
    lastOkAt: START - 600_000,
    error: null,
    payload: null,
    ...over,
  })
}

test('這一輪還沒問到時說的是正在重新問，不是問不到', async () => {
  // 隔十分鐘再打開頁面：這次請求排了背景抓取，但立刻用手上那份舊的回應，
  // 於是 state 是 unreachable 而 error 是 null。那台機器一路都是好的。
  const h = boot(ok(fleet([machine(), silent()])))
  await flush()
  assert.match(h.body.innerHTML, /正在重新問/)
  assert.equal(/確認那台機器醒著/.test(h.body.innerHTML), false, h.body.innerHTML)
  assert.equal(/沒有 session/.test(h.body.innerHTML), false, h.body.innerHTML)
  assert.match(h.els['age-1']?.textContent ?? '', /正在重新問・最後成功/)
  assert.equal(/問不到/.test(h.els['age-1']?.textContent ?? ''), false)
})

test('真的觀察到失敗時才說問不到，並帶上原因', async () => {
  const h = boot(ok(fleet([machine(), silent({ error: '超過 2000 ms 沒有回應' })])))
  await flush()
  assert.match(h.body.innerHTML, /確認那台機器醒著/)
  assert.match(h.body.innerHTML, /2000 ms/)
  assert.equal(/正在重新問/.test(h.body.innerHTML), false, h.body.innerHTML)
  assert.match(h.els['age-1']?.textContent ?? '', /問不到・最後成功/)
})

test('對方算不出來的畫面與上面兩種都不一樣', async () => {
  const h = boot(ok(fleet([
    machine(),
    machine({ name: 'mac-mini', self: false, state: 'error', error: '回了 HTTP 500：磁碟壞了', payload: null }),
  ])))
  await flush()
  assert.match(h.body.innerHTML, /磁碟壞了/)
  assert.equal(/確認那台機器醒著/.test(h.body.innerHTML), false, h.body.innerHTML)
  assert.equal(/正在重新問/.test(h.body.innerHTML), false, h.body.innerHTML)
  assert.equal(h.els['age-1']?.textContent, '算不出來')
})

test('問得到但沒有 session 的畫面與另外三種都不一樣', async () => {
  const h = boot(ok(fleet([
    machine(),
    machine({ name: 'mac-mini', self: false, ageMs: 1_000, payload: payload({ host: 'mac-mini', projects: [] }) }),
  ])))
  await flush()
  assert.match(h.body.innerHTML, /沒有 session/)
  assert.equal(/確認那台機器醒著/.test(h.body.innerHTML), false, h.body.innerHTML)
  assert.equal(/正在重新問/.test(h.body.innerHTML), false, h.body.innerHTML)
  assert.equal(/算不出來/.test(h.body.innerHTML), false, h.body.innerHTML)
  assert.equal(h.els['age-1']?.textContent, '1 秒前')
})
