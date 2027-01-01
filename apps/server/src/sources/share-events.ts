// 把各張表、公告與官方的事件合成「哪一檔、哪一天、每股配多少、換幾股、哪天發」（docs/tasks/trade-analysis.md 3.4）。
// 欄位和 packages/trade-analysis 的 ShareEvent 一樣：沒有這回事的不寫，有這回事、數字拿不到的寫 null，不當成 0。
// - 除權息日到了就看官方結果；還沒到的用預告，標「預計」。預告沒撤掉、官方結果卻沒有的，標「待確認」；那天休市的不算（順延了）。
// - 官方的事件寫那天除息、減資，表上卻沒有那一筆：標「待確認」。
// - 減資同時除息的，除權息那張表不寫、減資的表也只有換發率與退還：用兩個價格驗算，對不起來就是還有別的錢，標「待確認」。
// - 發放日從公告讀，同一次寫了幾次的看最後一則。
import { FORECAST_TABLES, matchesReference, noticeDates, SHARE_TABLES, TOTAL_RETURN } from '@istock/adapter-twse-tpex';
import type { DatabaseSync } from 'node:sqlite';
import { getMarketMeta } from '../storage/market-db.ts';
import { indexDays, readShares } from '../storage/shares-db.ts';
import type { ShareRecord, ShareRecords } from '../storage/shares-db.ts';
import { isBackfilled, SHARES_META, TOTAL_RETURN_INDEX, unknownDays } from './share-tables.ts';
import type { TableStatus } from './share-tables.ts';

export interface SharesEvent {
  instrument: string;
  day: string;
  /** official 官方結果、forecast 還沒到的預告、unclear 有這回事但有數字拿不到。 */
  status: 'official' | 'forecast' | 'unclear';
  cash?: number | null;
  stock?: number | null;
  ratio?: number | null;
  refund?: number | null;
  rightsIssue?: boolean;
  /** 現金增資的認購價（元）、每 1 股最多認幾股。有現金增資才寫，拿不到是 null；不影響 status。 */
  rightsPrice?: number | null;
  rightsRatio?: number | null;
  payDay?: string;
}

const NUMBERS = ['cash', 'stock', 'ratio', 'refund'] as const;
const isForecast = (r: ShareRecord) => r.source.endsWith('.forecast');
const isDividend = (r: ShareRecord) => r.source.endsWith('.dividend');
/** 表上有兩個價格、可以驗算的。 */
const isChecked = (r: ShareRecord) => r.source.endsWith('.reduction') || r.source === 'tpex.parValue';
/** 減資與變更面額的參考價＝（停止前收盤 − 退還 − 現金股利）÷ 換發率。 */
const fits = (r: ShareRecord, ratio: number, paid: number) => matchesReference(r.venue === 'TWSE' ? 'TWSE' : 'TPEX', (Number(r.body.prev) - paid) / ratio, Number(r.body.ref));

