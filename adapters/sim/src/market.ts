// 模擬行情的產生器：由種子、設定、代號與日期決定每一筆資料（docs/tasks/skeleton.md 第 1 段、docs/plans/core-formats.md 第 5 節）。
//
// 分三層產生，各層只看上一層的結果，所以任何一天、任何一分鐘都能單獨算出來：
// 1. 每天的收盤（dayPlan）：從 2024-01-01 起一天接一天走，前一天的收盤是今天的參考價，漲跌停照證交所的算法。
// 2. 當天的逐筆與五檔（dayEvents）：開盤前試撮 → 09:00 開盤 → 盤中每分鐘幾筆到幾十筆、往收盤價靠過去 →
//    13:25 起收盤前試撮 → 13:30 收盤（偶爾延到 13:33）→ 14:30 盤後定價。
// 3. 歷史 K：當天的逐筆用 @istock/model 的切法組成 1 分 K、再合成日 K，所以「歷史」和「用即時逐筆合成的」一定一樣。
import { addDays, addTicks, barsFromTrades, limitPrices, localToMicros, mergeBars, MICROS_PER_SECOND } from '@istock/sdk';
import type { Bar, Book, BookLevel, CorporateAction, Instrument, InstrumentDay, InstrumentId, Micros, Snapshot, TickRule, Trade, TradingDay } from '@istock/sdk';
import { rngFor } from './random.ts';
import { buildIndexes, buildUniverse, createSimCalendar, FIRST_DAY as FIRST_DAY_OF_HISTORY } from './universe.ts';
import type { SimCalendar, SimInstrument } from './universe.ts';

export interface SimConfig {
  seed: number;
  /** 幾檔，預設 2,000。 */
  instruments: number;
  /** normal：每檔每分鐘幾筆到幾十筆；stress：每檔每秒 10 筆成交與 10 筆五檔（100 檔合計每秒 1,000 筆）。 */
  scenario: 'normal' | 'stress';
  /** 指定某一天讓某幾檔漲停鎖住、延後收盤（不指定也偶爾會發生，由種子決定）。 */
  force?: { day: TradingDay; lockedLimitUp?: readonly InstrumentId[]; delayedClose?: readonly InstrumentId[] };
  /** 休市日（星期一到五裡的）：那天沒有任何資料（docs/tasks/skeleton.md 3-12）。不設就只看星期。 */
  holidays?: readonly TradingDay[];
  /**
   * 除權息與減資（docs/tasks/skeleton.md 5b，草案 2.10）：打開時，事件那天的參考價照證交所的公式從前一天的收盤價算。
   * 💡 每檔每年 1 次除息（7～9 月），約三分之一的檔同時配股，約五十分之一的檔在 2025 年減資一次。不設就沒有（第 1 段的雜湊不變）。
   */
  corporateActions?: boolean;
}

/** 一個事件的內容：現金股利（價格的單位，和價格一樣是整數）、配股率與減資的比例（千分之幾）。 */
export interface SimAction {
  day: TradingDay;
  kind: 'dividend' | 'capitalReduction';
  /** 每股現金股利（實際價格 × 10^decimals）。 */
  cash: number;
  /** 無償配股率，千分之幾（100 是每股配 0.1 股）。 */
  stockPerMille: number;
  /** 減資的比例，千分之幾（減資彌補虧損，不退錢）。 */
  reductionPerMille: number;
}

export interface DayPlan {
  day: TradingDay;
  referencePrice: number;
  limitUp: number;
  limitDown: number;
  open: number;
  close: number;
  /** 漲停鎖住：從 lockMinute 起每一筆都在漲停價，賣方五檔是空的。 */
  locked: boolean;
  lockMinute: number;
  /** 延後收盤：13:33 才收盤（證交所的暫緩收盤）。 */
  delayed: boolean;
}

export type SimEvent = Trade | Book;

const SOURCE = 'sim';
const VENUE = 'SIM';
/** 盤中逐筆的分鐘數：09:00～13:24，13:25 起是收盤前的集合競價。 */
const CONTINUOUS_MINUTES = 265;
const TRIAL_EVERY = 10 * MICROS_PER_SECOND;

/** a 走幾個升降單位到 b（正數往上）；最多算 limit 步，走不到就回 ±limit。只有一段升降單位的（指數）直接算、不設上限。 */
function ticksBetween(rule: TickRule, a: number, b: number, limit = 2000): number {
  if (rule.bands.length === 1) return Math.trunc((b - a) / rule.bands[0]!.tick);
  let n = 0;
  let p = a;
  while (p < b && n < limit) { p = addTicks(rule, p, 1); n++; }
  while (p > b && n > -limit) { p = addTicks(rule, p, -1); n--; }
  return n;
}

