// 下市、下櫃的公司（docs/tasks/twse-tpex-adapter.md 3.11）：每日的商品清單只有現在買賣得到的，以前買賣過的靠這兩張表認市場。
// - 兩個網站各一次拿回整份，不照使用者買賣過什麼去問。證交所的從 2001 年起，櫃買的從 1992 年起；沒有權證，櫃買的沒有 ETF。
// - 有一列的代號或日期看不懂、櫃買的筆數和它自己說的不合，整份不收（FormatError）。
// - 同一個代號可能有好幾列：上櫃轉上市、轉成管理股票再下櫃、給了別家公司用。某一天是哪個市場，看那一天之後最早終止的那一列。
import type { Site } from './client.ts';
import type { Venue } from './parse.ts';
import { FormatError, parseDate, tableOf } from './parse.ts';

/** day：終止上市、上櫃的那天，從那天起就不在那個市場了。可能是還沒到的日子。 */
export interface Delisting { code: string; name: string; day: string }
export interface DelistedTable { venue: Venue; site: Site; request: { url: string; form?: Record<string, string> }; parse(body: unknown): Delisting[] }

const CODE = /^[0-9A-Z]{4,6}$/;
function row(id: string, code: unknown, name: unknown, day: unknown): Delisting {
  const out = { code: String(code ?? '').trim(), name: String(name ?? '').trim().replace(/股份有限公司$/, ''), day: parseDate(day) };
  if (!CODE.test(out.code) || !out.name || !out.day) throw new FormatError(`${id}：代號、名稱或日期看不懂`);
  return { ...out, day: out.day };
}
const some = (id: string, rows: Delisting[]) => { if (!rows.length) throw new FormatError(`${id}：一列都沒有`); return rows; };

export const DELISTED_TABLES: readonly DelistedTable[] = [
  {
    venue: 'TWSE', site: 'TWSE-OPENAPI', request: { url: 'https://openapi.twse.com.tw/v1/company/suspendListingCsvAndHtml' },
    parse(body) {
      if (!Array.isArray(body)) throw new FormatError('twse.delisted：回應不是一列一列的資料');
      return some('twse.delisted', body.map((raw: unknown) => {
        const r = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
        return row('twse.delisted', r.Code, r.Company, r.DelistingDate);
      }));
    },
  },
  {
    // 網頁一頁 10 筆；一頁的筆數可以自己給，給大一點就一次拿完。
    venue: 'TPEX', site: 'TPEX', request: { url: 'https://www.tpex.org.tw/www/zh-tw/company/deListed', form: { date: 'ALL', code: '', reason: '', 'paging-offset': '0', 'paging-size': '5000', response: 'json' } },
    parse(body) {
      const { rows, fields, total } = { ...tableOf({ id: 'tpex.delisted', venue: 'TPEX' }, body), total: (body as { tables?: { totalCount?: unknown }[] }).tables?.[0]?.totalCount };
      const cell = (r: unknown[], name: string) => r[(fields ?? []).indexOf(name)];
      if (total !== rows.length) throw new FormatError('tpex.delisted：沒有拿到整份');
      return some('tpex.delisted', rows.map((r) => row('tpex.delisted', cell(r, '股票代號'), cell(r, '公司名稱'), cell(r, '終止上櫃日期'))));
    },
  },
];

/** 一個代號在哪個市場待到哪一天（until 那天就不在了），照日子排。 */
export interface ListedSpan { venue: Venue; name: string; until: string }
export function listedSpans(tables: Readonly<Record<Venue, readonly Delisting[]>>): Map<string, ListedSpan[]> {
  const out = new Map<string, ListedSpan[]>();
  for (const venue of ['TPEX', 'TWSE'] as const) for (const { code, name, day } of tables[venue]) out.set(code, [...(out.get(code) ?? []), { venue, name, until: day }]);
  for (const spans of out.values()) spans.sort((a, b) => (a.until < b.until ? -1 : a.until > b.until ? 1 : 0));
  return out;
}
