// 每一段的成績（docs/tasks/trade-analysis.md 3.3、3.5、3.6）：勝率、期望值、途中最多賺賠、停損試算、賣出後走勢。
import type { Lot, Lots } from './lots.ts';
import { closeCost, openCost, quantityAt, realizedPnl } from './lots.ts';
import type { Market } from './market.ts';
import { calendarDays } from './market.ts';
import { figure, mean, missing } from './returns.ts';
import { trips } from './trips.ts';
import type { Trip } from './trips.ts';
import type { Figure, Options } from './types.ts';
import type { Unit } from './units.ts';

export interface Episode {
  id: number;
  account: string;
  instrument: string;
  direction: Unit['direction'];
  dayTrade: boolean;
  open: string;
  close: string;
  calendarDays: number;
  tradingDays: number;
  /** 損益：已實現（扣掉裡面含的除權息）加這段期間的股利與退還的股款。 */
  pnl: number;
  dividends: number;
  /** 手續費、稅、利息與借券費。 */
  costs: number;
  /** 投入最多時的成本。 */
  invested: number;
  rate: number;
  /** 途中收盤看最多賺、最多賠（最多賠是負的或 0），和最多賺到的減最後的。 */
  mfe: number;
  mae: number;
  giveback: number;
  averagedDown: boolean;
  trips: Trip[];
}

const total = (values: Float64Array): number => values.reduce((n, v) => n + v, 0);
/** 四捨五入到分；加 0 讓 -0 變成 0。 */
const cents = (n: number): number => Math.round(n * 100) / 100 + 0;

/** 一段投入最多時的成本：收盤後還抱著的那幾批；當沖收盤都是 0，用當天建立的合計。 */
export const investedPeak = (unit: Unit, /** 只看前幾天。 */ days?: number): number => (unit.kind === 'dayTrade' ? total(unit.daily!.open) + total(unit.daily!.openCost) : unit.daily!.invested.subarray(0, days).reduce((a, b) => Math.max(a, b), 0));

function averagedDown(unit: Unit): boolean {
  if (unit.kind !== 'episode') return false;
  const sign = unit.direction === 'short' ? -1 : 1;
  const days = [...new Set(unit.lots.filter((l) => !l.gift && l.open > unit.start).map((l) => l.open))];
  return days.some((at) => {
    // 同一天先賣再買：當天賣掉的不算在手上；當天除權的配股算。
    const before = unit.lots.filter((l) => (l.open < at || (l.open === at && l.gift)) && (l.close === null || l.close > at));
    const bought = unit.lots.filter((l) => l.open === at && !l.gift);
    // 減資退還的錢先從成本扣掉，才能和減資後的價格比。
    const refunded = (l: Lot): number => { let quantity = l.quantity; let cash = 0; for (const c of l.changes) if (c.at <= at) { cash += quantity * c.refund; quantity *= c.ratio; } return cash; };
    const average = (lots: typeof before): number => lots.reduce((n, l) => n + l.openAmount - refunded(l), 0) / lots.reduce((n, l) => n + quantityAt(l, at), 0);
    return before.length > 0 && sign * (average(bought) - average(before)) < -1e-9;
  });
}

/** 已經結束、算得出來的一段；沒有成本（只有配股）的回 null。 */
export function episodeOf(unit: Unit, m: Market): Episode | null {
  const d = unit.daily;
  if (!d || !unit.closed || unit.kind === 'dust') return null;
  const invested = investedPeak(unit);
  if (!(invested > 0)) return null;
  let level = 0;
  let high = 0;
  let low = 0;
  for (const v of d.pnl) { level += v; high = Math.max(high, level); low = Math.min(low, level); }
  const [open, close] = [m.cal.days[unit.start]!, m.cal.days[unit.end]!];
  const pnl = cents(unit.lots.reduce((n, l) => n + realizedPnl(l) + l.dividends.reduce((a, x) => a + x.amount, 0), 0) + total(d.refund));
  return {
    id: unit.id, account: unit.account, instrument: unit.instrument, direction: unit.direction, dayTrade: unit.kind === 'dayTrade', open, close, calendarDays: calendarDays(open, close), tradingDays: unit.end - unit.start,
    pnl, dividends: total(d.dividend), costs: unit.lots.reduce((n, l) => n + openCost(l) + closeCost(l), 0), invested, rate: pnl / invested,
    mfe: cents(high), mae: cents(low), giveback: cents(Math.max(0, high - level)), averagedDown: averagedDown(unit), trips: unit.kind === 'dayTrade' ? [] : trips(unit),
  };
}

