// 把帳務的每一批換成算得出每天部位的樣子（docs/tasks/trade-analysis.md 3.2、3.9）：
// - 股數一律是平倉那天（還沒賣的是庫存那天）的，照換發率往回換成買進當時的；價格是換發前還是換發後，用買進那天的最高最低認。
// - 平倉的費用用券商的損益回推，所以每一批加起來等於券商的數字；損益裡含的除權息拿掉，股利另外從除息日算。
// - 算不準的寫上原因，整段移到只有總數的那一塊，不猜。
import { feeBook, floor, taxRate } from './fees.ts';
import type { FeeBook, Opening } from './fees.ts';
import type { Event, Instrument, Market } from './market.ts';
import { calendarDays } from './market.ts';
import type { AnalysisInput, ClosedLot, Direction, Kind, OpenLot, Options, Realized, Reason, Received } from './types.ts';

export interface LotDividend { at: number; day: string; amount: number; received: boolean }
export interface Lot {
  account: string;
  instrument: string;
  kind: Kind;
  direction: Direction;
  /** 屬於哪一筆平倉；還沒賣的是空的。 */
  realizedId: string | null;
  /** 日曆上的位置。配股從除權日起算（應收）。 */
  open: number;
  /** 在算到的那一天之後才平倉的，當成還沒賣。 */
  close: number | null;
  /** 股數真的進帳戶的那天；只有配股和 open 不同，還沒進來的是 null。 */
  credited: number | null;
  gift: boolean;
  dayTrade: boolean;
  /** 建立當時的股數與金額。 */
  quantity: number;
  openAmount: number;
  openFee: number;
  openTax: number;
  openRebate: number;
  /** 券商的寫法下的平倉股數與金額。 */
  closeQuantity: number;
  closeAmount: number;
  /** 平倉的稅費；拆不出來的放 closeOther。 */
  closeFee: number;
  closeTax: number;
  closeOther: number;
  closeRebate: number;
  interest: number;
  borrowFee: number;
  /** 券商的損益分到這一批的，和裡面含的除權息、退還股款。 */
  brokerPnl: number;
  included: number;
  /** 抱著的期間遇到的換發與退還股款（到算到的那天為止）。 */
  changes: { at: number; ratio: number; refund: number }[];
  dividends: LotDividend[];
  reason: Reason | null;
}

export const openCost = (lot: Lot): number => lot.openFee + lot.openTax - lot.openRebate;
export const closeCost = (lot: Lot): number => lot.closeFee + lot.closeTax + lot.closeOther + lot.interest + lot.borrowFee - lot.closeRebate;
/** 分析用的已實現：券商的數字，扣掉裡面含的除權息與退還股款，加回折讓。 */
export const realizedPnl = (lot: Lot): number => lot.brokerPnl - lot.included + lot.openRebate + lot.closeRebate;
/** 那天收盤後的股數（open ≤ at，而且還沒平倉）。 */
export function quantityAt(lot: Lot, at: number): number {
  let quantity = lot.quantity;
  for (const c of lot.changes) if (c.at <= at) quantity *= c.ratio;
  return quantity;
}
export const heldAt = (lot: Lot, at: number): boolean => lot.open <= at && (lot.close === null || lot.close > at);

/** 那天收盤後在帳戶裡的股數：還沒進帳戶的配股不算。 */
export const inAccount = (lots: readonly Lot[], at: number): number => lots.reduce((n, l) => n + (l.reason !== 'badDay' && l.credited !== null && l.credited <= at && heldAt(l, at) ? quantityAt(l, at) : 0), 0);

/** 現股當沖的平倉費用最多多少才合理：和帳務的倒推用同一個上限。 */
const dayTradeLimit = (amount: number): number => amount * 0.005 + 50;

/** 明細不齊的一筆平倉：只有總數。 */
export interface Lump { realizedId: string; account: string; instrument: string; direction: Direction; close: number; pnl: number; reason: Reason }

