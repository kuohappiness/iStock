// 虛構帳務的產生器：照固定的種子編出交易，再寫成永豐回應的樣子（每天晚上查一次、往回補、書號晚上會換、漏掉一晚、更正過的一筆）。
// 給測試與之後的畫面開發用；全部是編的，代號一律 91xx，帳號是看得出來的假字。
// - 模擬的券商自己記帳（先進先出、手續費 0.1425% 去尾數、最低 20 元、證交稅 0.3%、當沖 0.15%），不引用整理層的任何算法：
//   answers 是它記的帳，整理層要從回應算回一樣的數字。
import type { DatabaseSync } from 'node:sqlite';
import { recordFetch, recordSymbol } from './raw.ts';
import type { FetchInput, SymbolFact } from './raw.ts';
import type { Identity, Json } from './redact.ts';

type Cond = 'Cash' | 'MarginTrading' | 'ShortSelling';
/** 一次買賣。open 是建立（融券是賣出）、close 是平倉（先進先出）、gift 是配股。price 是分（0.01 元）。 */
export interface SampleTrade { day: string; act: 'open' | 'close' | 'gift'; symbol: string; cond?: Cond | undefined; quantity: number; price: number; /** 平倉時每一批的利息、借券費（元）。 */ interest?: number | undefined; borrowFee?: number | undefined }
/** 券商之後更正某一筆平倉的價格：from 那天晚上起查到的是改過的。 */
export interface SampleCorrection { symbol: string; closeDay: string; price: number; from: string }

interface Lot { symbol: string; cond: Cond; openDay: string; price: number; quantity: number; fee: number; tax: number; order: number }
interface Sale { symbol: string; cond: Cond; closeDay: string; price: number; quantity: number; lots: Lot[]; closeFee: number; closeTax: number; interest: number; borrowFee: number; order: number }

/** 模擬的券商記的帳（價格是元）。openings 把同一天、同價、同種類的合起來。 */
export interface SampleAnswers {
  openings: { day: string; symbol: string; cond: Cond; quantity: number; price: number; fee: number; tax: number }[];
  sales: { closeDay: string; symbol: string; cond: Cond; quantity: number; price: number; pnl: number; closeCost: number; lots: { openDay: string; quantity: number; price: number; fee: number }[] }[];
  /** 每個交易日收盤後的庫存：`代號|種類` → 股數。 */
  positions: Map<string, Map<string, number>>;
  openLots: { openDay: string; symbol: string; cond: Cond; quantity: number; price: number; fee: number }[];
}
/** 照先後排好的動作：查到的代號、每一次查詢。parent 寫的是 key。 */
export type SampleStep = { symbol: SymbolFact } | { key: string; parentKey?: string | undefined; parentSeq?: number | undefined; fetch: Omit<FetchInput, 'parent'> };
export interface Sample { steps: SampleStep[]; answers: SampleAnswers; days: string[]; identities: Identity[] }

export const SAMPLE_ACCOUNT = 'sample-1';
const CLIENT = 'sample';
/** 看得出來是假的：真的帳號不會是這些字。 */
const IDENTITIES: Identity[] = [{ real: 'FAKE-ACCT-0001', alias: SAMPLE_ACCOUNT }, { real: '虛構人', alias: 'owner-1' }];

const micros = (day: string, hour: number, minute = 0): number => (Date.parse(`${day}T00:00:00+08:00`) + (hour * 60 + minute) * 60_000) * 1000;
const next = (day: string, by = 1): string => new Date(Date.parse(`${day}T00:00:00Z`) + by * 86_400_000).toISOString().slice(0, 10);
export function weekdays(from: string, to: string): string[] {
  const out: string[] = [];
  for (let day = from; day <= to; day = next(day)) if (![0, 6].includes(new Date(`${day}T00:00:00Z`).getUTCDay())) out.push(day);
  return out;
}
const feeOf = (price: number, quantity: number): number => Math.max(20, Math.floor((price * quantity * 1425) / 100 / 1_000_000));
const taxOf = (price: number, quantity: number, dayTrade: boolean): number => Math.floor((price * quantity * (dayTrade ? 15 : 30)) / 100 / 10_000);

