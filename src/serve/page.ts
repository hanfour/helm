import { FLEET_PATH, POLL_MS, STALE_MS } from './config.ts'

// 既有的測試從這裡 import 這兩個常數，re-export 讓那些測試不必跟著改。
export { POLL_MS, STALE_MS }

/**
 * 重畫橫幅的頻率，刻意與輪詢分開。
 *
 * 只在 `tick()` 尾端評估過期的話，「距離上一次 200 超過 STALE_MS」這個條件
 * 就只會在 t=5、10、15 秒這幾個點被檢查，橫幅的實際落點永遠是 15 秒，而規格
 * §15 判準 3 寫的是 10 秒。分開之後落點是 10 到 11 秒。
 */
export const PAINT_MS = 1_000

/**
 * 頁面的整段腳本，單獨一個字串。
 *
 * 抽出來是為了能測。原本整段 `render`／`esc`／`paintStaleness`／`tick` 從來
 * 沒有被執行過，測試只對輸出的 HTML 做字串比對 —— 而規格反覆強調的那件事
 * （拿不到資料時要說出來，不能繼續畫上一份快照）完全活在這段程式碼裡。
 * `page-script.test.ts` 用 `node:vm` 真的跑它。
 */
export const PAGE_SCRIPT = `
const POLL_MS = ${POLL_MS}
const STALE_MS = ${STALE_MS}
const PAINT_MS = ${PAINT_MS}
/** 與 \`src/render/sessions.ts\` 的 \`SHORT_ID\` 同一個數字，見 \`displayName\`。 */
const SHORT_ID = 8
let lastOk = 0
/** helm 回了非 200 時，它寫在 body 裡的原因。連不上時是 null。 */
let serverError = null
/**
 * 手上這份看板，與收到它的時刻。
 *
 * 時刻用 performance.now() 而不是 Date.now()：年齡是伺服器算好的 ageMs 加上
 * 這個值得出來的，而手機的牆鐘可能被使用者或系統調整，單調計時不會。
 */
let fleet = null
let receivedAt = 0
/** 每台機器的年齡元素。每秒只換它的文字，不重畫整個結構。 */
let ageSlots = []

/** 一段時間長度講成人話。吃的是差值，不是絕對時刻。 */
function since(ms) {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return s + ' 秒前'
  const m = Math.round(s / 60)
  if (m < 60) return m + ' 分鐘前'
  const h = Math.round(m / 60)
  return h < 24 ? h + ' 小時前' : Math.round(h / 24) + ' 天前'
}

function ago(at) { return since(Date.now() - at) }

function render(m) {
  const machines = m.machines
  document.getElementById('host').textContent =
    machines.length === 1 ? machines[0].name : machines.length + ' 台機器'
  let total = 0
  for (const machine of machines) {
    if (machine.payload === null) continue
    for (const proj of machine.payload.projects) total += proj.sessions.length
  }
  document.getElementById('meta').textContent = total + ' 個 session'

  const parts = []
  if (m.peersError) {
    parts.push('<div class="banner on">機器清單讀不動，這頁只列得出本機：' +
      esc(m.peersError) + '。跑 helm doctor 看細節。</div>')
  }
  for (let i = 0; i < machines.length; i++) parts.push(machineHtml(machines[i], i))
  document.getElementById('body').innerHTML = parts.join('')

  // innerHTML 換掉之後才抓得到新的元素。
  ageSlots = []
  for (let i = 0; i < machines.length; i++) {
    const el = document.getElementById('age-' + i)
    if (el) ageSlots.push({ el: el, machine: machines[i] })
  }
  paintAges()
}

function machineHtml(machine, i) {
  const head = '<section class="machine"><h2 class="mname">' + esc(machine.name) +
    '<span class="age" id="age-' + i + '"></span></h2>'
  if (machine.state === 'error') {
    // 那台醒著、helm 也在跑，只是算不出狀態。叫使用者去確認機器醒著是
    // 白跑一趟，所以這一句與下面那一句不能共用。
    return head + '<div class="banner on">' + esc(machine.error || '算不出這台機器的狀態') +
      '</div></section>'
  }
  if (machine.state === 'unreachable') {
    // error 是 null 的意思是「這一輪還沒問到」，不是「問不到」：沒人看頁面時
    // helm 不主動去打擾別台（規格 §3.3），所以隔一陣子再打開這一頁，手上那份
    // 一定是舊的，這次請求排了背景抓取但先用舊的回答。那台機器一路都是好的，
    // 叫使用者去搖它是白跑一趟，而且下一次輪詢畫面就自己好了。真的失敗過的話
    // 原因會在 error 裡（見 merge.ts 的 peerMachine）。
    if (!machine.error) {
      return head + '<div class="banner on">正在重新問這台機器，稍等幾秒它會自己更新。</div></section>'
    }
    // 年齡與最後成功的時刻寫在標題的 age 上，這裡只說下一步。
    return head + '<div class="banner on">確認那台機器醒著、在 tailnet 上，而且 helm serve 在跑。' +
      '（' + esc(machine.error) + '）</div></section>'
  }
  return head + payloadHtml(machine.payload) + '</section>'
}

function payloadHtml(p) {
  const parts = []
  if (p.adapterFailures.length > 0) {
    parts.push('<div class="banner on">有資料來源失敗了，下面列的不完整：' +
      p.adapterFailures.map(esc).join('；') + '</div>')
  }
  if (p.invalid > 0) {
    parts.push('<div class="banner on">' + p.invalid + ' 個 registry 檔讀不動，那些 session 判斷不出來。</div>')
  }
  if (p.prefsHealth && p.prefsHealth !== 'ok') {
    parts.push('<div class="banner on">偏好檔讀不動，釘選與隱藏都沒有生效，' +
      '這份清單可能與那台機器上的 helm status 不一致。</div>')
  }
  if (p.projects.length === 0) {
    // 「這台沒有 session」與「問不到這台」是兩件事，不能長得一樣。
    parts.push('<div class="empty">沒有 session。</div>')
  }
  for (const proj of p.projects) {
    const rows = proj.sessions.map(function (s) {
      const cls = s.lifecycle === 'running' ? 'running' : s.lifecycle === 'crashed' ? 'crashed' : ''
      const low = s.confidence === 'low' ? ' low' : ''
      const what = s.live ? esc(s.live.toolName) + ': ' + esc(s.live.summary) : ''
      return '<div class="s ' + cls + low + '">' +
        '<span class="dot"></span><span class="name">' + esc(displayName(s)) + '</span>' +
        '<div class="sub">' + ago(s.updatedAt) + (what ? '　' + what : '') + '</div></div>'
    }).join('')
    parts.push('<div class="proj"><h3>' + esc(proj.name) + '</h3>' + rows + '</div>')
  }
  return parts.join('')
}

/**
 * 年齡每秒重畫一次，結構不動。
 *
 * 伺服器算好的 ageMs 是它抓到那份資料時的年紀，加上這個頁面收到之後又過了
 * 多久，才是使用者現在看到的東西有多舊。整條路上只有兩個時鐘參與：伺服器
 * 自己的牆鐘算前半段，這個瀏覽器的單調計時算後半段。對方機器的時鐘與手機
 * 的牆鐘都不參與，所以兩台機器時間沒對準不會讓年齡變成負數或跳掉。
 */
function paintAges() {
  const extra = performance.now() - receivedAt
  for (const slot of ageSlots) {
    slot.el.textContent = ageLabel(slot.machine, extra)
    const stale = !slot.machine.self && slot.machine.state === 'ok' &&
      slot.machine.ageMs + extra > STALE_MS
    if (stale) slot.el.classList.add('stale')
    else slot.el.classList.remove('stale')
  }
}

function ageLabel(machine, extra) {
  // 本機每次請求即時算，標一個年齡只會讓人以為它也可能是舊的。
  if (machine.self) return ''
  if (machine.state === 'error') return '算不出來'
  if (machine.state === 'unreachable') {
    // 從沒成功過時兩種情況都說「還沒問到」，那是規格 §4.1 的最後一列：剛啟動
    // 還沒抓第一輪，與那台從加進來就沒回應過，使用者要做的事都是再等一下。
    if (machine.lastOkAt === null) return '還沒問到'
    // 有 error 才是真的問不到。沒有的話這一輪只是還沒回來，說「問不到」會讓
    // 一台一路都好的機器在畫面上被判死刑五秒。
    return (machine.error ? '問不到・最後成功 ' : '正在重新問・最後成功 ') + since(machine.ageMs + extra)
  }
  return since(machine.ageMs + extra)
}

/**
 * 已結束的 session 沒有 registry 檔，\`name\` 因此是空字串。終端機的
 * \`src/render/sessions.ts\` 遇到這種 session 一律顯示 session id 前 8 碼，
 * 這裡照同一個規則退回，不然畫面上只剩一個點，認不出是哪一個 session。
 */
function displayName(s) {
  return s.name === '' ? s.id.slice(0, SHORT_ID) : s.name
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  })
}

/**
 * 橫幅說的是三件不同的事，而它們的下一步不一樣：helm 答不出來、從來沒連上、
 * 曾經連上但斷了。把第一種說成第三種，等於在使用者面前把真正的原因換成三個
 * 都不對的建議。
 */
function paintStaleness() {
  const b = document.getElementById('banner')
  if (serverError !== null) {
    b.textContent = 'helm 答不出來：' + serverError
    b.classList.add('on')
    return
  }
  if (lastOk !== 0 && Date.now() - lastOk <= STALE_MS) { b.classList.remove('on'); return }
  b.textContent = lastOk === 0
    ? '連不上 helm。確認那台 Mac 醒著、在 tailnet 上，而且 helm serve 在跑。'
    : '連不上 helm，最後一次收到資料是 ' + ago(lastOk) + '。畫面上的內容從那時起就沒更新過。'
  b.classList.add('on')
}

async function tick() {
  try {
    const r = await fetch('${FLEET_PATH}', { cache: 'no-store', signal: AbortSignal.timeout(POLL_MS) })
    if (r.ok) {
      fleet = await r.json()
      receivedAt = performance.now()
      render(fleet)
      lastOk = Date.now()
      serverError = null
    } else {
      serverError = reasonOf(await r.text(), r.status)
    }
  } catch (e) {
    serverError = null
  }
  paintStaleness()
}

function reasonOf(body, status) {
  const text = String(body).trim()
  return text === '' ? 'HTTP ' + status : text
}

function paintTick() { paintAges(); paintStaleness() }

tick()
setInterval(tick, POLL_MS)
// 與輪詢分開。合在一起的話「超過 10 秒」只會在每個輪詢點被評估，斷線橫幅的
// 實際落點是 15 秒而不是規格寫的 10 秒；每台機器的年齡也會一次跳 5 秒。
setInterval(paintTick, PAINT_MS)
`

