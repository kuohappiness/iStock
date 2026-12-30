// 一段投資（docs/tasks/trade-analysis.md 3.3）：同一個帳戶、同一檔、同一個方向，從第一次買到全部賣光；當沖一天一檔自成一段；零頭另外列。
// 每一段排出每天的市值、買賣、股利與費用，之後的數字都從這裡加起來。
import { closeCost, heldAt, openCost, quantityAt, realizedPnl } from './lots.ts';
import type { Lot, Lots } from './lots.ts';
import type { Market } from './market.ts';
import type { Mark, Options, Reason } from './types.ts';

export type UnitKind = 'episode' | 'dayTrade' | 'dust';
/** 每天一格，從 start 起。市值是正的，融券也是。 */
export interface Daily {
  value: Float64Array;
  /** 建立的金額（買進，融券是賣出）；平倉的金額。 */
  open: Float64Array;
  close: Float64Array;
  /** 建立那邊、平倉那邊的費用（扣掉折讓、含利息與借券費）。 */
  openCost: Float64Array;
  closeCost: Float64Array;
  /** 股利、退還的股款。 */
  dividend: Float64Array;
  refund: Float64Array;
  pnl: Float64Array;
  /** 收盤後還抱著的那幾批的成本（含建立的費用）。 */
  invested: Float64Array;
}
export interface Unit {
  id: number;
  kind: UnitKind;
  account: string;
  instrument: string;
  /** 一天之內兩邊都有的當沖是 both。 */
  direction: 'long' | 'short' | 'both';
  mark: Mark;
  lots: Lot[];
  /** 日曆上的位置。end 是平倉那天，還沒結束的是算到的那天。 */
  start: number;
  end: number;
  closed: boolean;
  /** 零頭是哪一天剩下的；不是零頭的是 null。 */
  dustAt: number | null;
  /** 不是空的就只有總數。 */
  reason: Reason | null;
  daily: Daily | null;
}

export function simulate(lots: readonly Lot[], m: Market, start: number, end: number): Daily {
  const n = end - start + 1;
  const make = (): Float64Array => new Float64Array(n);
  const d: Daily = { value: make(), open: make(), close: make(), openCost: make(), closeCost: make(), dividend: make(), refund: make(), pnl: make(), invested: make() };
  const change = make();
  const count = new Int32Array(n + 1);
  const cost = make();
  let sign = 0;
  for (const lot of lots) {
    const s = lot.direction === 'long' ? 1 : -1;
    sign = s;
    const from = lot.open - start;
    d.open[from]! += lot.openAmount;
    d.openCost[from]! += openCost(lot);
    d.pnl[from]! -= s * lot.openAmount + openCost(lot);
    const paid = lot.openAmount + openCost(lot);
    let quantity = lot.quantity;
    change[from]! += quantity;
    count[from]!++;
    cost[from]! += paid;
    for (const c of lot.changes) {
      if (c.refund > 0) { d.refund[c.at - start]! += quantity * c.refund; d.pnl[c.at - start]! += quantity * c.refund; }
      change[c.at - start]! += quantity * c.ratio - quantity;
      quantity *= c.ratio;
    }
    for (const x of lot.dividends) { d.dividend[x.at - start]! += x.amount; d.pnl[x.at - start]! += x.amount; }
    if (lot.close === null) continue;
    const to = lot.close - start;
    d.close[to]! += lot.closeAmount;
    d.closeCost[to]! += closeCost(lot);
    d.pnl[to]! += s * lot.closeAmount - closeCost(lot);
    change[to]! -= quantity;
    count[to]!--;
    cost[to]! -= paid;
  }
  // 兩個方向混在一起的只有當沖，收盤都是 0 股。
  const price = m.of(lots[0]!.instrument).price;
  let quantity = 0;
  let open = 0;
  let paid = 0;
  let before = 0;
  for (let i = 0; i < n; i++) {
    quantity += change[i]!;
    open += count[i]!;
    paid += cost[i]!;
    // 全部賣光就歸零，不留小數運算的尾巴。
    if (open === 0) { quantity = 0; paid = 0; }
    const value = open === 0 ? 0 : quantity * price[start + i]!;
    d.value[i] = value;
    d.invested[i] = paid;
    d.pnl[i]! += sign * (value - before);
    before = value;
  }
  return d;
}