function play(trades: readonly SampleTrade[]) {
  const lots: Lot[] = [];
  const sales: Sale[] = [];
  const openings: Lot[] = [];
  let order = 0;
  const apply = (t: SampleTrade): void => {
    const cond = t.cond ?? 'Cash';
    order++;
    if (t.act !== 'close') {
      const gift = t.act === 'gift';
      const lot: Lot = { symbol: t.symbol, cond, openDay: t.day, price: gift ? 0 : t.price, quantity: t.quantity, fee: gift ? 0 : feeOf(t.price, t.quantity), tax: cond === 'ShortSelling' ? taxOf(t.price, t.quantity, false) : 0, order };
      lots.push(lot);
      if (!gift) openings.push({ ...lot });
      return;
    }
    let left = t.quantity;
    const used: Lot[] = [];
    for (const lot of lots.filter((l) => l.symbol === t.symbol && l.cond === cond)) {
      if (left === 0) break;
      const take = Math.min(left, lot.quantity);
      // 手續費照比例分給賣掉的，剩下的留在原本那一批。
      const fee = take === lot.quantity ? lot.fee : Math.floor((lot.fee * take) / lot.quantity);
      const tax = take === lot.quantity ? lot.tax : Math.floor((lot.tax * take) / lot.quantity);
      used.push({ ...lot, quantity: take, fee, tax });
      lot.quantity -= take; lot.fee -= fee; lot.tax -= tax; left -= take;
    }
    if (left > 0) throw new Error('虛構的交易賣超過庫存');
    for (let i = lots.length - 1; i >= 0; i--) if (lots[i]!.quantity === 0) lots.splice(i, 1);
    const dayTraded = used.filter((l) => l.openDay === t.day).reduce((n, l) => n + l.quantity, 0);
    const closeTax = cond === 'ShortSelling' ? 0 : taxOf(t.price, dayTraded, true) + taxOf(t.price, t.quantity - dayTraded, false);
    sales.push({ symbol: t.symbol, cond, closeDay: t.day, price: t.price, quantity: t.quantity, lots: used, closeFee: feeOf(t.price, t.quantity), closeTax, interest: t.interest ?? 0, borrowFee: t.borrowFee ?? 0, order });
  };
  return { lots, sales, openings, apply };
}

/** 毛利是分，其他是元；損益算到元（虛構的價格乘股數都剛好是整數元，或去掉分）。 */
function pnlOf(sale: Sale): number {
  const opened = sale.lots.reduce((n, l) => n + l.price * l.quantity, 0);
  const gross = (sale.cond === 'ShortSelling' ? opened - sale.price * sale.quantity : sale.price * sale.quantity - opened) / 100;
  return gross - sale.lots.reduce((n, l) => n + l.fee + l.tax + sale.interest + sale.borrowFee, 0) - sale.closeFee - sale.closeTax;
}

export interface SampleOptions {
  trades: readonly SampleTrade[];
  /** 最後一個交易日。 */
  until: string;
  /** 從這一天的晚上開始每天收集；以前的用往回補。 */
  collectFrom: string;
  corrections?: readonly SampleCorrection[] | undefined;
  /** 這幾天晚上沒有開，隔天早上才補。 */
  lateDays?: readonly string[] | undefined;
  /** 這幾天整天沒查到，早上也沒補。 */
  missedDays?: readonly string[] | undefined;
  facts?: readonly SymbolFact[] | undefined;
}