const clamp = (p: number, lo: number, hi: number) => (p < lo ? lo : p > hi ? hi : p);
/** 整數的四捨五入除法（不經過小數）。 */
const roundDiv = (a: number, b: number) => (a >= 0 ? Math.floor((2 * a + b) / (2 * b)) : -Math.floor((-2 * a + b) / (2 * b)));

export interface Market {
  readonly config: SimConfig;
  readonly instruments: readonly SimInstrument[];
  readonly calendar: SimCalendar;
  find(id: InstrumentId): SimInstrument | undefined;
  plan(instrument: SimInstrument, day: TradingDay): DayPlan;
  /** 當天的逐筆與五檔，照時間排好；books 是 false 時只有逐筆（五檔用自己的亂數，拿掉不影響逐筆）。 */
  dayEvents(instrument: SimInstrument, day: TradingDay, options?: { books?: boolean }): Generator<SimEvent>;
  /** 某一筆成交之後的五檔（和 dayEvents 推的那一筆一樣）。 */
  bookAfter(instrument: SimInstrument, plan: DayPlan, ts: Micros, price: number, side: Trade['side']): Book;
  /** 收盤（或延後收盤）那一筆的時間。 */
  closeAt(plan: DayPlan): Micros;
  instrumentRecords(day: TradingDay, ts: Micros): { instruments: Instrument[]; days: InstrumentDay[] };
  /** 一天的 1 分 K（照 @istock/model 的切法，從當天的逐筆組出來）。 */
  minuteBars(instrument: SimInstrument, day: TradingDay): Bar[];
  /** from～to（含）之間的除權息與減資；沒打開 corporateActions 時是空的。 */
  corporateActions(instrument: SimInstrument, from: TradingDay, to: TradingDay): CorporateAction[];
}

