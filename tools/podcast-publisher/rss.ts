// RSS 解析（#197）：自己寫的最小 XML 解析器（沒有 npm 依賴）＋ RSS 2.0／iTunes 欄位擷取。
//
// 安全取捨：
// - 不支援 DTD：DOCTYPE 內部子集、獨立的 <!ENTITY 等宣告、第二個 DOCTYPE 一律整份拒絕（避免實體展開攻擊）；只解 XML 內建實體與數字實體。
//   依所在結構判斷：CDATA 裡只是提到「<!ENTITY」的文字照常發布。
// - 結束標籤「</ 名稱>」、註解內的「--」、不在文件開頭的 XML 宣告都是壞 XML，整份拒絕。
// - 照 XML 規則：未宣告的實體（例如 CDATA 外的 &nbsp;）、裸 &、指向不合法字元的數字實體、XML 不允許的控制字元、
//   同一個元素重複的屬性，一律整份拒絕。CDATA 內的文字原樣保留，其中的 HTML 實體由 plainText 另外處理。
// - 任何結構錯誤（標籤不成對、沒結束、兩個根、太深、太多元素）都丟 format 錯誤，呼叫端保留上一版。
// - 文字欄位一律「去 HTML → 解實體 → 去控制字元 → 壓縮空白 → 截斷」成純文字；App 以文字顯示，不會被當 HTML。
// - 所有掃描都是單趟（不用會回溯的正規表示式找結束標記），8 MB 內的惡意輸入也不會跑成平方級。
// - 錯誤訊息只寫錯誤種類與位置（第幾個字），**不放任何 RSS 原文**（CLI 會印到 CI 紀錄；未發布的文字不能因為一個沒跳脫的 & 外流）。
// - 編碼：只收 UTF-8（publish.ts 一律以 UTF-8 解碼）；XML 宣告寫了其他編碼就整份拒絕，不以別的編碼誤讀。
// - 命名空間：iTunes 與 content 欄位依「命名空間 URI＋區域名稱」辨識，不看字面前綴（換前綴照收、同前綴綁到別的 URI 不收）。

import { createHash } from 'node:crypto';
import { MAX_EPISODES, MAX_DURATION_S, MAX_EPISODE_SUMMARY_CHARS, MAX_SHOW_DESCRIPTION_CHARS, MAX_TITLE_CHARS, type ShowEpisode } from '../../src/podcast/show-file.ts';
import { MAX_XML_DEPTH, MAX_XML_ELEMENTS, PublisherError } from './config.ts';

export interface XmlElement {
  /** 原始的限定名稱（含前綴） */
  name: string;
  /** 區域名稱（去掉前綴） */
  local: string;
  /** 命名空間 URI；沒有命名空間（或前綴未宣告）是 '' */
  ns: string;
  attrs: Record<string, string>;
  children: XmlElement[];
  /** 直接文字內容（文字節點已解實體，CDATA 原樣）；子元素的文字不算 */
  text: string;
}

/** 丟 format 錯誤；at 是在原文中的位置（只報位置，不帶原文） */
const fail = (message: string, at?: number): never => {
  throw new PublisherError('format', at === undefined ? message : `${message}（第 ${at} 字附近）`);
};

export const ITUNES_NS = 'http://www.itunes.com/dtds/podcast-1.0.dtd';
export const CONTENT_NS = 'http://purl.org/rss/1.0/modules/content/';
const XML_NS = 'http://www.w3.org/XML/1998/namespace';

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const HTML_ENTITIES: Record<string, string> = {
  ...XML_ENTITIES,
  nbsp: ' ',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  middot: '·',
  bull: '•',
  copy: '©',
  reg: '®',
  trade: '™',
};

/** XML 1.0 允許的字元（Char 產生式） */
const isXmlChar = (n: number) => n === 0x9 || n === 0xa || n === 0xd || (n >= 0x20 && n <= 0xd7ff) || (n >= 0xe000 && n <= 0xfffd) || (n >= 0x10000 && n <= 0x10ffff);

