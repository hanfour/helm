import { API_PATH } from './config.ts'

/** 與看板的重畫頻率一致。 */
export const POLL_MS = 5_000

/**
 * 多久沒收到 200 就算連不上。
 *
 * 兩個輪詢週期。一次逾時可能只是機器忙，兩次就不是了；而繼續畫上一份快照
 * 假裝一切正常，是這個專案不能犯的那種錯。
 */
export const STALE_MS = POLL_MS * 2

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

function ago(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000))
  if (s < 60) return s + ' 秒前'
  const m = Math.round(s / 60)
  if (m < 60) return m + ' 分鐘前'
  const h = Math.round(m / 60)
  return h < 24 ? h + ' 小時前' : Math.round(h / 24) + ' 天前'
}

function render(p) {
  document.getElementById('host').textContent = p.host
  const total = p.projects.reduce((n, x) => n + x.sessions.length, 0)
  document.getElementById('meta').textContent =
    p.projects.length + ' 個專案・' + total + ' 個 session'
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
  for (const proj of p.projects) {
    const rows = proj.sessions.map(function (s) {
      const cls = s.lifecycle === 'running' ? 'running' : s.lifecycle === 'crashed' ? 'crashed' : ''
      const low = s.confidence === 'low' ? ' low' : ''
      const what = s.live ? esc(s.live.toolName) + ': ' + esc(s.live.summary) : ''
      return '<div class="s ' + cls + low + '">' +
        '<span class="dot"></span><span class="name">' + esc(displayName(s)) + '</span>' +
        '<div class="sub">' + ago(s.updatedAt) + (what ? '　' + what : '') + '</div></div>'
    }).join('')
    parts.push('<div class="proj"><h2>' + esc(proj.name) + '</h2>' + rows + '</div>')
  }
  document.getElementById('body').innerHTML = parts.join('')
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
    const r = await fetch('${API_PATH}', { cache: 'no-store', signal: AbortSignal.timeout(POLL_MS) })
    if (r.ok) {
      render(await r.json())
      lastOk = Date.now()
      serverError = null
    } else {
      // helm 有回應，只是算不出這台機器的狀態，而它把原因寫進了 body。
      // 丟掉那個 body 會讓頁面走進與「連線被拒」完全相同的分支。
      serverError = reasonOf(await r.text(), r.status)
    }
  } catch (e) {
    // 連線被拒、逾時上限 POLL_MS、回應讀不動，三者都算沒收到。畫面留著舊內容，
    // 由 paintStaleness 負責說清楚那是舊的。
    serverError = null
  }
  paintStaleness()
}

function reasonOf(body, status) {
  const text = String(body).trim()
  return text === '' ? 'HTTP ' + status : text
}

tick()
setInterval(tick, POLL_MS)
// 與輪詢分開。合在一起的話「超過 10 秒」只會在每個輪詢點被評估，斷線橫幅的
// 實際落點是 15 秒而不是規格寫的 10 秒。
setInterval(paintStaleness, PAINT_MS)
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
  .proj { margin-bottom: 20px; }
  .proj h2 { font-size: 15px; margin: 0 0 6px; }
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