/** 照寫好的交易演一遍，回傳每一次查詢與券商記的帳。 */
export function playSample(options: SampleOptions): Sample {
  const { trades, until, collectFrom } = options;
  const first = trades.reduce((a, t) => (t.day < a ? t.day : a), collectFrom);
  const days = weekdays(first, until);
  const broker = play(trades);
  const steps: SampleStep[] = [];
  const answers: SampleAnswers = { openings: [], sales: [], positions: new Map(), openLots: [] };
  const facts = options.facts ?? [...new Set(trades.map((t) => t.symbol))].sort().map((symbol): SymbolFact => ({
    source: 'sinopac', symbol, venue: Number(symbol.slice(-1)) % 2 ? 'TWSE' : 'TPEX', name: `虛構${symbol}`, currency: 'TWD', priceDecimals: 2, quantityDecimals: 0, multiplier: 1, observedDay: collectFrom, observedAt: micros(collectFrom, 8),
  }));
  steps.push(...facts.map((symbol) => ({ symbol })));

  const detailed = new Set<Sale>();
  const base = { source: 'sinopac', account: SAMPLE_ACCOUNT, accountType: 'securities', clientVersion: CLIENT, unit: 'Share' } as const;
  const priceAt = (sale: Sale, day: string): Sale => {
    const fix = options.corrections?.find((c) => c.symbol === sale.symbol && c.closeDay === sale.closeDay);
    if (!fix || day < fix.from) return sale;
    return { ...sale, price: fix.price, closeFee: feeOf(fix.price, sale.quantity), closeTax: taxOf(fix.price, sale.quantity, false) };
  };
  const realized = (key: string, from: string, to: string, day: string, at: number, purpose: 'daily' | 'late' | 'backfill'): void => {
    const listed = broker.sales.filter((s) => s.closeDay >= from && s.closeDay <= to);
    const rows = listed.map((s, i): Json => {
      const sale = priceAt(s, day);
      const pnl = pnlOf(sale);
      const paid = s.lots.reduce((n, l) => n + l.price * l.quantity, 0) / 100;
      // 當天查到的和隔天以後的書號不一樣。
      const seq = s.closeDay === day ? s.order : s.order + 50_000;
      return { id: i, code: s.symbol, quantity: s.quantity, pnl, date: s.closeDay, dseq: `D${String(seq).padStart(5, '0')}`, price: sale.price / 100, pr_ratio: paid ? Math.round((pnl / paid) * 10_000) / 10_000 : 0, pnl_pct: paid ? Math.round((pnl / paid) * 1_000_000) / 10_000 : 0, cond: s.cond, seqno: String(seq).padStart(6, '0') };
    });
    steps.push({ key, fetch: { ...base, query: 'realized', purpose, from, to, fetchedAt: at, rows } });
    listed.forEach((s, seq) => {
      const fixed = options.corrections?.some((c) => c.symbol === s.symbol && c.closeDay === s.closeDay && c.from === day);
      if (detailed.has(s) && !fixed) return;
      detailed.add(s);
      steps.push({ key: `${key}-lots-${seq}`, parentKey: key, parentSeq: seq, fetch: { ...base, query: 'realized_lots', purpose, fetchedAt: at + (seq + 1) * 500_000, rows: s.lots.map((l): Json => ({
        date: l.openDay, code: l.symbol, quantity: l.quantity, dseq: `D${String(l.order).padStart(5, '0')}`, fee: l.fee, tax: l.tax, currency: 'TWD', price: l.price / 100, cost: (l.price * l.quantity) / 100 + l.fee, rep_margintrading_amt: 0, rep_collateral: 0,
        rep_margin: 0, shortselling_fee: s.borrowFee, ex_dividend_amt: 0, interest: s.interest, trade_type: 'Common', cond: l.cond,
      })) } });
    });
  };
  const positions = (key: string, tradingDay: string, at: number, purpose: 'daily' | 'late'): void => {
    const groups = new Map<string, Lot[]>();
    for (const lot of broker.lots) groups.set(`${lot.symbol}|${lot.cond}`, [...groups.get(`${lot.symbol}|${lot.cond}`) ?? [], lot]);
    const list = [...groups.values()];
    const last = (lots: readonly Lot[]) => (lots[0]!.price + 100) / 100;
    steps.push({ key, fetch: { ...base, query: 'positions', purpose, tradingDay, fetchedAt: at, rows: list.map((lots, i): Json => {
      const quantity = lots.reduce((n, l) => n + l.quantity, 0);
      const paid = lots.reduce((n, l) => n + l.price * l.quantity, 0) / 100;
      const short = lots[0]!.cond === 'ShortSelling';
      return { id: i, code: lots[0]!.symbol, direction: short ? 'Sell' : 'Buy', quantity, price: Math.round((paid / quantity) * 100) / 100, last_price: last(lots), pnl: Math.round((last(lots) * quantity - paid) * (short ? -1 : 1)), yd_quantity: quantity, cond: lots[0]!.cond, margin_purchase_amount: 0, collateral: 0, short_sale_margin: 0, interest: 0 };
    }) } });
    list.forEach((lots, seq) => steps.push({ key: `${key}-lots-${seq}`, parentKey: key, parentSeq: seq, fetch: { ...base, query: 'position_lots', purpose, fetchedAt: at + (seq + 1) * 500_000, rows: lots.map((l): Json => ({
      date: l.openDay, code: l.symbol, quantity: l.quantity, price: Math.round((l.price * l.quantity) / 100), last_price: Math.round(last(lots) * l.quantity), dseq: `D${String(l.order).padStart(5, '0')}`, direction: l.cond === 'ShortSelling' ? 'Sell' : 'Buy', pnl: 0, currency: 'TWD', fee: l.fee, cond: l.cond, ex_dividends: 0, interest: 0, margintrading_amt: 0, collateral: 0,
    })) } }));
  };

  days.forEach((day, index) => {
    for (const t of trades) if (t.day === day) broker.apply(t);
    answers.positions.set(day, broker.lots.reduce((m, l) => m.set(`${l.symbol}|${l.cond}`, (m.get(`${l.symbol}|${l.cond}`) ?? 0) + l.quantity), new Map<string, number>()));
    if (day < collectFrom || options.missedDays?.includes(day)) return;
    const late = options.lateDays?.includes(day) ?? false;
    const [at, purpose] = late ? [micros(next(day), 8), 'late' as const] : [micros(day, 20, 30), 'daily' as const];
    positions(`positions-${day}`, day, at, purpose);
    realized(`realized-${day}`, days[Math.max(0, index - 9)]!, day, day, at + 60_000_000, purpose);
    steps.push({ key: `balance-${day}`, fetch: { source: 'sinopac', account: SAMPLE_ACCOUNT, accountType: 'securities', clientVersion: CLIENT, query: 'balance', purpose, tradingDay: day, fetchedAt: at + 120_000_000, rows: [{ acc_balance: 1_000_000 + index, date: `${day} 20:32:00.000000`, errmsg: '' }] } });
    // 第一天晚上往回補：一個月一次，從現在往以前。
    if (day === collectFrom && first < collectFrom) {
      const months = [...new Set(days.filter((d) => d <= collectFrom).map((d) => d.slice(0, 7)))].reverse();
      months.forEach((month, i) => {
        const last = next(`${next(`${month}-28`, 4).slice(0, 7)}-01`, -1);
        realized(`backfill-${month}`, `${month}-01`, last < day ? last : day, day, at + (300 + i * 60) * 1_000_000, 'backfill');
      });
    }
  });

  for (const l of broker.openings) {
    const same = answers.openings.find((o) => o.day === l.openDay && o.symbol === l.symbol && o.cond === l.cond && o.price === l.price / 100);
    if (same) { same.quantity += l.quantity; same.fee += l.fee; same.tax += l.tax; } else answers.openings.push({ day: l.openDay, symbol: l.symbol, cond: l.cond, quantity: l.quantity, price: l.price / 100, fee: l.fee, tax: l.tax });
  }
  answers.sales = broker.sales.map((s) => priceAt(s, '9999-12-31')).map((s) => ({ closeDay: s.closeDay, symbol: s.symbol, cond: s.cond, quantity: s.quantity, price: s.price / 100, pnl: pnlOf(s), closeCost: s.closeFee + s.closeTax, lots: s.lots.map((l) => ({ openDay: l.openDay, quantity: l.quantity, price: l.price / 100, fee: l.fee })) }));
  answers.openLots = broker.lots.map((l) => ({ openDay: l.openDay, symbol: l.symbol, cond: l.cond, quantity: l.quantity, price: l.price / 100, fee: l.fee }));
  return { steps, answers, days, identities: IDENTITIES };
}

