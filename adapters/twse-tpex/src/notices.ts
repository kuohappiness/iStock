// 每日重大訊息裡和股利、減資有關的公告（docs/tasks/trade-analysis.md 第 1 段；欄位見 docs/references/twse-tpex/README.md〈股利與報酬指數〉）。
// - 上市、上櫃公司的現金股利發放日只在這裡，而且只有最近一天的：過了就補不回來，所以存公告的原文，之後讀法改了也能從原文重讀。
// - 一次是全部公司的一整張表，不照代號問。
// - 整張表都沒有要的某一欄、或沒有一列看得懂日期：格式變了，整批不收（FormatError）。只有幾列怪的，那幾列略過、記筆數，
//   其他照收：明天來源就換掉了，不能為了一列怪的丟掉一整天。
import type { Site } from './client.ts';
import type { Venue } from './parse.ts';
import { FormatError, parseDate } from './parse.ts';

export interface NoticeFeed {
  /** 表的代稱（狀態用）。 */
  id: string;
  venue: Venue;
  site: Site;
  url: string;
}

export const NOTICE_FEEDS: readonly NoticeFeed[] = [
  { id: 'twse.notice', venue: 'TWSE', site: 'TWSE-OPENAPI', url: 'https://openapi.twse.com.tw/v1/opendata/t187ap04_L' },
  { id: 'tpex.notice', venue: 'TPEX', site: 'TPEX-OPENAPI', url: 'https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap04_O' },
];

/** 一則公告，照來源的原文（換行統一成 \n）。 */
export interface Notice {
  venue: Venue;
  code: string;
  /** 發言日期與時間（台北；HHMMSS，看不懂的照原文）。 */
  day: string;
  time: string;
  subject: string;
  /** 符合條款（例如「第14款」）。 */
  clause: string;
  text: string;
}

export interface ParsedNotices {
  /** 和股利、減資有關的。 */
  notices: Notice[];
  /** 整張表有哪幾個發言日期（不管和股利有沒有關）：知道哪幾天收過。 */
  days: string[];
  rows: number;
  /** 看不懂而沒收的：不是一列資料、日期或代號看不懂，或主旨、說明是空的（判斷不了和股利有沒有關）。 */
  skipped: number;
}

/** 兩個市場的欄位名稱不一樣；證交所的「主旨」後面多一個空格，比之前先去掉頭尾的空白。 */
const FIELDS = {
  code: ['公司代號', 'SecuritiesCompanyCode'], day: ['發言日期'], time: ['發言時間'], subject: ['主旨'], clause: ['符合條款'], text: ['說明'],
} as const;

/** 寬一點：多存幾則沒關係，漏了補不回來（2026-12-29 的 225 則裡約留 30 則）。第 14 款是決議股利、除權除息。 */
const SUBJECT = /股利|股息|紅利|除權|除息|配息|配股|配發|盈餘分|收益分配|資本公積|現金發放|發放現金|發放日|退還股款|減資|面額|換發|分割|停止過戶|基準日/;
const TEXT = /股利|股息|配息|配股|除權|除息|現金發放|發放現金|配發現金|發放日|退還股款|盈餘分|換發|停止過戶/;
/** 比對前去掉空白與換行：來源會在字的中間斷行。存的仍是原文。 */
const compact = (text: string) => text.replaceAll(/\s+/g, '');
const DIVIDEND_CLAUSE = /第\s*(?:14|１４|十四)\s*款/;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function parseNotices(feed: NoticeFeed, body: unknown): ParsedNotices {
  if (!Array.isArray(body)) throw new FormatError(`${feed.id}：回應不是一列一列的資料`);
  const out: ParsedNotices = { notices: [], days: [], rows: body.length, skipped: 0 };
  const records = body.filter(isRecord);
  out.skipped = body.length - records.length;
  const days = new Set<string>();
  const rows = records.map((raw) => new Map(Object.entries(raw).map(([key, value]) => [key.trim(), value])));
  for (const names of Object.values(FIELDS)) if (body.length && !rows.some((row) => names.some((n) => row.has(n)))) throw new FormatError(`${feed.id}：少了「${names[0]}」這一欄`);
  let readable = false;
  for (const row of rows) {
    const field = (names: readonly string[]) => {
      const value = names.map((n) => row.get(n)).find((v) => v !== undefined && v !== null);
      return value === undefined ? '' : String(value).replaceAll('\r\n', '\n').trim();
    };
    const [code, time, subject, clause, text] = [FIELDS.code, FIELDS.time, FIELDS.subject, FIELDS.clause, FIELDS.text].map(field) as [string, string, string, string, string];
    const day = parseDate(field(FIELDS.day));
    if (!day || !code) { out.skipped++; continue; }
    days.add(day);
    if (subject && text) readable = true;
    if (SUBJECT.test(compact(subject)) || TEXT.test(compact(text)) || DIVIDEND_CLAUSE.test(clause)) out.notices.push({ venue: feed.venue, code, day, time: /^\d{1,6}$/.test(time) ? time.padStart(6, '0') : time, subject, clause, text });
    else if (!subject || !text) out.skipped++;
  }
  if (body.length && !days.size) throw new FormatError(`${feed.id}：沒有一列看得懂發言日期與代號`);
  if (body.length && !readable) throw new FormatError(`${feed.id}：每一列的主旨或說明都是空的`);
  out.days = [...days].sort();
  return out;
}

/**
 * 公告裡寫的除權息交易日與普通股的現金股利發放日；沒有這一項、或寫「不適用」「另行公告」的不給。
 * 固定的格式一項一行（「4.除權（息）交易日:116/01/18」），冒號與括號全形半形都有。
 */
export function noticeDates(notice: Pick<Notice, 'text'>): { exDay?: string; payDay?: string } {
  const item = (label: RegExp) => {
    for (const line of notice.text.split('\n')) {
      const m = label.exec(line);
      const day = m && parseDate(/^\s*(\d{2,4}[/年]\d{1,2}[/月]\d{1,2}日?)/.exec(line.slice(m.index + m[0].length))?.[1]);
      if (day) return day;
    }
    return undefined;
  };
  // 後面那一種是 ETF 的（shares.ts 的 ETF_PAYOUTS）。
  const exDay = item(/^\s*\d+\s*[.、．]\s*除權\s*[(（]?\s*息\s*[)）]?\s*交易日[^:：]*[:：]|^除息交易日:/);
  const payDay = item(/^\s*\d+\s*[.、．]\s*(?:普通股)?現金股利發放日期?[^:：]*[:：]|^收益分配發放日:/);
  return { ...(exDay ? { exDay } : {}), ...(payDay ? { payDay } : {}) };
}
