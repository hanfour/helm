/**
 * `helm serve` 聽的 port。
 *
 * 沒有特別理由選 7391，只是確認過不與本機既有服務衝突。定義在這裡是為了讓
 * serve、install 與 doctor 讀同一個值：三處各自寫死的話，改 port 會產生一個
 * 「服務在跑、檢查全綠、手機連不上」的狀態，而那是這個專案最熟悉的失敗方式。
 */
export const HELM_SERVE_PORT = 7391

/** 一台機器自己的狀態。機器之間只問這條，所以它不會再往外問任何人。 */
export const API_PATH = '/api/sessions'

/**
 * 合併後的多機看板，只給頁面用。
 *
 * 與 `API_PATH` 分開是為了讓遞迴在結構上不存在：每台都是聚合器，兩邊問的
 * 若是同一條路徑，A 問 B 時 B 為了回答又去問 A，就轉不出來。
 */
export const FLEET_PATH = '/api/fleet'

/** 頁面問一次的間隔，與看板的重畫頻率一致。 */
export const POLL_MS = 5_000

/**
 * 多久沒收到新資料就不算即時。
 *
 * 兩個輪詢週期。一次逾時可能只是機器忙，兩次就不是了。頁面對 helm 本身
 * （斷線橫幅）與對每一台 peer（年齡標成警告）用同一個門檻，因為理由相同。
 */
export const STALE_MS = POLL_MS * 2

/**
 * 一台機器的資料舊到這個程度就不再顯示內容，改說「問不到」。
 *
 * 依據是 session 狀態的變化速度：一分鐘足夠讓一個 turn 跑完並停下來，超過
 * 就可能整組都是錯的。標著「12 秒前」的清單沒有說謊，它只是舊；清空的意義
 * 是這份資料舊到不能再當參考。
 */
export const PEER_ABANDON_MS = 60_000

/**
 * 問一台機器的逾時。
 *
 * 2026-09-01 實測 h4 到 mac-mini：Tailscale 直連 13 ms，ICMP 往返平均
 * 20.2 ms、最大 27.2 ms，加上對方算一次 `collectStatus` 的 21 到 46 ms，
 * 正常的端到端往返是 41 到 73 ms。久沒通訊會退回 DERP 中繼（60 到 73 ms
 * 的往返），所以門檻照中繼抓。2 秒對最壞情況有 27 倍餘裕，也遠小於 5 秒的
 * 輪詢週期，請求不會彼此堆疊。逾時的用途是防止卡住，不是掐延遲。
 */
export const PEER_TIMEOUT_MS = 2_000

/**
 * 一台機器的回應最多收這麼多。
 *
 * 2026-09-01 實測這台機器的一份 payload 是 5,261 bytes（5 個專案、21 個
 * session）。4 MB 是它的 800 倍，正常情況碰不到，而一個壞掉或被入侵的 peer
 * 不該能靠一份無限長的回應吃光 helm 的記憶體。
 */
export const PEER_MAX_BYTES = 4 * 1024 * 1024

/** CLI 總逾時，涵蓋連線、wait=1 最多等 2 秒，以及讀完 body。 */
export const LOCAL_FLEET_TIMEOUT_MS = 5_000

/** 多台合併的總量上限，不能沿用單台的 PEER_MAX_BYTES。 */
export const LOCAL_FLEET_MAX_BYTES = PEER_MAX_BYTES * 8
