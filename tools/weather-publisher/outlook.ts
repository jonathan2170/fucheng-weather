// 未來一週提醒用的檔 v1/outlook.json（方綸 2026-12-27）。格式與規則見 src/weather/outlook.ts。
//
// 兩個資料集各自成敗：
// - F-D0047-091 臺灣未來一週（縣市層級，一個請求）→ 每縣市每日最低、最高溫與降雨機率。
// - W-C0033-001 各縣市目前的警特報 → 名稱與有效時間。
// 任何一個抓不到或結構不符，那一半沿用上一版（保留它原本的 fetchedAt，App 看時間決定還能不能用），另一半照常更新。
// 不影響縣市檔：這支在縣市檔全部寫完之後才跑，失敗只寫在執行記錄，不改結束碼（免得天氣檔都正常卻每小時標紅）；
// 有沒有在更新看檔案裡兩個 fetchedAt。
//
// ⚠ W-C0033-001 的 JSON 鍵名依公開文件整理，還沒用真的授權碼實測；對不上時只在記錄印出鍵名（不含數值），不發出錯的資料。

import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { OUTLOOK_COUNTIES, OUTLOOK_FORMAT, parseOutlook, parseOutlookText, WARNING_NAME, type Outlook, type OutlookCounty, type OutlookDay, type OutlookWarning } from '../../src/weather/outlook.ts';
import { OUTPUT_SUBDIR, OUTLOOK_FILE, PAUSE_BETWEEN_REQUESTS_MS, WARNING_DATASET_ID, WEEK_COUNTRY_DATASET_ID } from './config.ts';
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

const values = (points: Point[], where: string, dateOf: (p: Point) => number): Map<string, number[]> => {
  const out = new Map<string, number[]>();
  for (const p of points) {
    if (p.raw === null) continue;
    if (!/^-?\d+(\.\d+)?$/.test(p.raw)) throw new PublisherError('format', `${where} 出現非數字的值`);
    const date = taipeiDate(dateOf(p));
    out.set(date, [...(out.get(date) ?? []), Number(p.raw)]);
  }
  return out;
};

/**
 * 每 12 小時一段 → 每天最低、最高：最低溫多半在清晨，跨夜那一段算在結束的那天；最高溫算在開始的那天。
 * 晚上更新時資料集已經沒有今天白天那一段：缺的欄位用上一版裡今天那一天（old）補，新拿到的（例如今晚的降雨機率）照用。
 */
export function weekDays(max: Point[], min: Point[], rain: Point[], where: string, old?: OutlookDay): OutlookDay[] {
  const highs = values(max.filter((p) => new Date(p.start + 8 * HOUR).getUTCHours() < 18), `${where} 最高溫度`, (p) => p.start);
  const lows = values(min, `${where} 最低溫度`, (p) => p.end - 1);
  const rains = values(rain, `${where} 降雨機率`, (p) => p.start);
  if (old) {
    if (!highs.has(old.date)) highs.set(old.date, [old.max]);
    lows.set(old.date, [...(lows.get(old.date) ?? []), old.min]);
    if (old.rain !== undefined) rains.set(old.date, [...(rains.get(old.date) ?? []), old.rain]);
  }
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

/** previous：上一版的預報。拿它的前兩天（隔天早上才比得出降了幾度）和今天（晚上更新時補白天） */
export function readWeek(payload: unknown, now: Date, previous?: readonly OutlookCounty[]): OutlookCounty[] {
  const country = COUNTRY_NAMES.find((n) => (payload as { records?: { Locations?: { LocationsName?: unknown }[] } })?.records?.Locations?.[0]?.LocationsName === n) ?? COUNTRY_NAMES[0];
  const temps = readDataset(payload, country, SPECS);
  let rains: ReturnType<typeof readDataset> | undefined;
  try {
    rains = readDataset(payload, country, RAIN);
  } catch {
    // 降雨機率是選填：名稱不同或缺少時不影響溫度
  }
  const today = taipeiDate(now.getTime());
  const out: OutlookCounty[] = [];
  for (const [name, el] of temps) {
    const code = codeOf(name);
    if (!code) continue;
    const kept = previous?.find((c) => c.code === code)?.days ?? [];
    const days = weekDays(el.get('max') ?? [], el.get('min') ?? [], rains?.get(name)?.get('rain') ?? [], name, kept.find((d) => d.date === today)).filter((d) => d.date >= today).slice(0, 8);
    if (days.length < MIN_DAYS) throw new PublisherError('coverage', `${name} 只有 ${days.length} 天一週預報`);
    out.push({ code, days: [...kept.filter((d) => d.date < today && Date.parse(today) - Date.parse(d.date) <= 2 * 24 * HOUR), ...days] });
  }
  if (out.length !== Object.keys(OUTLOOK_COUNTIES).length) throw new PublisherError('mismatch', `一週預報只有 ${out.length} 個縣市`);
  return out.sort((a, b) => (a.code < b.code ? -1 : 1));
}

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
  let counties = 0;
  for (const loc of payload.records.location as unknown[]) {
    if (!isRecord(loc) || typeof loc.locationName !== 'string' || !('hazardConditions' in loc)) throw new PublisherError('format', `特報縣市結構不符 ${shape(loc)}`);
    const code = codeOf(loc.locationName);
    if (!code) continue;
    counties += 1;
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
  if (counties !== Object.keys(OUTLOOK_COUNTIES).length) throw new PublisherError('mismatch', `特報只有 ${counties} 個縣市`);
  return out;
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
  const counties = await half(WEEK_COUNTRY_DATASET_ID, (p) => {
    const read = readWeek(p, now(), previous?.forecast?.counties);
    parseOutlook({ format: OUTLOOK_FORMAT, source: 'cwa', forecast: { fetchedAt, counties: read }, warnings: null });
    return read;
  });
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
  return { forecast: counties !== undefined, warnings: items !== undefined, details };
}
