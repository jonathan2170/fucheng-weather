// 未來一週提醒用的檔 v1/outlook.json（方綸 2026-12-27）。格式與規則見 src/weather/outlook.ts。
//
// 兩個資料集各自成敗：
// - F-D0047-091 臺灣未來一週（縣市層級，一個請求）→ 每縣市每日最低、最高溫與降雨機率。
// - W-C0033-001 各縣市目前的警特報 → 名稱與有效時間。
// 任何一個抓不到或結構不符，那一半沿用上一版（保留它原本的 fetchedAt，App 看時間決定還能不能用），另一半照常更新。
// 不影響縣市檔：這支在縣市檔全部寫完之後才跑，失敗只寫在執行記錄，不改結束碼（免得天氣檔都正常卻每小時標紅）；
// 有沒有在更新看檔案裡兩個 fetchedAt。
//
// W-C0033-001 的 JSON 鍵名 2026-12-27 用真的授權碼跑過，對得上；日後對不上時只在記錄印出鍵名（不含數值），不發出錯的資料。

import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { OUTLOOK_COUNTIES, OUTLOOK_FORMAT, parseOutlook, parseOutlookText, WARNING_NAME, type Outlook, type OutlookCounty, type OutlookDay, type OutlookWarning } from '../../src/weather/outlook.ts';
import { OUTPUT_SUBDIR, OUTLOOK_FILE, OUTLOOK_PARTS_FILE, PAUSE_BETWEEN_REQUESTS_MS, WARNING_DATASET_ID, WEEK_COUNTRY_DATASET_ID } from './config.ts';
import { PublisherError, readDataset, taipeiDate, type Point } from './cwa.ts';
import { atomicWrite, fetchDataset, redact, type FetchLike } from './publish.ts';

const HOUR = 3_600_000;
/** 至少要有幾天才算數：一週預報正常是 7 天，剩不到 4 天多半是停更或被截斷 */
const MIN_DAYS = 4;
const SPECS = {
  max: { name: '最高溫度', key: 'MaxTemperature' },
  min: { name: '最低溫度', key: 'MinTemperature' },
} as const;
const RAIN = { rain: { name: '12小時降雨機率', key: 'ProbabilityOfPrecipitation' } } as const;
/** 資料集裡全國那一層的名稱（公開文件寫「臺灣」；兩種寫法都收） */
const COUNTRY_NAMES = ['臺灣', '台灣'];

/** 一段預報 [開始, 結束, 值]（毫秒）；一個縣市的三種要素 */
type Part = [start: number, end: number, value: number];
interface CountyParts {
  max: Part[];
  min: Part[];
  rain: Part[];
}
export type Parts = Record<string, CountyParts>;
const PARTS_FORMAT = 'fucheng-outlook-parts/1';

const toParts = (points: readonly Point[], where: string): Part[] =>
  points.flatMap((p): Part[] => {
    if (p.raw === null) return [];
    if (!/^-?\d+(\.\d+)?$/.test(p.raw)) throw new PublisherError('format', `${where} 出現非數字的值`);
    return [[p.start, p.end, Number(p.raw)]];
  });

/**
 * 新預報＋已經過去的時段。begins：這次溫度預報從什麼時候開始（三種要素共用；降雨機率這次缺了，舊的未來時段也不會留下來冒充新的）。
 * 氣象署只給「現在以後」的時段，所以：
 * - 還在新預報裡的時間一律用新的（上修、下修都照新的）；
 * - 新預報開始之前就結束的舊時段照留（例如昨晚到今早那一段的最低溫、晚上更新時今天的白天）；
 * - 舊時段跨過新預報開始的時間（例如中午更新，舊的是 06–18）：分不出是已經過去還是被修正的，不留。
 *   所以中午以後，今天那一天只看剩下的時段。
 */
export function mergeParts(old: readonly Part[], fresh: readonly Point[], where: string, from: number, begins: number): Part[] {
  const past = old.filter(([, end]) => end > from && end <= begins);
  return [...past, ...toParts(fresh, where)];
}

