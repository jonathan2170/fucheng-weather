// 發布流程（#197）：讀 RSS → 抓封面 → 組 show.json → 以 App 的驗證器讀回 → 原子寫入；fail closed
//
// 規則（同 tools/weather-publisher）：
// - 先在記憶體裡把整份內容組好並驗證過，才開始寫檔；任何一步失敗都丟 PublisherError，**上一版完全不動**。
// - 封面檔名跟著內容變（cover-<SHA-256 前 16 碼>.<ext>，版本化）：新封面寫成新檔，永遠不覆蓋上一版 show.json 引用的那一張。
// - 唯一的提交點是 show.json 的 rename（同資料夾暫存檔＋rename，讀者不會看到半個檔）：
//   提交前失敗 → 刪掉這次新寫的封面與暫存檔，上一版（show.json＋它引用的封面）逐位元組不變，丟 write 錯誤；
//   這些回滾用的刪除若失敗，**不吞掉**：錯誤的 residue 列出留下的檔，CLI 照實印出，部署要排除 podcast/v1/ 的變更（SYNC.md）。
//   提交後才清理舊封面，但**保留上一版引用的那一張**（託管端可能還把上一版 show.json 快取幾分鐘）；
//   上一版 show.json 讀不到（不是「不存在」）或格式認不得（例如舊版 cover.png）→ 不知道它引用哪一張，**一張舊封面都不刪**，以 cleanup 'retained' 告警；
//   清理失敗**不算發布失敗**（新版已一致），以 cleanup 回報，CLI 照樣結束碼 0 並寫警告。
// - 「檔案還在不在」只把確認的 ENOENT 當成不存在；其他錯誤（例如無權檢查）一律當作可能還在、照實回報。
//   缺檔與失效的符號連結分開：一律先 lstat（不跟隨連結）；路徑上是符號連結或其他非一般檔案 → 不當作缺檔。
// - 同名封面已存在但內容不同（受損）、讀不到、或是符號連結／非一般檔案 → 停止，不改寫（上一版可能引用同一個檔名）。
// - 暫存檔名含隨機碼，並以排他方式建立（wx：路徑已存在——含失效的符號連結——就失敗，不截斷、不跟隨連結）；
//   排他建立失敗（EEXIST）時那個路徑不是這次建立的，**不刪**。
// - 只刪這次自己建立的暫存檔與「這一版、上一版都不再引用的封面檔」，不碰資料夾裡其他東西。
// - 前提：同一個輸出資料夾同時只有一個寫入者（排程 concurrency 群組，見 SYNC.md）。
// - 網路請求不帶 Cookie、Referer 或任何使用者資料；RSS、封面與每一站轉址都必須是 https 且主機在 FETCH_ALLOWED_HOSTS 內，
//   不合的在發出請求之前就停止。

import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  COVER_TYPES,
  COVER_FILE_PATTERN,
  MAX_COVER_BYTES,
  PLATFORM_IDS,
  SHOW_FILE_SCHEMA,
  coverFileName,
  coverFormat,
  hasExplicitPort,
  isPlainLocation,
  parseShowFileText,
  platformUrl,
  ShowFileError,
  type CoverExt,
  type ShowFile,
  type ShowPlatforms,
} from '../../src/podcast/show-file.ts';
import { FETCH_ALLOWED_HOSTS, MAX_REDIRECTS, MAX_RSS_BYTES, OUTPUT_SUBDIR, PublisherError, REQUEST_TIMEOUT_MS, SHOW_FILE, isAllowedFetchUrl, isHttpsUrl, type PodcastConfig } from './config.ts';
import { parseFeed } from './rss.ts';

export interface FetchInit {
  signal: AbortSignal;
  redirect: 'manual';
  headers: Record<string, string>;
}

export type FetchLike = (
  url: string,
  init: FetchInit,
) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  body?: ReadableStream<Uint8Array> | null;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

export interface FetchLimitedOptions {
  fetchImpl: FetchLike;
  /** 可連線的主機（預設 FETCH_ALLOWED_HOSTS）；初始網址與每一站轉址都要在內 */
  allowedHosts?: readonly string[];
  maxBytes: number;
  timeoutMs?: number;
  accept?: string;
}

const defaultFetch: FetchLike = (url, init) => fetch(url, init);

const errorName = (error: unknown) => (error instanceof Error ? error.name : 'unknown');