function codePoint(n: number): string {
  if (!Number.isFinite(n) || n <= 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return '�';
  return String.fromCodePoint(n);
}

/** 解實體（HTML 用，寬鬆）：不認得的名稱原樣保留 */
export function decodeEntities(text: string, table: Record<string, string> = XML_ENTITIES): string {
  return text.replace(/&(#x[0-9a-fA-F]{1,8}|#[0-9]{1,10}|[A-Za-z][A-Za-z0-9]{0,15});/g, (whole, body: string) => {
    if (body[0] === '#') return codePoint(body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10));
    // 只查自有鍵：&constructor; 之類的名稱不會取到物件繼承來的屬性
    return Object.hasOwn(table, body) ? table[body] : whole;
  });
}

/** 解實體（XML 用，嚴格）：只收五個內建實體與指向合法字元的數字實體；裸 &、未宣告實體一律拒絕（錯誤只報位置，at＝text 在原文中的起點） */
export function decodeXmlText(text: string, at = 0): string {
  if (!text.includes('&')) return text;
  let out = '';
  let i = 0;
  for (;;) {
    const amp = text.indexOf('&', i);
    if (amp < 0) return out + text.slice(i);
    out += text.slice(i, amp);
    // 找不到合法的參照就整份拒絕（丟錯），所以每個 & 往後找「;」最多一次失敗，不會跑成平方級
    const semi = text.indexOf(';', amp + 1);
    const body = semi < 0 ? '' : text.slice(amp + 1, semi);
    if (/^#x[0-9a-fA-F]+$/.test(body) || /^#[0-9]+$/.test(body)) {
      // XML 的字元參照可以有前導零（&#00065; 就是 A）；去掉前導零後再看數值是否指向合法字元
      const hex = body[1] === 'x';
      const digits = body.slice(hex ? 2 : 1).replace(/^0+(?=.)/, '');
      const n = digits.length > 8 ? NaN : parseInt(digits, hex ? 16 : 10);
      if (!isXmlChar(n)) fail('數字實體指向不合法的字元', at + amp);
      out += String.fromCodePoint(n);
    } else if (Object.hasOwn(XML_ENTITIES, body)) {
      out += XML_ENTITIES[body];
    } else {
      // 不把實體名稱或 & 之後的文字放進訊息：沒跳脫的 & 會讓「到下一個分號」的整段原文被當成名稱
      fail(body && /^[A-Za-z_][A-Za-z0-9._-]{0,31}$/.test(body) ? '未宣告的實體' : '裸露的 & 字元', at + amp);
    }
    i = semi + 1;
  }
}

const isSpace = (ch: string) => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
// XML 1.0（第 5 版）的 NameStartChar／NameChar：含非 ASCII 字元（合法的中文等擴充元素名稱照收）
const NAME_START_CLASS = ':A-Z_a-z\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u02FF\\u0370-\\u037D\\u037F-\\u1FFF\\u200C-\\u200D\\u2070-\\u218F\\u2C00-\\u2FEF\\u3001-\\uD7FF\\uF900-\\uFDCF\\uFDF0-\\uFFFD\\u{10000}-\\u{EFFFF}';
const NAME_CHAR_CLASS = `${NAME_START_CLASS}\\-.0-9\\u00B7\\u0300-\\u036F\\u203F-\\u2040`;
const NAME_SRC = `[${NAME_START_CLASS}][${NAME_CHAR_CLASS}]*`;
/* eslint-disable no-misleading-character-class -- XML 1.0 的 NameChar 本來就含組合附加符號（U+0300–U+036F），逐字照規格 */
const NAME_START = new RegExp(`[${NAME_START_CLASS}]`, 'u');
const NAME_CHAR = new RegExp(`[${NAME_CHAR_CLASS}]`, 'u');
/** 開頭的 XML 名稱 */
const LEADING_NAME = new RegExp(`^${NAME_SRC}`, 'u');
/** 開始標籤：名稱＋其餘（屬性） */
const START_TAG = new RegExp(`^(${NAME_SRC})([\\s\\S]*)$`, 'u');
/** 結束標籤：名稱後只可接空白 */
const END_TAG = new RegExp(`^(${NAME_SRC})[ \\t\\r\\n]*$`, 'u');
/**
 * XML 宣告（XMLDecl）：version 必填且在最前，encoding、standalone 選填且照順序。
 * encoding 只收 UTF-8（大小寫不分）：publish.ts 一律以 UTF-8 解碼，宣告別的編碼（例如 ISO-8859-1）的檔即使位元組剛好能解成 UTF-8，
 * 讀出來的也是另一段文字，整份拒絕。
 */
