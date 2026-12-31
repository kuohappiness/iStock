// 報酬率與風險（docs/tasks/trade-analysis.md 3.5）：吃一條一條的每日數字，不認得帳務。沒有答案的寫為什麼，不寫 0。
import { calendarDays } from './market.ts';
import type { Figure, Options, Why } from './types.ts';

export const figure = (value: number, why: Why = 'none'): Figure => (Number.isFinite(value) ? { value: value === 0 ? 0 : value } : { value: null, why });
export const missing = (why: Why): Figure => ({ value: null, why });

const sum = (values: readonly number[]): number => values.reduce((n, v) => n + v, 0);
export const mean = (values: readonly number[]): number => sum(values) / values.length;
function sampleDeviation(values: readonly number[]): number {
  const m = mean(values);
  return Math.sqrt(sum(values.map((v) => (v - m) ** 2)) / (values.length - 1));
}

/** 一天一天乘起來。 */
export function cumulative(daily: readonly number[]): number[] {
  let level = 1;
  return daily.map((r) => (level *= 1 + r) - 1);
}
export const annualized = (total: number, days: number, options: Options): Figure => (days < options.minDays ? missing('few') : figure((1 + total) ** (options.yearDays / days) - 1, 'noAnswer'));

export interface Drawdown { /** 最高點、最低點、回到高點的位置（從 0 算；最高點是 -1 表示期間開始前）。 */ peak: number; trough: number; recovered: number | null; depth: number; /** 從最高點到回到高點（或期間結束）幾個交易日。 */ days: number }
/** 每一次從最高點掉下來，照深淺排；depth 是正的比例。 */
export function drawdowns(daily: readonly number[]): Drawdown[] {
  const out: Drawdown[] = [];
  let level = 1;
  let high = 1;
  let peak = -1;
  let now: Drawdown | null = null;
  daily.forEach((r, i) => {
    level *= 1 + r;
    // 留一點點小數運算的誤差，回到同一個高點才算得出來。
    if (level >= high * (1 - 1e-12)) {
      if (now) { now.recovered = i; now.days = i - now.peak; out.push(now); now = null; }
      high = Math.max(high, level);
      peak = i;
      return;
    }
    const depth = 1 - level / high;
    now ??= { peak, trough: i, recovered: null, depth, days: 0 };
    if (depth > now.depth) { now.depth = depth; now.trough = i; }
    now.days = i - now.peak;
  });
  if (now) out.push(now);
  return out.sort((a, b) => b.depth - a.depth || a.peak - b.peak);
}

/** 每一天比之前的最高點（從期間開始前的 0 算起）低多少：0 或負的。levels 是累計報酬率；還沒開始的 null 照樣 null。 */
export function underwater(levels: readonly (number | null)[]): (number | null)[] {
  let high = 1;
  return levels.map((v) => {
    if (v === null) return null;
    high = Math.max(high, 1 + v);
    return Math.min(0, (1 + v) / high - 1);
  });
}

export function volatility(daily: readonly number[], options: Options): Figure {
  return daily.length < Math.max(2, options.minDays) ? missing('few') : figure(sampleDeviation(daily) * Math.sqrt(options.yearDays));
}
/** 每天看前面 rollingDays 天的年化波動率；還不滿的是 null。 */
export function rollingVolatility(daily: readonly number[], options: Options): (number | null)[] {
  const n = options.rollingDays;
  return daily.map((_, i) => (i + 1 < n ? null : sampleDeviation(daily.slice(i + 1 - n, i + 1)) * Math.sqrt(options.yearDays)));
}
/** 小到只剩小數運算誤差的當成 0：沒有波動就沒有這個比率。 */
const tiny = (n: number): boolean => !(n > 1e-12);
const excess = (daily: readonly number[], options: Options): number => mean(daily) * options.yearDays - options.riskFree;
export function sharpe(daily: readonly number[], options: Options): Figure {
  const v = volatility(daily, options);
  return v.value === null ? v : tiny(v.value) ? missing('flat') : figure(excess(daily, options) / v.value);
}
export function sortino(daily: readonly number[], options: Options): Figure {
  if (daily.length < Math.max(2, options.minDays)) return missing('few');
  const down = Math.sqrt(sum(daily.map((r) => Math.min(r, 0) ** 2)) / daily.length) * Math.sqrt(options.yearDays);
  return tiny(down) ? missing('noLoss') : figure(excess(daily, options) / down);
}
export function beta(daily: readonly number[], market: readonly number[], options: Options): Figure {
  if (daily.length < Math.max(2, options.minDays)) return missing('few');
  const a = mean(daily);
  const b = mean(market);
  const variance = sum(market.map((r) => (r - b) ** 2));
  return tiny(variance) ? missing('flat') : figure(sum(daily.map((r, i) => (r - a) * (market[i]! - b))) / variance);
}

export interface Flow { day: string; amount: number }
/** 照日期算的年化報酬率：投入是負的、拿回是正的。同一個算式有好幾個答案時，取離 0 最近的。 */
export function xirr(flows: readonly Flow[]): Figure {
  const used = flows.filter((f) => f.amount !== 0);
  if (!used.some((f) => f.amount < 0) || !used.some((f) => f.amount > 0)) return missing('noAnswer');
  const first = used.reduce((a, f) => (f.day < a ? f.day : a), used[0]!.day);
  const terms = used.map((f) => ({ years: calendarDays(first, f.day) / 365, amount: f.amount }));
  if (terms.every((t) => t.years === 0)) return missing('few');
  // 用 ln(1 + r) 找：從 0 往兩邊一格一格走，第一次變號的地方再對半切。
  const value = (x: number): number => terms.reduce((n, t) => n + t.amount * Math.exp(-x * t.years), 0);
  const solve = (lo: number, hi: number): number => {
    const low = value(lo);
    for (let i = 0; i < 200 && hi - lo > 1e-14; i++) { const mid = (lo + hi) / 2; if (value(mid) > 0 === low > 0) lo = mid; else hi = mid; }
    return (lo + hi) / 2;
  };
  const at0 = value(0);
  if (at0 === 0) return figure(0);
  let up = at0;
  let down = at0;
  for (let step = 0.05, near = 0; near < 12; near += step) {
    const far = near + step;
    const above = value(far);
    const below = value(-far);
    const hits = [...(above > 0 !== up > 0 ? [solve(near, far)] : []), ...(below > 0 !== down > 0 ? [solve(-far, -near)] : [])];
    if (hits.length) return figure(Math.expm1(hits.sort((a, b) => Math.abs(a) - Math.abs(b))[0]!));
    up = above;
    down = below;
  }
  return missing('noAnswer');
}
