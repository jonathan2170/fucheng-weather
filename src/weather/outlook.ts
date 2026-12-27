// 未來一週的天氣提醒（方綸 2026-12-27：天氣突然變冷、溫差很大、颱風或大雨等關係到健康安全時，做一個溫馨提醒）。
//
// 純函式：不連網、不讀寫儲存、不碰時鐘（時間由呼叫端傳入）。天氣發布端寫檔前
// 用這裡的解析器讀回一次，App 讀不懂的檔不發布。
//
// 檔案 v1/outlook.json 是全臺灣同一份，只有縣市層級的公開預報與警特報；App 下載時不帶所在地區。
// 解析採白名單：不認得的欄位、不合理的數字一律拒絕（整份不用，畫面就不出現提醒）。

export const OUTLOOK_FORMAT = 'fucheng-outlook/1';
export const MAX_OUTLOOK_CHARS = 200_000;

export interface OutlookDay {
  /** YYYY-MM-DD（臺灣日期） */
  date: string;
  min: number;
  max: number;
  /** 降雨機率（只有前幾天有） */
  rain?: number;
}
export interface OutlookCounty {
  code: string;
  /** 依日期排：最多前兩天（只供比較降了幾度）＋今天起一週 */
  days: OutlookDay[];
}
export interface OutlookWarning {
  code: string;
  /** 例如「低溫特報」「大雨特報」「陸上颱風警報」 */
  name: string;
  start: string;
  end: string;
}
export interface Outlook {
  format: typeof OUTLOOK_FORMAT;
  source: 'cwa';
  forecast: { fetchedAt: string; counties: OutlookCounty[] } | null;
  warnings: { fetchedAt: string; items: OutlookWarning[] } | null;
}

/** 縣市代碼 → 名稱與分區（分區照氣象署的六大分區，合併成一般人習慣的說法；離島另列） */
export const OUTLOOK_COUNTIES: Readonly<Record<string, readonly [name: string, area: string]>> = {
  '10017': ['基隆市', '北部'], '63000': ['臺北市', '北部'], '65000': ['新北市', '北部'], '68000': ['桃園市', '北部'],
  '10018': ['新竹市', '北部'], '10004': ['新竹縣', '北部'], '10005': ['苗栗縣', '北部'],
  '66000': ['臺中市', '中部'], '10007': ['彰化縣', '中部'], '10008': ['南投縣', '中部'], '10009': ['雲林縣', '中部'],
  '10010': ['嘉義縣', '中部'], '10020': ['嘉義市', '中部'],
  '67000': ['臺南市', '南部'], '64000': ['高雄市', '南部'], '10013': ['屏東縣', '南部'],
  '10002': ['宜蘭縣', '東部'], '10015': ['花蓮縣', '東部'], '10014': ['臺東縣', '東部'],
  '10016': ['澎湖縣', '離島'], '09020': ['金門縣', '離島'], '09007': ['連江縣', '離島'],
};
const AREAS = ['北部', '中部', '南部', '東部'] as const;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** 一週預報每天更新四次：超過一天半沒更新就不拿來提醒 */
export const FORECAST_USABLE_MS = 36 * HOUR;
/** 警特報會隨時解除：超過六小時沒更新就不顯示，免得解除了還在提醒 */
export const WARNINGS_USABLE_MS = 6 * HOUR;

/** 氣象署低溫特報的平地門檻是 10 度 */
export const COLD_MIN = 10;
/** 兩天之內平均氣溫掉這麼多，才算「突然變冷」 */
export const DROP_MEAN = 6;
/** 平均回升這麼多算「回暖」，之後再驟降就是另一波 */
const REBOUND = 3;
/** 掉完還在這個溫度以上就不提醒（例如盛夏午後雷陣雨） */
const DROP_BELOW = 18;
/** 氣象署高溫資訊的門檻是 36 度 */
export const HOT_MAX = 36;
export const SWING = 12;
const RAINY = 70;

