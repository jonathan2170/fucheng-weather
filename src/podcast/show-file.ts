// Podcast 節目檔 podcast/v1/show.json 的格式與嚴格驗證（#197）。
//
// 本檔同時給兩邊用：
// - App（src/podcast/service.ts）：下載後驗證，不合就整份捨棄（卡片不出現）。
// - 發布工具（tools/podcast-publisher）：寫檔前用同一個驗證器讀回，驗不過就不發布（fail closed）。
// 因為發布工具要用 Node 22 型別剝除直接執行，**本檔不 import 任何東西**，也只用可剝除的語法（沒有 enum、namespace、參數屬性）。
//
// 平台連結只收 https、沒有帳密與連接埠、而且主機在該平台自己的白名單內；不合的那一個平台直接拿掉（其他照常），
// 不讓整份檔失效。其餘欄位任何一項不合都整份拒絕。

export const SHOW_FILE_SCHEMA = 'fucheng-podcast/1';

export const PLATFORM_IDS = ['apple', 'spotify', 'youtube', 'kkbox'] as const;
export type PlatformId = (typeof PLATFORM_IDS)[number];

/**
 * 各平台節目頁允許的主機（完全相同才算，不接受子網域或相似網域）。
 * KKBOX 的 podcast 網域是 podcast.kkbox.com；YouTube 的節目在 YouTube Music（music.youtube.com）——
 * 方綸 2026-12-02 11:20 貼的實際連結就是這兩個主機（music.youtube.com 是那次才加的，m.youtube.com 等其他子網域照舊拒絕）。
 */
export const PLATFORM_HOSTS: Readonly<Record<PlatformId, readonly string[]>> = {
  apple: ['podcasts.apple.com'],
  spotify: ['open.spotify.com'],
  youtube: ['www.youtube.com', 'youtube.com', 'youtu.be', 'music.youtube.com'],
  kkbox: ['podcast.kkbox.com'],
};

export const PLATFORM_LABELS: Readonly<Record<PlatformId, string>> = {
  apple: 'Apple Podcasts',
  spotify: 'Spotify',
  youtube: 'YouTube',
  kkbox: 'KKBOX',
};

export const MAX_EPISODES = 30;
export const MAX_TITLE_CHARS = 200;
export const MAX_SHOW_DESCRIPTION_CHARS = 200;
export const MAX_EPISODE_SUMMARY_CHARS = 140;
export const MAX_URL_CHARS = 2048;
/** 單集長度上限（秒）：超過視為資料錯誤 */
export const MAX_DURATION_S = 48 * 3600;
/** 封面檔大小上限（位元組） */
export const MAX_COVER_BYTES = 512 * 1024;
/** show.json 本身的大小上限（字元） */
export const MAX_SHOW_FILE_CHARS = 256 * 1024;
/** show.json 下載時的位元組上限（UTF-8 一個字最多 4 位元組） */
export const MAX_SHOW_FILE_BYTES = MAX_SHOW_FILE_CHARS * 4;

export const COVER_TYPES = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' } as const;
export type CoverExt = keyof typeof COVER_TYPES;

export interface ShowCover {
  /**
   * 與 show.json 同一個資料夾的檔名：cover-<SHA-256 前 16 碼>.<jpg|png|webp>。
   * 檔名跟著內容變（版本化）：發布時新封面寫成新檔，不覆蓋上一版 show.json 引用的那一張；show.json 換成新版才算切換。
   */
  file: string;
  /** 封面檔的 SHA-256（小寫十六進位）；App 下載後比對，不同就不顯示（避免封面與節目檔是不同次發布的） */
  sha256: string;
  bytes: number;
}

export interface ShowEpisode {
  /** 穩定識別碼：由 RSS 的 guid（或替代來源）雜湊而得的 16 位十六進位 */
  id: string;
  title: string;
  /** ISO 8601（UTC） */
  published: string;
  duration_s: number | null;
  summary: string;
}

export type ShowPlatforms = Partial<Record<PlatformId, string>>;

export interface ShowFile {
  schema: typeof SHOW_FILE_SCHEMA;
  generated_at: string;
  show: { title: string; description: string; cover: ShowCover | null };
  /** 新到舊 */
  episodes: ShowEpisode[];
  platforms: ShowPlatforms;
}

export class ShowFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ShowFileError';
  }
}

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
// 控制字元一律不收（含換行；所有文字都是單行）
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function exactKeys(value: Record<string, unknown>, keys: readonly string[], where: string): void {
  const actual = Object.keys(value);
  for (const key of actual) if (!keys.includes(key)) throw new ShowFileError(`${where} 有不認得的欄位 ${key}`);
  for (const key of keys) if (!(key in value)) throw new ShowFileError(`${where} 缺少欄位 ${key}`);
}

function text(value: unknown, max: number, where: string, allowEmpty: boolean): string {
  if (typeof value !== 'string') throw new ShowFileError(`${where} 不是文字`);
  if (!allowEmpty && value.trim() === '') throw new ShowFileError(`${where} 是空的`);
  if ([...value].length > max) throw new ShowFileError(`${where} 超過 ${max} 字`);
  if (CONTROL.test(value)) throw new ShowFileError(`${where} 含控制字元`);
  return value;
}

