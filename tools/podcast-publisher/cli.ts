// Podcast 發布工具進入點（#197）。由 fucheng-weather 的 publish.yml 呼叫（見 SYNC.md；本 repo 不啟用任何排程）。
//
// 執行：node tools/podcast-publisher/cli.ts（Node 22.18 起預設開啟型別剝除；更早的 22.x 加 --experimental-strip-types）
// 環境變數：PODCAST_CONFIG（設定檔路徑，預設本資料夾的 config.json）、PODCAST_OUT_DIR（輸出資料夾＝網站根目錄，預設 ./out）
// 結束碼：0 已發布（含「已發布、但舊封面清理失敗／認不出上一版而全部保留」——新版已一致，只多留舊檔，會印 WARN），或設定全空（什麼都不輸出）；
//        1 發布失敗（讓 Actions 標失敗）：通常上一版逐位元組不變；回滾也失敗時印出留下的檔（不說「保留上一版」），
//          部署端照 SYNC.md 還原 podcast/v1/ 再提交；2 設定錯誤，什麼都沒做、不連網。

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ENV_CONFIG, ENV_OUT_DIR, OUTPUT_SUBDIR, PublisherError, parseConfig, type PodcastConfig } from './config.ts';
import { runPublish, type FetchLike, type PublishFs } from './publish.ts';

export interface CliDeps {
  fetchImpl?: FetchLike;
  /** 測試用：核准主機（預設 FETCH_ALLOWED_HOSTS） */
  allowedHosts?: readonly string[];
  /** 測試用：模擬檔案系統錯誤 */
  fs?: Partial<PublishFs>;
  now?: () => Date;
  log?: (line: string) => void;
}

const DEFAULT_CONFIG = fileURLToPath(new URL('./config.json', import.meta.url));

export async function main(env: Record<string, string | undefined>, deps: CliDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => console.error(line));
  let config: PodcastConfig;
  try {
    config = parseConfig(await readFile(env[ENV_CONFIG] || DEFAULT_CONFIG, 'utf8'), deps.allowedHosts);
  } catch (error) {
    log(`設定錯誤：${error instanceof PublisherError ? error.message : `讀不到設定檔（${error instanceof Error ? error.name : 'unknown'}）`}，沒有執行任何動作。`);
    return 2;
  }
  const outDir = path.resolve(env[ENV_OUT_DIR] || 'out');
  try {
    const result = await runPublish({ config, outDir, fetchImpl: deps.fetchImpl, now: deps.now, allowedHosts: deps.allowedHosts, fs: deps.fs });
    if (result.status === 'skipped') {
      log('尚未設定 rss_url，沒有輸出任何檔案。');
      return 0;
    }
    if (result.cleanup.status === 'failed') log(`WARN 新版已發布；${result.cleanup.message}（只多留不再引用的舊封面，下次發布會再清）`);
    if (result.cleanup.status === 'retained') log(`WARN 新版已發布；${result.cleanup.message}（認不出上一版引用哪一張封面，刻意不刪；請人工檢查 ${OUTPUT_SUBDIR}/）`);
    log(`OK   ${OUTPUT_SUBDIR}/show.json generated_at=${result.file.generated_at} 集數=${result.file.episodes.length} 平台=${Object.keys(result.file.platforms).join(',') || '無'} 封面=${result.file.show.cover?.file ?? '無'}`);
    return 0;
  } catch (error) {
    const known = error instanceof PublisherError;
    const message = known ? error.message : `未預期的錯誤（${error instanceof Error ? error.name : 'unknown'}）`;
    if (known && error.residue.length > 0) {
      // 回滾沒做完：不能說「保留上一版」。show.json 沒被換掉，但資料夾裡留下這次寫的檔
      log(`FAIL ${error.category}：${message}；上一版的 show.json 沒被換掉，但這次寫的檔沒能刪除：${error.residue.join('、')}（${OUTPUT_SUBDIR}/ 有未提交的變更，這次部署要還原它，見 SYNC.md）`);
    } else {
      log(`FAIL ${known ? error.category : 'internal'}：${message}（保留上一版）`);
    }
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.env).then((code) => process.exit(code));
}