/** 一段的明細：每次買賣、配股換發與股利。買的金額、費用、賣的金額、股利與退還的股款合起來，就是這一段的損益。 */
export interface EpisodeDetail {
  /** 股數與價格照當時的，不換成現在的。同一天、同方向、同價的合成一筆。 */
  trades: { day: string; side: 'buy' | 'sell'; quantity: number; price: number; /** 扣掉折讓之後的。 */ fee: number; tax: number; /** 拆不出是稅還是手續費的，和利息、借券費。 */ other: number }[];
  /** 不是買賣，股數卻變了的：配股、分割、減資。 */
  changes: { day: string; /** 多了幾股（負的是變少）。 */ quantity: number; /** 減資退還的股款。 */ refund: number }[];
  dividends: { day: string; payDay: string | null; amount: number; received: boolean }[];
  /** 中途加減碼；當沖沒有。 */
  trips: DatedTrip[];
}
export type DatedTrip = Omit<Trip, 'from' | 'to'> & { from: string; to: string };

/** 排得出每天部位的才有；還沒結束的也可以查。 */
export function detailOf(unit: Unit, m: Market): EpisodeDetail | null {
  if (!unit.daily) return null;
  const day = (at: number): string => m.cal.days[at]!;
  const trades = new Map<string, EpisodeDetail['trades'][number]>();
  const changes = new Map<number, { quantity: number; refund: number }>();
  const dividends = new Map<string, EpisodeDetail['dividends'][number]>();
  const trade = (at: number, side: 'buy' | 'sell', quantity: number, amount: number, fee: number, tax: number, other: number): void => {
    const price = Math.round((amount / quantity) * 1e8) / 1e8;
    const key = `${day(at)}|${side}|${price}`;
    const row = trades.get(key);
    if (row) { row.quantity += quantity; row.fee += fee; row.tax += tax; row.other += other; } else trades.set(key, { day: day(at), side, quantity, price, fee, tax, other });
  };
  const change = (at: number, quantity: number, refund: number): void => {
    const row = changes.get(at);
    if (row) { row.quantity += quantity; row.refund += refund; } else changes.set(at, { quantity, refund });
  };
  for (const l of unit.lots) {
    const [first, last] = l.direction === 'long' ? ['buy', 'sell'] as const : ['sell', 'buy'] as const;
    if (l.gift) change(l.open, l.quantity, 0); else trade(l.open, first, l.quantity, l.openAmount, l.openFee - l.openRebate, l.openTax, 0);
    let quantity = l.quantity;
    for (const c of l.changes) { change(c.at, quantity * (c.ratio - 1), quantity * c.refund); quantity *= c.ratio; }
    if (l.close !== null) trade(l.close, last, l.closeQuantity, l.closeAmount, l.closeFee - l.closeRebate, l.closeTax, l.closeOther + l.interest + l.borrowFee);
    for (const x of l.dividends) {
      const row = dividends.get(x.day);
      if (row) row.amount += x.amount; else dividends.set(x.day, { day: x.day, payDay: m.of(l.instrument).events.find((e) => e.at === x.at)?.payDay ?? null, amount: x.amount, received: x.received });
    }
  }
  const byDay = (x: { day: string }, y: { day: string }): number => (x.day < y.day ? -1 : x.day > y.day ? 1 : 0);
  return {
    trades: [...trades.values()].sort((x, y) => byDay(x, y) || (x.side === y.side ? x.price - y.price : x.side < y.side ? -1 : 1)),
    changes: [...changes].sort(([x], [y]) => x - y).map(([at, c]) => ({ day: day(at), ...c })),
    dividends: [...dividends.values()].sort(byDay),
    trips: unit.kind === 'dayTrade' ? [] : trips(unit).map((t) => ({ ...t, from: day(t.from), to: day(t.to) })),
  };
}

/** 不在勝負裡的一段：從買進算到賣光，還抱著的算到 last（日曆上的位置）那天。 */
export interface Span {
  id: number; account: string; instrument: string; direction: Unit['direction']; dayTrade: boolean; mark: Unit['mark']; dust: boolean;
  /** 不在交易日曆上的是 null。 */
  open: string | null;
  /** last 那天還抱著的是 null，就算之後賣光了。 */
  close: string | null;
  /** 不知道的是 null；排不出每天部位的，全部賣光了才有（券商給的）。 */
  pnl: number | null;
  rate: number | null;
  reason: Unit['reason'];
}
export function spanOf(unit: Unit, m: Market, last: number): Span {
  const { daily: d } = unit;
  const closed = unit.closed && unit.end <= last;
  const n = last - unit.start + 1;
  const day = (at: number): string | null => m.cal.days[at] ?? null;
  const pnl = d ? total(d.pnl.subarray(0, n)) : closed ? unit.lots.reduce((sum, l) => sum + l.brokerPnl, 0) : null;
  const invested = d ? investedPeak(unit, n) : 0;
  return {
    id: unit.id, account: unit.account, instrument: unit.instrument, direction: unit.direction, dayTrade: unit.kind === 'dayTrade', mark: unit.mark, dust: unit.kind === 'dust',
    open: day(unit.start), close: closed ? day(unit.end) : null, pnl: pnl === null ? null : cents(pnl), rate: pnl !== null && invested > 0 ? pnl / invested : null, reason: unit.reason,
  };
}

