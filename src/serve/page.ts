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
  .s .sub { color: #888; font-size: 13px; }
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
<script>
const POLL_MS = ${POLL_MS}
const STALE_MS = ${STALE_MS}
let lastOk = 0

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
  for (const proj of p.projects) {
    const rows = proj.sessions.map(function (s) {
      const cls = s.lifecycle === 'running' ? 'running' : s.lifecycle === 'crashed' ? 'crashed' : ''
      const low = s.confidence === 'low' ? ' low' : ''
      const what = s.live ? esc(s.live.toolName) + ': ' + esc(s.live.summary) : ''
      return '<div class="s ' + cls + low + '">' +
        '<span class="dot"></span><span class="name">' + esc(s.name) + '</span>' +
        '<div class="sub">' + ago(s.updatedAt) + (what ? '　' + what : '') + '</div></div>'
    }).join('')
    parts.push('<div class="proj"><h2>' + esc(proj.name) + '</h2>' + rows + '</div>')
  }
  document.getElementById('body').innerHTML = parts.join('')
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]
  })
}

function paintStaleness() {
  const b = document.getElementById('banner')
  if (lastOk !== 0 && Date.now() - lastOk <= STALE_MS) { b.classList.remove('on'); return }
  b.textContent = lastOk === 0
    ? '連不上 helm。確認那台 Mac 醒著、在 tailnet 上，而且 helm serve 在跑。'
    : '連不上 helm，最後一次收到資料是 ' + ago(lastOk) + '。畫面上的內容從那時起就沒更新過。'
  b.classList.add('on')
}

async function tick() {
  try {
    const r = await fetch('${API_PATH}', { cache: 'no-store', signal: AbortSignal.timeout(POLL_MS) })
    if (!r.ok) throw new Error(String(r.status))
    render(await r.json())
    lastOk = Date.now()
  } catch (e) {
    // 連線被拒、逾時上限 POLL_MS、回非 200，三者都算沒收到。畫面留著舊內容，
    // 由 paintStaleness 負責說清楚那是舊的。
  }
  paintStaleness()
}

tick()
setInterval(tick, POLL_MS)
</script>
</html>
`
}
