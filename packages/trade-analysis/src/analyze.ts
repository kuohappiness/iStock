// 交易分析的進入點（D-023、docs/tasks/trade-analysis.md 第 3 節）：prepare 把帳務排成每一段的每一天，report 再照期間與「全部、交易、長期持有」取數字。
// 純函式：不讀檔、不連網；同樣的輸入每次都一樣。
import { countCrossed } from './crossed.ts';
import type { CrossedCheck } from './crossed.ts';
import { afterPath, afterSales, detailOf, episodeOf, incompleteUnits, investedPeak, spanOf, stopLoss, winStats } from './episodes.ts';
import type { AfterPath, AfterSale, Episode, EpisodeDetail, Span, StopLoss, WinStats } from './episodes.ts';
import { LIST_RATE, taxRate } from './fees.ts';
import type { Plan } from './fees.ts';
import { buildLots, closeCost, inAccount, openCost, quantityAt, realizedPnl, heldAt } from './lots.ts';
import type { Lot, Lots } from './lots.ts';
import { calendarDays, market } from './market.ts';
import type { Market } from './market.ts';
import { annualized, beta, cumulative, drawdowns, figure, mean, missing, rollingVolatility, sharpe, sortino, volatility, xirr } from './returns.ts';
import type { Flow } from './returns.ts';
import { DEFAULTS } from './types.ts';
import type { AnalysisInput, CoveredDay, Figure, Options, Reason, Received, Selection } from './types.ts';
import { buildUnits, simulate } from './units.ts';
import type { Unit } from './units.ts';
import { groupUnsplit } from './unsplit.ts';
import type { UnsplitGroup } from './unsplit.ts';

export interface Period { from?: string; to?: string; selection?: Selection }

/** 那一天算不算查過：庫存的股數查到了就算，有幾檔沒有明細的另外列（AnalysisInput.holdings）。 */
export const isChecked = (c: CoveredDay): boolean => c.state === 'ok' || (c.what === 'positions' && c.state === 'lots_missing');

/** 整個帳戶都查到、行情也到了的最後一天；一天都沒有回 null。 */
export function throughDay(input: { days: readonly string[]; accounts: readonly string[]; covered: readonly CoveredDay[]; /** 收盤價、股利、指數各更新到哪一天。 */ sources: readonly string[] }): string | null {
  const ok = new Set(input.covered.filter(isChecked).map((c) => `${c.account}|${c.what}|${c.day}`));
  if (!input.accounts.length) return null;
  return input.days.findLast((day) => input.sources.every((s) => day <= s) && input.accounts.every((a) => ok.has(`${a}|positions|${day}`) && ok.has(`${a}|realized|${day}`))) ?? null;
}