export function createMarket(config: SimConfig): Market {
  const instruments = [...buildUniverse(config.seed, config.instruments), ...buildIndexes(config.seed, config.instruments)];
  const calendar = createSimCalendar(config.holidays);
  const byId = new Map(instruments.map((i) => [i.id, i]));
  /** 每檔的收盤，第 n 個是第 n 個交易日的（從 2024-01-01 起）。 */
  const closes = new Map<InstrumentId, number[]>();

  /** 這一年的事件（照日期排好）。事件的日子是交易日：先挑日曆上的一天，再往後找第一個交易日。 */
  const yearActions = new Map<string, SimAction[]>();
  function actionsOfYear(inst: SimInstrument, year: number): SimAction[] {
    const key = `${inst.symbol}|${year}`;
    let list = yearActions.get(key);
    if (list) return list;
    list = [];
    // 指數沒有除權息與減資。
    if (config.corporateActions && inst.kind !== 'index') {
      const r = rngFor(config.seed, inst.symbol, year, 'actions');
      const dividendDay = calendar.onOrAfter(addDays(`${year}-07-01`, r.int(80)));
      // 現金股利是 2024 年價格的 1%～6%（取到升降單位：最小 0.01）；三分之一的檔另外配股 2%～10%。
      const cash = Math.max(1, roundDiv(inst.basePrice * r.range(10, 60), 1000));
      const stock = r.chance(1, 3) ? r.range(20, 100) : 0;
      if (dividendDay.startsWith(String(year))) list.push({ day: dividendDay, kind: 'dividend', cash, stockPerMille: stock, reductionPerMille: 0 });
      // 減資：約五十分之一的檔，2025 年 3～4 月一次，減 20%～50%。
      if (year === 2025 && rngFor(config.seed, inst.symbol, 'reduction').chance(1, 50)) {
        const rr = rngFor(config.seed, inst.symbol, 'reduction-detail');
        const reductionDay = calendar.onOrAfter(addDays('2025-03-01', rr.int(50)));
        list.push({ day: reductionDay, kind: 'capitalReduction', cash: 0, stockPerMille: 0, reductionPerMille: rr.range(200, 500) });
      }
      list.sort((a, b) => (a.day < b.day ? -1 : 1));
    }
    yearActions.set(key, list);
    return list;
  }
  const actionOn = (inst: SimInstrument, day: TradingDay): SimAction | undefined => actionsOfYear(inst, Number(day.slice(0, 4))).find((a) => a.day === day);

  /**
   * 參考價（證交所的公式）：除權息是 (前一天收盤 − 現金股利) ÷ (1 + 配股率)；減資彌補虧損是 前一天收盤 ÷ (1 − 減資比例)。
   * 算出來取到升降單位（四捨五入），不會小於一個升降單位。沒有事件時就是前一天的收盤價。
   */
  function referenceAfter(inst: SimInstrument, day: TradingDay, prevClose: number): number {
    const action = config.corporateActions ? actionOn(inst, day) : undefined;
    if (!action) return prevClose;
    let raw: number;
    if (action.kind === 'dividend') raw = ((prevClose - action.cash) * 1000) / (1000 + action.stockPerMille);
    else raw = (prevClose * 1000) / (1000 - action.reductionPerMille);
    return roundNearest(inst.rule, Math.max(1, Math.round(raw)));
  }

  const forced = (list: readonly InstrumentId[] | undefined, inst: SimInstrument, day: TradingDay) =>
    config.force?.day === day && (list ?? []).includes(inst.id);

  function planFor(inst: SimInstrument, day: TradingDay, reference: number): DayPlan {
    const { limitUp, limitDown } = limitPrices(inst.rule, reference);
    const r = rngFor(config.seed, inst.symbol, day, 'day');
    // 指數沒有漲停鎖住、不延後收盤（亂數照樣取，順序不變）。
    const index = inst.kind === 'index';
    const locked = (r.chance(1, 400) || forced(config.force?.lockedLimitUp, inst, day)) && !index;
    const delayed = (r.chance(1, 300) || forced(config.force?.delayedClose, inst, day)) && !index;
    // 💡 一天的漲跌約在 ±3% 以內（兩個均勻分布相加，接近常態）；離 2024 年的價格太遠時往回拉。
    let bp = r.range(-150, 150) + r.range(-150, 150);
    if (reference > inst.basePrice * 2) bp -= 40;
    if (reference * 2 < inst.basePrice) bp += 40;
    const raw = reference + roundDiv(reference * bp, 10000);
    const step = raw >= reference ? 'down' : 'up';
    let close = clamp(raw, limitDown, limitUp);
    close = roundTo(inst.rule, close, step);
    if (locked) close = limitUp;
    const openBp = r.range(-80, 80);
    const open = roundTo(inst.rule, clamp(reference + roundDiv(reference * openBp, 10000), limitDown, limitUp), 'down');
    return { day, referencePrice: reference, limitUp, limitDown, open, close, locked, lockMinute: locked ? r.range(30, 200) : CONTINUOUS_MINUTES, delayed };
  }

  function plan(inst: SimInstrument, day: TradingDay): DayPlan {
    const ordinal = calendar.ordinal(day);
    let list = closes.get(inst.id);
    if (!list) { list = []; closes.set(inst.id, list); }
    while (list.length < ordinal) {
      const n = list.length;
      const d = calendar.fromOrdinal(n);
      const reference = n === 0 ? inst.basePrice : referenceAfter(inst, d, list[n - 1]!);
      list.push(planFor(inst, d, reference).close);
    }
    return planFor(inst, day, ordinal === 0 ? inst.basePrice : referenceAfter(inst, day, list[ordinal - 1]!));
  }

  const closeAt = (p: DayPlan) => localToMicros(VENUE, p.day, 13, p.delayed ? 33 : 30);

  function makeBook(inst: SimInstrument, p: DayPlan, ts: Micros, price: number, side: Trade['side'], trial: boolean): Book {
    const r = rngFor(config.seed, inst.symbol, 'book', ts);
    const levels = (first: number, dir: 1 | -1): BookLevel[] => {
      const out: BookLevel[] = [];
      let at = first;
      for (let k = 0; k < 5; k++) {
        if (at > p.limitUp || at < p.limitDown) break;
        out.push({ price: at, size: (1 + r.int(60)) * 1000 });
        const next = addTicks(inst.rule, at, dir);
        if (next === at) break;
        at = next;
      }
      return out;
    };
    let bids: BookLevel[];
    let asks: BookLevel[];
    if (price >= p.limitUp) {
      // 漲停鎖住：沒有人要賣，賣方五檔是空的；漲停價上排著大量的買單。
      asks = [];
      bids = levels(p.limitUp, -1);
      bids[0]!.size = (200 + r.int(2000)) * 1000;
    } else if (price <= p.limitDown) {
      bids = [];
      asks = levels(p.limitDown, 1);
      asks[0]!.size = (200 + r.int(2000)) * 1000;
    } else {
      const bid1 = side === 'sell' || side === 'unknown' ? price : addTicks(inst.rule, price, -1);
      const ask1 = side === 'sell' || side === 'unknown' ? addTicks(inst.rule, price, 1) : price;
      bids = levels(bid1, -1);
      asks = levels(ask1, 1);
    }
    // 💡 試撮的五檔偶爾有市價單那一檔：沒有價格（草案 7.10 待實測）。
    if (trial && r.chance(1, 8)) {
      const side2 = r.int(2) === 0 ? bids : asks;
      side2.unshift({ size: (1 + r.int(100)) * 1000 });
      if (side2.length > 5) side2.pop();
    }
    return { type: 'book', v: 0, instrument: inst.id, source: SOURCE, ts, bids, asks, ...(trial ? { trial: true } : {}) };
  }

  function* trials(inst: SimInstrument, p: DayPlan, from: Micros, to: Micros, startPrice: number, endPrice: number, tag: string, books: boolean): Generator<SimEvent> {
    const steps = Math.max(1, Math.floor((to - from) / TRIAL_EVERY));
    const distance = ticksBetween(inst.rule, startPrice, endPrice);
    let volume = 0;
    for (let k = 0; k < steps; k++) {
      const r = rngFor(config.seed, inst.symbol, p.day, tag, k);
      const ts = from + k * TRIAL_EVERY;
      const price = clamp(addTicks(inst.rule, startPrice, roundDiv(distance * k, steps) + r.range(-1, 1)), p.limitDown, p.limitUp);
      volume += r.int(30) * 1000;
      if (volume > 0) yield { type: 'trade', v: 0, instrument: inst.id, source: SOURCE, ts, price, size: volume, side: 'unknown', trial: true };
      if (books) yield makeBook(inst, p, ts, price, 'unknown', true);
    }
  }

  function* dayEvents(inst: SimInstrument, day: TradingDay, options: { books?: boolean } = {}): Generator<SimEvent> {
    // 指數沒有五檔、沒有試撮；💡 雜訊一步 2 點（股票是一個升降單位）。
    const index = inst.kind === 'index';
    const books = (options.books ?? true) && !index;
    const noise = index ? 200 : 1;
    const p = plan(inst, day);
    const at = (h: number, m: number) => localToMicros(VENUE, day, h, m);
    const opening = at(9, 0);
    let cumVolume = 0;
    let cumSum = 0;
    let cumBuy = 0;
    let cumSell = 0;
    const trade = (ts: Micros, price: number, size: number, side: Trade['side']): Trade => {
      cumVolume += size;
      cumSum += price * size;
      if (side === 'buy') cumBuy += size;
      if (side === 'sell') cumSell += size;
      return {
        type: 'trade', v: 0, instrument: inst.id, source: SOURCE, ts, price, size, side,
        cumVolume, cumTurnover: Math.round(cumSum / 100), cumBuyVolume: cumBuy, cumSellVolume: cumSell,
      };
    };

    // 08:30～09:00 開盤前試撮：價格從參考價往開盤價靠。
    if (!index) yield* trials(inst, p, at(8, 30), opening, p.referencePrice, p.open, 'open-trial', books);

    // 09:00 開盤：集合競價的第一筆。
    const r0 = rngFor(config.seed, inst.symbol, day, 'opening');
    yield trade(opening, p.open, (20 + r0.int(200)) * 1000, 'unknown');
    if (books) yield makeBook(inst, p, opening, p.open, 'unknown', false);

    // 09:00～13:24 逐筆：每分鐘往收盤價靠一點，再加上雜訊；漲停鎖住的那檔在 lockMinute 之後都在漲停價。
    let last = p.open;
    let side: Trade['side'] = 'buy';
    for (let i = 0; i < CONTINUOUS_MINUTES; i++) {
      const r = rngFor(config.seed, inst.symbol, day, 'minute', i);
      const count = config.scenario === 'stress' ? 600 : inst.thin ? r.int(4) : r.range(2, 40);
      if (count === 0) continue;
      let target: number;
      if (p.locked && i >= p.lockMinute) target = p.limitUp;
      else {
        const goal = p.locked ? p.limitUp : p.close;
        const remaining = (p.locked ? p.lockMinute : CONTINUOUS_MINUTES) - i;
        const drift = roundDiv(ticksBetween(inst.rule, last, goal), Math.max(1, remaining));
        // 💡 每分鐘的雜訊：各三分之一的機會往上、往下一檔。
        target = clamp(addTicks(inst.rule, last, drift + r.range(-1, 1) * noise), p.limitDown, p.limitUp);
        if (p.locked && i === p.lockMinute - 1) target = p.limitUp;
      }
      // 這一分鐘裡的時間：1 微秒到 59.999999 秒之間，排好、不重複（同一分鐘開頭的 0 留給開盤那一筆）。
      const offsets = Array.from({ length: count }, () => 1 + r.int(60 * MICROS_PER_SECOND - 1)).sort((a, b) => a - b);
      for (let j = 1; j < count; j++) if (offsets[j]! <= offsets[j - 1]!) offsets[j] = offsets[j - 1]! + 1;
      const minuteStart = opening + i * 60 * MICROS_PER_SECOND;
      const span = ticksBetween(inst.rule, last, target);
      for (let j = 0; j < count; j++) {
        const ts = minuteStart + Math.min(offsets[j]!, 60 * MICROS_PER_SECOND - count + j);
        let price: number;
        if (j === count - 1) price = target;
        else if (p.locked && i >= p.lockMinute) price = p.limitUp;
        else price = clamp(addTicks(inst.rule, last, roundDiv(span, count - j) + (r.chance(1, 4) ? r.range(-1, 1) * noise : 0)), p.limitDown, p.limitUp);
        if (price > last) side = 'buy';
        else if (price < last) side = 'sell';
        if (price >= p.limitUp) side = 'buy';
        const lots = r.chance(1, 10) ? 1 + r.int(50) : 1 + r.int(5);
        yield trade(ts, price, lots * 1000, side);
        if (books) yield makeBook(inst, p, ts, price, side, false);
        last = price;
      }
    }

    // 13:25 起收盤前試撮，13:30（延後的到 13:33）收盤。
    const closing = closeAt(p);
    if (!index) yield* trials(inst, p, at(13, 25), closing, last, p.close, 'close-trial', books);
    const rc = rngFor(config.seed, inst.symbol, day, 'closing');
    yield trade(closing, p.close, (10 + rc.int(300)) * 1000, 'unknown');
    if (books) yield makeBook(inst, p, closing, p.close, 'unknown', false);

    // 14:30 盤後定價：以收盤價成交，session 是 fixed，不算進 K 棒（指數沒有）。
    if (rc.chance(1, 2) && !index) {
      yield { type: 'trade', v: 0, instrument: inst.id, source: SOURCE, ts: at(14, 30), price: p.close, size: (1 + rc.int(30)) * 1000, side: 'unknown', session: 'fixed' };
    }
  }

  function minuteBars(inst: SimInstrument, day: TradingDay): Bar[] {
    const trades: Trade[] = [];
    for (const e of dayEvents(inst, day, { books: false })) if (e.type === 'trade') trades.push(e);
    return barsFromTrades(trades, { instrument: inst.id, priceDecimals: inst.rule.decimals, source: SOURCE });
  }

  function instrumentRecords(day: TradingDay, ts: Micros) {
    const list: Instrument[] = [];
    const days: InstrumentDay[] = [];
    for (const inst of instruments) {
      // 💡 指數的 lotSize 是 1（沒有張；量的單位等第 0 段的結果定，docs/tasks/market-index.md 第 4 節）。
      list.push({
        type: 'instrument', v: 0, instrument: inst.id, source: SOURCE, ts, symbol: inst.symbol, venue: VENUE, name: inst.name,
        kind: inst.kind, currency: 'TWD', priceDecimals: inst.rule.decimals, lotSize: inst.kind === 'index' ? 1 : 1000, tickRule: inst.tickRuleName,
      });
      const p = plan(inst, day);
      // 指數沒有漲跌停、沒有當沖的分別：只有參考價（昨收）。
      if (inst.kind === 'index') {
        days.push({ type: 'instrumentDay', v: 0, instrument: inst.id, source: SOURCE, ts, tradingDay: day, referencePrice: p.referencePrice });
        continue;
      }
      days.push({
        type: 'instrumentDay', v: 0, instrument: inst.id, source: SOURCE, ts, tradingDay: day,
        referencePrice: p.referencePrice, limitUp: p.limitUp, limitDown: p.limitDown, dayTrade: 'both',
      });
    }
    return { instruments: list, days };
  }

  function corporateActions(inst: SimInstrument, from: TradingDay, to: TradingDay): CorporateAction[] {
    const out: CorporateAction[] = [];
    if (!config.corporateActions) return out;
    const lo = from < FIRST_DAY_OF_HISTORY ? FIRST_DAY_OF_HISTORY : from;
    for (let year = Number(lo.slice(0, 4)); year <= Number(to.slice(0, 4)); year++) {
      for (const action of actionsOfYear(inst, year)) {
        if (action.day < lo || action.day > to || !calendar.isTradingDay(action.day)) continue;
        const ordinal = calendar.ordinal(action.day);
        if (ordinal === 0) continue;
        const prevClose = plan(inst, calendar.fromOrdinal(ordinal - 1)).close;
        const p = plan(inst, action.day);
        out.push({
          type: 'corporateAction', v: 0, instrument: inst.id, source: SOURCE, ts: localToMicros(VENUE, action.day, 8, 0),
          tradingDay: action.day, prevClose, referencePrice: p.referencePrice, kind: action.kind,
        });
      }
    }
    return out;
  }

  const bookAfter = (inst: SimInstrument, p: DayPlan, ts: Micros, price: number, side: Trade['side']) => makeBook(inst, p, ts, price, side, false);
  return { config, instruments, calendar, find: (id) => byId.get(id), plan, dayEvents, bookAfter, closeAt, instrumentRecords, minuteBars, corporateActions };
}

