// 交易分析要的行情（docs/tasks/trade-analysis.md 第 3 段）：持有過的每一檔的日 K（原始價）、公司行動、交易日曆。
// 在算的那個背景執行緒裡唯讀打開 market.sqlite 讀，不經過主執行緒。只讀持有過的那幾檔，全部在這台電腦裡，不對外查。
import type { DatabaseSync } from 'node:sqlite';
import { addDays, localToMicros, marketOf, tickRule } from '@istock/model';
import type { AnalysisInput, Bar, ShareEvent } from '@istock/trade-analysis';
import type { EventsMissing } from '../sources/exchange.ts';

export interface MarketFacts {
  days: string[];
  bars: Map<string, Bar[]>;
  events: ShareEvent[];
  /** 哪幾天還沒查到有沒有公司行動。 */
  unknown: NonNullable<AnalysisInput['unknown']>[number][];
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
  const events: ShareEvent[] = [];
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
  for (const id of new Set(instruments)) {
    const [venue, symbol] = splitId(id);
    const other = OTHER[venue];
    if (other === undefined) continue;
    const own = read(id);
    // 只接這個市場第一筆日 K 以前的：代號之後給了別家公司用的，不會混進來。
    const since = own.bars[0]?.day ?? FOREVER;
    const before = read(`${other}:${symbol}`);
    const list = [...before.bars.filter((b) => b.day < since), ...own.bars];
    if (list.length) bars.set(id, list);
    for (const b of list) days.add(b.day);
    // 官方的表那天寫另一個市場，就是那天還在那邊：照它自己的日子收，不看這個市場的日 K 從哪天起（以前匯入的可能連轉過來以前的都寫在這裡）。
    events.push(...before.events.map((e) => ({ ...e, instrument: id })), ...own.events);
    // 「從那天起」的只到還在那個市場的最後一天，不然轉過市場的會一直待確認。
    const left = [own.bars[0] ? addDays(own.bars[0].day, -1) : '', before.bars.at(-1)?.day ?? '', before.events.at(-1)?.day ?? '', actions.booked.get(`${other}:${symbol}`) ?? ''].reduce((a, b) => (a > b ? a : b));
    unknown.push(
      ...missed(`${other}:${symbol}`).map((u) => ({ instrument: id, from: u.from, to: u.to !== FOREVER ? u.to : left > u.from ? left : u.from })),
      ...missed(id).map((u) => ({ instrument: id, ...u })), { instrument: id, from: addDays(actions.through, 1), to: FOREVER });
  }
  for (const id of indexes) { const [venue] = splitId(id); for (const { day } of dayOnly.iterate(id, localToMicros(venue, barsFrom)) as Iterable<{ day: string }>) days.add(day); }
  return { days: [...days].sort(), bars, events, unknown };
}