/** 只有總數的一項；pnl 是 null 的不知道多少。 */
export interface Coarse { account: string; instrument: string; direction: Unit['direction']; reason: Reason; lots: number; pnl: number | null; /** 還沒平倉的那幾批的成本；價格不對的不知道，是 null。 */ openCost: number | null }
export interface Totals {
  /** 已實現（扣掉含的除權息、加回折讓）＋未實現變動＋股利＋退還的股款，兩塊合計；不知道多少的不在裡面，看 coarse。 */
  pnl: number;
  realized: number;
  unrealized: number;
  dividends: number;
  refunds: number;
  /** 券商原本的已實現，沒套折扣、含除權息：和券商 App 對的是這個。 */
  brokerRealized: number;
  /** 折讓。 */
  rebates: number;
  /** 只有總數的那一塊；unknown 是還不知道多少的有幾項。 */
  coarse: { items: Coarse[]; pnl: number; unknown: number };
  /** 每天加起來和總數差多少；差超過每筆 1 元是 ok: false。 */
  check: { difference: number; ok: boolean };
}
/** 只算排得出每天部位的（每月、曲線也是）：拆解時和總損益差的那一條是 totals.coarse.pnl，要另外畫。 */
export interface Costs {
  fee: number;
  tax: number;
  interest: number;
  borrowFee: number;
  /** 拆不出是稅還是手續費的。 */
  unsplit: number;
  total: number;
  /** 買進與賣出的金額合計。 */
  traded: number;
  /** 價差賺的（扣費用以前，不含股利）。 */
  priceGain: number;
  /** 費用佔毛利。 */
  ofGross: Figure;
  perEpisode: Figure;
  /** 平均要漲多少才打平。 */
  breakEven: Figure;
  /** 週轉率：買與賣取小的 ÷ 平均市值。 */
  turnover: Figure;
  turnoverYear: Figure;
}
export interface Month { month: string; pnl: number; /** 那個月還沒買進過的沒有。 */ rate: Figure; market: Figure; /** 全部的費用；fee 扣掉折讓了。和 fee、tax 的差是利息、借券費與拆不出來的。 */ costs: number; fee: number; tax: number; /** 買與賣取小的 ÷ 那個月每天收盤市值的平均，只算買進的部位。 */ turnover: Figure }
export interface DividendRow { account: string; instrument: string; day: string; payDay: string | null; amount: number; received: boolean }
export interface LongRow {
  instrument: string;
  quantity: number;
  cost: number;
  value: number;
  /** 每股平均成本（現在的股數）。 */
  averageCost: Figure;
  dividends: number;
  pnl: number;
  /** 含息總報酬：賺賠 ÷ 投入最多時的成本。 */
  rate: Figure;
  /** 成本殖利率：最近一年每股配的現金 × 現在的股數 ÷ 成本。 */
  yieldOnCost: Figure;
  /** 賣多少錢才打平（含賣出的費用）。 */
  breakEvenPrice: Figure;
  next: { day: string; cash: number | null; payDay: string | null } | null;
}
export interface Report {
  from: string | null;
  to: string | null;
  selection: Selection;
  totals: Totals;
  /** 每個交易日一格，從期間裡第一天有部位的那天起。 */
  curve: { days: string[]; /** 第一次有買進的部位以前（例如只有融券）是 null，不是 0。 */ own: (number | null)[]; market: (number | null)[]; pnl: number[]; value: number[] };
  returns: { total: Figure; year: Figure; market: Figure; excess: Figure; volatility: Figure; sharpe: Figure; sortino: Figure; beta: Figure; xirr: Figure; marketXirr: Figure; rolling: (number | null)[] };
  drawdown: { max: Figure; longest: number; top: { from: string; trough: string; recovered: string | null; depth: number; days: number }[] };
  months: Month[];
  profitableMonths: Figure;
  contributions: { instrument: string; pnl: number; /** 賣出的金額與兩邊的費用；只有總數的那一塊不知道，不在裡面。 */ sold: number; costs: number }[];
  /** 期末各檔佔買進部位的比例，和每天最大的一檔、最大的三檔佔多少。 */
  concentration: { holdings: { instrument: string; value: number; weight: number }[]; daily: number[]; daily3: number[] };
  dividends: DividendRow[];
  /** 勝率與習慣固定只算「交易」。 */
  episodes: { list: Episode[]; stats: WinStats; open: number; /** 明細不齊或算不準、不算勝負的有幾段。 */ incomplete: number; dust: { count: number; pnl: number }; holdingDays: { wins: Figure; losses: Figure }; mfe: Figure; mae: Figure; giveback: Figure; averagedDown: { yes: WinStats; no: WinStats }; trips: { count: number; wins: number; pnl: number } & Pick<WinStats, 'winRate' | 'payoff' | 'profitFactor' | 'expectancy'>; afterSales: AfterSale[] };
  costs: Costs;
  longTerm: LongRow[];
}
export interface Checks {
  /** 推出來的股數和帳務存的不一樣：每一檔寫第一次不一樣的那天。 */
  quantity: { account: string; instrument: string; kind: string; day: string; expected: number; actual: number; days: number }[];
  /** 沒有公司行動，一天的漲跌卻超過限制。 */
  jumps: { instrument: string; day: string; change: number }[];
  unmatchedReceived: Received[];
  /** 拆不出稅與手續費的平倉有幾筆，和各是哪一種。 */
  unsplit: number;
  unsplitBy: UnsplitGroup[];
  /** 抱過除息的融資平倉，券商的損益有沒有含股利。 */
  included: Lots['included'];
  /** 抱著的期間遇到除權配股、現金增資、換股數的各幾筆。 */
  crossed: CrossedCheck;
  /** 買進價、平倉價和那天的最高最低比過的結果，還沒賣的與平倉的分開數。 */
  prices: Lots['prices'];
  plans: readonly Plan[];
  /** 可以標成長期持有的：抱超過一年、沒賣過、還沒標。 */
  suggestLong: string[];
}
export interface Analysis {
  through: string | null;
  units: readonly Unit[];
  checks: Checks;
  report(period?: Period): Report;
  stopLoss(limit: number, period?: Period): StopLoss;
  /** 一段從進場起每天收盤的累計報酬率（除以投入最多時的成本）。 */
  path(id: number): number[] | null;
  /** 期間裡抱著過、report().episodes.list 沒有的每一段：長期持有的、還抱著的、排不出每天部位的、零頭。 */
  spans(period?: Period): Span[];
  /** 一段的明細；沒有這一段、只有總數的回 null。 */
  episode(id: number): EpisodeDetail | null;
  /** 賣光之後 60 個交易日以內每天的含息漲跌，和 report().episodes.afterSales 同一種算法；融券、還沒賣光的是 null。 */
  afterPath(id: number): AfterPath | null;
  /** 畫價格、平均成本與每次買賣：都換成最後一天的股數。 */
  priceChart(instrument: string): { days: string[]; price: number[]; averageCost: (number | null)[]; trades: { day: string; side: 'buy' | 'sell'; price: number; quantity: number }[] } | null;
}

const add = (values: Iterable<number>): number => { let n = 0; for (const v of values) n += v; return n; };
/** 小數運算的 -0 不要流出去。 */
const plain = (n: number): number => (n === 0 ? 0 : n);