/** 平倉的明細不齊的那一檔，平倉那天以前開始的每一段都可能少了股數；還抱著的沒有明細，那一檔的每一段都是；有一批日子不對的，不知道是哪一段的。都不算勝負。 */
export function incompleteUnits(units: readonly Unit[], built: Lots): Set<number> {
  const out = new Set<number>();
  for (const lump of built.lumps) for (const u of units) if (u.account === lump.account && u.instrument === lump.instrument && (u.direction === lump.direction || u.direction === 'both') && u.start <= lump.close) out.add(u.id);
  // 剩下的股數不在裡面，看起來賣光的那一段可能還沒賣光。當沖自己一段，不受影響。
  for (const h of built.holdings) for (const u of units) if (u.account === h.account && u.instrument === h.instrument && u.direction === h.direction && u.kind !== 'dayTrade') out.add(u.id);
  for (const bad of units) if (bad.reason === 'badDay') for (const u of units) if (u.account === bad.account && u.instrument === bad.instrument && (u.direction === bad.direction || u.direction === 'both')) out.add(u.id);
  return out;
}

export interface WinStats {
  count: number;
  wins: number;
  losses: number;
  winRate: Figure;
  averageWin: Figure;
  averageLoss: Figure;
  /** 平均賺 ÷ 平均賠。 */
  payoff: Figure;
  /** 賺的合計 ÷ 賠的合計。 */
  profitFactor: Figure;
  /** 平均每段賺賠：金額與報酬率。 */
  expectancy: Figure;
  expectancyRate: Figure;
  largestLoss: Figure;
  /** 報酬率賠最多的那一段，賠了多少（正的）。 */
  largestLossRate: Figure;
}
export function winStats(list: readonly { pnl: number; rate: number }[], options: Options): WinStats {
  const wins = list.filter((e) => e.pnl > 0).map((e) => e.pnl);
  const losses = list.filter((e) => e.pnl < 0).map((e) => -e.pnl);
  const enough = list.length >= options.minEpisodes;
  const when = (ok: boolean, why: 'noWin' | 'noLoss', value: () => number): Figure => (!enough ? missing('few') : ok ? figure(value()) : missing(why));
  const add = (values: readonly number[]): number => values.reduce((n, v) => n + v, 0);
  return {
    count: list.length, wins: wins.length, losses: losses.length,
    winRate: enough ? figure(wins.length / list.length) : missing('few'),
    averageWin: when(wins.length > 0, 'noWin', () => mean(wins)),
    averageLoss: when(losses.length > 0, 'noLoss', () => mean(losses)),
    payoff: when(losses.length > 0, 'noLoss', () => (wins.length ? mean(wins) / mean(losses) : 0)),
    profitFactor: when(losses.length > 0, 'noLoss', () => add(wins) / add(losses)),
    expectancy: enough ? figure(mean(list.map((e) => e.pnl))) : missing('few'),
    expectancyRate: enough ? figure(mean(list.map((e) => e.rate))) : missing('few'),
    largestLoss: losses.length ? figure(losses.reduce((n, v) => Math.max(n, v), 0)) : missing('noLoss'),
    largestLossRate: losses.length ? figure(list.reduce((n, e) => (e.pnl < 0 ? Math.max(n, -e.rate) : n), 0)) : missing('noLoss'),
  };
}