/** 把虛構的查詢照順序存進資料庫（不重算整理層）；回傳每個 key 存成哪個編號。skip 裡的不存，拿來演漏掉的明細。 */
export function loadSample(db: DatabaseSync, sample: Sample, skip: (key: string) => boolean = () => false): Map<string, string> {
  const ids = new Map<string, string>();
  for (const [index, step] of sample.steps.entries()) {
    if ('symbol' in step) { recordSymbol(db, step.symbol, () => `sample-symbol-${index}`); continue; }
    if (skip(step.key)) continue;
    const parent = step.parentKey === undefined ? undefined : { fetch: ids.get(step.parentKey)!, seq: step.parentSeq! };
    ids.set(step.key, recordFetch(db, { ...step.fetch, parent }, sample.identities, () => `sample-${step.key}`).id);
  }
  return ids;
}

/** 固定種子的亂數（mulberry32）：同一個種子每次都一樣。 */
function randomFrom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** 兩年的虛構帳務：前三個月往回補，之後每天收集。每天隨機買賣，偶爾當沖、融資、融券、零股。 */
export function makeSample(seed = 1): Sample {
  const random = randomFrom(seed);
  const pick = (n: number) => Math.floor(random() * n);
  const symbols = ['9101', '9102', '9103', '9104', '9105', '9106', '9107', '9108'];
  const prices = new Map(symbols.map((s) => [s, 2_000 + pick(20) * 500]));
  const held = new Map<string, number>();
  const trades: SampleTrade[] = [];
  const until = '2025-12-31';
  const all = weekdays('2024-01-02', until);
  for (const day of all) {
    for (const symbol of symbols) prices.set(symbol, Math.max(1_000, prices.get(symbol)! + (pick(41) - 20) * 10));
    for (let i = pick(3); i > 0; i--) {
      const symbol = symbols[pick(symbols.length)]!;
      const cond: Cond = (['Cash', 'Cash', 'Cash', 'MarginTrading', 'ShortSelling'] as const)[pick(5)]!;
      const key = `${symbol}|${cond}`;
      const price = prices.get(symbol)!;
      const extra = cond === 'Cash' ? {} : { interest: pick(50), ...(cond === 'ShortSelling' ? { borrowFee: pick(30) } : {}) };
      const have = held.get(key) ?? 0;
      if (have > 0 && random() < 0.55) {
        const quantity = have > 1_000 && random() < 0.5 ? Math.ceil(have / 2_000) * 1_000 : have;
        trades.push({ day, act: 'close', symbol, cond, quantity, price: price + 50, ...extra });
        held.set(key, have - quantity);
      } else {
        const quantity = cond === 'Cash' && random() < 0.2 ? 100 * (1 + pick(9)) : 1_000 * (1 + pick(3));
        trades.push({ day, act: 'open', symbol, cond, quantity, price });
        if (random() < 0.1 && have === 0) trades.push({ day, act: 'close', symbol, cond, quantity, price: price + 30, ...extra });
        else held.set(key, have + quantity);
      }
    }
  }
  return playSample({ trades, until, collectFrom: '2024-04-01', lateDays: ['2024-06-12', '2025-02-20'], missedDays: ['2024-08-15', '2025-07-03'] });
}