export function buildUnits(built: Lots, m: Market, marks: ReadonlyMap<string, Mark>, options: Options): Unit[] {
  const units: Unit[] = [];
  const push = (kind: UnitKind, lots: Lot[], reason: Reason | null, dustAt: number | null = null): void => {
    const first = lots[0]!;
    const directions = new Set(lots.map((l) => l.direction));
    const closed = lots.every((l) => l.close !== null);
    const start = Math.min(...lots.map((l) => l.open));
    const end = closed ? Math.max(...lots.map((l) => l.close!)) : m.last;
    units.push({
      id: units.length, kind, account: first.account, instrument: first.instrument, direction: directions.size > 1 ? 'both' : first.direction, mark: marks.get(first.instrument) ?? 'trade',
      lots, start, end, closed, dustAt, reason, daily: reason ? null : simulate(lots, m, start, end),
    });
  };
  const groups = new Map<string, Lot[]>();
  for (const lot of built.lots) {
    const key = lot.dayTrade ? `${lot.account}|${lot.instrument}|day|${lot.open}` : `${lot.account}|${lot.instrument}|${lot.direction}`;
    const list = groups.get(key);
    if (list) list.push(lot); else groups.set(key, [lot]);
  }
  for (const group of groups.values()) {
    if (group[0]!.dayTrade) { push('dayTrade', group, group.find((l) => l.reason)?.reason ?? null); continue; }
    // 日子壞掉的排不進任何一段。
    for (const lot of group) if (lot.reason === 'badDay') push('episode', [lot], 'badDay');
    let left = group.filter((l) => l.reason !== 'badDay').sort((a, b) => a.open - b.open || (a.close ?? Infinity) - (b.close ?? Infinity));
    while (left.length) {
      // 賣光那天又買回的算同一段：下一批的建立日不晚於目前最晚的平倉日。
      let until = left[0]!.close ?? Infinity;
      let size = 1;
      while (size < left.length && left[size]!.open <= until) until = Math.max(until, left[size++]!.close ?? Infinity);
      const chain = left.slice(0, size);
      left = left.slice(size);
      const reason = chain.find((l) => l.reason)?.reason ?? null;
      const cut = reason ? null : dustDay(chain, m, options);
      if (cut === null) { push('episode', chain, reason); continue; }
      push('episode', chain.filter((l) => l.close !== null && l.close <= cut), null);
      push('dust', chain.filter((l) => l.open <= cut && (l.close === null || l.close > cut)), null, cut);
      left = [...chain.filter((l) => l.open > cut), ...left];
    }
  }
  return units;
}

/** 哪一天賣到只剩零頭：那天有賣、沒有買，剩下的市值不到最多時的 1%。 */
function dustDay(chain: readonly Lot[], m: Market, options: Options): number | null {
  const start = chain[0]!.open;
  const d = simulate(chain, m, start, Math.min(m.last, Math.max(...chain.map((l) => l.close ?? m.last))));
  const opened = new Set(chain.filter((l) => !l.gift).map((l) => l.open));
  let peak = 0;
  for (let i = 0; i < d.value.length; i++) {
    const value = d.value[i]!;
    peak = Math.max(peak, value);
    if (value > 0 && d.close[i]! > 0 && !opened.has(start + i) && value < peak * options.dust) return start + i;
  }
  return null;
}

export const unitPnl = (unit: Unit): number => unit.daily!.pnl.reduce((n, v) => n + v, 0);
export { heldAt, quantityAt, realizedPnl };
