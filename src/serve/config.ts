/**
 * `helm serve` 聽的 port。
 *
 * 沒有特別理由選 7391，只是確認過不與本機既有服務衝突。定義在這裡是為了讓
 * serve、install 與 doctor 讀同一個值：三處各自寫死的話，改 port 會產生一個
 * 「服務在跑、檢查全綠、手機連不上」的狀態，而那是這個專案最熟悉的失敗方式。
 */
export const HELM_SERVE_PORT = 7391

export const API_PATH = '/api/sessions'