const XML_DECL = /^<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*("1\.[0-9]+"|'1\.[0-9]+')(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*("[Uu][Tt][Ff]-8"|'[Uu][Tt][Ff]-8'))?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*("(?:yes|no)"|'(?:yes|no)'))?[ \t\r\n]*\?>$/;
/** PubidLiteral（XML 1.0 [12][13]）：雙引號內可有 '，單引號內不可 */
const PUBID = `"[ \\r\\na-zA-Z0-9\\-'()+,./:=?;!*#@$_%]*"|'[ \\r\\na-zA-Z0-9\\-()+,./:=?;!*#@$_%]*'`;
/** DOCTYPE（不含內部子集）：根名稱必填；外部識別碼選填（SYSTEM "…"／PUBLIC 公共識別碼 "…"），公共識別碼只收 PubidChar */
const DOCTYPE = new RegExp(
  `^<!DOCTYPE[ \\t\\r\\n]+${NAME_SRC}(?:[ \\t\\r\\n]+(?:SYSTEM[ \\t\\r\\n]+("[^"]*"|'[^']*')|PUBLIC[ \\t\\r\\n]+(${PUBID})[ \\t\\r\\n]+("[^"]*"|'[^']*')))?[ \\t\\r\\n]*>$`,
  'u',
);
/** XML 的空白（S 產生式）：只有空格、tab、CR、LF；不含不斷行空白等 Unicode 空白 */
const XML_SPACE_ONLY = /^[ \t\r\n]*$/;
/* eslint-enable no-misleading-character-class */

/** 屬性：單趟掃描；名稱必須是 XML 名稱、值必須加引號、同一個元素不可重複（at＝source 在原文中的起點，錯誤只報位置） */
function parseAttrs(source: string, at: number): Record<string, string> {
  const attrs: Record<string, string> = Object.create(null) as Record<string, string>;
  let i = 0;
  const n = source.length;
  for (;;) {
    const start = i;
    while (i < n && isSpace(source[i])) i++;
    if (i >= n) break;
    if (i === start) fail('屬性之間沒有空白', at + i);
    const nameMatch = LEADING_NAME.exec(source.slice(i, i + 256));
    if (!nameMatch || !NAME_START.test(String.fromCodePoint(source.codePointAt(i)!))) fail('屬性格式不符', at + i);
    const name = nameMatch![0];
    i += name.length;
    if (i < n && NAME_CHAR.test(String.fromCodePoint(source.codePointAt(i)!))) fail('屬性名稱過長', at + i);
    while (i < n && isSpace(source[i])) i++;
    if (source[i] !== '=') fail('屬性格式不符', at + i);
    i++;
    while (i < n && isSpace(source[i])) i++;
    const quote = source[i];
    if (quote !== '"' && quote !== "'") fail('屬性值沒有引號', at + i);
    const end = source.indexOf(quote, i + 1);
    if (end < 0) fail('屬性值沒有結束', at + i);
    const raw = source.slice(i + 1, end);
    if (raw.includes('<')) fail('屬性值含 <', at + i);
    if (Object.hasOwn(attrs, name)) fail('屬性重複', at + start);
    attrs[name] = decodeXmlText(raw, at + i + 1);
    i = end + 1;
  }
  return { ...attrs };
}

// eslint-disable-next-line no-control-regex
const XML_FORBIDDEN_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/;

/** 限定名稱 → 前綴與區域名稱 */
function splitQName(qname: string): { prefix: string; local: string } {
  const colon = qname.indexOf(':');
  return colon < 0 ? { prefix: '', local: qname } : { prefix: qname.slice(0, colon), local: qname.slice(colon + 1) };
}

/**
 * DOCTYPE 宣告的結尾：從 from 起第一個**不在引號內**的 >；引號外出現 [（內部子集）就拒絕。
 * 引號內的 [、> 是外部識別碼的一部分（例如 SYSTEM "a[1].dtd"），不影響判斷。沒有結尾回 -1。單趟。
 */