/** through：各市場的股利結果抓到哪一天（含）；那天以前的看官方結果。 */
export function mergeShares(records: ShareRecords, instruments: readonly string[], through: Readonly<Record<string, string | undefined>>, isTradingDay: (day: string) => boolean | undefined): SharesEvent[] {
  const group = <T extends { code: string }>(rows: readonly T[]) => { const m = new Map<string, T[]>(); for (const r of rows) { const list = m.get(r.code); if (list) list.push(r); else m.set(r.code, [r]); } return m; };
  const [shares, notices, actions] = [group(records.shares), group(records.notices), group(records.actions)];
  const byCode = new Map<string, Omit<SharesEvent, 'instrument'>[]>();
  const eventsOf = (code: string) => {
    const isAhead = (r: ShareRecord) => r.day > (through[r.venue] ?? '');
    const days = new Map<string, { official: ShareRecord[]; forecast: ShareRecord[]; missing: ('cash' | 'stock' | 'ratio')[] }>();
    const at = (day: string) => { let d = days.get(day); if (!d) { d = { official: [], forecast: [], missing: [] }; days.set(day, d); } return d; };
    for (const r of shares.get(code) ?? []) at(r.day)[isForecast(r) ? 'forecast' : 'official'].push(r);
    for (const a of actions.get(code) ?? []) {
      const d = at(a.day);
      // 除息那天早上，伺服器自己從參考價看出來的：結果還沒公布，先照預告。
      if (a.kind !== 'capitalReduction' && !d.official.length && d.forecast.some(isAhead)) continue;
      if (a.kind === 'dividend') { if (!d.official.some(isDividend)) d.missing.push('cash', 'stock'); }
      // 沒寫種類的，表上有任何一筆就算對到了。
      else if (!d.official.some((r) => a.kind === null || !isDividend(r))) d.missing.push('ratio');
    }
    const pays = new Map<string, string>();
    for (const n of notices.get(code) ?? []) { const { exDay, payDay } = noticeDates(n); if (exDay && payDay) pays.set(exDay, payDay); }
    const out: Omit<SharesEvent, 'instrument'>[] = [];
    for (const [day, d] of [...days].sort(([a], [b]) => (a < b ? -1 : 1))) {
      // 預告過、結果公布了卻沒有。
      const unkept = d.official.some(isDividend) || isTradingDay(day) === false ? [] : d.forecast.filter((r) => !isAhead(r));
      const settled = d.official.length > 0 || d.missing.length > 0 || unkept.length > 0;
      const rows = settled ? d.official : d.forecast.filter(isAhead);
      if (!settled && !rows.length) continue;
      const event: Omit<SharesEvent, 'instrument'> = { day, status: settled ? 'official' : 'forecast' };
      const numberOf = (name: string): number | null | undefined => {
        const values = new Set(rows.filter((r) => r.body[name] !== undefined).map((r) => (r.body[name] === null ? null : Number(r.body[name]))));
        // 兩張表寫的不一樣：分不出誰對。
        return values.size ? (values.size === 1 ? [...values][0]! : null) : undefined;
      };
      for (const name of NUMBERS) { const value = numberOf(name); if (value !== undefined) event[name] = value; }
      if ([...rows, ...unkept].some((r) => r.body.rights === true)) Object.assign(event, { rightsIssue: true, rightsPrice: numberOf('rightsPrice') ?? null, rightsRatio: numberOf('rightsRatio') ?? null });
      const reduced = d.official.find(isChecked);
      const promised = unkept.find((r) => typeof r.body.cash === 'string');
      if (reduced && event.ratio && event.refund !== null && !event.rightsIssue) {
        const paid = (event.refund ?? 0) + (event.cash ?? 0);
        // 預告過的現金股利剛好補得上差的那一塊，就是它。
        if (promised && event.cash === undefined && fits(reduced, event.ratio, paid + Number(promised.body.cash))) event.cash = Number(promised.body.cash);
        else if (!fits(reduced, event.ratio, paid)) { event.cash = null; event.refund = null; }
      }
      for (const name of d.missing) event[name] ??= null;
      for (const r of unkept) for (const name of NUMBERS) if (r.body[name] !== undefined) event[name] ??= null;
      if (settled && NUMBERS.some((name) => event[name] === null)) event.status = 'unclear';
      const pay = pays.get(day);
      if (pay) event.payDay = pay;
      out.push(event);
    }
    return out;
  };
  return instruments.flatMap((instrument) => {
    const code = instrument.slice(instrument.indexOf(':') + 1);
    let events = byCode.get(code);
    if (!events) { events = eventsOf(code); byCode.set(code, events); }
    return events.map((e) => ({ instrument, ...e }));
  });
}