export function analyze(input: AnalysisInput): Analysis {
  const options: Options = { ...DEFAULTS, ...input.options };
  const m = market(input);
  const built = buildLots(input, m, options);
  const marks = input.marks ?? new Map();
  const units = buildUnits(built, m, marks, options);
  const markOf = (instrument: string): 'long' | 'trade' => marks.get(instrument) ?? 'trade';
  const incomplete = incompleteUnits(units, built);
  const days = m.cal.days;
  const picked = (selection: Selection): Unit[] => units.filter((u) => selection === 'all' || u.mark === selection);
  /** 期間的第一天與最後一天；裡面沒有算得到的日子時是 [0, -1]。 */
  const range = (p: Period): [number, number] => {
    const [a, b] = [p.from === undefined ? 0 : m.cal.onOrAfter(p.from), Math.min(m.last, p.to === undefined ? m.last : m.cal.onOrBefore(p.to))];
    return a <= b ? [a, b] : [0, -1];
  };
  /** 期間裡結束的「交易」，勝率與習慣用。 */
  const closedTrades = (a: number, b: number): Unit[] => units.filter((u) => u.mark === 'trade' && u.closed && u.daily && u.kind !== 'dust' && !incomplete.has(u.id) && u.end >= a && u.end <= b);

  const report = (period: Period = {}): Report => {
    const selection = period.selection ?? 'all';
    const [a, b] = range(period);
    const chosen = picked(selection);
    const fine = chosen.filter((u) => u.daily !== null);
    const n = b - a + 1;
    const series = (): Float64Array => new Float64Array(n);
    // 買進的部位；買賣、費用與股利只給報酬率用。
    const long = { value: series(), open: series(), close: series(), openCost: series(), closeCost: series(), income: series(), pnl: series() };
    const pnl = series();
    const costByDay = series();
    let valueBefore = 0;
    const weights = new Map<string, Float64Array>();
    const contributions = new Map<string, number>();
    let firstDay = Infinity;
    let firstLong = Infinity;
    let refunds = 0;
    for (const u of fine) {
      if (u.start > b || u.end < a) continue;
      firstDay = Math.min(firstDay, Math.max(a, u.start));
      const d = u.daily!;
      const l = u.direction === 'long' ? d : u.direction === 'both' ? simulate(u.lots.filter((x) => x.direction === 'long'), m, u.start, u.end) : null;
      let weight = weights.get(u.instrument);
      if (l) firstLong = Math.min(firstLong, Math.max(a, u.start));
      if (l && !weight) weights.set(u.instrument, weight = series());
      if (l && u.start < a) valueBefore += l.value[a - 1 - u.start]!;
      let gained = 0;
      for (let i = Math.max(a, u.start); i <= Math.min(b, u.end); i++) {
        const from = i - u.start;
        const to = i - a;
        pnl[to]! += d.pnl[from]!;
        gained += d.pnl[from]!;
        costByDay[to]! += d.openCost[from]! + d.closeCost[from]!;
        refunds += d.refund[from]!;
        if (!l) continue;
        long.value[to]! += l.value[from]!;
        long.open[to]! += l.open[from]!;
        long.close[to]! += l.close[from]!;
        long.openCost[to]! += l.openCost[from]!;
        long.closeCost[to]! += l.closeCost[from]!;
        long.income[to]! += l.dividend[from]! + l.refund[from]!;
        long.pnl[to]! += l.pnl[from]!;
        weight![to]! += l.value[from]!;
      }
      contributions.set(u.instrument, (contributions.get(u.instrument) ?? 0) + gained);
    }

    // 總數從每一批直接算，不用每天的加起來：兩邊對不上就是有錯。
    let realized = 0;
    let dividends = 0;
    let unrealized = 0;
    let closedLots = 0;
    const dividendRows = new Map<string, DividendRow>();
    const costs = { fee: 0, tax: 0, interest: 0, borrowFee: 0, unsplit: 0 };
    let rebates = 0;
    let traded = 0;
    const byDay = { fee: series(), tax: series() };
    const byStock = new Map<string, { sold: number; costs: number }>();
    const within = (at: number): boolean => at >= a && at <= b;
    const floating = (lot: Lot, at: number): number => (at >= 0 && heldAt(lot, at) ? (lot.direction === 'long' ? 1 : -1) * (quantityAt(lot, at) * m.of(lot.instrument).price[at]! - lot.openAmount) - openCost(lot) : 0);
    for (const u of fine) for (const lot of u.lots) {
      const stock = byStock.get(lot.instrument) ?? { sold: 0, costs: 0 };
      byStock.set(lot.instrument, stock);
      if (within(lot.open)) {
        costs.fee += lot.openFee - lot.openRebate; costs.tax += lot.openTax; rebates += lot.openRebate;
        byDay.fee[lot.open - a]! += lot.openFee - lot.openRebate; byDay.tax[lot.open - a]! += lot.openTax;
        traded += lot.openAmount; stock.costs += openCost(lot);
        if (lot.direction === 'short') stock.sold += lot.openAmount;
      }
      if (lot.close !== null && within(lot.close)) {
        realized += realizedPnl(lot);
        closedLots++;
        costs.fee += lot.closeFee - lot.closeRebate; costs.tax += lot.closeTax; costs.unsplit += lot.closeOther; costs.interest += lot.interest; costs.borrowFee += lot.borrowFee; rebates += lot.closeRebate;
        byDay.fee[lot.close - a]! += lot.closeFee - lot.closeRebate; byDay.tax[lot.close - a]! += lot.closeTax;
        traded += lot.closeAmount; stock.costs += closeCost(lot);
        if (lot.direction === 'long') stock.sold += lot.closeAmount;
      }
      unrealized += floating(lot, b) - floating(lot, a - 1);
      for (const x of lot.dividends) {
        if (!within(x.at)) continue;
        dividends += x.amount;
        const key = `${lot.account}|${lot.instrument}|${x.day}`;
        const row = dividendRows.get(key);
        if (row) row.amount += x.amount;
        else dividendRows.set(key, { account: lot.account, instrument: lot.instrument, day: x.day, payDay: m.of(lot.instrument).events.find((e) => e.at === x.at)?.payDay ?? null, amount: x.amount, received: x.received });
      }
    }
    const items: Coarse[] = [];
    for (const u of chosen) {
      if (u.reason === null) continue;
      const closed = u.lots.filter((l) => l.close !== null && within(l.close));
      const open = u.lots.filter((l) => l.open <= b && (l.close === null || l.close > b));
      if (!closed.length && !open.length) continue;
      const known = closed.length ? add(closed.map((l) => l.brokerPnl)) : null;
      if (known !== null) { items.push({ account: u.account, instrument: u.instrument, direction: u.direction, reason: u.reason, lots: closed.length, pnl: known, openCost: 0 }); contributions.set(u.instrument, (contributions.get(u.instrument) ?? 0) + known); }
      if (open.length) items.push({ account: u.account, instrument: u.instrument, direction: u.direction, reason: u.reason, lots: open.length, pnl: null, openCost: open.some((l) => l.priceFar) ? null : add(open.map((l) => l.openAmount + l.openFee + l.openTax)) });
    }
    for (const lump of built.lumps) {
      if (selection !== 'all' && markOf(lump.instrument) !== selection) continue;
      if (!n || lump.close < a) continue;
      const known = lump.close <= b;
      items.push({ account: lump.account, instrument: lump.instrument, direction: lump.direction, reason: lump.reason, lots: 1, pnl: known ? lump.pnl : null, openCost: 0 });
      if (known) contributions.set(lump.instrument, (contributions.get(lump.instrument) ?? 0) + lump.pnl);
    }
    // 券商的未實現是從買進算到現在的，不知道哪天買（可能比日曆還早）：只有沒選起點、算到現在時才是這段期間的。
    for (const h of built.holdings) {
      if (!n || (selection !== 'all' && markOf(h.instrument) !== selection)) continue;
      const pnl = period.from === undefined && b === m.last ? h.pnl : null;
      items.push({ account: h.account, instrument: h.instrument, direction: h.direction, reason: 'holdingLots', lots: 1, pnl, openCost: b === m.last ? h.cost : null });
      if (pnl !== null) contributions.set(h.instrument, (contributions.get(h.instrument) ?? 0) + pnl);
    }
    const coarsePnl = add(items.map((i) => i.pnl ?? 0));
    const finePnl = realized + unrealized + dividends + refunds;
    const difference = add(pnl) - finePnl;
    const brokerRealized = add(chosen.flatMap((u) => u.lots.map((l) => (l.close !== null && within(l.close) ? l.brokerPnl : 0)))) + add(built.lumps.filter((l) => within(l.close) && (selection === 'all' || markOf(l.instrument) === selection)).map((l) => l.pnl));

    // 曲線從期間裡第一天有部位的那天起；報酬率只算買進的，從第一天有買進的部位起，大盤也從同一天比。
    const shown = firstDay === Infinity ? n : firstDay - a;
    const skip = firstLong === Infinity ? n : firstLong - a;
    const blank = Array<null>(Math.max(0, skip - shown)).fill(null);
    const daily: number[] = [];
    const flows: Flow[] = [];
    const marketFlows: Flow[] = [];
    const marketDaily: number[] = [];
    // 指數可能比算到的那天晚：線只畫到有的那天，整段要比的（期間最後一天還沒有）就寫沒有，不當成那幾天漲跌 0%。
    const starts = skip < n && a + skip > 0 && !Number.isNaN(m.index[a + skip - 1]!);
    const hasIndex = starts && !Number.isNaN(m.index[b]!);
    let before = skip === 0 ? valueBefore : 0;
    let marketUnits = 0;
    let heldDays = 0;
    if (before > 0) {
      flows.push({ day: days[a - 1]!, amount: -before });
      if (starts) { marketFlows.push({ day: days[a - 1]!, amount: -before }); marketUnits = before / m.index[a - 1]!; }
    }
    for (let i = skip; i < n; i++) {
      const base = before + long.open[i]!;
      daily.push(base > 0 ? long.pnl[i]! / base : 0);
      // 當天買當天賣的沒有抱過夜，不算。
      if (before > 0 || long.value[i]! > 0) heldDays++;
      before = long.value[i]!;
      const paid = long.open[i]! + long.openCost[i]!;
      const back = long.close[i]! - long.closeCost[i]! + long.income[i]!;
      if (paid !== 0 || back !== 0) flows.push({ day: days[a + i]!, amount: back - paid });
      const level = m.index[a + i]!;
      if (!starts || Number.isNaN(level)) continue;
      marketDaily.push(level / m.index[a + i - 1]! - 1);
      marketUnits += paid / level;
      // 賣掉同樣比例的部位：賣出的金額佔賣出加上剩下的多少。
      const part = long.close[i]! > 0 ? long.close[i]! / (long.close[i]! + long.value[i]!) : 0;
      const sold = marketUnits * part;
      marketUnits -= sold;
      if (paid !== 0 || sold > 0) marketFlows.push({ day: days[a + i]!, amount: sold * level - paid });
    }
    if (n > skip && before > 0) {
      flows.push({ day: days[b]!, amount: before });
      if (hasIndex) marketFlows.push({ day: days[b]!, amount: marketUnits * m.index[b]! });
    }
    const own = cumulative(daily);
    const theirs = cumulative(marketDaily);
    const enough = daily.length >= options.minDays;
    // 抱沒幾天的換成一年會變成看不懂的大數字。
    const heldEnough = heldDays >= options.minDays;
    const totalFigure = daily.length ? figure(own.at(-1)!) : missing('none');
    const marketFigure = !daily.length ? missing('none') : hasIndex ? figure(theirs.at(-1)!) : missing('noIndex');
    const falls = drawdowns(daily);
    const dayAt = (i: number): string => days[a + skip + i]!;

    const months = new Map<string, { pnl: number; level: number; market: number; costs: number; fee: number; tax: number; days: number; value: number; bought: number; sold: number; compared: number }>();
    for (let i = shown; i < n; i++) {
      const key = days[a + i]!.slice(0, 7);
      const month = months.get(key) ?? { pnl: 0, level: 1, market: 1, costs: 0, fee: 0, tax: 0, days: 0, value: 0, bought: 0, sold: 0, compared: 0 };
      month.pnl += pnl[i]!;
      if (i >= skip) {
        month.days++;
        month.value += long.value[i]!;
        month.bought += long.open[i]!;
        month.sold += long.close[i]!;
        month.level *= 1 + daily[i - skip]!;
        const theirDay = marketDaily[i - skip];
        if (theirDay !== undefined) { month.market *= 1 + theirDay; month.compared++; }
      }
      month.costs += costByDay[i]!;
      month.fee += byDay.fee[i]!;
      month.tax += byDay.tax[i]!;
      months.set(key, month);
    }
    const monthRows = [...months].map(([month, x]): Month => ({ month, pnl: x.pnl, rate: x.days ? figure(x.level - 1) : missing('none'), market: !x.days ? missing('none') : x.compared === x.days ? figure(x.market - 1) : missing('noIndex'), costs: x.costs, fee: x.fee, tax: x.tax, turnover: x.value > 0 ? figure((Math.min(x.bought, x.sold) * x.days) / x.value) : missing('none') }));

    const trades = closedTrades(a, b);
    const list = trades.map((u) => episodeOf(u, m)).filter((e) => e !== null);
    const wins = list.filter((e) => e.pnl > 0);
    const losses = list.filter((e) => e.pnl < 0);
    const allTrips = list.flatMap((e) => e.trips);
    // 加減碼沒有自己的投入，不算報酬率
    const { winRate, payoff, profitFactor, expectancy } = winStats(allTrips.map((t) => ({ pnl: t.pnl, rate: 0 })), options);
    const average = (values: readonly number[], why: 'noWin' | 'noLoss' | 'none' = 'none'): Figure => (list.length < options.minEpisodes ? missing('few') : values.length ? figure(mean(values)) : missing(why));
    const tradeUnits = units.filter((u) => u.mark === 'trade');
    const dust = tradeUnits.filter((u) => u.dustAt !== null && u.dustAt <= b && u.end >= a);

    const costTotal = add(Object.values(costs));
    const bought = add(long.open);
    const soldTotal = add(long.close);
    const averageValue = n > skip ? add(long.value) / (n - skip) : 0;
    const turnover = averageValue > 0 ? Math.min(bought, soldTotal) / averageValue : Number.NaN;
    const finished = chosen.filter((u) => u.daily && u.closed && u.kind !== 'dust' && within(u.end));
    const opened = add(finished.map((u) => add(u.daily!.open)));
    const finishedCosts = add(finished.map((u) => add(u.daily!.openCost) + add(u.daily!.closeCost)));
    const priceGain = finePnl - dividends + costTotal;
    const gross = finePnl + costTotal;

    const endValue = n > skip ? long.value[n - 1]! : 0;
    const holdings = [...weights].map(([instrument, w]) => ({ instrument, value: n ? w[n - 1]! : 0, weight: endValue > 0 ? w[n - 1]! / endValue : 0 })).filter((h) => h.value > 0).sort((x, y) => y.value - x.value || (x.instrument < y.instrument ? -1 : 1));
    const [largest, largest3]: [number[], number[]] = [[], []];
    for (let i = shown; i < n; i++) {
      const top = [0, 0, 0];
      for (const w of weights.values()) if (w[i]! > top[2]!) { top[2] = w[i]!; top.sort((x, y) => y - x); }
      largest.push(long.value[i]! > 0 ? top[0]! / long.value[i]! : 0);
      largest3.push(long.value[i]! > 0 ? add(top) / long.value[i]! : 0);
    }

    return {
      from: n > 0 ? days[a]! : null, to: n > 0 ? days[b]! : null, selection,
      totals: {
        pnl: plain(finePnl + coarsePnl), realized: plain(realized), unrealized: plain(unrealized), dividends, refunds, brokerRealized: plain(brokerRealized), rebates,
        coarse: { items, pnl: coarsePnl, unknown: items.filter((i) => i.pnl === null).length },
        check: { difference: Math.abs(difference) < 1e-6 ? 0 : difference, ok: Math.abs(difference) <= Math.max(1, closedLots) },
      },
      curve: { days: days.slice(a + shown, b + 1), own: [...blank, ...own], market: [...blank, ...daily.map((_, i) => theirs[i] ?? null)], pnl: [...pnl.subarray(shown)], value: [...long.value.subarray(shown)] },
      returns: {
        total: totalFigure, year: daily.length ? annualized(own.at(-1)!, daily.length, options) : missing('none'), market: marketFigure,
        excess: totalFigure.value === null ? totalFigure : marketFigure.value === null ? marketFigure : figure(totalFigure.value - marketFigure.value),
        volatility: volatility(daily, options), sharpe: sharpe(daily, options), sortino: sortino(daily, options), beta: !daily.length ? missing('none') : hasIndex ? beta(daily, marketDaily, options) : missing('noIndex'),
        xirr: heldEnough ? xirr(flows) : missing('few'), marketXirr: !heldEnough ? missing('few') : hasIndex ? xirr(marketFlows) : missing('noIndex'), rolling: [...blank, ...rollingVolatility(daily, options)],
      },
      drawdown: {
        max: daily.length ? figure(falls[0]?.depth ?? 0) : missing('none'), longest: Math.max(0, ...falls.map((f) => f.days)),
        top: falls.slice(0, 3).map((f) => ({ from: f.peak < 0 ? days[Math.max(0, a + skip - 1)]! : dayAt(f.peak), trough: dayAt(f.trough), recovered: f.recovered === null ? null : dayAt(f.recovered), depth: f.depth, days: f.days })),
      },
      months: monthRows,
      profitableMonths: monthRows.length ? figure(monthRows.filter((x) => x.pnl > 0).length / monthRows.length) : missing('none'),
      contributions: [...contributions].map(([instrument, value]) => ({ instrument, pnl: plain(value), sold: byStock.get(instrument)?.sold ?? 0, costs: byStock.get(instrument)?.costs ?? 0 })).sort((x, y) => y.pnl - x.pnl || (x.instrument < y.instrument ? -1 : 1)),
      concentration: { holdings, daily: largest, daily3: largest3 },
      dividends: [...dividendRows.values()].sort((x, y) => (x.day < y.day ? -1 : x.day > y.day ? 1 : x.instrument < y.instrument ? -1 : 1)),
      episodes: {
        list, stats: winStats(list, options), open: tradeUnits.filter((u) => u.kind !== 'dust' && u.start <= b && (!u.closed || u.end > b)).length,
        incomplete: tradeUnits.filter((u) => u.kind !== 'dust' && u.closed && within(u.end) && (u.reason !== null || incomplete.has(u.id))).length + trades.length - list.length,
        dust: { count: dust.length, pnl: add(dust.map((u) => add(u.daily!.pnl.subarray(Math.max(0, a - u.start), Math.max(0, b - u.start + 1))))) },
        holdingDays: { wins: average(wins.map((e) => e.calendarDays), 'noWin'), losses: average(losses.map((e) => e.calendarDays), 'noLoss') },
        mfe: average(list.map((e) => e.mfe / e.invested)), mae: average(list.map((e) => e.mae / e.invested)), giveback: average(list.filter((e) => e.mfe > 0).map((e) => e.giveback / e.invested), 'noWin'),
        averagedDown: { yes: winStats(list.filter((e) => e.averagedDown), options), no: winStats(list.filter((e) => !e.averagedDown), options) },
        trips: { count: allTrips.length, wins: allTrips.filter((t) => t.pnl > 0).length, pnl: add(allTrips.map((t) => t.pnl)), winRate, payoff, profitFactor, expectancy },
        afterSales: afterSales(trades, m),
      },
      costs: {
        ...costs, total: costTotal, traded, priceGain, ofGross: gross > 0 ? figure(costTotal / gross) : missing('none'), perEpisode: finished.length ? figure(finishedCosts / finished.length) : missing('none'),
        breakEven: opened > 0 ? figure(finishedCosts / opened) : missing('none'), turnover: figure(turnover), turnoverYear: enough ? figure((turnover * options.yearDays) / daily.length) : missing('few'),
      },
      longTerm: longRows(b),
    };
  };

  /** 標成長期持有的每一檔，從頭算到那一天。 */
  const longRows = (b: number): LongRow[] => {
    if (b < 0) return [];
    const rows: LongRow[] = [];
    const byInstrument = Map.groupBy(units.filter((u) => u.mark === 'long' && u.daily && u.direction === 'long' && u.start <= b), (u) => u.instrument);
    for (const [instrument, list] of byInstrument) {
      const inst = m.of(instrument);
      const lots = list.flatMap((u) => u.lots);
      const held = lots.filter((l) => heldAt(l, b));
      const quantity = add(held.map((l) => quantityAt(l, b)));
      const cost = add(held.map((l) => l.openAmount + openCost(l)));
      // 沒有持股的（只有當沖過）可能連收盤價都沒有。
      const value = quantity > 0 ? quantity * inst.price[b]! : 0;
      const start = Math.min(...list.map((u) => u.start));
      let peak = 0;
      const invested = new Float64Array(b - start + 1);
      for (const u of list) for (let i = u.start; i <= Math.min(b, u.end); i++) invested[i - start]! += u.daily!.invested[i - u.start]!;
      for (const v of invested) peak = Math.max(peak, v);
      const pnl = add(list.map((u) => add(u.daily!.pnl.subarray(0, Math.max(0, b - u.start + 1)))));
      // 每股配的現金換成現在的股數：除權、分割之後一股變多，以前配的要除回來。
      let perShare = 0;
      let known = true;
      const every = [...inst.earlier, ...inst.events];
      for (const [i, e] of every.entries()) {
        if (e.at > b || calendarDays(e.day, days[b]!) >= 365) continue;
        if (e.cash === null) { known = false; continue; }
        if (e.cash === 0) continue;
        const grown = every.slice(i).filter((x) => x.at <= b).reduce((n, x) => (x.ratio === null || x.stock === null ? Number.NaN : n * (x.ratio + x.stock)), 1);
        perShare += e.cash / grown;
      }
      const cls = input.taxClass?.get(instrument);
      const accounts = new Set(held.map((l) => l.account));
      // 每個帳戶的折扣可能不同，照股數平均。
      const sellRate = add([...accounts].map((account) => {
        const share = add(held.filter((l) => l.account === account).map((l) => quantityAt(l, b))) / quantity;
        const plan = built.fees.plans.findLast((p) => p.account === account && p.from <= days[b]!);
        return share * LIST_RATE * (plan && plan.resolved !== 'unknown' ? plan.discount : 1);
      }));
      const next = input.events.filter((e) => e.instrument === instrument && e.day > days[b]! && e.cash !== undefined).sort((x, y) => (x.day < y.day ? -1 : 1))[0];
      rows.push({
        instrument, quantity, cost, value, averageCost: quantity > 0 ? figure(cost / quantity) : missing('none'),
        dividends: add(lots.flatMap((l) => l.dividends.filter((x) => x.at <= b).map((x) => x.amount))), pnl, rate: peak > 0 ? figure(pnl / peak) : missing('none'),
        yieldOnCost: cost > 0 && known ? figure((perShare * quantity) / cost) : missing('none'),
        breakEvenPrice: quantity > 0 && cls ? figure(cost / quantity / (1 - sellRate - taxRate(cls, days[b]!, false))) : missing('none'),
        next: next ? { day: next.day, cash: next.cash ?? null, payDay: next.payDay ?? null } : null,
      });
    }
    return rows.sort((x, y) => y.value - x.value || (x.instrument < y.instrument ? -1 : 1));
  };

  return {
    through: m.last >= 0 ? days[m.last]! : null, units, checks: checks(input, m, built, units, options), report,
    stopLoss: (limit, period = {}) => stopLoss(closedTrades(...range(period)), m, limit, options),
    path(id) {
      const u = units[id];
      if (!u?.daily) return null;
      const invested = investedPeak(u);
      if (!(invested > 0)) return null;
      let level = 0;
      return [...u.daily.pnl].map((v) => (level += v) / invested);
    },
    spans(period = {}) {
      const [a, b] = range(period);
      if (b < a) return [];
      const listed = new Set(closedTrades(a, b).filter((u) => investedPeak(u) > 0));
      return picked(period.selection ?? 'all').filter((u) => !listed.has(u) && Math.min(u.start, u.end) <= b && Math.max(u.start, u.end) >= a).map((u) => spanOf(u, m, b));
    },
    episode: (id) => { const u = units[id]; return u ? detailOf(u, m) : null; },
    afterPath: (id) => { const u = units[id]; return u ? afterPath(u, m) : null; },
    priceChart(instrument) {
      const list = units.filter((u) => u.instrument === instrument && u.daily && u.direction !== 'short');
      if (!list.length) return null;
      const inst = m.of(instrument);
      const lots = list.flatMap((u) => u.lots).filter((l) => l.direction === 'long');
      const start = Math.min(...lots.map((l) => l.open));
      if (Number.isNaN(inst.price[start]!)) return null;
      // 換成最後一天的股數：之後遇到分割與除權，以前的一股變多、價格變低。
      const factor = new Float64Array(m.last - start + 1).fill(1);
      for (let i = m.last - 1; i >= start; i--) { const e = inst.events.find((x) => x.at === i + 1); factor[i - start] = factor[i + 1 - start]! * (e ? (e.ratio ?? 1) + (e.stock ?? 0) : 1); }
      const cost = new Float64Array(factor.length);
      const quantity = new Float64Array(factor.length);
      for (const l of lots) for (let i = l.open; i <= m.last && heldAt(l, i); i++) { cost[i - start]! += l.openAmount + openCost(l); quantity[i - start]! += quantityAt(l, i) * factor[i - start]!; }
      const trades = lots.flatMap((l) => [
        ...(l.gift ? [] : [{ at: l.open, side: 'buy' as const, amount: l.openAmount, quantity: l.quantity * factor[l.open - start]! }]),
        ...(l.close === null ? [] : [{ at: l.close, side: 'sell' as const, amount: l.closeAmount, quantity: l.closeQuantity * factor[l.close - start]! }]),
      ]);
      const merged = [...Map.groupBy(trades, (t) => `${t.at}|${t.side}`).values()].map((g) => ({ at: g[0]!.at, side: g[0]!.side, quantity: add(g.map((t) => t.quantity)), price: add(g.map((t) => t.amount)) / add(g.map((t) => t.quantity)) }));
      return {
        days: days.slice(start, m.last + 1), price: Array.from(factor, (f, i) => inst.price[start + i]! / f), averageCost: Array.from(cost, (c, i) => (quantity[i]! > 0 ? c / quantity[i]! : null)),
        trades: merged.sort((x, y) => x.at - y.at || (x.side < y.side ? -1 : 1)).map(({ at, ...t }) => ({ day: days[at]!, ...t })),
      };
    },
  };
}

