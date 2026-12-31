// 交易分析要的行情（docs/tasks/trade-analysis.md 第 3 段）：持有過的每一檔的日 K（原始價）、公司行動、交易日曆。
// 在算的那個背景執行緒裡唯讀打開 market.sqlite 讀，不經過主執行緒。只讀持有過的那幾檔，全部在這台電腦裡，不對外查。
import type { DatabaseSync } from 'node:sqlite';
import { addDays, localToMicros, marketOf, tickRule } from '@istock/model';
import type { AnalysisInput, Bar, ShareEvent } from '@istock/trade-analysis';
import type { EventsMissing } from '../sources/exchange.ts';
import { readShareFacts } from '../sources/share-events.ts';

/** forecast：還沒有官方結果，只有預告的數字。 */
export type MarketEvent = ShareEvent & { forecast?: true };
export interface MarketFacts {
  days: string[];
  bars: Map<string, Bar[]>;
  events: MarketEvent[];
  /** 哪幾天還沒查到有沒有公司行動。 */
  unknown: NonNullable<AnalysisInput['unknown']>[number][];
  /** 含息的大盤。 */
  index: { day: string; value: number }[];
}
/** 公司行動更新到哪天、表上有卻沒存成的，和帳務裡每一檔（照那一天的市場）最後一次出現在哪天。 */
export interface ActionsSeen { through: string; missing: EventsMissing; booked: ReadonlyMap<string, string> }
/** 往前多讀幾天的日 K：第一次買進那天沒成交時，用前一次的收盤價。 */
const BARS_BEFORE = 60;
/** 第一次買進以前的公司行動往前多讀多久：成本殖利率看最近一年。 */
const EVENTS_BEFORE = 400;
/** 同一個代號換過市場（上櫃轉上市）：以前的日 K 與公司行動在另一個底下。 */
export const OTHER: Readonly<Record<string, string>> = { TWSE: 'TPEX', TPEX: 'TWSE' };

const FOREVER = '9999-12-31';

const decimalsOf = (venue: string): number => { const kind = marketOf(venue).rules.kinds.stock; return kind ? tickRule(kind.tickRule).decimals : 2; };