export interface StopLoss { count: number; stopped: number; /** 提早賣掉的那幾段裡，少賠的、反而更差的、後來其實是賺的（也在更差裡面）各幾段。 */ better: number; worse: number; recovered: number; before: { pnl: number; stats: WinStats }; after: { pnl: number; stats: WinStats } }
/** 停損試算：收盤時賠超過投入的 limit（0.1 是 10%）就用那天的收盤價賣；賣出的費用照這一段實際付的比例估。 */
export function stopLoss(units: readonly Unit[], m: Market, limit: number, options: Options): StopLoss {
  if (!(limit > 0)) throw new RangeError('停損的比例要大於 0');
  let [stopped, better, worse, recovered] = [0, 0, 0, 0];
  const before: { pnl: number; rate: number }[] = [];
  const after: { pnl: number; rate: number }[] = [];
  for (const unit of units) {
    const e = episodeOf(unit, m);
    if (!e) continue;
    before.push(e);
    const d = unit.daily!;
    const sold = total(d.close);
    const costRate = sold > 0 ? total(d.closeCost) / sold : 0;
    let level = 0;
    let peak = 0;
    let hit: { pnl: number; rate: number } | null = null;
    for (let i = 0; i < d.pnl.length - 1 && !hit; i++) {
      level += d.pnl[i]!;
      peak = Math.max(peak, d.invested[i]!);
      if (peak > 0 && level <= -limit * peak) { const pnl = cents(level - d.value[i]! * costRate); hit = { pnl, rate: pnl / peak }; }
    }
    if (hit) { stopped++; if (hit.pnl > e.pnl) better++; else if (hit.pnl < e.pnl) worse++; if (e.pnl > 0) recovered++; }
    after.push(hit ?? e);
  }
  const add = (list: readonly { pnl: number }[]): number => list.reduce((n, e) => n + e.pnl, 0);
  return { count: before.length, stopped, better, worse, recovered, before: { pnl: add(before), stats: winStats(before, options) }, after: { pnl: add(after), stats: winStats(after, options) } };
}

/** 從頭抱著的含息漲跌，一天一天乘起來（等於股利馬上再投入，和報酬指數一樣）；算不出來的那天起是 NaN（只在裡面用）。 */
export function totalReturn(instrument: string, m: Market, from: number, to: number): Float64Array {
  const { price, events } = m.of(instrument);
  const at = new Map(events.map((e) => [e.at, e]));
  const out = new Float64Array(to - from + 1).fill(Number.NaN);
  let level = 1;
  for (let i = from; i <= to; i++) {
    const before = i > from ? price[i - 1]! : Number.NaN;
    if (!Number.isNaN(before)) {
      const e = at.get(i);
      if (!e) level *= price[i]! / before;
      else if (e.cash === null || e.stock === null || e.ratio === null || e.refund === null || e.rightsIssue) level = Number.NaN;
      else level *= (price[i]! * (e.ratio + e.stock) + e.cash + e.refund) / before;
    }
    out[i - from] = Number.isNaN(price[i]!) ? Number.NaN : level;
  }
  return out;
}

export const HORIZONS = [5, 10, 20, 60] as const;
/** 從賣光那天的收盤起，第 0 天是 0；算不出來的那天起沒有。沒有大盤的時候 market 是空的。 */
export interface AfterPath { own: number[]; market: number[] }
export function afterPath(unit: Unit, m: Market): AfterPath | null {
  if (!unit.closed || unit.kind === 'dust' || unit.direction !== 'long') return null;
  const to = Math.min(m.last, unit.end + HORIZONS.at(-1)!);
  const line = (levels: Float64Array): number[] => {
    const out: number[] = [];
    for (const v of levels) { const change = v / levels[0]! - 1; if (!Number.isFinite(change)) break; out.push(change); }
    return out;
  };
  return { own: line(totalReturn(unit.instrument, m, unit.end, to)), market: line(m.index.slice(unit.end, to + 1)) };
}
export interface AfterSale { days: number; count: number; average: Figure; /** 比大盤多多少。 */ excess: Figure; /** 之後比賣的時候高的佔幾成。 */ higher: Figure }
/** 整段賣光之後，那一檔含息又漲跌多少；還沒滿的不算。 */
export function afterSales(units: readonly Unit[], m: Market): AfterSale[] {
  // 和畫面的走勢圖同一份：一次拆不出現金的除權息只斷掉它後面的，不會讓整檔都沒有
  const paths = units.flatMap((u) => afterPath(u, m) ?? []);
  return HORIZONS.map((days) => {
    const seen = paths.filter((p) => p.own[days] !== undefined);
    const own = seen.map((p) => p.own[days]!);
    const extra = seen.flatMap((p) => (p.market[days] === undefined ? [] : [p.own[days]! - p.market[days]]));
    return { days, count: own.length, average: own.length ? figure(mean(own)) : missing('none'), excess: extra.length ? figure(mean(extra)) : missing(own.length ? 'noIndex' : 'none'), higher: own.length ? figure(own.filter((v) => v > 1e-9).length / own.length) : missing('none') };
  });
}