export class OutlookError extends Error {}
const fail = (why: string): never => {
  throw new OutlookError(`一週天氣檔格式不符：${why}`);
};
const record = (v: unknown, where: string, fields: readonly string[]): Record<string, unknown> => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return fail(`${where} 須為物件`);
  const row = v as Record<string, unknown>;
  if (Object.keys(row).some((k) => !fields.includes(k))) return fail(`${where} 含未定義的欄位`);
  return row;
};
const list = (v: unknown, where: string, max: number): unknown[] => (Array.isArray(v) && v.length <= max ? v : fail(`${where} 須為陣列`));
const time = (v: unknown, where: string): string =>
  typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v) && !Number.isNaN(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : fail(`${where} 須為時間`);
const number = (v: unknown, where: string, lo: number, hi: number): number => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : fail(`${where} 超出範圍`));
const code = (v: unknown, where: string): string => (typeof v === 'string' && Object.hasOwn(OUTLOOK_COUNTIES, v) ? v : fail(`${where} 不是縣市代碼`));
/** 警特報名稱會直接顯示：只收中文字與頓號，長度有限 */
export const WARNING_NAME = /^[\u4e00-\u9fff、]{2,16}$/;

export function parseOutlook(value: unknown): Outlook {
  const row = record(value, '檔案', ['format', 'source', 'forecast', 'warnings']);
  if (row.format !== OUTLOOK_FORMAT || row.source !== 'cwa') return fail('格式代號不對');
  let forecast: Outlook['forecast'] = null;
  if (row.forecast !== null) {
    const f = record(row.forecast, 'forecast', ['fetchedAt', 'counties']);
    const seen = new Set<string>();
    forecast = {
      fetchedAt: time(f.fetchedAt, 'forecast.fetchedAt'),
      counties: list(f.counties, 'counties', 22).map((c) => {
        const county = record(c, '縣市', ['code', 'days']);
        const id = code(county.code, '縣市');
        if (seen.has(id)) fail('縣市重複');
        seen.add(id);
        let last = '';
        const days = list(county.days, 'days', 10).map((d): OutlookDay => {
          const day = record(d, '日', ['date', 'min', 'max', 'rain']);
          if (typeof day.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day.date) || Number.isNaN(Date.parse(day.date)) || day.date <= last) return fail('日期不對或沒有照順序');
          last = day.date;
          const min = number(day.min, 'min', -20, 45);
          const max = number(day.max, 'max', -20, 45);
          if (min > max) fail('最低溫高於最高溫');
          return { date: day.date, min, max, ...(day.rain === undefined ? {} : { rain: number(day.rain, 'rain', 0, 100) }) };
        });
        return { code: id, days };
      }),
    };
  }
  let warnings: Outlook['warnings'] = null;
  if (row.warnings !== null) {
    const w = record(row.warnings, 'warnings', ['fetchedAt', 'items']);
    warnings = {
      fetchedAt: time(w.fetchedAt, 'warnings.fetchedAt'),
      items: list(w.items, 'items', 400).map((x) => {
        const item = record(x, '特報', ['code', 'name', 'start', 'end']);
        if (typeof item.name !== 'string' || !WARNING_NAME.test(item.name)) return fail('特報名稱不對');
        return { code: code(item.code, '特報縣市'), name: item.name, start: time(item.start, 'start'), end: time(item.end, 'end') };
      }),
    };
  }
  return { format: OUTLOOK_FORMAT, source: 'cwa', forecast, warnings };
}

export function parseOutlookText(text: string): Outlook {
  if (text.length > MAX_OUTLOOK_CHARS) return fail('檔案過大');
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return fail('不是有效的 JSON');
  }
  return parseOutlook(value);
}

// ── 提醒 ──

export type CareKind = 'warning' | 'cold' | 'heat' | 'rain' | 'swing';
export interface CareNotice {
  kind: CareKind;
  title: string;
  /** 一句可以照著做的提醒 */
  care: string;
}