function doctypeEnd(src: string, from: number): number {
  let quote = '';
  for (let j = from; j < src.length; j++) {
    const ch = src[j];
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '[') fail('不接受 DOCTYPE 內部子集（含 ENTITY）', j);
    else if (ch === '>') return j;
  }
  return -1;
}

/** 解析 XML 成元素樹（只有一個根）；元素帶命名空間 URI 與區域名稱 */
export function parseXml(source: string): XmlElement {
  const src = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  // ENTITY 只可能出現在 DOCTYPE 內部子集（引號外的 [ 就拒絕）或成為一個獨立的 <! 宣告（不是 DOCTYPE 就拒絕）；
  // 依所在結構判斷，CDATA 或註解裡只是提到「<!ENTITY」的文字不受影響
  const forbidden = XML_FORBIDDEN_CHARS.exec(src);
  if (forbidden) fail('含 XML 不允許的控制字元', forbidden.index);
  const stack: XmlElement[] = [];
  /** 每一層的前綴 → URI（'' 是預設命名空間） */
  const scopes: Map<string, string>[] = [new Map([['xml', XML_NS]])];
  /** 前綴 → URI。沒有前綴且沒宣告預設命名空間 → ''；**有前綴但沒宣告** → 不會等於任何真的 URI 的記號（不會被當成 RSS 本身的元素） */
  const lookupNs = (prefix: string) => {
    for (let k = scopes.length - 1; k >= 0; k--) {
      const uri = scopes[k].get(prefix);
      if (uri !== undefined) return uri;
    }
    return prefix === '' ? '' : `\u0000unbound:${prefix}`;
  };
  let root: XmlElement | undefined;
  let doctypeSeen = false;
  let count = 0;
  let i = 0;
  const appendText = (value: string, raw: boolean, at: number) => {
    const top = stack[stack.length - 1];
    if (!top) {
      // 根元素外只可有 XML 的空白（S：空格、tab、CR、LF）；不斷行空白等不是
      if (!XML_SPACE_ONLY.test(value)) fail('根元素外有文字', at);
      return;
    }
    if (!raw && value.includes(']]>')) fail('文字中出現 ]]>', at + value.indexOf(']]>'));
    top.text += raw ? value : decodeXmlText(value, at);
  };
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt < 0) {
      appendText(src.slice(i), false, i);
      break;
    }
    if (lt > i) appendText(src.slice(i, lt), false, i);
    if (src.startsWith('<?', lt)) {
      const end = src.indexOf('?>', lt + 2);
      if (end < 0) fail('處理指令沒有結束', lt);
      const target = LEADING_NAME.exec(src.slice(lt + 2, Math.min(end, lt + 66)))?.[0];
      if (!target) fail('處理指令沒有名稱', lt);
      const after = src[lt + 2 + target!.length];
      if (lt + 2 + target!.length < end && !isSpace(after)) fail('處理指令名稱後面要接空白', lt);
      if (target!.toLowerCase() === 'xml') {
        // XML 宣告只能出現在文件最開頭（BOM 之後的第 0 個字）；第二個、或出現在其他位置的都不合法
        if (lt !== 0) fail('XML 宣告不在文件開頭', lt);
        // 照 XMLDecl 文法：version 必填、只收小寫 xml、屬性照順序；encoding 只收 UTF-8
        if (!XML_DECL.test(src.slice(lt, end + 2))) fail('XML 宣告格式不符（缺 version、屬性不合或編碼不是 UTF-8）', lt);
      }
      i = end + 2;
    } else if (src.startsWith('<!--', lt)) {
      // 註解內不可有「--」（XML 規則），也不可用「--->」結束：第一個「--」必須就是結尾的「-->」
      const dd = src.indexOf('--', lt + 4);
      if (dd < 0) fail('註解沒有結束', lt);
      if (src[dd + 2] !== '>') fail('註解內不可有 --', dd);
      i = dd + 3;
    } else if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt + 9);
      if (end < 0) fail('CDATA 沒有結束', lt);
      if (!stack.length) fail('根元素外有 CDATA', lt);
      appendText(src.slice(lt + 9, end), true, lt + 9);
      i = end + 3;
    } else if (src.startsWith('<!', lt)) {
      if (!/^<!DOCTYPE[ \t\r\n]/.test(src.slice(lt, lt + 10)) || root || stack.length) fail('不接受 DOCTYPE 內部子集或其他宣告（含 ENTITY）', lt);
      if (doctypeSeen) fail('DOCTYPE 重複', lt);
      // 結尾是第一個不在引號內的 >；引號外的 [ 是內部子集，拒絕（引號內的 [ 是識別碼的一部分）
      const end = doctypeEnd(src, lt + 9);
      if (end < 0) fail('宣告沒有結束', lt);
      // 照 doctypedecl 文法：根名稱必填，外部識別碼只收 SYSTEM／PUBLIC 的標準形式
      if (!DOCTYPE.test(src.slice(lt, end + 1))) fail('DOCTYPE 格式不符（缺根名稱或識別碼不合）', lt);
      doctypeSeen = true;
      i = end + 1;
    } else if (src.startsWith('</', lt)) {
      const end = src.indexOf('>', lt + 2);
      if (end < 0) fail('結束標籤沒有結束', lt);
      // 結束標籤：</名稱 後面只可接空白再接 >；「</ rss>」（</ 後面有空白）不合法
      const endMatch = END_TAG.exec(src.slice(lt + 2, end));
      if (!endMatch) fail('結束標籤格式不符', lt);
      const name = endMatch![1];
      const top = stack.pop();
      if (!top || top.name !== name) fail('結束標籤不成對', lt);
      scopes.pop();
      i = end + 1;
    } else {
      // 開始標籤：找第一個不在引號內的 >
      let j = lt + 1;
      let quote = '';
      for (; j < src.length; j++) {
        const ch = src[j];
        if (quote) {
          if (ch === quote) quote = '';
        } else if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '>') break;
      }
      if (j >= src.length) fail('開始標籤沒有結束', lt);
      const inner = src.slice(lt + 1, j);
      const selfClosing = inner.endsWith('/');
      const body = selfClosing ? inner.slice(0, -1) : inner;
      const match = START_TAG.exec(body);
      if (!match) fail('標籤名稱不符', lt);
      const attrs = parseAttrs(match![2], lt + 1 + match![1].length);
      // 命名空間宣告：xmlns="…"（預設）與 xmlns:前綴="…"，作用於這個元素與其子孫
      const scope = new Map<string, string>();
      for (const [key, value] of Object.entries(attrs)) {
        if (key === 'xmlns') scope.set('', value);
        else if (key.startsWith('xmlns:')) scope.set(key.slice(6), value);
      }
      scopes.push(scope);
      const { prefix, local } = splitQName(match![1]);
      const element: XmlElement = { name: match![1], local, ns: lookupNs(prefix), attrs, children: [], text: '' };
      if (++count > MAX_XML_ELEMENTS) fail('元素過多', lt);
      const parent = stack[stack.length - 1];
      if (parent) parent.children.push(element);
      else if (root) fail('有兩個根元素', lt);
      else root = element;
      if (selfClosing) scopes.pop();
      else {
        stack.push(element);
        if (stack.length > MAX_XML_DEPTH) fail('巢狀過深', lt);
      }
      i = j + 1;
    }
  }
  if (stack.length) fail('元素沒有結束');
  if (!root) fail('沒有根元素');
  return root!;
}

