# Podcast 發布工具（#197）

讀方綸節目的 RSS → 寫 `podcast/v1/show.json` 與版本化封面 `podcast/v1/cover-<SHA-256 前 16 碼>.<ext>` 到天氣同一個靜態站（`https://weather.fuchengone.com/`）。
手機只讀這個站上的靜態檔，不連任何第三方；RSS 只在伺服器端（GitHub Actions）讀，請求不帶任何使用者資料。

**這個 repo 不執行它**：程式由巡查同步到 `jonathan2170/fucheng-weather`，在那邊的 `publish.yml` 加一步（見 [SYNC.md](./SYNC.md)）。

**上線順序（兩個獨立開關）**：
1. 發布端：`config.json` 已填方綸 2026-12-02 給的 RSS 與四個平台連結（YouTube 是 YouTube Music，白名單因此多收 `music.youtube.com`）。
   照 SYNC.md 同步並加上 `publish.yml` 那一步後，**第一次排程就會連 RSS、發布 `podcast/v1/`**。這只是放上一個公開的靜態檔，App 還不會去讀它。
2. App 端：`src/podcast/config.ts` 的 `PODCAST_NETWORK_ENABLED` 目前是 `false`——瀏覽器不送出任何 Podcast 請求、首頁卡片不出現。
   方綸核定告知後另開 PR 改成 `true`（和告知改版同一個 PR），使用者才看得到卡片。
所以「發布成功」不等於「使用者看得到」；兩步都做完才算上線。

| 檔案 | 內容 |
|---|---|
| `config.json` | `rss_url` 與四個平台（`apple`、`spotify`、`youtube`、`kkbox`）的節目頁網址。**已填方綸 2026-12-02 給的連結**（`rss_url` 留空字串＝什麼都不輸出） |
| `config.ts` | 常數（大小上限、逾時、轉址次數、可連線主機 `FETCH_ALLOWED_HOSTS`）、設定檔驗證 |
| `rss.ts` | 最小 XML 解析器＋ RSS／iTunes 欄位擷取、去 HTML、截斷、單集長度、穩定 id |
| `publish.ts` | 抓取（只收 https 且主機核准、逐站檢查轉址、逾時、大小上限）、組檔、以 App 驗證器讀回、版本化封面＋單一提交點寫入 |
| `cli.ts` | 進入點；環境變數與結束碼見檔頭 |
| `../../src/podcast/show-file.ts` | 檔案格式與驗證器（App 與本工具共用同一份；不 import 任何東西） |

## 執行
```sh
PODCAST_OUT_DIR=./site node tools/podcast-publisher/cli.ts
```
- Node 22.18 起預設開啟型別剝除；更早的 22.x 加 `--experimental-strip-types`。沒有任何 npm 依賴（測試有檢查只 import `node:` 內建模組與本 repo 檔案）。
- `PODCAST_CONFIG`：設定檔路徑（預設本資料夾的 `config.json`）。
- 結束碼：`0` 已發布（舊封面清理失敗時多印一行 `WARN`），或 `rss_url` 是空字串（什麼都不輸出）；
  `1` 發布失敗（讓 Actions 標失敗）——通常上一版逐位元組不變（印「保留上一版」）；回滾用的刪除也失敗時改印「這次寫的檔沒能刪除：…」，部署端照 SYNC.md 還原 `podcast/v1/`；
  `2` 設定錯誤（含 RSS 主機不在 `FETCH_ALLOWED_HOSTS`、網址明寫連接埠），什麼都沒做、不連網。