/** 時段 → 每天最低、最高：跨夜那一段的最低溫算在結束的那天；最高溫、降雨機率算在開始的那天（最高溫不看晚上那段） */
export function daysOf(parts: CountyParts): OutlookDay[] {
  const by = (list: readonly Part[], at: (p: Part) => number) => {
    const out = new Map<string, number[]>();
    for (const p of list) out.set(taipeiDate(at(p)), [...(out.get(taipeiDate(at(p))) ?? []), p[2]]);
    return out;
  };
  // 半夜抓檔時第一段是 00–06：那是前一天的餘溫，不算今天的最高溫（不然白天變冷的那天會被低估）
  const day = (p: Part) => new Date(p[0] + 8 * HOUR).getUTCHours();
  const highs = by(parts.max.filter((p) => day(p) >= 6 && day(p) < 18), (p) => p[0]);
  const lows = by(parts.min, (p) => p[1] - 1);
  const rains = by(parts.rain, (p) => p[0]);
  return [...highs.keys()].filter((d) => lows.has(d)).sort().map((date) => {
    const hi = Math.max(...(highs.get(date) as number[]));
    const lo = Math.min(...(lows.get(date) as number[]));
    const wet = rains.get(date);
    return { date, min: Math.min(lo, hi), max: hi, ...(wet ? { rain: Math.max(...wet) } : {}) };
  });
}

const codeOf = (name: string): string | undefined => {
  const plain = name.replace(/^台/, '臺');
  return Object.keys(OUTLOOK_COUNTIES).find((c) => OUTLOOK_COUNTIES[c][0] === plain);
};

/** old：上一次留下的時段。結果帶前兩天（隔天早上才比得出降了幾度）＋今天起一週 */
export function mergeWeek(payload: unknown, now: Date, old: Parts = {}): { counties: OutlookCounty[]; parts: Parts } {
  const country = COUNTRY_NAMES.find((n) => (payload as { records?: { Locations?: { LocationsName?: unknown }[] } })?.records?.Locations?.[0]?.LocationsName === n) ?? COUNTRY_NAMES[0];
  const temps = readDataset(payload, country, SPECS);
  let rains: ReturnType<typeof readDataset> | undefined;
  try {
    rains = readDataset(payload, country, RAIN);
  } catch {
    // 降雨機率是選填：名稱不同或缺少時不影響溫度
  }
  const today = taipeiDate(now.getTime());
  const from = Date.parse(`${today}T00:00:00+08:00`) - 2 * 24 * HOUR;
  const counties: OutlookCounty[] = [];
  const parts: Parts = {};
  for (const [name, el] of temps) {
    const code = codeOf(name);
    if (!code) continue;
    const kept = old[code] ?? { max: [], min: [], rain: [] };
    const begins = Math.min(...[...(el.get('max') ?? []), ...(el.get('min') ?? [])].map((p) => p.start));
    const mine: CountyParts = {
      max: mergeParts(kept.max, el.get('max') ?? [], `${name} 最高溫度`, from, begins),
      min: mergeParts(kept.min, el.get('min') ?? [], `${name} 最低溫度`, from, begins),
      rain: mergeParts(kept.rain, rains?.get(name)?.get('rain') ?? [], `${name} 降雨機率`, from, begins),
    };
    const days = daysOf(mine).filter((d) => Date.parse(`${d.date}T00:00:00+08:00`) >= from).slice(0, 10);
    const ahead = days.filter((d) => d.date >= today).length;
    if (ahead < MIN_DAYS) throw new PublisherError('coverage', `${name} 只有 ${ahead} 天一週預報`);
    counties.push({ code, days });
    parts[code] = mine;
  }
  if (counties.length !== Object.keys(OUTLOOK_COUNTIES).length) throw new PublisherError('mismatch', `一週預報只有 ${counties.length} 個縣市`);
  return { counties: counties.sort((a, b) => (a.code < b.code ? -1 : 1)), parts };
}

