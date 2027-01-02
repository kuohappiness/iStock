// 手續費與證交稅（docs/tasks/trade-analysis.md 3.8）：稅率表、券商給的手續費打過折了沒、折讓多少、賣出的合計怎麼拆。
import type { Direction, FeePlan, Kind, TaxClass } from './types.ts';

/** 公定的手續費上限。 */
export const LIST_RATE = 0.001425;
/** 沒打折時一筆最少收多少（元）。 */
export const LIST_MIN = 20;

/** 融券手續費是賣出價金的多少，賣出時收一次：各家不同，在這之間。 */
const SHORT_FEE = { from: 0.0008, to: 0.001 };

interface TaxRate { rate: number; from?: string; to?: string; dayTrade?: boolean }
/** 照順序找第一條符合的；過了到期日就落到下面平常的那一條。 */
const TAX: Record<TaxClass, readonly TaxRate[]> = {
  stock: [{ rate: 0.0015, dayTrade: true, from: '2017-04-28', to: '2027-12-31' }, { rate: 0.003 }],
  etf: [{ rate: 0.001 }],
  bondEtf: [{ rate: 0, from: '2017-01-01', to: '2036-12-31' }, { rate: 0.001 }],
  activeBondEtf: [{ rate: 0, from: '2027-01-01', to: '2036-12-31' }, { rate: 0.001 }],
};
/** 那一天賣出的證交稅率；dayTrade 是現股當沖。 */
export function taxRate(kind: TaxClass, day: string, dayTrade: boolean): number {
  return TAX[kind].find((r) => (!r.dayTrade || dayTrade) && (r.from === undefined || day >= r.from) && (r.to === undefined || day <= r.to))!.rate;
}

/**
 * 台股的代號是哪一種（交易所的編碼習慣）；分不出來的、稅率沒有核對過的（權證、存託憑證、ETN、可轉債、外幣計價的債券 ETF）是 undefined，不拆。
 * 槓桿、反向的債券 ETF 不免稅，代號最後是 L、R，照一般的 ETF 算。
 */
export function taxClassOf(symbol: string): TaxClass | undefined {
  if (/^00\d{2,4}[A-Z]?$/.test(symbol)) return symbol.endsWith('B') ? 'bondEtf' : symbol.endsWith('D') ? 'activeBondEtf' : symbol.endsWith('C') ? undefined : 'etf';
  return /^[1-9]\d{3}[A-Z]?$/.test(symbol) && !symbol.startsWith('91') ? 'stock' : undefined;
}

/** 去尾數；先去掉小數運算多出來的一點點，剛好是整數的才不會少 1。 */
export const floor = (n: number): number => Math.floor(n + 1e-8);
const rawFee = (amount: number, discount = 1): number => floor(amount * LIST_RATE * discount);
const listFee = (amount: number): number => Math.max(LIST_MIN, rawFee(amount));
const paidFee = (amount: number, plan: FeePlan): number => Math.max(plan.minFee, rawFee(amount, plan.discount));
const tolerance = (fee: number): number => Math.max(5, fee * 0.05);

export type Basis = 'list' | 'net' | 'unknown';
export interface Plan extends FeePlan { resolved: Basis }

/** 一次建立：同一天、同價、同一種的合成一筆，折扣與最低手續費照整筆算，再分給每一批。 */
export interface Opening { account: string; instrument: string; kind: Kind; tradeId?: string | null | undefined; openDay: string; openPrice: number; /** 建立當時的金額（換發前的）。 */ amount: number; fee: number }
const openingKey = (o: Omit<Opening, 'amount' | 'fee'>): string => [o.account, o.instrument, o.kind, o.tradeId ?? `${o.openDay}@${o.openPrice}`].join('|');

/** 一筆平倉的合計拆開：稅、手續費、手續費的折讓，和資券相抵的當沖多出來的融券手續費。 */
export interface Split { tax: number; fee: number; rebate: number; shortFee: number }
/** offset：可能是融資買、融券賣的同日當沖。anyPlan：不看使用者填的折扣，公定以內都算合理。 */
export interface Sale { account: string; instrument: string; kind: Kind; direction: Direction; day: string; amount: number; dayTradeAmount: number; cost: number; offset?: boolean; anyPlan?: boolean }
export interface FeeBook {
  plans: readonly Plan[];
  /** 建立這一批時的折讓。 */
  openRebate(lot: Omit<Opening, 'amount'>): number;
  /** 拆不出來是 null。 */
  splitClose(sale: Sale): Split | null;
  /** 拆不出來的時候看的：那天用的折扣是哪一種，扣掉稅以後剩的是公定手續費的幾倍（不知道稅率的是 null）。 */
  leftover(sale: Sale): { basis: Basis | 'none'; share: number | null; small: boolean };
}

function median(values: number[]): number {
  values.sort((a, b) => a - b);
  const mid = values.length >> 1;
  return values.length % 2 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2;
}

