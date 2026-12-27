# 同步紀錄

來源：jonathan2170/fucheng-life @ 86bf034ab8d3265cfee6ff271ac50ac1ad5d78e3（life #196 氣候 Maximum／Minimum 視為月平均＋寫入鎖（#174）；本次更新 cli／climate／config／FIELD-MAP，新增 lock.ts，其餘檔案比對後無差異）

2026-12-27 加「未來一週提醒」：來源 fucheng-life @ 70a5442fb58bbf3e2f21ea36d695a876335d0c4b（分支 `claude/weather-care`），新增 `outlook.ts` 兩個檔，更新 cli／config／publish／FIELD-MAP。

2026-12-27 再同步 `src/weather/outlook.ts` 與 `tools/weather-publisher/outlook.ts`（只有註解不同）：來源 fucheng-life @ e9c12afd703b1e9cc75db03c4fa5c634d1d54608（#361）。只改 App 與推播用的講法和提醒規則；讀檔與檢查的部分沒變，發布出來的檔案一樣。

下列檔案自來源複製，只改了相對 import 的副檔名（補 `.ts`）。來源更新時以同樣方式重新複製，並更新本表。

| 檔案 | 來源 SHA-256（未改副檔名前） |
|---|---|
| `tools/weather-publisher/cli.ts` | `e23d5d4511ba993a…` |
| `tools/weather-publisher/build.ts` | `b9863c6a7fe065d2…` |
| `tools/weather-publisher/climate.ts` | `950e16c6c9b832d8…` |
| `tools/weather-publisher/config.ts` | `677e7dea681c46cc…` |
| `tools/weather-publisher/cwa.ts` | `548886618ed4073f…` |
| `tools/weather-publisher/publish.ts` | `94a9b00561426e34…` |
| `tools/weather-publisher/FIELD-MAP.md` | `ebc01645e7c649b1…` |
| `tools/weather-publisher/MIGRATION.md` | `75d939d694c94bf1…` |
| `tools/weather-publisher/README.md` | `d6aa5576ae6e907a…` |
| `src/weather/config.ts` | `d3632d09f9e53452…` |
| `src/weather/county-file.ts` | `c9499da0a436c271…` |
| `src/weather/climate-normals.ts` | `9d44ba38773aa93a…` |
| `src/weather/regions-data.json` | `45541a473d410fae…` |
| `tools/weather-publisher/outlook.ts` | `21e2b2426681d52a…` |
| `src/weather/outlook.ts` | `bc1470d1dd6213c4…` |

## Podcast（life #197／#201）

來源：jonathan2170/fucheng-life @ 78ff266edf0876581b42bfb87b5c197a1e2aed11（life #201 合併：Podcast 首頁卡片與發布工具）。下列檔案**逐位元組照搬、路徑相同**（四個 `.ts` 的 import 本來就帶 `.ts`，
不用改）；`show-file.ts` 是 App 讀檔用的同一個驗證器，兩邊必須逐字相同，App 那邊改了就要重新同步。`tests/podcast-publisher/*` 留在 fucheng-life（Vitest），這裡沒有測試執行器。

| 檔案 | 來源 SHA-256 |
|---|---|
| `tools/podcast-publisher/config.json` | `22fed6015ae47216…` |
| `tools/podcast-publisher/config.ts` | `c4292acf11a49911…` |
| `tools/podcast-publisher/rss.ts` | `d26cb059656039d2…` |
| `tools/podcast-publisher/publish.ts` | `a91830dfb187c002…` |
| `tools/podcast-publisher/cli.ts` | `802417752ddbb28c…` |
| `tools/podcast-publisher/restore.sh` | `d38c9be8f5f9d4a6…` |
| `tools/podcast-publisher/README.md` | `966aa390c0426901…` |
| `src/podcast/show-file.ts` | `8de21e92435d723f…` |

`publish.yml` 依 life `tools/podcast-publisher/SYNC.md` 第 2 節加了三步（Podcast、失敗時還原、失敗時標紅），另外兩處照這個 repo 的發布方式調整：
- `site/` 是 `git archive` 解出來的，不是 git 倉庫；`restore.sh` 要和「上一個提交」比對，所以 Podcast 之前先在 `site/` 建一個**只在這次執行裡**的提交（`base`），
  還原時在 `site/` 裡執行 `restore.sh podcast/v1/`（只還原 `podcast/v1/`，這次的天氣檔不受影響）。
- 發布步驟先刪掉那個本機提交（`rm -rf .git`）再 `git init`：site 分支照舊只有一個 commit。
- Podcast 失敗不擋天氣檔：還原成功就照常發布（Podcast 維持上一版）、最後一步把這次執行標紅；**還原失敗＝那一步失敗，整個工作停止、這次不發布**。
- 只連 `podcast.fuchengone.com`（`config.ts` 的 `FETCH_ALLOWED_HOSTS`），不用任何 secret。App 端開關 `PODCAST_NETWORK_ENABLED` 在 fucheng-life 仍是 `false`：發布成功不等於使用者看得到。