export const readWeek = (payload: unknown, now: Date): OutlookCounty[] => mergeWeek(payload, now).counties;

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
/** 只有鍵名、沒有值的結構（對不上時印在記錄裡，下次照它改） */
export function shape(v: unknown, depth = 0): string {
  if (Array.isArray(v)) return `[${v.length ? shape(v.find((x) => isRecord(x) && Object.keys(x).length > 0) ?? v[0], depth + 1) : ''}]`;
  if (!isRecord(v)) return typeof v;
  return depth > 8 ? '{…}' : `{${Object.keys(v).slice(0, 12).map((k) => `${k.replace(/[^\w]/g, '?').slice(0, 24)}:${shape(v[k], depth + 1)}`).join(',')}}`;
}

/** 時間沒有時區時照臺灣時間（這個資料集的公開範例是「2026-12-27 10:00:00」） */
function taiwanTime(v: unknown): string {
  if (typeof v !== 'string') throw new PublisherError('format', '特報時間不是文字');
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(v) ? `${v.replace(' ', 'T')}+08:00` : v;
  const t = Date.parse(iso);
  if (Number.isNaN(t) || !/(Z|[+-]\d{2}:\d{2})$/.test(iso)) throw new PublisherError('format', '特報時間格式不符');
  return new Date(t).toISOString();
}

export function readWarnings(payload: unknown): OutlookWarning[] {
  if (!isRecord(payload) || (payload.success !== 'true' && payload.success !== true) || !isRecord(payload.records) || !Array.isArray(payload.records.location) || payload.records.location.length === 0) {
    throw new PublisherError('format', `特報結構不符 ${shape(payload)}`);
  }
  const out: OutlookWarning[] = [];
  const counties = new Set<string>();
  for (const loc of payload.records.location as unknown[]) {
    if (!isRecord(loc) || typeof loc.locationName !== 'string' || !('hazardConditions' in loc)) throw new PublisherError('format', `特報縣市結構不符 ${shape(loc)}`);
    const code = codeOf(loc.locationName);
    if (!code) continue;
    if (counties.has(code)) throw new PublisherError('mismatch', `特報縣市重複：${loc.locationName}`);
    counties.add(code);
    // 只認得已知的「沒有特報」寫法：null、{}、{hazards: null 或 []}；其他沒看過的結構（例如鍵名改了）拒絕，免得把有特報當成沒有
    if (loc.hazardConditions !== null && !isRecord(loc.hazardConditions)) throw new PublisherError('format', `特報縣市結構不符 ${shape(loc)}`);
    if (isRecord(loc.hazardConditions) && !('hazards' in loc.hazardConditions) && Object.keys(loc.hazardConditions).length > 0) throw new PublisherError('format', `特報內容鍵名不符 ${shape(loc.hazardConditions)}`);
    const hazards = isRecord(loc.hazardConditions) ? loc.hazardConditions.hazards : undefined;
    if (hazards === undefined || hazards === null) continue; // 這個縣市目前沒有特報
    for (const h of Array.isArray(hazards) ? hazards : [hazards]) {
      const info = isRecord(h) ? h.info : undefined;
      const valid = isRecord(h) ? h.validTime : undefined;
      if (!isRecord(info) || !isRecord(valid) || typeof info.phenomena !== 'string') throw new PublisherError('format', `特報內容結構不符 ${shape(h)}`);
      const name = `${info.phenomena}${typeof info.significance === 'string' ? info.significance : ''}`.trim();
      if (!WARNING_NAME.test(name)) throw new PublisherError('format', '特報名稱不是預期的中文');
      out.push({ code, name, start: taiwanTime(valid.startTime), end: taiwanTime(valid.endTime) });
    }
  }
  if (counties.size !== Object.keys(OUTLOOK_COUNTIES).length) throw new PublisherError('mismatch', `特報只有 ${counties.size} 個縣市`);
  return out;
}