/** 子元素：依命名空間 URI（RSS 本身的元素沒有命名空間，是 ''）與區域名稱，不看字面前綴 */
const child = (el: XmlElement | undefined, local: string, ns = '') => el?.children.find((c) => c.local === local && c.ns === ns);
const childText = (el: XmlElement | undefined, local: string, ns = '') => child(el, local, ns)?.text;

// eslint-disable-next-line no-control-regex
const CONTROL_EXCEPT_SPACE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

const BLOCK_TAGS = new Set(['p', 'br', 'div', 'li', 'ul', 'ol', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'tr', 'td', 'th', 'blockquote', 'hr', 'section', 'article', 'header', 'footer', 'table']);

/**
 * 去 HTML 標籤（單趟）：區塊標籤換成空白（段落之間不黏在一起），行內標籤直接拿掉（「一個<em>合成</em>的」不多出空白），
 * script／style 連內容一起拿掉（沒有結束標籤就拿掉到結尾）；HTML 註解整段拿掉到「-->」（沒有結尾就拿掉到結尾）。
 * 只有「< 後面緊接字母、/字母、! 或 ?」才是標籤的起點；其他的 <（例如解碼後的「1 < 2」）是文字。
 * 標籤結尾是第一個**不在引號內**的 >（屬性值裡的 > 不會提早結束標籤）；標籤沒有結尾就把剩下的當文字。
 * 每個位置最多看一次（找不到結束標記就直接結束），不會因為大量未閉合的起始標記而跑成平方級。
 */