const taipeiDay = (ms: number): string => new Date(ms + 8 * HOUR).toISOString().slice(0, 10);
/** 「今天」「明天」「週三（12/30）」 */
export function dayName(date: string, today: string): string {
  const diff = Math.round((Date.parse(date) - Date.parse(today)) / DAY);
  if (diff === 0) return '今天';
  if (diff === 1) return '明天';
  const d = new Date(Date.parse(date));
  return `週${'日一二三四五六'[d.getUTCDay()]}（${d.getUTCMonth() + 1}/${d.getUTCDate()}）`;
}

const CARE = {
  cold: '厚外套、被子先拿出來；家裡的長輩和心血管不好的人，清晨和晚上要特別保暖。',
  heat: '中午盡量別在太陽下待太久，多喝水；別把長輩、小孩和毛孩單獨留在車上。',
  rain: '出門記得帶傘，路滑，騎車開車慢一點。',
  swing: '早晚多帶一件外套，方便穿脫。',
} as const;

/** 警特報的提醒：看名稱裡的字；認不得的就請大家留意氣象署的消息 */
export function warningCare(name: string): string {
  if (name.includes('颱風')) return '先備好水、食物和手電筒，陽台的東西收進來；非必要不要到海邊和山區。';
  if (/雨/.test(name)) return '避開低窪和山區道路，出門前先看路況。';
  if (name.includes('低溫')) return CARE.cold;
  if (name.includes('高溫')) return CARE.heat;
  if (/風/.test(name)) return '騎車過橋、海邊活動要小心，陽台的東西先收好。';
  if (name.includes('霧')) return '能見度差，開車開霧燈、保持距離。';
  return '出門前先看一下氣象署的最新消息。';
}

interface Finding {
  kind: Exclude<CareKind, 'warning'>;
  date: string;
  /** cold：這一波的最低溫；heat：最高溫；rain：連續天數；swing：溫差 */
  value: number;
  /** cold：比兩天內暖的那天平均低幾度（沒有突然降就沒有） */
  drop?: number;
}

const mean = (d: OutlookDay): number => (d.min + d.max) / 2;
const next = (a: string, b: string): number => Math.round((Date.parse(b) - Date.parse(a)) / DAY);

/** 一個縣市未來一週值得提醒的事。days 可以帶著前兩天：只拿來比「降了幾度」，不會提醒已經過去的日子 */
export function findings(days: readonly OutlookDay[], today: string): Finding[] {
  const week = days.filter((d) => d.date >= today && next(today, d.date) < 7);
  // 變冷：很冷（最低 10 度以下）或突然變冷（兩天內平均掉 6 度以上、而且真的會冷）。
  // 冷的日子接著來（中間最多斷一天）算同一波，整波只講一次、最低溫取整波最低的；下面兩種另算一波，才不會漏掉「後天再掉 8 度」：
  // 一般的冷之後出現驟降；回暖（比這一波最冷的那天平均高 3 度以上）之後又從回暖的高點掉 6 度以上。
  const colds: Finding[] = [];
  const coldDays = new Set<string>();
  let wave: { lastDay: string; sudden: boolean; low: number; peak: number } | undefined;
  for (const d of week) {
    const drop = Math.max(0, ...days.filter((b) => b.date < d.date && next(b.date, d.date) <= 2).map((b) => mean(b) - mean(d)));
    const sudden = drop >= DROP_MEAN && d.min <= DROP_BELOW;
    const cold = sudden || d.min <= COLD_MIN;
    const again = wave !== undefined && sudden && (!wave.sudden || (wave.peak - wave.low >= REBOUND && wave.peak - mean(d) >= DROP_MEAN));
    if (cold) coldDays.add(d.date);
    if (cold && (!wave || again || next(wave.lastDay, d.date) > 2)) {
      colds.push({ kind: 'cold', date: d.date, value: d.min, ...(sudden ? { drop: Math.round(drop) } : {}) });
      wave = { lastDay: d.date, sudden, low: mean(d), peak: mean(d) };
      continue;
    }
    if (!wave) continue;
    if (cold) {
      const now = colds[colds.length - 1];
      now.value = Math.min(now.value, d.min);
      wave.lastDay = d.date;
    }
    if (mean(d) < wave.low) wave.low = wave.peak = mean(d);
    else wave.peak = Math.max(wave.peak, mean(d));
  }
  const out: Finding[] = [...colds];
  // 其他三種：連著的日子算一波，每一波各記一件（全臺那一份要用「同一天開始」去湊縣市，不能只留第一波）
  const runs = (is: (d: OutlookDay) => boolean): OutlookDay[][] => {
    const all: OutlookDay[][] = [];
    for (const d of week.filter(is)) {
      const run = all[all.length - 1];
      if (run && next(run[run.length - 1].date, d.date) === 1) run.push(d);
      else all.push([d]);
    }
    return all;
  };
  for (const run of runs((d) => d.max >= HOT_MAX)) out.push({ kind: 'heat', date: run[0].date, value: Math.max(...run.map((d) => d.max)) });
  for (const run of runs((d) => d.rain !== undefined && d.rain >= RAINY)) if (run.length >= 2) out.push({ kind: 'rain', date: run[0].date, value: run.length });
  // 早晚溫差大：那一天本身已經講過變冷就不用再講，其他天照常提醒
  for (const run of runs((d) => d.max - d.min >= SWING && !coldDays.has(d.date))) out.push({ kind: 'swing', date: run[0].date, value: Math.round(run[0].max - run[0].min) });
  return out;
}

