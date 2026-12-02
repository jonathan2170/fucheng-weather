// Podcast 發布工具的常數與設定檔（#197）。
//
// 只在伺服器端（GitHub Actions）執行：讀方綸節目的 RSS → 寫 podcast/v1/show.json 與封面到天氣同一個靜態站。
// 手機只讀這個站上的靜態檔，不連任何第三方；RSS 請求不帶任何使用者資料。
// 本資料夾沒有任何 npm 依賴，用 Node 22 型別剝除直接執行（import 帶 .ts 副檔名，只用可剝除的語法）。

import { PLATFORM_IDS, hasExplicitPort, isPlainHttpsUrl, platformUrl, type PlatformId } from '../../src/podcast/show-file.ts';

/** 輸出位置：{輸出資料夾}/podcast/v1/ 對應 https://weather.fuchengone.com/podcast/v1/ */
export const OUTPUT_SUBDIR = 'podcast/v1';
export const SHOW_FILE = 'show.json';

/** RSS 大小上限（長壽節目的完整 RSS 可能好幾 MB） */
export const MAX_RSS_BYTES = 8 * 1024 * 1024;
/** 單一請求逾時 */
export const REQUEST_TIMEOUT_MS = 20_000;
/** 最多跟幾次轉址（每一站都必須是 https） */
export const MAX_REDIRECTS = 5;
/** XML 巢狀深度上限（RSS 正常只有 4–5 層） */
export const MAX_XML_DEPTH = 64;
/** XML 元素數上限 */
export const MAX_XML_ELEMENTS = 200_000;

/**
 * 發布工具可以連線的主機（RSS、封面、每一站轉址都要完全相同才連；不接受子網域、IP 位址或連接埠）。
 * 方綸的節目 RSS、封面與音檔都放在自己的網域 podcast.fuchengone.com（2026-12-02）。
 * 只限 https 不夠：RSS 裡的封面網址或轉址若指向執行器可達的內部 https 服務，工具會去抓並把圖發布出去；
 * 所以發出任何請求之前先比對這份清單。要加主機須改這裡並經審查。
 */
export const FETCH_ALLOWED_HOSTS: readonly string[] = ['podcast.fuchengone.com'];

export const ENV_CONFIG = 'PODCAST_CONFIG';
export const ENV_OUT_DIR = 'PODCAST_OUT_DIR';

export type FailureCategory = 'config' | 'network' | 'http' | 'format' | 'write';

export class PublisherError extends Error {
  readonly category: FailureCategory;
  /**
   * 失敗後沒能刪掉的、這次自己寫的檔（相對於 podcast/v1/）。空陣列＝資料夾逐位元組回到上一版；
   * 不是空的＝上一版的 show.json 沒被換掉，但資料夾裡多了這些未提交的檔，該次部署要排除 podcast/v1/ 的變更（見 SYNC.md）。
   */
  readonly residue: readonly string[];
  constructor(category: FailureCategory, message: string, residue: readonly string[] = []) {
    super(message);
    this.name = 'PublisherError';
    this.category = category;
    this.residue = residue;
  }
}

export interface PodcastConfig {
  /** 節目 RSS（只收 https）；空字串＝尚未設定，什麼都不輸出 */
  rss_url: string;
  /** 四個平台的節目頁；空字串＝不顯示該平台 */
  platforms: Record<PlatformId, string>;
}

export const EMPTY_CONFIG: PodcastConfig = { rss_url: '', platforms: { apple: '', spotify: '', youtube: '', kkbox: '' } };

/** https、沒有帳密；其餘交給 fetchLimited 的逐站檢查 */
export function isHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.username === '' && url.password === '' && url.hostname !== '';
  } catch {
    return false;
  }
}

/** 沒有歧義的 https 絕對網址（isPlainHttpsUrl：沒有帳密與連接埠——含明寫的 :443，正規化會把它消掉，所以看原始字串）、主機完全在核准清單內（IP 位址不可能在清單內） */
export function isAllowedFetchUrl(value: string, allowedHosts: readonly string[]): boolean {
  if (!isPlainHttpsUrl(value) || !isHttpsUrl(value) || hasExplicitPort(value)) return false;
  const url = new URL(value);
  return url.port === '' && allowedHosts.includes(url.hostname);
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** 解析並驗證設定檔；任何不合都丟 config 錯誤（什麼都不做）。rss_url 的主機必須在 allowedHosts 內 */
export function parseConfig(text: string, allowedHosts: readonly string[] = FETCH_ALLOWED_HOSTS): PodcastConfig {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new PublisherError('config', '設定檔不是有效的 JSON');
  }
  if (!isRecord(json)) throw new PublisherError('config', '設定檔格式不符');
  const keys = Object.keys(json).sort().join(',');
  if (keys !== 'platforms,rss_url') throw new PublisherError('config', '設定檔只能有 rss_url 與 platforms');
  const { rss_url: rssUrl, platforms } = json;
  if (typeof rssUrl !== 'string') throw new PublisherError('config', 'rss_url 必須是文字');
  if (rssUrl !== '' && !isHttpsUrl(rssUrl)) throw new PublisherError('config', 'rss_url 只收 https 網址');
  if (rssUrl !== '' && !isAllowedFetchUrl(rssUrl, allowedHosts)) throw new PublisherError('config', 'rss_url 的主機不在核准清單（FETCH_ALLOWED_HOSTS）');
  if (!isRecord(platforms)) throw new PublisherError('config', 'platforms 格式不符');
  const platformKeys = Object.keys(platforms).sort().join(',');
  if (platformKeys !== [...PLATFORM_IDS].sort().join(',')) throw new PublisherError('config', `platforms 必須剛好是 ${PLATFORM_IDS.join('、')}`);
  const out = { ...EMPTY_CONFIG.platforms };
  for (const id of PLATFORM_IDS) {
    const value = platforms[id];
    if (typeof value !== 'string') throw new PublisherError('config', `platforms.${id} 必須是文字`);
    if (value !== '' && !platformUrl(id, value)) throw new PublisherError('config', `platforms.${id} 不是該平台的 https 節目頁網址`);
    out[id] = value;
  }
  return { rss_url: rssUrl, platforms: out };
}