/**
 * 讓一個可能永遠不結束的操作（讀本文、取消本文）受請求期限約束：期限到就放棄等待（丟 TimeoutError），
 * 不靠轉接器自己理會中止訊號。
 */
async function withinDeadline<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new DOMException('本文讀取逾時', 'TimeoutError'));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  aborted.catch(() => undefined);
  work.catch(() => undefined);
  try {
    return await Promise.race([work, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/** 提前離開一個回應（轉址、HTTP 錯誤、宣告過大）時取消本文，不讓底層繼續收資料或占用連線；取消本身停住也受期限約束 */
async function discard(response: Awaited<ReturnType<FetchLike>>, signal: AbortSignal): Promise<void> {
  const body = response.body;
  if (!body) return;
  await withinDeadline(
    (async () => body.cancel())().catch(() => undefined),
    signal,
  ).catch(() => undefined);
}

/**
 * 讀本文並在超過上限時中止（不會把超大回應整份讀進記憶體）。
 * 每次讀取都和請求訊號賽跑：標頭到了、本文停住時，逾時一到就放棄（不靠底層串流自己回應中止）。
 */
async function readCapped(response: Awaited<ReturnType<FetchLike>>, maxBytes: number, label: string, signal: AbortSignal): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length') ?? NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await discard(response, signal);
    throw new PublisherError('format', `${label} 過大`);
  }
  const reader = response.body?.getReader();
  if (!reader) {
    // 沒有串流時整份讀：同樣受期限約束（轉接器不理會中止也不會無限等）
    const bytes = new Uint8Array(await withinDeadline(response.arrayBuffer(), signal));
    if (bytes.length > maxBytes) throw new PublisherError('format', `${label} 過大`);
    return bytes;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await withinDeadline(reader.read(), signal);
      if (done) break;
      total += value.length;
      if (total > maxBytes) throw new PublisherError('format', `${label} 過大`);
      chunks.push(value);
    }
  } catch (error) {
    // 取消本身停住也不等：期限一到就放棄（請求已逾時或已拒絕，結果不受影響）
    await withinDeadline(reader.cancel(), signal).catch(() => undefined);
    throw error;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * 只收 https 且主機核准、逐站檢查轉址、逾時、大小上限的 GET。
 * 提前離開回應的每個分支（轉址、HTTP 錯誤、宣告過大）都取消本文；結束時（成功或失敗）一律中止這次請求的訊號，底層連線不會在拒絕後繼續收資料。
 */
export async function fetchLimited(url: string, options: FetchLimitedOptions): Promise<Uint8Array> {
  const allowed = options.allowedHosts ?? FETCH_ALLOWED_HOSTS;
  if (!isHttpsUrl(url)) throw new PublisherError('config', '只收 https 網址');
  const label = new URL(url).hostname;
  if (!isAllowedFetchUrl(url, allowed)) throw new PublisherError('config', `${label} 不在核准的主機清單，沒有連線`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('timeout', 'TimeoutError')), options.timeoutMs ?? REQUEST_TIMEOUT_MS);
  const signal = controller.signal;
  let current = url;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      // 期限已過（例如上一站取消本文停到逾時）：不再發下一個請求
      if (signal.aborted) throw new PublisherError('network', `${label} 連線逾時`);
      const response = await options.fetchImpl(current, { signal, redirect: 'manual', headers: { Accept: options.accept ?? '*/*' } });
      if (response.status >= 300 && response.status < 400) {
        await discard(response, signal);
        const location = response.headers.get('location');
        if (!location) throw new PublisherError('http', `${label} 轉址沒有目的地（HTTP ${response.status}）`);
        // 明寫的連接埠（含 :443）在解析成絕對網址時會被正規化掉，先看原始字串
        if (hasExplicitPort(location)) throw new PublisherError('network', `${label} 轉址帶連接埠，已停止`);
        // 多個前導斜線、反斜線、空白等歧義寫法：原字串與正規化結果可能指向不同主機或連接埠，一律停止
        if (!isPlainLocation(location)) throw new PublisherError('network', `${label} 轉址目的地寫法有歧義，已停止`);
        const next = new URL(location, current).href;
        if (!isHttpsUrl(next)) throw new PublisherError('network', `${label} 轉址到非 https 網址，已停止`);
        if (!isAllowedFetchUrl(next, allowed)) throw new PublisherError('network', `${label} 轉址到未核准的主機，已停止`);
        current = next;
        continue;
      }
      if (response.status < 200 || response.status >= 300) {
        await discard(response, signal);
        throw new PublisherError('http', `${label} 回應 HTTP ${response.status}`);
      }
      return await readCapped(response, options.maxBytes, label, signal);
    }
    throw new PublisherError('network', `${label} 轉址次數過多`);
  } catch (error) {
    if (error instanceof PublisherError) throw error;
    throw new PublisherError('network', `${label} 連線失敗（${errorName(error)}）`);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export interface PublishOptions {
  config: PodcastConfig;
  outDir: string;
  fetchImpl?: FetchLike;
  now?: () => Date;
  timeoutMs?: number;
  /** 可連線的主機（預設 FETCH_ALLOWED_HOSTS；測試用合成網域） */
  allowedHosts?: readonly string[];
  /** 測試用：模擬寫入失敗（例如空間不足） */
  fs?: Partial<PublishFs>;
}

export interface PublishFs {
  writeFile: typeof writeFile;
  rename: typeof rename;
  rm: typeof rm;
  readFile: typeof readFile;
  lstat: typeof lstat;
}

export type PublishResult =
  | { status: 'skipped' }
  /**
   * cleanup：提交之後清理舊封面的結果（新版本身一致）。
   * failed＝刪除時出錯，只是留下不再引用的舊檔；retained＝認不出上一版引用哪一張封面，刻意一張舊封面都不刪。
   */
  | { status: 'published'; file: ShowFile; cleanup: { status: 'ok' } | { status: 'failed' | 'retained'; message: string } };

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

/** 刪不掉之後確認檔案是否還在：只有確認的 ENOENT 算不存在；檢查本身失敗（例如無權）回報「無法確認」，不當作已刪 */
async function leftover(fs: PublishFs, file: string, name: string): Promise<string | undefined> {
  try {
    await fs.lstat(file);
    return name;
  } catch (error) {
    return errorCode(error) === 'ENOENT' ? undefined : `${name}（無法確認是否還在）`;
  }
}

/**
 * 同資料夾暫存檔＋rename。暫存檔名含隨機碼，並以排他方式建立（flag 'wx'：O_CREAT|O_EXCL，路徑已存在——含符號連結——就失敗，
 * 不截斷別人的檔、不跟隨連結寫到別處）。
 * 失敗時只刪**這次自己建立的**暫存檔：排他建立就失敗（EEXIST）代表那個路徑不是我們的，不刪；刪不掉要回報（residue），不吞錯誤。
 */
async function atomicWrite(fs: PublishFs, dir: string, name: string, content: string | Uint8Array): Promise<void> {
  const tmpName = `.${name}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  const tmp = path.join(dir, tmpName);
  let created = false;
  try {
    try {
      await fs.writeFile(tmp, content, { flag: 'wx' });
      created = true;
    } catch (error) {
      // EEXIST：路徑已被占用（不是這次建立的）；其他錯誤（例如寫到一半空間不足）可能已建立了檔
      if (errorCode(error) !== 'EEXIST') created = true;
      throw error;
    }
    await fs.rename(tmp, path.join(dir, name));
  } catch (error) {
    const residue: string[] = [];
    if (created) {
      try {
        await fs.rm(tmp, { force: true });
      } catch {
        const left = await leftover(fs, tmp, tmpName);
        if (left) residue.push(left);
      }
    }
    throw new PublisherError('write', `寫入 ${name} 失敗（${errorName(error)}）`, residue);
  }
}

/** lstat（不跟隨符號連結）：'absent'＝確認的 ENOENT；'file'＝一般檔案；'other'＝符號連結（含失效的）或其他種類；其他錯誤往上丟 */
async function entryKind(fs: PublishFs, file: string): Promise<'absent' | 'file' | 'other'> {
  try {
    const st = await fs.lstat(file);
    return st.isFile() ? 'file' : 'other';
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return 'absent';
    throw error;
  }
}

/**
 * 輸出資料夾裡同名封面的狀態。檔名含內容雜湊，所以同名必須同內容：
 * 不存在 → 'absent'；內容相同 → 'same'；內容不同（檔案受損）或讀不到（不是「不存在」的錯誤）→ 停止發布，
 * 不去改寫它（上一版可能就引用這個檔名，改寫後提交又失敗，資料夾就回不到上一版）。
 */
async function existingCover(fs: PublishFs, file: string, bytes: Uint8Array): Promise<'absent' | 'same'> {
  let kind: 'absent' | 'file' | 'other';
  try {
    kind = await entryKind(fs, file);
  } catch (error) {
    throw new PublisherError('write', `無法檢查既有的 ${path.basename(file)}（${errorName(error)}），沒有寫入`);
  }
  if (kind === 'absent') return 'absent';
  // 失效的符號連結 readFile 會回 ENOENT：先 lstat，連結（不論是否失效）或非一般檔案都停止，不覆蓋、不在回滾時刪掉它
  if (kind === 'other') throw new PublisherError('write', `既有的 ${path.basename(file)} 不是一般檔案（例如符號連結），沒有寫入；請人工檢查`);
  let current: Buffer;
  try {
    current = await fs.readFile(file);
  } catch (error) {
    throw new PublisherError('write', `讀不到既有的 ${path.basename(file)}（${errorName(error)}），沒有寫入`);
  }
  if (current.equals(Buffer.from(bytes))) return 'same';
  throw new PublisherError('write', `既有的 ${path.basename(file)} 內容與檔名的雜湊不符（檔案受損），沒有寫入；請人工檢查`);
}

/**
 * 上一版 show.json 引用的封面（決定清理時要多留哪一張）。三種情況分開：
 * - none：確認沒有上一版（ENOENT）
 * - known：讀得到且格式認得；cover 是它引用的封面檔名（沒有封面就是 undefined）
 * - unknown：讀取失敗（不是 ENOENT，例如無權）或格式認不得（例如引用舊式 cover.png）→ 不知道訪客手上的清單引用哪一張，清理時一張都不刪
 */
type PreviousCover = { kind: 'none' } | { kind: 'known'; cover: string | undefined } | { kind: 'unknown'; reason: string };

async function previousCover(fs: PublishFs, dir: string): Promise<PreviousCover> {
  const file = path.join(dir, SHOW_FILE);
  // 先 lstat：只有確認的 ENOENT 才是「沒有上一版」；失效的符號連結（readFile 也回 ENOENT）、非一般檔案、檢查失敗都是「認不出」
  try {
    const kind = await entryKind(fs, file);
    if (kind === 'absent') return { kind: 'none' };
    if (kind === 'other') return { kind: 'unknown', reason: `上一版 ${SHOW_FILE} 不是一般檔案（例如符號連結）` };
  } catch (error) {
    return { kind: 'unknown', reason: `無法檢查上一版 ${SHOW_FILE}（${errorName(error)}）` };
  }
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    // lstat 之後才讀：此時任何錯誤（含 ENOENT）都當作認不出，不當作沒有上一版
    return { kind: 'unknown', reason: `讀不到上一版 ${SHOW_FILE}（${errorName(error)}）` };
  }
  try {
    return { kind: 'known', cover: parseShowFileText(text).show.cover?.file };
  } catch {
    return { kind: 'unknown', reason: `上一版 ${SHOW_FILE} 的格式認不得` };
  }
}

export async function runPublish(options: PublishOptions): Promise<PublishResult> {
  const { config, outDir } = options;
  if (config.rss_url === '') return { status: 'skipped' };
  const fetchImpl = options.fetchImpl ?? defaultFetch;
  const now = options.now ?? (() => new Date());
  const timeoutMs = options.timeoutMs;
  const allowedHosts = options.allowedHosts ?? FETCH_ALLOWED_HOSTS;
  const fs: PublishFs = { writeFile, rename, rm, readFile, lstat, ...options.fs };
  const generatedAt = now();

  // 1. RSS
  const rssBytes = await fetchLimited(config.rss_url, { fetchImpl, allowedHosts, maxBytes: MAX_RSS_BYTES, timeoutMs, accept: 'application/rss+xml, application/xml;q=0.9, */*;q=0.1' });
  let rssText: string;
  try {
    rssText = new TextDecoder('utf-8', { fatal: true }).decode(rssBytes);
  } catch {
    throw new PublisherError('format', 'RSS 不是 UTF-8');
  }
  const draft = parseFeed(rssText, generatedAt);

  // 2. 封面（只收 https、核准主機、jpeg／png／webp、上限 512 KB）
  let cover: { ext: CoverExt; bytes: Uint8Array; sha256: string } | undefined;
  if (draft.coverUrl) {
    if (!isHttpsUrl(draft.coverUrl)) throw new PublisherError('format', '封面網址不是 https');
    if (!isAllowedFetchUrl(draft.coverUrl, allowedHosts)) throw new PublisherError('format', '封面網址的主機不在核准清單，沒有連線');
    const bytes = await fetchLimited(draft.coverUrl, { fetchImpl, allowedHosts, maxBytes: MAX_COVER_BYTES, timeoutMs, accept: Object.values(COVER_TYPES).join(', ') });
    const ext = coverFormat(bytes);
    if (!ext) throw new PublisherError('format', '封面不是 JPEG／PNG／WebP');
    cover = { ext, bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
  }

  // 3. 組檔並用 App 的驗證器讀回
  const platforms: ShowPlatforms = {};
  for (const id of PLATFORM_IDS) {
    const url = platformUrl(id, config.platforms[id]);
    if (url) platforms[id] = url;
  }
  const coverName = cover ? coverFileName(cover.sha256, cover.ext) : undefined;
  const show: ShowFile = {
    schema: SHOW_FILE_SCHEMA,
    generated_at: generatedAt.toISOString(),
    show: {
      title: draft.title,
      description: draft.description,
      cover: cover && coverName ? { file: coverName, sha256: cover.sha256, bytes: cover.bytes.length } : null,
    },
    episodes: draft.episodes,
    platforms,
  };
  const text = `${JSON.stringify(show, null, 1)}\n`;
  let verified: ShowFile;
  try {
    verified = parseShowFileText(text, generatedAt);
  } catch (error) {
    throw new PublisherError('format', `輸出驗證不通過：${error instanceof ShowFileError ? error.message : errorName(error)}`);
  }

  // 4. 寫入：新封面（新檔名）→ show.json（唯一的提交點）→ 清掉不再引用的舊封面
  const dir = path.join(outDir, OUTPUT_SUBDIR);
  try {
    await mkdir(dir, { recursive: true });
  } catch (error) {
    throw new PublisherError('write', `建立輸出資料夾失敗（${errorName(error)}）`);
  }
  // 上一版引用的封面：託管端可能還把上一版 show.json 快取幾分鐘，拿到它的訪客要取得到它引用的圖，所以這次清理不刪
  const previous = await previousCover(fs, dir);
  let newCoverName: string | undefined;
  if (cover && coverName) {
    // 同名＝同內容（檔名含雜湊）；已在就不重寫（上一版引用的封面不會被動到）；同名但內容不同 → 停止
    if ((await existingCover(fs, path.join(dir, coverName), cover.bytes)) === 'absent') {
      await atomicWrite(fs, dir, coverName, cover.bytes);
      newCoverName = coverName;
    }
  }
  try {
    await atomicWrite(fs, dir, SHOW_FILE, text);
  } catch (error) {
    // 提交失敗：上一版 show.json 原封不動；這次新寫、沒有任何版本引用的封面刪掉——刪不掉也要回報（不吞錯誤）
    const residue = error instanceof PublisherError ? [...error.residue] : [];
    if (newCoverName) {
      try {
        await fs.rm(path.join(dir, newCoverName), { force: true });
      } catch {
        const left = await leftover(fs, path.join(dir, newCoverName), newCoverName);
        if (left) residue.push(left);
      }
    }
    throw new PublisherError('write', error instanceof PublisherError ? error.message : `寫入 ${SHOW_FILE} 失敗（${errorName(error)}）`, residue);
  }
  // 已提交。以下只是清理，失敗不影響新版的一致性。保留：這一版的封面、上一版引用的封面
  if (previous.kind === 'unknown') {
    // 不知道上一版引用哪一張：一張舊封面都不刪（寧可多留，不讓拿著上一版清單的訪客拿不到圖）
    return { status: 'published', file: verified, cleanup: { status: 'retained', message: `${previous.reason}，舊封面全部保留` } };
  }
  const retainedCover = previous.kind === 'known' ? previous.cover : undefined;
  try {
    for (const name of await readdir(dir)) {
      const isCover = COVER_FILE_PATTERN.test(name) || /^cover\.(jpg|png|webp)$/.test(name);
      if (isCover && name !== coverName && name !== retainedCover) await fs.rm(path.join(dir, name), { force: true });
    }
  } catch (error) {
    return { status: 'published', file: verified, cleanup: { status: 'failed', message: `清理舊封面失敗（${errorName(error)}）` } };
  }
  return { status: 'published', file: verified, cleanup: { status: 'ok' } };
}