/**
 * 整個頁面，單一字串，沒有外部資源。
 *
 * P1 只求可用，版面留給 P3。這裡唯一不能省的是斷線顯示：手機離開 tailnet、
 * Mac 睡著、服務掛掉，三種情況都要說出來。
 */
export function renderPage(): string {
  return `<!doctype html>
<html lang="zh-Hant">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>helm</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif;
         margin: 0; padding: 16px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  .meta { color: #888; font-size: 13px; margin-bottom: 16px; }
  .banner { padding: 10px 12px; border-radius: 8px; margin-bottom: 16px;
            background: #ffe8e0; color: #8a2b00; display: none; }
  .banner.on { display: block; }
  .machine { margin-bottom: 28px; }
  .mname { font-size: 17px; margin: 0 0 10px; padding-bottom: 6px;
           border-bottom: 1px solid rgba(128,128,128,.3); }
  .age { font-weight: 400; font-size: 13px; color: #888; margin-left: 10px; }
  .age.stale { color: #8a2b00; }
  .empty { color: #888; font-size: 14px; }
  .proj { margin-bottom: 20px; }
  .proj h3 { font-size: 15px; margin: 0 0 6px; }
  .s { padding: 8px 0; border-top: 1px solid rgba(128,128,128,.25); }
  .s .name { font-weight: 600; }
  /*
   * 副標最多兩行。hook 把 summary 截到 200 字元，那在終端機是一行，在手機的
   * 螢幕寬度下會變成五行，一個 session 就吃掉半個畫面而看板要滑很久。
   * 兩行放得下「哪個工具、在做什麼」，其餘交給省略號。
   */
  .s .sub { color: #888; font-size: 13px;
            display: -webkit-box; -webkit-box-orient: vertical;
            -webkit-line-clamp: 2; line-clamp: 2; overflow: hidden; }
  .dot { display: inline-block; width: 9px; height: 9px; border-radius: 50%;
         margin-right: 6px; vertical-align: middle; background: #bbb; }
  .running .dot { background: #2e9e4f; }
  .crashed .dot { background: #d2402a; }
  .low { opacity: .65; }
</style>
<h1 id="host">helm</h1>
<div class="meta" id="meta"></div>
<div class="banner" id="banner"></div>
<div id="body"></div>
<script>${PAGE_SCRIPT}</script>
</html>
`
}