export interface Lots {
  lots: Lot[];
  lumps: Lump[];
  fees: FeeBook;
  /** 拆不出稅與手續費的平倉筆數。 */
  unsplit: number;
  /** 找不到是哪一次配息的實收。 */
  unmatchedReceived: Received[];
}

type Raw = Pick<ClosedLot, 'tradeId' | 'openDay' | 'openPrice' | 'quantity' | 'fee' | 'interest' | 'borrowFee'> & { tax: number | null; dividendInPnl: number | null };

/** 券商給的買進價是哪一種：換發前的、換發後的、換發後又扣掉退還股款的。 */
type Basis = 'traded' | 'whole' | 'net';
const BASES: readonly Basis[] = ['traded', 'whole', 'net'];
/** 照其中一種，換回買進當時的價格。 */
const originalPrice = (price: number, resized: readonly Event[], basis: Basis): number =>
  (basis === 'traded' ? price : resized.reduceRight((n, e) => n * e.ratio! + (basis === 'net' ? e.refund! : 0), price));
/** 那天可能的成交價：有最高最低就用，另外放寬 1% 給零股與盤後；沒有就用漲跌幅限制推最寬的。 */
function fits(price: number, at: number, of: Instrument): boolean {
  const bar = of.bar.get(at);
  const low = bar?.low !== undefined && bar.low > 0 ? bar.low * 0.99 : of.price[at]! / 1.23;
  const high = bar?.high !== undefined && bar.high > 0 ? bar.high * 1.01 : of.price[at]! * 1.23;
  return price >= low && price <= high;
}
const resizedOf = (inst: Instrument, open: number, end: number): Event[] | null => {
  const crossing = inst.events.filter((e) => e.at > open && e.at <= end);
  return crossing.some((e) => e.ratio === null || e.refund === null) ? null : crossing.filter((e) => e.ratio !== 1 || e.refund !== 0);
};
/** 同一個帳戶的同一檔，券商的寫法只有一種：留下每一批都說得通的那幾種。 */
function readBases(input: AnalysisInput, m: Market): (account: string, instrument: string) => readonly Basis[] {
  const left = new Map<string, Set<Basis>>();
  const see = (account: string, instrument: string, lot: { openDay: string; openPrice: number }, end: number): void => {
    const open = m.cal.at(lot.openDay);
    if (!(lot.openPrice > 0) || open < 0 || open > m.last || end < open) return;
    const inst = m.of(instrument);
    const resized = resizedOf(inst, open, end);
    if (!resized?.length || Number.isNaN(inst.price[open]!)) return;
    const key = `${account}|${instrument}`;
    let set = left.get(key);
    if (!set) left.set(key, set = new Set(BASES));
    for (const basis of [...set]) if (!fits(originalPrice(lot.openPrice, resized, basis), open, inst)) set.delete(basis);
  };
  for (const r of input.realized) for (const lot of r.lots ?? []) see(r.account, r.instrument, lot, m.cal.at(r.closeDay));
  for (const o of input.openLots) see(o.account, o.instrument, o, m.cal.onOrBefore(o.asOf));
  return (account, instrument) => [...left.get(`${account}|${instrument}`) ?? []];
}

/** 每一批扣掉平倉的稅費以前的損益（含除權息）。 */
const beforeCost = (r: Realized, lots: readonly ClosedLot[]): number[] => lots.map((l) => (r.direction === 'long' ? 1 : -1) * (r.price - l.openPrice) * l.quantity - (l.fee ?? 0) - (l.tax ?? 0) - l.interest - l.borrowFee + (l.dividendInPnl ?? 0));
/** 先賣後買的現股當沖：券商沒給方向、一律當成先買後賣，帳務倒推不合理就留空。照原方向不合理、反過來才合理的，換回先賣後買；不是的回 null。 */
function sellFirst(r: Realized): Realized | null {
  if (r.closeCost !== null || r.kind !== 'cash' || r.direction !== 'long' || !r.lots?.length || r.lots.some((l) => l.openDay !== r.closeDay || !(l.openPrice > 0) || l.fee === null || l.tax === null)) return null;
  const turned: Realized = { ...r, direction: 'short' };
  const costOf = (x: Realized): number => beforeCost(x, r.lots!).reduce((n, v) => n + v, 0) - r.pnl;
  const sensible = (cost: number): boolean => cost >= 0 && cost <= dayTradeLimit(r.price * r.quantity);
  return !sensible(costOf(r)) && sensible(costOf(turned)) ? { ...turned, closeCost: costOf(turned) } : null;
}