const FOREVER = '9999-12-31';
const statusOf = (text: string | undefined): Record<string, TableStatus> => JSON.parse(text ?? '{}') as Record<string, TableStatus>;
/** 有一次整份是空的、少太多而沒收，之後還沒有成功過（中間可能又連不上）。 */
const isOdd = (t: TableStatus | undefined): boolean => t?.shrunkSince !== undefined || t?.result === 'shrunk' || t?.result === 'empty';
/** 每一張結果表都更新到的那天；有一張還沒抓成過就沒有。 */
export function sharesThrough(meta: string | undefined): string | undefined {
  const status = statusOf(meta);
  const days = SHARE_TABLES.map((t) => status[t.id]?.through ?? '').sort();
  return days[0] || undefined;
}
/** 變了就要重算：每一張各更新到哪天、哪一張補到最早了、讀不懂的那幾段、明細問過了。正在往回補的那一張先不算，免得一兩個小時裡一直重算。 */
export function sharesKey(meta: string | undefined): string {
  const status = statusOf(meta);
  return JSON.stringify([
    [...FORECAST_TABLES, ...SHARE_TABLES, TOTAL_RETURN].map(({ id }) => status[id]?.through), [...SHARE_TABLES, TOTAL_RETURN].map(({ id, earliest }) => isBackfilled(status[id], earliest)),
    SHARE_TABLES.map(({ id }) => [isOdd(status[id]), status[id]?.gaps?.map((g) => [g.from, g.to]), status[`${id}.detail`]?.lastOkAt]),
  ]);
}

/** tail：這張表更新到的那天以後；odd 是最近一次整份是空的、或少太多，沒有收。 */
export interface UnknownRange { table: string; from: string; to: string; tail?: 'late' | 'odd' }
export interface ShareFacts {
  events: SharesEvent[];
  /**
   * 每一檔有哪些日子還沒抓到（含頭尾）：落在裡面的，沒看到股利不等於沒有，要標「待確認」。
   * 事件是兩個市場的表合著看（上櫃會轉上市），所以另一個市場沒補完的也算；它開始有資料以前的那一段，看得出在那邊掛牌過才算。
   */
  unknown: Record<string, UnknownRange[]>;
  /** 加權股價報酬指數，照日期；through 是更新到哪一天。 */
  index: { days: { day: string; value: number }[]; through?: string };
}
/** 讀 market.sqlite（唯讀打開的也行）。instruments 是「市場:代號」；indexFrom 是報酬指數從哪天起。 */
export function readShareFacts(db: DatabaseSync, instruments: readonly string[], indexFrom: string, isTradingDay: (day: string) => boolean | undefined): ShareFacts {
  const status = statusOf(getMarketMeta(db, SHARES_META));
  const records = readShares(db, [...new Set(instruments.map((i) => i.slice(i.indexOf(':') + 1)))]);
  const listed = new Set(records.shares.map((r) => `${r.venue}:${r.code}`));
  const bar = db.prepare('SELECT 1 AS yes FROM bar WHERE instrument = ? LIMIT 1');
  const wasOn = (id: string) => listed.has(id) || bar.get(id) !== undefined;
  const unknown = Object.fromEntries(instruments.map((instrument) => {
    const [venue, code] = instrument.split(':') as [string, string];
    return [instrument, SHARE_TABLES.flatMap((t) => {
      const [before, ...rest] = unknownDays(status, t) as [{ from: string; to: string }, ...{ from: string; to: string }[]];
      const isMissing = t.venue === venue || before.to >= t.earliest || wasOn(`${t.venue}:${code}`);
      return [...(isMissing ? [before] : []), ...rest].map((range): UnknownRange => ({ table: t.id, ...range, ...(range !== before && range.to === FOREVER ? { tail: isOdd(status[t.id]) && (t.venue === venue || wasOn(`${t.venue}:${code}`)) ? 'odd' : 'late' } : {}) }));
    })];
  }));
  const through = status[TOTAL_RETURN.id]?.through;
  return {
    events: mergeShares(records, instruments, { TWSE: status['twse.dividend']?.through, TPEX: status['tpex.dividend']?.through }, isTradingDay),
    unknown,
    index: { days: indexDays(db, TOTAL_RETURN_INDEX, indexFrom).map((d) => ({ day: d.day, value: Number(d.value) })), ...(through === undefined ? {} : { through }) },
  };
}