## 輸出格式 `fucheng-podcast/1`
```json
{
  "schema": "fucheng-podcast/1",
  "generated_at": "2026-12-02T03:00:00.000Z",
  "show": { "title": "…", "description": "去 HTML，最多 200 字", "cover": { "file": "cover-0123456789abcdef.jpg", "sha256": "0123456789abcdef…", "bytes": 12345 } },
  "episodes": [{ "id": "16 位十六進位", "title": "…", "published": "ISO（UTC）", "duration_s": 1530, "summary": "去 HTML，最多 140 字" }],
  "platforms": { "apple": "https://podcasts.apple.com/…" }
}
```
- `episodes`：最新 30 集，新到舊；`pubDate` 必須是存在的曆日而且帶時區（RFC 822 或 ISO 8601；2 月 30 日、缺時區的單集略過，不用 `Date.parse` 換算）；晚於發布時間（排程中）的集數先排除再取 30 集，App 也拒絕晚於 `generated_at` 的集數。`id` 是 guid（沒有就用音檔網址、連結）的 SHA-256 前 16 碼，標題改了也不變。沒有標題或發布時間的單集略過；長度解析不了為 `null`。
- `show.cover`：沒有 `itunes:image`（或 `<image><url>`）時為 `null`。封面只收 https 且主機核准、JPEG／PNG／WebP（看檔頭，不信副檔名或標頭）、上限 512 KB。
  檔名是 `cover-<SHA-256 前 16 碼>.<ext>`（版本化）。App 下載後比對大小、檔頭與 `sha256`，不同就不顯示。
- `platforms`：只輸出設定檔裡非空、而且通過白名單的平台（白名單在 `src/podcast/show-file.ts` 的 `PLATFORM_HOSTS`）。

## Fail closed
抓不到、HTTP 錯誤、轉到非 https 或未核准的主機（或明寫連接埠，含 `:443`）、超過大小、逾時、不是 UTF-8、XML 壞掉（DOCTYPE 內部子集或獨立的 `<!ENTITY` 宣告、第二個 DOCTYPE、不在開頭的 XML 宣告、`</ 名稱>`、註解內的 `--`、未宣告的實體、裸 `&`、重複屬性、不合法字元、XML 宣告的編碼不是 UTF-8、根元素外有 XML 空白以外的字元、PUBLIC 識別碼含不合法字元）、
沒有節目名稱、一集都沒有、封面不合、輸出驗證不過——任何一項都**不寫任何檔**（上一版的 `show.json` 與封面原封不動），結束碼 1。
所有內容先在記憶體組好並以 App 的驗證器讀回才開始寫。順序：新封面（新檔名，不覆蓋上一版的封面）→ `show.json`（同資料夾暫存檔＋rename，**唯一的提交點**）→ 刪掉不再引用的舊封面。
暫存檔名含隨機碼並以排他方式建立（`wx`，不截斷別人的檔、不跟隨符號連結），只回滾自己建立的暫存檔；既有的同名封面與上一版 `show.json` 先 `lstat`，符號連結（含失效的）不當作缺檔。
iTunes 與 `content:encoded` 欄位依命名空間 URI 辨識（不看前綴）；去 HTML 時 HTML 註解整段拿掉。錯誤訊息只寫錯誤種類與位置，不含 RSS 原文。
提交前失敗會刪掉這次新寫的封面；刪除成功時資料夾逐位元組回到上一版。**這個刪除也失敗時不吞掉**，錯誤列出留下的檔（CLI 不說「保留上一版」），部署端以 `restore.sh` 還原 `podcast/v1/`，還原失敗就不提交（SYNC.md）。
同名封面已存在但內容不同（受損）或讀不到時停止，不改寫它。提交後清理舊封面，但**保留上一版 `show.json` 引用的那一張**（託管端可能還快取著上一版清單），再下一次發布才刪；
清理失敗只回報 `WARN`，不算發布失敗。只刪自己的暫存檔與這一版、上一版都不再引用的封面，不碰資料夾裡其他檔案。
抓取時提前離開回應（轉址、HTTP 錯誤、宣告過大）都會取消本文，結束時中止請求。

## 測試
`npx vitest run tests/podcast-publisher`（合成 RSS：CDATA、實體、缺欄、超長、惡意連結與標籤、非 https、未核准主機、超大檔、逾時、轉址、XML 嚴格規則、平方級輸入、寫入失敗逐位元組比對、fail closed、CLI 結束碼、沒有金鑰與個資）。