export function buildLots(input: AnalysisInput, m: Market, options: Options): Lots {
  const { cal, last } = m;
  const taxClass = input.taxClass ?? new Map();
  const basisOf = readBases(input, m);
  /** 換回建立當時的價格與股數；認不出來回 null。沒遇到換發的照原樣。 */
  const opened = (of: { account: string; instrument: string }, lot: { openDay: string; openPrice: number; quantity: number }, end: number): { price: number; quantity: number; resized: Event[]; basis: Basis | undefined } | null => {
    const resized = resizedOf(m.of(of.instrument), cal.at(lot.openDay), end);
    if (!resized) return null;
    if (!resized.length) return { price: lot.openPrice, quantity: lot.quantity, resized, basis: undefined };
    // 剩下好幾種、但算出來一樣的（例如沒有退還股款），不用分。
    const bases = basisOf(of.account, of.instrument);
    if (!bases.length) return null;
    const price = originalPrice(lot.openPrice, resized, bases[0]!);
    if (bases.some((x) => Math.abs(originalPrice(lot.openPrice, resized, x) - price) >= 1e-9)) return null;
    return { price, quantity: resized.reduce((n, e) => n / e.ratio!, lot.quantity), resized, basis: bases.includes('net') ? 'net' : bases[0] };
  };
  const openEnd = (o: OpenLot): number => cal.onOrBefore(o.asOf);
  function* openings(): Generator<Opening> {
    const one = (of: { account: string; instrument: string; kind: Kind }, lot: ClosedLot | OpenLot, end: number): Opening[] => {
      const o = lot.fee === null || !(lot.openPrice > 0) ? null : opened(of, lot, end);
      return o ? [{ account: of.account, instrument: of.instrument, kind: of.kind, tradeId: lot.tradeId, openDay: lot.openDay, openPrice: lot.openPrice, amount: o.price * o.quantity, fee: lot.fee! }] : [];
    };
    for (const r of input.realized) for (const lot of r.lots ?? []) yield* one(r, lot, cal.at(r.closeDay));
    for (const o of input.openLots) yield* one(o, o, openEnd(o));
  }
  const fees = feeBook(input.feePlans ?? [], taxClass, openings());
  const lots: Lot[] = [];
  const lumps: Lump[] = [];
  let unsplit = 0;

  const unknown = Map.groupBy(input.unknown ?? [], (u) => u.instrument);
  /** 在 after 那天收盤抱著、抱到 until 那天，中間有沒有還沒查到的日子。 */
  const unseen = (instrument: string, after: number, until: number): boolean => after < until && (unknown.get(instrument) ?? []).some((u) => u.from <= cal.days[until]! && u.to > cal.days[after]!);
  /** 股數是算到的那天以後的，而且中間還沒查到：和存下的庫存對過才算數。 */
  const later = new Set<Lot>();

  const make = (of: Pick<Realized, 'account' | 'instrument' | 'kind' | 'direction'>, raw: Raw, end: number, sale: { id: string; at: number; price: number; pnl: number; cost: number; split: { tax: number; fee: number; rebate: number } | null; share: number } | null): Lot => {
    const inst = m.of(of.instrument);
    const open = cal.at(raw.openDay);
    const gift = raw.openPrice === 0;
    const closed = sale !== null && sale.at <= last;
    const lot: Lot = {
      account: of.account, instrument: of.instrument, kind: of.kind, direction: of.direction, realizedId: closed ? sale.id : null, open, close: closed ? sale.at : null, credited: open, gift, dayTrade: !gift && sale !== null && open === sale.at,
      quantity: raw.quantity, openAmount: raw.openPrice * raw.quantity, openFee: raw.fee ?? 0, openTax: raw.tax ?? 0, openRebate: 0,
      closeQuantity: raw.quantity, closeAmount: closed ? sale.price * raw.quantity : 0, closeFee: 0, closeTax: 0, closeOther: 0, closeRebate: 0,
      interest: closed ? raw.interest : 0, borrowFee: closed ? raw.borrowFee : 0, brokerPnl: closed ? sale.pnl : 0, included: closed ? raw.dividendInPnl ?? 0 : 0, changes: [], dividends: [], reason: null,
    };
    if (closed) {
      if (sale.split) { lot.closeFee = sale.split.fee * sale.share; lot.closeTax = sale.split.tax * sale.share; lot.closeRebate = sale.split.rebate * sale.share; } else lot.closeOther = sale.cost;
    }
    // 庫存比算到的那天舊：中間可能賣了、分割了，不能當成那天的股數。
    if (open < 0 || end < open || (sale === null ? end < last : sale.at < open)) { lot.reason = 'badDay'; return lot; }
    if (raw.fee === null && !gift) lot.reason = 'feeMissing';
    if (raw.fee) lot.openRebate = fees.openRebate({ ...of, ...raw, fee: raw.fee });
    if (gift) {
      // 配股從除權日起就是自己的（應收）：掛到最近的那一次除權。
      const from = inst.events.findLast((e) => e.at <= open && (e.stock === null || e.stock > 0) && calendarDays(e.day, raw.openDay) <= options.creditDays);
      if (from) lot.open = from.at; else lot.reason = 'stockDividend';
    }
    const crossing = inst.events.filter((e) => e.at > lot.open && e.at <= end);
    // 配股從除權日算起，中間的換發也要算；其他的從買進那天。
    const resized = resizedOf(inst, lot.open, end);
    if (!resized) lot.reason ??= 'ratioUnknown';
    else {
      lot.quantity = resized.reduce((n, e) => n / e.ratio!, raw.quantity);
      if (resized.length && !gift) {
        const was = opened(of, raw, end);
        // 平倉的價格沒換過、股數卻換過：券商的損益不是照這兩個數字算的。
        if (!was || (closed && was.basis === 'traded')) lot.reason ??= 'priceBasis';
        else {
          lot.openAmount = was.price * lot.quantity;
          // 券商的成本扣過退還的股款，它的損益就含了那筆錢：從損益拿掉，另外算在退還那天。
          if (was.basis === 'net' && closed) { let q = lot.quantity; for (const e of resized) { lot.included += q * e.refund!; q *= e.ratio!; } }
        }
      }
      lot.changes = resized.filter((e) => e.at <= last).map((e) => ({ at: e.at, ratio: e.ratio!, refund: e.refund! }));
    }
    if (!lot.dayTrade && Number.isNaN(inst.price[lot.open] ?? Number.NaN)) lot.reason ??= 'noPrice';
    for (const e of crossing) {
      if (e.at > last) continue;
      if (e.rightsIssue) lot.reason ??= 'rightsIssue';
      if (lot.direction === 'short' && (e.cash !== 0 || e.stock !== 0 || e.refund !== 0)) lot.reason ??= 'shortDividend';
      if (e.cash === null) lot.reason ??= 'dividendUnknown';
      else if (e.cash > 0 && closed && raw.dividendInPnl === null) lot.reason ??= 'dividendInPnl';
    }
    // 券商說有除權息、我們的表卻沒有那一次：拿掉就少一筆錢，留著又不知道是哪天。
    if (closed && raw.dividendInPnl && !crossing.some((e) => e.cash !== 0 || e.stock !== 0)) lot.reason ??= 'dividendUnknown';
    if (unseen(of.instrument, lot.open, Math.min(end, last))) lot.reason ??= 'eventUnknown';
    if (unseen(of.instrument, Math.max(open, last), end)) later.add(lot);
    return lot;
  };

  for (const given of input.realized) {
    const at = cal.at(given.closeDay);
    const r = sellFirst(given) ?? given;
    // 明細沒有，或加起來不是這一筆的股數。
    if (!r.lots?.length || at < 0 || Math.abs(r.lots.reduce((n, l) => n + l.quantity, 0) - r.quantity) >= 1) { lumps.push({ realizedId: r.id, account: r.account, instrument: r.instrument, direction: r.direction, close: at >= 0 ? at : cal.onOrAfter(r.closeDay), pnl: r.pnl, reason: at < 0 ? 'badDay' : 'lotsMissing' }); continue; }
    const total = r.lots.reduce((n, l) => n + l.quantity, 0);
    const before = beforeCost(r, r.lots);
    const cost = before.reduce((n, v) => n + v, 0) - r.pnl;
    const dayTraded = r.lots.filter((l) => l.openDay === r.closeDay && l.openPrice > 0).reduce((n, l) => n + l.quantity, 0);
    const split = r.closeCost === null ? null : fees.splitClose({ account: r.account, instrument: r.instrument, kind: r.kind, direction: r.direction, day: r.closeDay, amount: r.price * r.quantity, dayTradeAmount: r.price * dayTraded, cost });
    if (!split && at <= last) unsplit++;
    r.lots.forEach((raw, i) => {
      if (cal.at(raw.openDay) > last && at > last) return;
      const share = total > 0 ? raw.quantity / total : 0;
      const lot = make(r, raw, at, { id: r.id, at, price: r.price, pnl: before[i]! - cost * share, cost: cost * share, split, share });
      // 帳務倒推不出合理的稅費、或和這裡用同一批數字倒推的不一樣：損益裡有不知道的東西。
      if (at <= last && (r.closeCost === null || Math.abs(cost - r.closeCost) > 1)) lot.reason ??= 'closeCost';
      lots.push(lot);
    });
  }
  for (const o of input.openLots) {
    if (cal.at(o.openDay) > last) continue;
    const cls = taxClass.get(o.instrument);
    const tax = o.tax ?? (o.direction === 'short' && cls ? floor(o.openPrice * o.quantity * taxRate(cls, o.openDay, false)) : 0);
    const made = make(o, { ...o, tax, interest: 0, borrowFee: 0, dividendInPnl: 0 }, openEnd(o), null);
    if (o.direction === 'short' && o.tax == null && !cls) made.reason ??= 'feeMissing';
    lots.push(made);
  }

  addStockDividends(lots, m, options);
  if (later.size && input.positionDays) {
    const stored = new Map(input.positionDays.filter((p) => p.day === cal.days[last]).map((p) => [`${p.account}|${p.instrument}|${p.kind}`, p.quantity]));
    for (const [key, group] of Map.groupBy(lots, (l) => `${l.account}|${l.instrument}|${l.kind}`)) {
      if (!group.some((l) => later.has(l)) || Math.abs(inAccount(group, last) - (stored.get(key) ?? 0)) < 1) continue;
      for (const l of group) if (heldAt(l, last)) l.reason ??= 'eventUnknown';
    }
  }
  const unmatchedReceived = addCashDividends(lots, lumps, m, input.received ?? []);
  return { lots, lumps, fees, unsplit, unmatchedReceived };
}