/** 取到最近的升降單位（剛好一半往上）。 */
function roundNearest(rule: TickRule, price: number): number {
  const tick = rule.bands.reduce((t, b) => (price >= b.from ? b.tick : t), 1);
  const rest = price % tick;
  const down = price - rest;
  const rounded = rest * 2 >= tick ? down + tick : down;
  return Math.max(tick, rounded);
}

function roundTo(rule: TickRule, price: number, direction: 'down' | 'up'): number {
  const tick = rule.bands.reduce((t, b) => (price >= b.from ? b.tick : t), 1);
  const rest = price % tick;
  return rest === 0 ? price : direction === 'down' ? price - rest : price - rest + tick;
}

/** 某個時間點的快照：用當天到那個時間點為止的逐筆與五檔算（快照的成本是把當天的逐筆跑一次，結果由呼叫的人快取）。 */
export interface SnapshotState {
  last?: number; open?: number; high?: number; low?: number; volume: number; turnover: number;
  /** 最後一筆（不是試撮、不是盤後定價）成交的時間與內外盤：快照的最佳一檔用那一筆之後的五檔。 */
  lastTradeTs?: Micros; lastSide?: Trade['side']; ts: Micros;
}

export function emptyState(ts: Micros): SnapshotState {
  return { volume: 0, turnover: 0, ts };
}

