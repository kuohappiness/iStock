// 虛構交易的產生器：照固定的種子編出行情、公司行動與每天的買賣，再寫成分析要的輸入。給測試與之後的畫面開發用；全部是編的，代號一律 0000 開頭。
// - 模擬的券商自己記帳（先進先出、去尾數、分割後改寫每一批），並且用現金與庫存另外記下每天的損益；不引用這個套件的任何算法。
//   truth 是它記的帳，分析要從輸入算回一樣的數字。
import type { AnalysisInput, Bar, ClosedLot, FeePlan, Kind, Mark, OpenLot, PositionDay, Realized, ShareEvent, TaxClass } from './types.ts';

export interface SampleTruth {
  /** 每個交易日：全部部位的損益（含股利、折讓、費用），和只算買進部位的市值。 */
  pnl: number[];
  longValue: number[];
  dividends: number;
  refunds: number;
  rebates: number;
  costs: number;
  /** 券商自己的損益加起來。 */
  brokerPnl: number;
  sales: number;
}
export interface Sample { input: AnalysisInput; truth: SampleTruth }
export interface SampleOptions { seed?: number; days?: number; instruments?: number; accounts?: number; /** 一個帳戶、一檔、一天有動作的機會。 */ activity?: number }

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
export function weekdays(from: string, count: number): string[] {
  const out: string[] = [];
  for (let at = Date.parse(`${from}T00:00:00Z`); out.length < count; at += 86_400_000) if (![0, 6].includes(new Date(at).getUTCDay())) out.push(new Date(at).toISOString().slice(0, 10));
  return out;
}

const cent = (n: number): number => Math.round(n * 100) / 100;
/** 金額都是整數的分，乘上費率再去尾數到元。 */
const cut = (amount: number, perMillion: number): number => Math.floor((Math.round(amount * 100) * perMillion) / 100 / 1_000_000 + 1e-9);

interface Held { order: string; day: string; paid: number; price: number; quantity: number; fee: number; tax: number; dividend: number; refund: number; gift: boolean }
interface Book { kind: Kind; lots: Held[] }