const holdsBefore = (lot: Lot, at: number): boolean => lot.direction === 'long' && lot.open >= 0 && lot.open < at && (lot.close === null || lot.close >= at);
function groupLong(lots: readonly Lot[]): Map<string, Lot[]> {
  const groups = new Map<string, Lot[]>();
  for (const lot of lots) {
    if (lot.direction !== 'long') continue;
    const key = `${lot.account}|${lot.instrument}`;
    const list = groups.get(key);
    if (list) list.push(lot); else groups.set(key, [lot]);
  }
  return groups;
}

/** 除權：該有的配股和進帳戶的 0 元批對得上就用真的；還沒進來的補一批應收。 */
function addStockDividends(lots: Lot[], m: Market, options: Options): void {
  for (const group of groupLong(lots).values()) {
    const { account, instrument } = group[0]!;
    for (const e of m.of(instrument).events) {
      if (e.at > m.last || (e.stock !== null && e.stock <= 0)) continue;
      const holders = group.filter((l) => holdsBefore(l, e.at));
      const gifts = group.filter((l) => l.gift && l.open === e.at && l.reason === null);
      if (!holders.length) { for (const g of gifts) g.reason = 'stockDividend'; continue; }
      const due = e.stock === null ? null : holders.reduce((n, l) => n + quantityAt(l, e.at - 1), 0) * e.stock;
      const got = gifts.reduce((n, l) => n + l.quantity, 0);
      if (gifts.length) {
        // 現股和融資各自去尾數，最多差不到 2 股。
        if (due !== null && Math.abs(got - due) >= 2) for (const l of [...gifts, ...holders]) l.reason ??= 'stockDividend';
        continue;
      }
      if (due !== null && due < 1) continue;
      if (due === null || calendarDays(e.day, m.cal.days[m.last]!) > options.creditDays) { for (const l of holders) l.reason ??= 'stockDividend'; continue; }
      const quantity = floor(due);
      const made: Lot = {
        account, instrument, kind: 'cash', direction: 'long', realizedId: null, open: e.at, close: null, credited: null, gift: true, dayTrade: false, quantity, openAmount: 0, openFee: 0, openTax: 0, openRebate: 0,
        closeQuantity: quantity, closeAmount: 0, closeFee: 0, closeTax: 0, closeOther: 0, closeRebate: 0, interest: 0, borrowFee: 0, brokerPnl: 0, included: 0,
        changes: m.of(instrument).events.filter((x) => x.at > e.at && x.at <= m.last && x.ratio !== null && x.refund !== null && (x.ratio !== 1 || x.refund !== 0)).map((x) => ({ at: x.at, ratio: x.ratio!, refund: x.refund! })), dividends: [], reason: holders.find((l) => l.reason)?.reason ?? null,
      };
      group.push(made);
      lots.push(made);
    }
  }
}