function checks(input: AnalysisInput, m: Market, built: Lots, units: readonly Unit[], options: Options): Checks {
  const quantity = new Map<string, Checks['quantity'][number]>();
  const byKey = Map.groupBy(built.lots, (l) => `${l.account}|${l.instrument}|${l.kind}`);
  // 沒有明細的本來就推不出股數，已經列在只有總數的那一塊。
  const unknown = new Set(built.holdings.map((h) => `${h.account}|${h.instrument}|${h.kind}`));
  for (const p of [...input.positionDays ?? []].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))) {
    const at = m.cal.at(p.day);
    if (at < 0 || at > m.last) continue;
    const key = `${p.account}|${p.instrument}|${p.kind}`;
    if (unknown.has(key)) continue;
    const actual = inAccount(byKey.get(key) ?? [], at);
    // 換發率換回去可能差不到一股。
    if (Math.abs(actual - p.quantity) < 1) continue;
    const seen = quantity.get(key);
    if (seen) seen.days++; else quantity.set(key, { account: p.account, instrument: p.instrument, kind: p.kind, day: p.day, expected: p.quantity, actual, days: 1 });
  }
  const jumps: Checks['jumps'] = [];
  // 價格差很多的也看：可能是漏了一次分割。
  const spans = Map.groupBy(units.filter((u) => (u.daily || u.lots.some((l) => l.priceFar && l.reason !== 'badDay')) && u.kind !== 'dayTrade'), (u) => u.instrument);
  for (const [instrument, list] of spans) {
    const inst = m.of(instrument);
    const events = new Set(inst.events.map((e) => e.at));
    for (let i = 1; i <= m.last; i++) {
      const change = inst.price[i]! / inst.price[i - 1]! - 1;
      if (Number.isFinite(change) && Math.abs(change) > options.jumpLimit && !events.has(i) && list.some((u) => u.start < i && u.end >= i)) jumps.push({ instrument, day: m.cal.days[i]!, change });
    }
  }
  const marks = input.marks ?? new Map();
  const suggest = new Set<string>();
  const sold = new Set(built.lots.filter((l) => l.close !== null).map((l) => l.instrument).concat(built.lumps.map((l) => l.instrument)));
  for (const u of units) {
    if (marks.has(u.instrument) || sold.has(u.instrument) || u.direction !== 'long' || u.closed || u.kind !== 'episode' || u.start < 0) continue;
    if (calendarDays(m.cal.days[u.start]!, m.cal.days[m.last]!) > 365) suggest.add(u.instrument);
  }
  return { quantity: [...quantity.values()], jumps, unmatchedReceived: built.unmatchedReceived, unsplit: built.unsplit.length, unsplitBy: groupUnsplit(built.unsplit), included: built.included, crossed: countCrossed(input, m), prices: built.prices, plans: built.fees.plans, suggestLong: [...suggest].sort() };
}
