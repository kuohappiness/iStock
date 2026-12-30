// 一段裡面的中途加減碼（docs/tasks/trade-analysis.md 3.3 的第二層）：先配最近買的，標「分析用」，不拿來加總。
// - 同一天又賣又買，先賣再買（當天買又賣的是當沖，早就拆出去了）。
// - 後來加碼的那幾股先賣掉：那天算 1 次。賣掉一部分又買回：買回那天算 1 次。最後把整段賣光的那一天不算。
import { closeCost, openCost } from './lots.ts';
import type { Unit } from './units.ts';

export interface Trip { kind: 'added' | 'boughtBack'; /** 先發生的那一天、結束的那一天。 */ from: number; to: number; quantity: number; pnl: number }

/** 一天的買或賣：股數照整段結束時的（換發之後的），單價含費用。 */
interface Side { quantity: number; amount: number }

export function trips(unit: Unit): Trip[] {
  const buys = new Map<number, Side>();
  const sells = new Map<number, Side>();
  const put = (to: Map<number, Side>, at: number, quantity: number, amount: number): void => {
    const side = to.get(at);
    if (side) { side.quantity += quantity; side.amount += amount; } else to.set(at, { quantity, amount });
  };
  const sign = unit.direction === 'short' ? -1 : 1;
  // 換成最後一天的股數，分割前後才能直接比。
  const changes = [...new Map(unit.lots.flatMap((l) => l.changes.map((c) => [c.at, c] as const))).values()].sort((a, b) => a.at - b.at);
  const scale = (at: number): number => changes.reduce((n, c) => (c.at > at ? n * c.ratio : n), 1);
  /** 那天的 quantity 股，之後減資會退還多少錢：先扣掉，才能和減資後的價格比。 */
  const refunds = (at: number, quantity: number): number => { let cash = 0; for (const c of changes) if (c.at > at) { cash += quantity * c.refund; quantity *= c.ratio; } return cash; };
  for (const lot of unit.lots) {
    // 配股沒有成本，算底倉。
    if (!lot.gift) put(buys, lot.open, lot.quantity * scale(lot.open), lot.openAmount - refunds(lot.open, lot.quantity) + sign * openCost(lot));
    if (lot.close !== null) put(sells, lot.close, lot.closeQuantity * scale(lot.close), lot.closeAmount - refunds(lot.close, lot.closeQuantity) - sign * closeCost(lot));
  }
  const out: Trip[] = [];
  /** 後來加碼的，最近的在最後；第一天買的和配股不在這裡。 */
  const added: { at: number; quantity: number; price: number }[] = [];
  /** 從底倉賣掉、還沒買回的。 */
  const sold: { at: number; quantity: number; price: number }[] = [];
  const match = (stack: typeof added, want: number, at: number, price: number, kind: Trip['kind']): number => {
    let left = want;
    let trip: Trip | null = null;
    while (left > 1e-9 && stack.length) {
      const top = stack.at(-1)!;
      const take = Math.min(left, top.quantity);
      trip ??= { kind, from: top.at, to: at, quantity: 0, pnl: 0 };
      trip.from = Math.min(trip.from, top.at);
      trip.quantity += take;
      trip.pnl += sign * (kind === 'added' ? price - top.price : top.price - price) * take;
      top.quantity -= take;
      left -= take;
      if (top.quantity <= 1e-9) stack.pop();
    }
    if (trip) out.push(trip);
    return left;
  };
  for (const at of [...new Set([...buys.keys(), ...sells.keys()])].sort((a, b) => a - b)) {
    const sell = sells.get(at);
    const buy = buys.get(at);
    if (sell && sell.quantity > 0) {
      // 整段賣光的最後一天：不是加減碼。看日子、不看手上剩幾股：移出去的零頭那時還抱著。
      if (at !== unit.end || buy) {
        const price = sell.amount / sell.quantity;
        const base = match(added, sell.quantity, at, price, 'added');
        if (base > 1e-9) sold.push({ at, quantity: base, price });
      }
    }
    if (buy && buy.quantity > 0) {
      const price = buy.amount / buy.quantity;
      const first = at === unit.start;
      const extra = match(sold, buy.quantity, at, price, 'boughtBack');
      if (extra > 1e-9 && !first) added.push({ at, quantity: extra, price });
    }
  }
  return out;
}