/** 上一次留下的時段；沒有或讀不懂就當作沒有（只少了過去的時段，不影響這次的預報） */
export function parseParts(text: string): Parts {
  try {
    const row = JSON.parse(text) as unknown;
    if (!isRecord(row) || row.format !== PARTS_FORMAT || !isRecord(row.counties)) return {};
    const list = (v: unknown): Part[] => {
      if (!Array.isArray(v) || v.length > 60 || !v.every((p) => Array.isArray(p) && p.length === 3 && p.every((x) => typeof x === 'number' && Number.isFinite(x)))) throw new Error('時段格式不符');
      return v as Part[];
    };
    return Object.fromEntries(Object.entries(row.counties).map(([code, c]) => [code, { max: list((c as CountyParts).max), min: list((c as CountyParts).min), rain: list((c as CountyParts).rain) }]));
  } catch {
    return {};
  }
}

export interface OutlookReport {
  /** 兩半這次有沒有更新成功 */
  forecast: boolean;
  warnings: boolean;
  details: string[];
}

export async function runOutlook(o: { apiKey: string; outDir: string; fetchImpl: FetchLike; now?: () => Date; sleep?: (ms: number) => Promise<void> }): Promise<OutlookReport> {
  const now = o.now ?? (() => new Date());
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const dir = path.join(o.outDir, OUTPUT_SUBDIR);
  await mkdir(dir, { recursive: true }).catch(() => undefined); // 建不起來，寫入時會記下來
  const file = path.join(dir, OUTLOOK_FILE);
  let previous: Outlook | undefined;
  try {
    previous = parseOutlookText(await readFile(file, 'utf8'));
  } catch {
    // 第一次，或上一版讀不懂：沒有可沿用的
  }
  const details: string[] = [];
  const half = async <T>(id: string, read: (payload: unknown) => T): Promise<T | undefined> => {
    try {
      await sleep(PAUSE_BETWEEN_REQUESTS_MS);
      return read(await fetchDataset(id, { apiKey: o.apiKey, fetchImpl: o.fetchImpl, sleep }));
    } catch (error) {
      details.push(redact(error instanceof PublisherError ? `${id} ${error.category}：${error.message}` : `${id} 未預期的錯誤（${error instanceof Error ? error.name : 'unknown'}）`, o.apiKey));
      return undefined;
    }
  };
  // 各半在自己這一步就驗到 App 讀得懂為止：一半超界或結構錯，只讓那一半沿用上一版
  const fetchedAt = now().toISOString();
  const partsFile = path.join(dir, OUTLOOK_PARTS_FILE);
  const oldParts = parseParts(await readFile(partsFile, 'utf8').catch(() => ''));
  const merged = await half(WEEK_COUNTRY_DATASET_ID, (p) => {
    const read = mergeWeek(p, now(), oldParts);
    parseOutlook({ format: OUTLOOK_FORMAT, source: 'cwa', forecast: { fetchedAt, counties: read.counties }, warnings: null });
    return read;
  });
  const counties = merged?.counties;
  const items = await half(WARNING_DATASET_ID, (p) => {
    const read = readWarnings(p);
    parseOutlook({ format: OUTLOOK_FORMAT, source: 'cwa', forecast: null, warnings: { fetchedAt, items: read } });
    return read;
  });
  const next: Outlook = {
    format: OUTLOOK_FORMAT,
    source: 'cwa',
    forecast: counties ? { fetchedAt, counties } : (previous?.forecast ?? null),
    warnings: items ? { fetchedAt, items } : (previous?.warnings ?? null),
  };
  if (!counties && !items) return { forecast: false, warnings: false, details };
  try {
    await atomicWrite(file, `${JSON.stringify(parseOutlook(next))}\n`);
  } catch (error) {
    // 寫不進去：上一版原封不動；只影響提醒，不讓整個天氣排程失敗
    return { forecast: false, warnings: false, details: [...details, error instanceof PublisherError ? error.message : '寫入失敗'] };
  }
  if (merged) {
    // App 讀的那份已經寫好；時段檔寫不進去只影響下一次接續過去的時段，另外記下來
    await atomicWrite(partsFile, `${JSON.stringify({ format: PARTS_FORMAT, counties: merged.parts })}\n`).catch((error: unknown) => details.push(`時段檔：${error instanceof PublisherError ? error.message : '寫入失敗'}`));
  }
  return { forecast: counties !== undefined, warnings: items !== undefined, details };
}