export function makeSample({ seed = 1, days: count = 500, instruments = 8, accounts = 2, activity = 0.25 }: SampleOptions = {}): Sample {
  const random = randomFrom(seed);
  const pick = (n: number): number => Math.floor(random() * n);
  const days = weekdays('2024-01-02', count);
  const names = Array.from({ length: instruments }, (_, i) => `TWSE:0000${String(i + 1).padStart(2, '0')}`);
  const people = Array.from({ length: accounts }, (_, i) => `sample-${i + 1}`);
  const classes: TaxClass[] = ['stock', 'stock', 'etf', 'bondEtf'];
  const taxClass = new Map(names.map((n, i) => [n, classes[i % 4]!]));
  // 第一個帳戶券商給的是沒打折的，第二個給的已經打過折。
  const discount = (account: string): number => (account === people[0] ? 600_000 : 500_000);
  const feePlans: FeePlan[] = people.map((account) => ({ account, from: days[Math.min(count - 1, 60)]!, discount: discount(account) / 1_000_000, minFee: 1, basis: 'auto' }));

  const bars = new Map<string, Bar[]>();
  const events: ShareEvent[] = [];
  const eventAt = new Map<string, ShareEvent>();
  const closes = new Map<string, number[]>();
  for (const [i, name] of names.entries()) {
    const list: Bar[] = [];
    const all: number[] = [];
    // 每檔每 60 天除息一次；另外照號碼：分割成四股、減資退一成的錢、剩八成、除權又除息、彌補虧損的減資。
    let price = 40 + pick(80);
    days.forEach((day, d) => {
      const phase = d - 17 - i * 3;
      const special = phase === 180;
      let event: ShareEvent | undefined;
      if (special && i % 4 === 0) event = { instrument: name, day, ratio: 4 };
      else if (special && i % 4 === 1) event = { instrument: name, day, ratio: 0.8, refund: cent(price * 0.1) };
      else if (special && i % 4 === 2) event = { instrument: name, day, cash: 1.1, stock: 0.1, payDay: days[d + 20] ?? null };
      else if (special) event = { instrument: name, day, ratio: 0.5 };
      else if (phase > 0 && phase % 60 === 0) event = { instrument: name, day, cash: cent(price * (0.005 + random() * 0.02)) + 0.004321, payDay: days[d + 20] ?? null };
      if (event) {
        price = cent((price - (event.cash ?? 0) - (event.refund ?? 0)) / ((event.ratio ?? 1) + (event.stock ?? 0)));
        event.reference = price;
        events.push(event);
        eventAt.set(`${name}|${day}`, event);
      }
      // 偶爾一天沒成交。
      if (d > 0 && random() < 0.01) { all.push(price); return; }
      const open = price;
      price = Math.max(5, cent(price * (1 + (random() - 0.495) * 0.05)));
      list.push({ day, close: price, high: cent(Math.max(open, price) * 1.004), low: cent(Math.min(open, price) * 0.996) });
      all.push(price);
    });
    bars.set(name, list);
    closes.set(name, all);
  }

  const realized: Realized[] = [];
  const positionDays: PositionDay[] = [];
  const truth: SampleTruth = { pnl: [], longValue: [], dividends: 0, refunds: 0, rebates: 0, costs: 0, brokerPnl: 0, sales: 0 };
  const books = new Map<string, Book>();
  /** 除權了、還沒進帳戶的。 */
  const pending: { account: string; name: string; day: number; quantity: number }[] = [];
  let orders = 0;
  let worthBefore = 0;

  days.forEach((day, d) => {
    let cash = 0;
    const fee = (account: string, amount: number): number => (account === people[0] ? Math.max(20, cut(amount, 1_425)) : Math.max(day >= feePlans[1]!.from ? 1 : 20, Math.floor(cut(amount * 100, 1_425) / 100 * (day >= feePlans[1]!.from ? 0.5 : 1) + 1e-9)));
    const rebate = (account: string, amount: number, paid: number): number => {
      if (account !== people[0] || day < feePlans[0]!.from) return 0;
      const back = paid - Math.max(1, Math.floor((Math.round(amount * 100) * 1_425 * 0.6) / 100 / 1_000_000 + 1e-9));
      truth.rebates += back;
      return back;
    };
    const taxOf = (name: string, amount: number, half: boolean): number => cut(amount, { stock: half ? 1_500 : 3_000, etf: 1_000, bondEtf: 0, activeBondEtf: 1_000 }[taxClass.get(name)!]);
    const book = (account: string, name: string, kind: Kind): Book => { const key = `${account}|${name}|${kind}`; let b = books.get(key); if (!b) books.set(key, b = { kind, lots: [] }); return b; };
    const open = (account: string, name: string, kind: Kind, quantity: number, price: number): Held => {
      const amount = price * quantity;
      const paid = fee(account, amount);
      const tax = kind === 'short' ? taxOf(name, amount, false) : 0;
      const lot: Held = { order: `t${++orders}`, day, paid: price, price, quantity, fee: paid, tax, dividend: 0, refund: 0, gift: false };
      cash += (kind === 'short' ? amount : -amount) - paid - tax + rebate(account, amount, paid);
      truth.costs += paid + tax;
      return lot;
    };
    const close = (account: string, name: string, kind: Kind, lots: Held[], quantity: number, price: number): void => {
      const used: Held[] = [];
      let left = quantity;
      while (left > 0) {
        const lot = lots[0]!;
        const take = Math.min(left, lot.quantity);
        const part = (n: number): number => (take === lot.quantity ? n : Math.floor((n * take) / lot.quantity));
        const piece = { ...lot, quantity: take, fee: part(lot.fee), tax: part(lot.tax), dividend: part(lot.dividend), refund: (lot.refund * take) / lot.quantity };
        used.push(piece);
        lot.quantity -= take; lot.fee -= piece.fee; lot.tax -= piece.tax; lot.dividend -= piece.dividend; lot.refund -= piece.refund;
        left -= take;
        if (lot.quantity === 0) lots.shift();
      }
      const short = kind === 'short';
      const amount = price * quantity;
      const paid = fee(account, amount);
      const half = used.filter((l) => l.day === day && !l.gift).reduce((n, l) => n + l.quantity, 0);
      const tax = short ? 0 : (kind === 'cash' ? taxOf(name, price * half, true) + taxOf(name, price * (quantity - half), false) : taxOf(name, amount, false));
      const lent = kind === 'cash' ? 0 : pick(40);
      cash += (short ? -amount : amount) - paid - tax - lent * used.length + rebate(account, amount, paid);
      truth.costs += paid + tax + lent * used.length;
      const gross = used.reduce((n, l) => n + (short ? l.price - price : price - l.price) * l.quantity, 0);
      // 現股的損益含除權息；買進價已經扣掉退還股款的，那筆錢也在裡面。
      const pnl = Math.round((gross - used.reduce((n, l) => n + l.fee + l.tax + lent - (kind === 'cash' ? l.dividend : 0), 0) - paid - tax) * 1e6) / 1e6;
      truth.brokerPnl += pnl;
      truth.sales++;
      realized.push({
        id: `r${realized.length + 1}`, account, instrument: name, kind, direction: short ? 'short' : 'long', closeDay: day, price, quantity, pnl, closeCost: paid + tax,
        lots: used.map((l): ClosedLot => ({ tradeId: l.gift ? null : l.order, openDay: l.day, openPrice: l.price, quantity: l.quantity, fee: l.fee, tax: l.tax, interest: short ? 0 : lent, borrowFee: short ? lent : 0, dividendInPnl: kind === 'cash' ? l.dividend : 0 })),
      });
    };

    /** 先賣後買的現股當沖：券商不給方向，寫成用賣價建立、用買價平倉。 */
    const sellFirst = (account: string, name: string, quantity: number, sell: number, buy: number): void => {
      const [sold, bought] = [sell * quantity, buy * quantity];
      const [fee1, fee2, tax] = [fee(account, sold), fee(account, bought), taxOf(name, sold, true)];
      const pnl = Math.round((sold - bought - fee1 - fee2 - tax) * 1e6) / 1e6;
      cash += pnl + rebate(account, sold, fee1) + rebate(account, bought, fee2);
      truth.costs += fee1 + fee2 + tax;
      truth.brokerPnl += pnl;
      truth.sales++;
      realized.push({
        id: `r${realized.length + 1}`, account, instrument: name, kind: 'cash', direction: 'long', closeDay: day, price: buy, quantity, pnl, closeCost: null,
        lots: [{ tradeId: `t${++orders}`, openDay: day, openPrice: sell, quantity, fee: fee1, tax, interest: 0, borrowFee: 0, dividendInPnl: 0 }],
      });
    };

    for (const name of names) {
      const event = eventAt.get(`${name}|${day}`);
      for (const account of people) {
        const long = [book(account, name, 'cash'), book(account, name, 'margin')];
        if (event) {
          const shares = long.reduce((n, b) => n + b.lots.reduce((a, l) => a + l.quantity, 0), 0) + pending.filter((p) => p.account === account && p.name === name).reduce((n, p) => n + p.quantity, 0);
          if (event.cash && shares > 0) {
            const paid = Math.floor(shares * event.cash + 1e-8);
            cash += paid;
            truth.dividends += paid;
            for (const b of long) for (const l of b.lots) l.dividend += Math.floor(l.quantity * event.cash);
          }
          if (event.stock && shares > 0) pending.push({ account, name, day: d + 25, quantity: Math.floor(shares * event.stock + 1e-8) });
          if (event.ratio) {
            for (const b of long) for (const l of b.lots) {
              if (event.refund) { cash += l.quantity * event.refund; truth.refunds += l.quantity * event.refund; l.refund += l.quantity * event.refund; }
              l.price = (l.price - (event.refund ?? 0)) / event.ratio!;
              l.quantity = Math.round(l.quantity * event.ratio!);
            }
          }
        }
        for (const p of pending) if (p.day === d && p.account === account && p.name === name && p.quantity > 0) long[0]!.lots.push({ order: '', day, paid: 0, price: 0, quantity: p.quantity, fee: 0, tax: 0, dividend: 0, refund: 0, gift: true });
      }
      for (let i = pending.length - 1; i >= 0; i--) if (pending[i]!.name === name && pending[i]!.day <= d) pending.splice(i, 1);

      const bar = bars.get(name)!.findLast((b) => b.day <= day);
      // 前兩天不買賣：大盤要有前一天的指數才比得了。
      if (d < 2 || !bar || bar.day !== day) continue;
      const quote = (): number => cent(bar.low! + random() * (bar.high! - bar.low!));
      // 融券在公司行動前買回，和真的一樣（停止過戶前要還券）。
      const soon = days.slice(d, d + 4).some((x) => eventAt.has(`${name}|${x}`));
      for (const account of people) {
        const shorts = book(account, name, 'short');
        if (shorts.lots.length && (soon || random() < activity / 2)) close(account, name, 'short', shorts.lots, shorts.lots.reduce((n, l) => n + l.quantity, 0), quote());
        if (random() >= activity) continue;
        const roll = random();
        if (roll < 0.12) {
          // 當沖：同一天買進、賣出，不動到原本抱著的。
          const quantity = 1_000 * (1 + pick(3));
          const [first, second] = [quote(), quote()];
          // 帳務看得出方向的只有價差夠大的：照先買後賣倒推出來的稅費會是負的，或大得不合理。
          if (random() < 0.3 && Math.abs(first - second) * 2 > second * 0.012 + 0.2) { sellFirst(account, name, quantity, first, second); continue; }
          close(account, name, 'cash', [open(account, name, 'cash', quantity, first)], quantity, second);
          continue;
        }
        if (roll < 0.2) { if (!soon) shorts.lots.push(open(account, name, 'short', 1_000 * (1 + pick(2)), quote())); continue; }
        const b = book(account, name, roll < 0.32 ? 'margin' : 'cash');
        const have = b.lots.reduce((n, l) => n + l.quantity, 0);
        if (have > 0 && random() < 0.5) {
          const part = random() < 0.4 ? Math.floor(have / 200) * 100 : 0;
          close(account, name, b.kind, b.lots, part || have, quote());
        } else b.lots.push(open(account, name, b.kind, random() < 0.2 ? 100 * (1 + pick(9)) : 1_000 * (1 + pick(3)), quote()));
      }
    }

    let worth = 0;
    let longValue = 0;
    for (const [key, b] of books) {
      const [account, name] = key.split('|') as [string, string];
      const quantity = b.lots.reduce((n, l) => n + l.quantity, 0);
      const value = quantity * closes.get(name)![d]!;
      if (b.kind === 'short') worth -= value; else { worth += value; longValue += value; }
      if (quantity > 0) positionDays.push({ account, instrument: name, kind: b.kind, day, quantity });
    }
    for (const p of pending) { const value = p.quantity * closes.get(p.name)![d]!; worth += value; longValue += value; }
    truth.pnl.push(worth - worthBefore + cash);
    truth.longValue.push(longValue);
    worthBefore = worth;
  });

  const openLots: OpenLot[] = [];
  for (const [key, b] of books) {
    const [account, instrument] = key.split('|') as [string, string];
    for (const l of b.lots) openLots.push({ account, instrument, kind: b.kind, direction: b.kind === 'short' ? 'short' : 'long', tradeId: l.gift ? null : l.order, openDay: l.day, openPrice: l.price, quantity: l.quantity, asOf: days.at(-1)!, fee: l.fee, tax: l.tax });
  }
  let level = 10_000;
  const index = days.map((day) => ({ day, value: (level = Math.round(level * (1 + (random() - 0.48) * 0.02) * 100) / 100) }));
  const marks = new Map<string, Mark>([[names[0]!, 'long']]);
  return { input: { days, through: days.at(-1)!, realized, openLots, positionDays, bars, events, index, marks, feePlans, taxClass }, truth };
}