/** from：最早的買進日。indexes：伺服器收的大盤指數，只拿來認交易日。 */
export function readMarketFacts(db: DatabaseSync, instruments: readonly string[], from: string, indexes: readonly string[], actions: ActionsSeen): MarketFacts {
  const bar = db.prepare("SELECT trading_day AS day, high, low, close FROM bar WHERE instrument = ? AND interval = '1d' AND start >= ? AND volume > 0 ORDER BY start");
  const dayOnly = db.prepare("SELECT trading_day AS day FROM bar WHERE instrument = ? AND interval = '1d' AND start >= ?");
  const action = db.prepare('SELECT trading_day AS day, reference_price AS reference, kind FROM corporate_action WHERE instrument = ? AND trading_day >= ? ORDER BY trading_day');
  const barsFrom = addDays(from, -BARS_BEFORE);
  const eventsFrom = addDays(from, -EVENTS_BEFORE);
  const days = new Set<string>();
  const bars = new Map<string, Bar[]>();
  const events: MarketEvent[] = [];
  const unknown: MarketFacts['unknown'] = [];
  const missed = (id: string) => [...(actions.missing.unread[id] ?? []).map((day) => ({ from: day, to: day })), ...(actions.missing.unknown[id] === undefined ? [] : [{ from: actions.missing.unknown[id], to: FOREVER }])];
  const splitId = (id: string): [string, string] => { const at = id.indexOf(':'); return [id.slice(0, at), id.slice(at + 1)]; };
  const read = (id: string): { bars: Bar[]; events: ShareEvent[] } => {
    const [venue] = splitId(id);
    const scale = 10 ** decimalsOf(venue);
    return {
      bars: (bar.all(id, localToMicros(venue, barsFrom)) as { day: string; high: number; low: number; close: number }[]).map((b) => ({ day: b.day, high: b.high / scale, low: b.low / scale, close: b.close / scale })),
      // 這張表只有參考價：每股配多少、換幾股都不知道，寫 null（待確認），不從參考價猜。
      events: (action.all(id, eventsFrom) as { day: string; reference: number; kind: string | null }[]).map((a) => ({
        instrument: id, day: a.day, reference: a.reference / scale,
        ...(a.kind === 'dividend' ? { cash: null, stock: null } : a.kind === 'split' || a.kind === 'parValue' ? { ratio: null } : a.kind === 'capitalReduction' ? { ratio: null, refund: null } : { cash: null, stock: null, ratio: null, refund: null }),
      })),
    };
  };
  const listed = [...new Set(instruments)].filter((id) => OTHER[splitId(id)[0]] !== undefined);
  const both = new Map(listed.map((id) => { const [venue, symbol] = splitId(id); const other = `${OTHER[venue]!}:${symbol}`; return [id, { other, own: read(id), before: read(other) }]; }));
  // 有大盤日 K 的那段日子才知道哪天休市；其他的不知道。大盤漏了一天、個股有的，也是開市。
  const open = new Set<string>();
  for (const id of indexes) { const [venue] = splitId(id); for (const { day } of dayOnly.iterate(id, localToMicros(venue, barsFrom)) as Iterable<{ day: string }>) open.add(day); }
  const [first, last] = [...open].reduce(([a, b], day) => [day < a ? day : a, day > b ? day : b], [FOREVER, '']);
  const trading = new Set([...open, ...[...both.values()].flatMap(({ own, before }) => [...own.bars, ...before.bars].map((b) => b.day))]);
  // 帳務記著在另一個市場買賣過的，那個市場的表也要看。
  const shares = readShareFacts(db, [...both].flatMap(([id, { other }]) => (actions.booked.has(other) ? [id, other] : [id])), barsFrom, (day) => (day >= first && day <= last ? trading.has(day) : undefined));
  const paid = Map.groupBy(shares.events, (e) => e.instrument);
  for (const [id, { other, own, before }] of both) {
    // 只接這個市場第一筆日 K 以前的：代號之後給了別家公司用的，不會混進來。
    const since = own.bars[0]?.day ?? FOREVER;
    const list = [...before.bars.filter((b) => b.day < since), ...own.bars];
    if (list.length) bars.set(id, list);
    for (const b of list) days.add(b.day);
    // 官方的表那天寫另一個市場，就是那天還在那邊：照它自己的日子收，不看這個市場的日 K 從哪天起（以前匯入的可能連轉過來以前的都寫在這裡）。
    const seen = [...before.events.map((e) => ({ ...e, instrument: id })), ...own.events];
    // 公司行動的每一筆，股利那邊都有：每股多少看它（表上沒有的寫「不知道多少」），參考價看公司行動。
    events.push(...(paid.get(id) ?? []).filter((e) => e.day >= eventsFrom).map(({ status, ...e }): MarketEvent => {
      const same = seen.filter((s) => s.day === e.day);
      const reference = same.at(-1)?.reference;
      // 有數字拿不到的，公司行動說「不知道多少」的也留著：減資的表沒有那一筆時，退還多少一樣不知道。
      return { ...(status === 'unclear' ? Object.assign({}, ...same) as object : {}), ...e, ...(reference === undefined ? {} : { reference }), ...(status === 'forecast' ? { forecast: true } : {}) };
    }));
    const unseen = [...new Map([...shares.unknown[id]!, ...(shares.unknown[other] ?? [])].map((u) => [`${u.table} ${u.from}`, u])).values()];
    // 公司行動沒存成的那幾天，那個市場的股利表都抓到了就不用標：表上有沒有那一筆，已經看得到。
    const still = (of: string, from: string, to: string) => [...new Map(unseen.filter((u) => u.table.startsWith(splitId(of)[0].toLowerCase()) && u.from <= to && u.to >= from)
      .map((u) => ({ instrument: id, from: u.from > from ? u.from : from, to: u.to < to ? u.to : to })).map((u) => [`${u.from} ${u.to}`, u])).values()];
    // 「從那天起」的只到還在那個市場的最後一天，不然轉過市場的會一直待確認。
    const left = [own.bars[0] ? addDays(own.bars[0].day, -1) : '', before.bars.at(-1)?.day ?? '', before.events.at(-1)?.day ?? '', actions.booked.get(other) ?? ''].reduce((a, b) => (a > b ? a : b));
    unknown.push(
      ...missed(other).flatMap((u) => still(other, u.from, u.to !== FOREVER ? u.to : left > u.from ? left : u.from)),
      ...missed(id).flatMap((u) => still(id, u.from, u.to)), { instrument: id, from: addDays(actions.through, 1), to: FOREVER },
      // 股利的表只是晚幾天的那一段不用：那幾天有沒有，公司行動的表（同樣的報表）看過了，有的那天上面寫「不知道多少」。
      // 整份是空的、少太多沒收的還是要標：公司行動遇到那種會當成真的沒有。
      ...unseen.filter((u) => u.tail !== 'late').map((u) => ({ instrument: id, from: u.from, to: u.to })));
  }
  for (const day of open) days.add(day);
  return { days: [...days].sort(), bars, events, unknown, index: shares.index.days };
}