export function stripTags(html: string): string {
  const parts: string[] = [];
  let i = 0;
  let textFrom = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;
    if (html.startsWith('<!--', lt)) {
      // HTML 註解整段略過到「-->」（含 <!--> 與 <!---> 這兩種空註解）；不當一般標籤掃到第一個 >，
      // 否則「<!-- 內部備註 > 還有 -->」裡 > 後面的備註會變成公開的正文。沒有結尾就拿掉到結尾。
      parts.push(html.slice(textFrom, lt));
      const close = html.indexOf('-->', lt + 2);
      if (close < 0) return parts.join('');
      i = textFrom = close + 3;
      continue;
    }
    const next = html[lt + 1] ?? '';
    const isTagStart = /[A-Za-z!?]/.test(next) || (next === '/' && /[A-Za-z]/.test(html[lt + 2] ?? ''));
    if (!isTagStart) {
      i = lt + 1; // 這個 < 是文字
      continue;
    }
    const gt = tagEnd(html, lt + 1);
    if (gt < 0) break; // 後面沒有結尾：剩下的都當文字
    parts.push(html.slice(textFrom, lt));
    // 完整的標籤名稱（含連字號等）：<style-guide> 的名稱是 style-guide，不是 style
    const m = /^\/?([A-Za-z][A-Za-z0-9:_.-]*)/.exec(html.slice(lt + 1, Math.min(gt, lt + 64)));
    const name = m ? m[1].toLowerCase() : '';
    const closing = next === '/';
    if (!closing && (name === 'script' || name === 'style')) {
      // 在原文上找結束標籤（不用整份小寫字串的位置：小寫後長度會變的字元會讓位置錯開）
      const endGt = rawTextEnd(html, gt + 1, name);
      if (endGt < 0) return parts.join(''); // 沒有結束標籤：拿掉到結尾
      parts.push(' ');
      i = textFrom = endGt + 1;
      continue;
    }
    if (BLOCK_TAGS.has(name)) parts.push(' ');
    i = textFrom = gt + 1;
  }
  parts.push(html.slice(textFrom));
  return parts.join('');
}

/** 標籤結尾：從 from 起第一個**不在引號內**的 >（引號只在 = 或空白之後才算開始）；沒有回 -1 */
function tagEnd(html: string, from: number): number {
  let quote = '';
  for (let j = from; j < html.length; j++) {
    const ch = html[j];
    if (quote) {
      if (ch === quote) quote = '';
    } else if ((ch === '"' || ch === "'") && /[=\s]/.test(html[j - 1])) quote = ch;
    else if (ch === '>') return j;
  }
  return -1;
}

/**
 * script／style 內容的結尾：從 from 起找「</名稱」且名稱後面緊接空白、/ 或 >（大小寫不分，直接比原文），回傳該結束標籤的 > 位置；沒有回 -1。
 * </style-guide> 不算 style 的結束。每個「</」只看一次（單趟）。
 */
function rawTextEnd(html: string, from: number, name: string): number {
  let k = html.indexOf('</', from);
  while (k >= 0) {
    const after = html[k + 2 + name.length] ?? '';
    if (html.slice(k + 2, k + 2 + name.length).toLowerCase() === name && (after === '>' || after === '/' || /\s/.test(after))) {
      return html.indexOf('>', k + 2 + name.length);
    }
    k = html.indexOf('</', k + 2);
  }
  return -1;
}

/** HTML → 單行純文字 */
export function plainText(html: string): string {
  let t = stripTags(html);
  t = decodeEntities(t, HTML_ENTITIES);
  t = t.replace(CONTROL_EXCEPT_SPACE, '');
  return t.replace(/[\s\u00a0\u2028\u2029]+/g, ' ').trim();
}