/** ISO 8601（UTC）且是真的存在的曆日與時刻（2 月 30 日、25 點這類會被 Date.parse 換算成別天的一律拒絕） */
function isoTime(value: unknown, where: string): string {
  if (typeof value !== 'string' || !ISO_UTC.test(value)) throw new ShowFileError(`${where} 不是 ISO 時間`);
  const time = Date.parse(value);
  if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 19) !== value.slice(0, 19)) throw new ShowFileError(`${where} 不是存在的日期時間`);
  return value;
}

/** 封面檔名：cover-<SHA-256 前 16 碼>.<副檔名> */
export const coverFileName = (sha256: string, ext: CoverExt): string => `cover-${sha256.slice(0, 16)}.${ext}`;
export const COVER_FILE_PATTERN = /^cover-[0-9a-f]{16}\.(jpg|png|webp)$/;
/** 已驗證的封面檔名 → 副檔名 */
export const coverExtOf = (file: string): CoverExt => file.slice(file.lastIndexOf('.') + 1) as CoverExt;

/**
 * 原始字串裡是否明寫了連接埠（含預設埠 :443）。URL 正規化會把 https 的 :443 消掉（url.port 變成 ''），
 * 只看 url.port 會放行「https://host:443/」，與「沒有連接埠」的字面規則不符，所以要看原始字串的 authority。
 * 也涵蓋 `//host:443/`（協定相對）與反斜線寫法；沒有 authority 的相對網址回 false。
 */
export function hasExplicitPort(value: string): boolean {
  const m = /^\s*(?:[A-Za-z][A-Za-z0-9+.-]*:[/\\]*|[/\\]{2,})([^/?#\\]*)/.exec(value);
  if (!m) return false;
  const authority = m[1].slice(m[1].lastIndexOf('@') + 1);
  const host = authority.startsWith('[') ? authority.slice(authority.indexOf(']') + 1) : authority;
  return host.includes(':');
}

/**
 * 原始字串是不是「沒有歧義」的 https 絕對網址：剛好 `https://` 兩個斜線、主機只有英數字／點／連字號，
 * 主機後面直接是路徑、查詢、片段或結尾（沒有帳密、連接埠、反斜線、多餘斜線、空白或控制字元）。
 * URL 解析會容忍並正規化這些寫法（例如 `https:///host:443/`），原字串的判讀與正規化結果就可能不同；一律不收。
 */
export function isPlainHttpsUrl(value: string): boolean {
  // 整個原始字串一致檢查：任何 C0 控制字元、空白、DEL、C1 控制字元、反斜線都不收（URL 解析會刪掉或改寫它們）
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007f-\u009f\\]/.test(value)) return false;
  return /^https:\/\/[A-Za-z0-9.-]+(?:[/?#]\S*)?$/.test(value);
}

/**
 * 轉址目的地（Location，可能是相對網址）是否沒有歧義：
 * 有協定 → 必須是 isPlainHttpsUrl；以斜線或反斜線開頭 → 只收單一個「/」開頭的路徑（`//host`、`///host`、`/\host` 會換主機，不收）；
 * 其他相對路徑照收（不會換主機）。任何空白或控制字元都不收（URL 解析會把 tab、換行刪掉，`/\t/host` 會變成 `//host`）。
 */
export function isPlainLocation(value: string): boolean {
  // 整個原始字串一致檢查（不分哪一個分支）：空白、C0／C1 控制字元、DEL、反斜線（任何位置）都不收
  // eslint-disable-next-line no-control-regex
  if (value === '' || /[\u0000-\u0020\u007f-\u009f\\]/.test(value) || /\s/.test(value)) return false;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) return isPlainHttpsUrl(value);
  if (value[0] === '/') return value[1] !== '/';
  return true;
}

/**
 * 平台連結是否可用：沒有歧義的 https 絕對網址（isPlainHttpsUrl：沒有帳密、沒有連接埠（含明寫的 :443））、主機完全符合該平台白名單。
 * 回傳正規化後的網址；不合回 undefined。
 */
export function platformUrl(platform: PlatformId, value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '' || value.length > MAX_URL_CHARS || CONTROL.test(value) || /\s/.test(value)) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (!isPlainHttpsUrl(value) || url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '' || hasExplicitPort(value)) return undefined;
  if (!PLATFORM_HOSTS[platform].includes(url.hostname)) return undefined;
  return url.href;
}

function cover(value: unknown): ShowCover | null {
  if (value === null) return null;
  if (!isRecord(value)) throw new ShowFileError('show.cover 格式不符');
  exactKeys(value, ['file', 'sha256', 'bytes'], 'show.cover');
  const { file, sha256, bytes } = value;
  if (typeof file !== 'string' || !COVER_FILE_PATTERN.test(file)) throw new ShowFileError('show.cover.file 格式不符');
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) throw new ShowFileError('show.cover.sha256 格式不符');
  if (file.slice(6, 22) !== sha256.slice(0, 16)) throw new ShowFileError('show.cover.file 與雜湊不符');
  if (typeof bytes !== 'number' || !Number.isInteger(bytes) || bytes <= 0 || bytes > MAX_COVER_BYTES) throw new ShowFileError('show.cover.bytes 不合理');
  return { file, sha256, bytes };
}