export function feeBook(feePlans: readonly FeePlan[], taxClass: ReadonlyMap<string, TaxClass>, lots: Iterable<Opening>): FeeBook {
  for (const p of feePlans) if (!(p.discount > 0 && p.discount <= 1) || !(p.minFee >= 0)) throw new RangeError('手續費折扣要大於 0、最多 1，最低手續費不能是負的');
  const openings = new Map<string, { account: string; day: string; amount: number; fee: number }>();
  for (const lot of lots) {
    const key = openingKey(lot);
    const o = openings.get(key);
    if (o) { o.amount += lot.amount; o.fee += lot.fee; } else openings.set(key, { account: lot.account, day: lot.openDay, amount: lot.amount, fee: lot.fee });
  }

  const sorted = [...feePlans].sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
  const inForce = (account: string, day: string): number => sorted.findLastIndex((p) => p.account === account && p.from <= day);
  // 自動判斷：只看夠大的（碰不到最低手續費），和照公定、照折扣算出來的各比一次，用中位數，幾筆奇怪的不影響。
  const seen = sorted.map((): { list: number[]; net: number[] } => ({ list: [], net: [] }));
  for (const o of openings.values()) {
    const i = inForce(o.account, o.day);
    if (i >= 0 && o.amount * LIST_RATE >= 50) { seen[i]!.list.push(o.fee / listFee(o.amount)); seen[i]!.net.push(o.fee / Math.max(1, paidFee(o.amount, sorted[i]!))); }
  }
  const plans: Plan[] = [];
  for (const [i, p] of sorted.entries()) {
    const { list, net } = seen[i]!;
    const close = (values: number[]): boolean => Math.abs(median(values) - 1) <= 0.05;
    // 還沒有夠大的買進時，沿用同一個帳戶前一份的判斷：券商給的方式不會跟著折扣變。
    const resolved = p.basis !== 'auto' ? p.basis : !list.length ? plans.findLast((x) => x.account === p.account)?.resolved ?? 'unknown' : close(net) ? 'net' : close(list) ? 'list' : 'unknown';
    plans.push({ ...p, resolved });
  }
  const planAt = (account: string, day: string): Plan | undefined => plans[inForce(account, day)];
  /** 平倉的證交稅；不知道是哪一種商品的是 null。買回（融券、借券）沒有證交稅；賣出的稅照現股當沖與其他分開算。 */
  const taxOf = (sale: Sale): number | null => {
    if (sale.direction !== 'long') return 0;
    const cls = taxClass.get(sale.instrument);
    if (!cls) return null;
    const half = sale.kind === 'cash' ? sale.dayTradeAmount : 0;
    return floor(half * taxRate(cls, sale.day, true)) + floor((sale.amount - half) * taxRate(cls, sale.day, false));
  };

  return {
    plans,
    openRebate(lot) {
      const o = openings.get(openingKey(lot));
      const plan = planAt(lot.account, lot.openDay);
      if (!o || !plan || plan.resolved !== 'list' || !lot.fee || !(o.fee > 0)) return 0;
      return Math.max(0, o.fee - paidFee(o.amount, plan)) * (lot.fee / o.fee);
    },
    splitClose(sale) {
      const plan = sale.anyPlan ? undefined : planAt(sale.account, sale.day);
      const tax = taxOf(sale);
      if (tax === null) return null;
      const fee = sale.cost - tax;
      // 小額的最低手續費各家不同（零股可能更低）：落在照費率算的和最低手續費之間都對得起來。
      const least = plan === undefined || plan.resolved === 'unknown' ? 0 : rawFee(sale.amount, plan.resolved === 'net' ? plan.discount : 1);
      const most = plan?.resolved === 'net' ? paidFee(sale.amount, plan) : listFee(sale.amount);
      if (fee < Math.max(-1, least - tolerance(least))) return null;
      const rebateOf = (paid: number): number => (plan?.resolved === 'list' ? Math.max(0, paid - paidFee(sale.amount, plan)) : 0);
      if (fee <= most + tolerance(most)) return { tax, fee, rebate: rebateOf(fee), shortFee: 0 };
      // 多出來的剛好是一筆融券手續費才算：手續費照費率，其他的是融券手續費，不打折。
      const shortFee = fee - most;
      if (!sale.offset || shortFee < sale.amount * SHORT_FEE.from - tolerance(most) || shortFee > sale.amount * SHORT_FEE.to + tolerance(most)) return null;
      return { tax, fee: most, rebate: rebateOf(most), shortFee };
    },
    leftover(sale) {
      const tax = taxOf(sale);
      const rate = sale.amount * LIST_RATE;
      return { basis: planAt(sale.account, sale.day)?.resolved ?? 'none', share: tax === null || !(rate > 0) ? null : (sale.cost - tax) / rate, small: rate < LIST_MIN };
    },
  };
}