/** 把一筆逐筆成交加進快照的狀態（試撮與盤後定價不算進開高低收與量）。 */
export function applyTrade(state: SnapshotState, trade: Trade): void {
  state.ts = trade.ts;
  if (trade.trial || trade.session === 'fixed') return;
  state.last = trade.price;
  state.open ??= trade.price;
  state.high = Math.max(state.high ?? trade.price, trade.price);
  state.low = Math.min(state.low ?? trade.price, trade.price);
  state.volume = trade.cumVolume ?? state.volume + trade.size;
  state.turnover = trade.cumTurnover ?? state.turnover;
  state.lastTradeTs = trade.ts;
  state.lastSide = trade.side;
}

export function toSnapshot(market: Market, inst: SimInstrument, plan: DayPlan, state: SnapshotState): Snapshot {
  const s: Snapshot = {
    type: 'snapshot', v: 0, instrument: inst.id, source: SOURCE, ts: state.ts, tradingDay: plan.day,
    referencePrice: plan.referencePrice, volume: state.volume, turnover: state.turnover,
  };
  for (const key of ['last', 'open', 'high', 'low'] as const) {
    const value = state[key];
    if (value !== undefined) s[key] = value;
  }
  if (state.last !== undefined && state.lastTradeTs !== undefined && inst.kind !== 'index') {
    const book = market.bookAfter(inst, plan, state.lastTradeTs, state.last, state.lastSide ?? 'unknown');
    if (book.bids[0]?.price !== undefined) { s.bidPrice = book.bids[0].price; s.bidSize = book.bids[0].size; }
    if (book.asks[0]?.price !== undefined) { s.askPrice = book.asks[0].price; s.askSize = book.asks[0].size; }
  }
  return s;
}

/** 日 K：每個交易日的 1 分 K 合成一根。 */
export function dayBar(market: Market, inst: SimInstrument, day: TradingDay): Bar | undefined {
  const bars = mergeBars(market.minuteBars(inst, day), '1d');
  return bars[0] && { ...bars[0], source: SOURCE };
}