function episode(value: unknown, index: number): ShowEpisode {
  const where = `episodes[${index}]`;
  if (!isRecord(value)) throw new ShowFileError(`${where} 格式不符`);
  exactKeys(value, ['id', 'title', 'published', 'duration_s', 'summary'], where);
  if (typeof value.id !== 'string' || !/^[0-9a-f]{16}$/.test(value.id)) throw new ShowFileError(`${where}.id 格式不符`);
  const duration = value.duration_s;
  if (duration !== null && (typeof duration !== 'number' || !Number.isInteger(duration) || duration < 0 || duration > MAX_DURATION_S)) {
    throw new ShowFileError(`${where}.duration_s 不合理`);
  }
  return {
    id: value.id,
    title: text(value.title, MAX_TITLE_CHARS, `${where}.title`, false),
    published: isoTime(value.published, `${where}.published`),
    duration_s: duration as number | null,
    summary: text(value.summary, MAX_EPISODE_SUMMARY_CHARS, `${where}.summary`, true),
  };
}

/** 平台：只認得四個平台鍵；不合的連結拿掉（不讓整份失效） */
function platforms(value: unknown): ShowPlatforms {
  if (!isRecord(value)) throw new ShowFileError('platforms 格式不符');
  for (const key of Object.keys(value)) if (!(PLATFORM_IDS as readonly string[]).includes(key)) throw new ShowFileError(`platforms 有不認得的平台 ${key}`);
  const out: ShowPlatforms = {};
  for (const id of PLATFORM_IDS) {
    const url = platformUrl(id, value[id]);
    if (url) out[id] = url;
  }
  return out;
}

/** 產生時間可以比本機時鐘快多少（兩邊時鐘誤差）；超過視為未來的檔 */
export const MAX_CLOCK_SKEW_MS = 24 * 3600_000;

/**
 * 嚴格驗證已解析的 JSON。
 * @param now 用來擋「產生時間在未來太遠」（時鐘錯亂或偽造）；給了才檢查。App 下載、讀快取與鎖內比對版本都要給同一個時間。
 * 單集的 published 一律不可晚於 generated_at（發布端在取前 30 集之前就排除尚未發布的集數）。
 */
export function parseShowFile(value: unknown, now?: Date): ShowFile {
  if (!isRecord(value)) throw new ShowFileError('不是物件');
  exactKeys(value, ['schema', 'generated_at', 'show', 'episodes', 'platforms'], '節目檔');
  if (value.schema !== SHOW_FILE_SCHEMA) throw new ShowFileError('schema 不符');
  const generatedAt = isoTime(value.generated_at, 'generated_at');
  if (now && Date.parse(generatedAt) > now.getTime() + MAX_CLOCK_SKEW_MS) throw new ShowFileError('generated_at 在未來');
  if (!isRecord(value.show)) throw new ShowFileError('show 格式不符');
  exactKeys(value.show, ['title', 'description', 'cover'], 'show');
  const show = {
    title: text(value.show.title, MAX_TITLE_CHARS, 'show.title', false),
    description: text(value.show.description, MAX_SHOW_DESCRIPTION_CHARS, 'show.description', true),
    cover: cover(value.show.cover),
  };
  if (!Array.isArray(value.episodes) || value.episodes.length === 0 || value.episodes.length > MAX_EPISODES) throw new ShowFileError('episodes 數量不合理');
  const episodes = value.episodes.map(episode);
  const ids = new Set(episodes.map((e) => e.id));
  if (ids.size !== episodes.length) throw new ShowFileError('episodes 有重複的 id');
  for (const e of episodes) if (Date.parse(e.published) > Date.parse(generatedAt)) throw new ShowFileError('episodes 有尚未發布的集數');
  for (let i = 1; i < episodes.length; i++) {
    if (Date.parse(episodes[i].published) > Date.parse(episodes[i - 1].published)) throw new ShowFileError('episodes 不是新到舊');
  }
  return { schema: SHOW_FILE_SCHEMA, generated_at: generatedAt, show, episodes, platforms: platforms(value.platforms) };
}

/** 從文字解析（含大小上限）；任何錯誤都是 ShowFileError */
export function parseShowFileText(textValue: string, now?: Date): ShowFile {
  if (textValue.length > MAX_SHOW_FILE_CHARS) throw new ShowFileError('節目檔過大');
  let json: unknown;
  try {
    json = JSON.parse(textValue);
  } catch {
    throw new ShowFileError('不是有效的 JSON');
  }
  return parseShowFile(json, now);
}

/** 依檔頭判斷封面格式（只收 JPEG／PNG／WebP）；其他回 undefined */
export function coverFormat(bytes: Uint8Array): CoverExt | undefined {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  if (bytes.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((b, i) => bytes[i] === b)) return 'png';
  if (
    bytes.length >= 12 &&
    String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) === 'RIFF' &&
    String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]) === 'WEBP'
  ) {
    return 'webp';
  }
  return undefined;
}