/** 一個數字，或幾個縣市的範圍（「9～14」） */
const span = (values: readonly number[]): string => {
  const [lo, hi] = [Math.round(Math.min(...values)), Math.round(Math.max(...values))];
  return lo === hi ? `${lo}` : `${lo}～${hi}`;
};

/** 同一天開始、同一種情況的一個或幾個縣市 → 一句話；幾個縣市的數字不同就寫範圍，不拿一個縣市的數字代表全部 */
function sentence(where: string, group: readonly Finding[], today: string): string {
  const { kind, date } = group[0];
  const when = dayName(date, today);
  const value = span(group.map((f) => f.value));
  if (kind === 'cold') {
    const drops = group.flatMap((f) => (f.drop === undefined ? [] : [f.drop]));
    return `${when}起${where}${drops.length > 0 ? '明顯變冷' : '很冷'}，最低約 ${value} 度${drops.length > 0 ? `，比前兩天低 ${span(drops)} 度左右` : ''}`;
  }
  if (kind === 'heat') return `${when}起${where}很熱，最高約 ${value} 度`;
  if (kind === 'rain') return `${when}起${where}連續 ${value} 天容易下雨`;
  return `${when}${where}早晚溫差大，差 ${value} 度左右`;
}

/** 已經生效、還沒到期、資料也夠新的警特報（先篩有效再去重：同縣市同名只留一筆）；颱風警報排最前面，畫面只放得下幾件時才不會被擠掉 */
export function activeWarnings(o: Outlook, nowIso: string): OutlookWarning[] {
  const now = Date.parse(nowIso);
  if (!o.warnings || now - Date.parse(o.warnings.fetchedAt) > WARNINGS_USABLE_MS) return [];
  const seen = new Set<string>();
  return o.warnings.items.filter((w) => {
    const key = `${w.code}${w.name}`;
    if (Date.parse(w.start) > now || Date.parse(w.end) <= now || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => Number(b.name.includes('颱風')) - Number(a.name.includes('颱風')));
}

const usable = (o: Outlook, nowIso: string): OutlookCounty[] =>
  o.forecast && Date.parse(nowIso) - Date.parse(o.forecast.fetchedAt) <= FORECAST_USABLE_MS ? o.forecast.counties : [];

/** 選了地區的人：只講他那個縣市 */
export function countyNotices(o: Outlook, countyCode: string, nowIso: string): CareNotice[] {
  const name = OUTLOOK_COUNTIES[countyCode]?.[0];
  if (!name) return [];
  const today = taipeiDay(Date.parse(nowIso));
  const warned = activeWarnings(o, nowIso).filter((w) => w.code === countyCode).map((w): CareNotice => ({ kind: 'warning', title: `${name}：${w.name}`, care: warningCare(w.name) }));
  const days = usable(o, nowIso).find((c) => c.code === countyCode)?.days ?? [];
  // 變冷每一波都講；其他的只講最近的一波，免得同一種提醒列好幾次
  const found = findings(days, today).filter((f, i, all) => f.kind === 'cold' || all.findIndex((x) => x.kind === f.kind) === i).map((f): CareNotice => ({ kind: f.kind, title: sentence(name, [f], today), care: CARE[f.kind] }));
  return [...warned, ...found];
}

/** 沒選地區的人：講全臺灣。同一件事至少要有三個本島縣市才講（警特報也一樣，颱風警報除外），免得一直提醒；
 *  不同縣市的情況、日期不混在一起：只用「同一種情況、同一天開始」的那幾個縣市，數字不同就寫範圍 */
export function islandNotices(o: Outlook, nowIso: string): CareNotice[] {
  const today = taipeiDay(Date.parse(nowIso));
  const out: CareNotice[] = [];
  const byName = new Map<string, Set<string>>();
  for (const w of activeWarnings(o, nowIso)) {
    if (OUTLOOK_COUNTIES[w.code][1] === '離島') continue;
    byName.set(w.name, (byName.get(w.name) ?? new Set<string>()).add(OUTLOOK_COUNTIES[w.code][0]));
  }
  for (const [name, set] of byName) {
    if (set.size < 3 && !name.includes('颱風')) continue; // 颱風警報影響生命安全：一個縣市就講
    const where = [...set];
    out.push({ kind: 'warning', title: `${name}：${where.length > 4 ? `${where.slice(0, 4).join('、')}等 ${where.length} 個縣市` : where.join('、')}`, care: warningCare(name) });
  }
  const all = usable(o, nowIso).filter((c) => OUTLOOK_COUNTIES[c.code][1] !== '離島').flatMap((c) => findings(c.days, today).map((f) => ({ f, area: OUTLOOK_COUNTIES[c.code][1] })));
  // 每一種情況、每一個開始的日子各自分組、各自數縣市。突然變冷每一波都講，其他的只講最近一次
  const groups: ((f: Finding) => boolean)[] = [(f) => f.kind === 'cold' && f.drop !== undefined, (f) => f.kind === 'cold' && f.drop === undefined, (f) => f.kind === 'heat', (f) => f.kind === 'rain', (f) => f.kind === 'swing'];
  for (const [index, is] of groups.entries()) {
    const byDate = new Map<string, typeof all>();
    for (const h of all.filter((x) => is(x.f))) byDate.set(h.f.date, [...(byDate.get(h.f.date) ?? []), h]);
    const enough = [...byDate.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).filter(([, g]) => g.length >= 3).map(([, g]) => g);
    for (const group of index === 0 ? enough : enough.slice(0, 1)) {
      const { kind } = group[0].f;
      out.push({ kind, title: sentence(areaName(group.map((h) => h.area)), group.map((h) => h.f), today), care: CARE[kind as keyof typeof CARE] });
    }
  }
  return out;
}

/** 「全臺各地」「北部」只在那一區每個縣市都符合時才用；只有一部分縣市就寫「部分地區」 */
function areaName(hits: readonly string[]): string {
  const areas = AREAS.filter((a) => hits.includes(a));
  const whole = Object.values(OUTLOOK_COUNTIES).filter(([, area]) => (areas as readonly string[]).includes(area)).length === hits.length;
  if (!whole) return `${areas.join('、')}部分地區`;
  return areas.length === AREAS.length ? '全臺各地' : areas.join('、');
}