/** 除息：前一天收盤的股數 × 每股現金，一個帳戶一次去掉不到 1 元的，再分給每一批；使用者填了實收就用實收。 */
function addCashDividends(lots: Lot[], lumps: readonly Lump[], m: Market, received: readonly Received[]): Received[] {
  const left = new Map(received.map((r) => [`${r.account}|${r.instrument}|${r.day}`, r]));
  for (const [key, group] of groupLong(lots)) {
    for (const e of m.of(group[0]!.instrument).events) {
      if (e.at > m.last || e.cash === null || e.cash <= 0) continue;
      const holders = group.filter((l) => holdsBefore(l, e.at) && l.reason !== 'badDay');
      const shares = holders.reduce((n, l) => n + quantityAt(l, e.at - 1), 0);
      if (!(shares > 0)) continue;
      // 有一筆明細不齊或日子不對、可能也抱過這次除息：它的損益已經含了自己那一份，實收不能全部分給剩下的，用估的、把實收列出來。
      const shared = lumps.some((x) => x.direction === 'long' && `${x.account}|${x.instrument}` === key && x.close >= e.at) || group.some((l) => l.reason === 'badDay' && (l.close === null || l.close >= e.at));
      const real = shared ? undefined : left.get(`${key}|${e.day}`);
      if (real) left.delete(`${key}|${e.day}`);
      const total = real ? real.amount : floor(shares * e.cash);
      for (const l of holders) l.dividends.push({ at: e.at, day: e.day, amount: total * (quantityAt(l, e.at - 1) / shares), received: real !== undefined });
    }
  }
  return [...left.values()];
}