/** 依序取第一個清理成純文字後有內容的欄位（空元素、純空白、只有空標籤都算沒有）；都沒有回空字串 */
export function firstPlainText(...sources: (string | undefined)[]): string {
  for (const source of sources) {
    if (source === undefined) continue;
    const text = plainText(source);
    if (text) return text;
  }
  return '';
}

/** 以碼位截斷；超過時保留 max-1 字並加「…」 */
export function truncate(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('').trimEnd()}…`;
}

/** itunes:duration：「時:分:秒」「分:秒」或秒數；不合理回 null */
export function parseDuration(value: string): number | null {
  const v = value.trim();
  let seconds: number;
  if (/^\d{1,6}$/.test(v)) seconds = Number(v);
  else {
    const m = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{2})$/.exec(v);
    if (!m) return null;
    const [h, min, s] = [Number(m[1] ?? 0), Number(m[2]), Number(m[3])];
    if (min >= 60 || s >= 60) return null;
    seconds = h * 3600 + min * 60 + s;
  }
  return seconds <= MAX_DURATION_S ? seconds : null;
}

export interface FeedDraft {
  title: string;
  description: string;
  coverUrl?: string;
  episodes: ShowEpisode[];
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
/** RFC 822／2822 的時區名稱（分鐘） */
const ZONES: Record<string, number> = { UT: 0, UTC: 0, GMT: 0, Z: 0, EST: -300, EDT: -240, CST: -360, CDT: -300, MST: -420, MDT: -360, PST: -480, PDT: -420 };

/** 支援的年份範圍（明確實作，不交給 Date.UTC：它會把 0–99 年加上 1900） */
export const MIN_PUB_YEAR = 1970;
export const MAX_PUB_YEAR = 9999;

const isLeap = (year: number) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
const daysIn = (year: number, month: number) => [31, isLeap(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];

/** 公曆日期 → 自 1970-01-01 起的天數（不經 Date.UTC，年份不會被換算） */
function daysFromEpoch(year: number, month: number, day: number): number {
  // Howard Hinnant 的 days_from_civil
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const mp = (month + 9) % 12;
  const doy = Math.floor((153 * mp + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

/**
 * pubDate → 毫秒時間戳；不合回 undefined（該集略過）。不用 Date.parse：它會把 2 月 30 日換算成 3 月、把沒有時區的字串當本機時間。
 * 收 RFC 822／2822（「Mon, 30 Nov 2026 08:00:00 +0800」，星期可省略、秒可省略、年份可為兩位數）與帶時區的 ISO 8601；
 * 必須是真的存在的曆日與時刻、而且**一定要有時區**。
 * - 年份：四位數照字面；RFC 822 的兩位數年份依 RFC 2822 §4.3（00–49 → 20xx、50–99 → 19xx）。只收 1970–9999 年，範圍外略過。
 * - 精度：毫秒。ISO 的小數秒取到毫秒，**超過毫秒的部分無條件進位**（寧可晚一點點，不讓排程中的單集提前發布）。
 */
export function parsePubDate(value: string): number | undefined {
  const v = value.trim().replace(/\s+/g, ' ');
  let year: number, month: number, day: number, hour: number, minute: number, second: number, offset: number;
  let millis = 0;
  const rfc = /^(?:[A-Za-z]{3}, ?)?(\d{1,2}) ([A-Za-z]{3}) (\d{4}|\d{2}) (\d{2}):(\d{2})(?::(\d{2}))? ([+-]\d{4}|[A-Za-z]{1,3})$/.exec(v);
  const iso = rfc ? null : /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2})$/.exec(v);
  let zone: string;
  if (rfc) {
    day = Number(rfc[1]);
    month = MONTHS.indexOf(rfc[2].toLowerCase()) + 1;
    year = rfc[3].length === 2 ? (Number(rfc[3]) < 50 ? 2000 : 1900) + Number(rfc[3]) : Number(rfc[3]);
    [hour, minute, second] = [Number(rfc[4]), Number(rfc[5]), Number(rfc[6] ?? 0)];
    zone = rfc[7];
  } else if (iso) {
    [year, month, day] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
    [hour, minute, second] = [Number(iso[4]), Number(iso[5]), Number(iso[6] ?? 0)];
    if (iso[7]) {
      const frac = iso[7].padEnd(9, '0');
      millis = Number(frac.slice(0, 3)) + (Number(frac.slice(3)) > 0 ? 1 : 0);
    }
    zone = iso[8].replace(':', '');
  } else {
    return undefined;
  }
  if (/^[+-]\d{4}$/.test(zone)) {
    const [zh, zm] = [Number(zone.slice(1, 3)), Number(zone.slice(3, 5))];
    if (zh > 23 || zm > 59) return undefined;
    offset = (zone[0] === '-' ? -1 : 1) * (zh * 60 + zm);
  } else if (Object.hasOwn(ZONES, zone.toUpperCase())) {
    offset = ZONES[zone.toUpperCase()];
  } else {
    return undefined;
  }
  if (year < MIN_PUB_YEAR || year > MAX_PUB_YEAR) return undefined;
  if (month < 1 || month > 12 || day < 1 || day > daysIn(year, month) || hour > 23 || minute > 59 || second > 59) return undefined;
  return ((daysFromEpoch(year, month, day) * 24 + hour) * 60 + minute) * 60_000 + second * 1000 + millis - offset * 60_000;
}

const stableId = (source: string) => createHash('sha256').update(source, 'utf8').digest('hex').slice(0, 16);

/**
 * RSS 文字 → 節目草稿（單集新到舊、最多 30 集）。沒有節目名稱或沒有可用單集就丟 format 錯誤。
 * @param now 發布時間：pubDate 晚於它的（排程中、尚未發布的）集數在取前 30 集之前就排除
 */
export function parseFeed(xml: string, now: Date): FeedDraft {
  const root = parseXml(xml);
  if (root.local !== 'rss' || root.ns !== '') fail('不是 RSS');
  const channel = child(root, 'channel');
  if (!channel) fail('RSS 沒有 channel');
  const title = truncate(plainText(childText(channel, 'title') ?? ''), MAX_TITLE_CHARS);
  if (!title) fail('節目沒有名稱');
  const description = truncate(firstPlainText(childText(channel, 'description'), childText(channel, 'summary', ITUNES_NS)), MAX_SHOW_DESCRIPTION_CHARS);
  // 空的 iTunes href 不遮住有效的 <image><url>；非空但不合格的網址照樣交給發布端拒絕
  const coverUrl = [child(channel, 'image', ITUNES_NS)?.attrs.href, childText(child(channel, 'image'), 'url')]
    .map((v) => v?.trim())
    .find((v) => !!v);

  const candidates: (ShowEpisode & { key: string; order: number })[] = [];
  channel!.children
    .filter((c) => c.local === 'item' && c.ns === '')
    .forEach((it, order) => {
      const epTitle = truncate(plainText(childText(it, 'title') ?? ''), MAX_TITLE_CHARS);
      const time = parsePubDate(childText(it, 'pubDate') ?? '');
      if (!epTitle || time === undefined || time > now.getTime()) return;
      const key = childText(it, 'guid')?.trim() || child(it, 'enclosure')?.attrs.url?.trim() || childText(it, 'link')?.trim() || `${epTitle}|${time}`;
      const summary = firstPlainText(childText(it, 'summary', ITUNES_NS), childText(it, 'description'), childText(it, 'encoded', CONTENT_NS));
      const duration = childText(it, 'duration', ITUNES_NS);
      candidates.push({
        key,
        order,
        id: stableId(key),
        title: epTitle,
        published: new Date(time).toISOString(),
        duration_s: duration === undefined ? null : parseDuration(duration),
        summary: truncate(summary, MAX_EPISODE_SUMMARY_CHARS),
      });
    });
  // 新到舊；同時間依 RSS 原順序
  candidates.sort((a, b) => Date.parse(b.published) - Date.parse(a.published) || a.order - b.order);
  const seen = new Set<string>();
  const episodes: ShowEpisode[] = [];
  for (const c of candidates) {
    if (seen.has(c.id)) continue;
    seen.add(c.id);
    episodes.push({ id: c.id, title: c.title, published: c.published, duration_s: c.duration_s, summary: c.summary });
    if (episodes.length >= MAX_EPISODES) break;
  }
  if (!episodes.length) fail('沒有任何可用的單集');
  return { title, description, coverUrl, episodes };
}
