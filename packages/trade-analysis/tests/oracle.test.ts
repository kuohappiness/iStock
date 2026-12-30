// 另一套獨立寫的算法（support/oracle.py）對一萬筆虛構交易，每一頁的數字都要一樣（AC-T-5）。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyze } from '../src/index.ts';
import type { Analysis, Figure, Period } from '../src/index.ts';
import { makeSample } from '../src/sample.ts';
import type { SampleOptions } from '../src/sample.ts';

const ORACLE = fileURLToPath(new URL('./support/oracle.py', import.meta.url));
const LIMIT = 0.1;
/** 這台機器上的 Python 3：macOS、Linux 是 python3，Windows 的執行機是 python。 */
function python(input: string): unknown {
  for (const name of ['python3', 'python']) {
    try { return JSON.parse(execFileSync(name, ['-I', '-X', 'utf8', ORACLE], { input, encoding: 'utf8', maxBuffer: 1 << 28 })); } catch (error) { if ((error as { code?: string }).code !== 'ENOENT') throw error; }
  }
  throw new Error('這台機器沒有 Python 3：AC-T-5 要用它再算一次');
}

const isFigure = (v: unknown): v is Figure => typeof v === 'object' && v !== null && 'value' in v;
const only = (from: object, keys: readonly string[]): Record<string, unknown> => Object.fromEntries(keys.map((k) => { const v = (from as Record<string, unknown>)[k]; return [k, isFigure(v) ? v.value : v]; }));
const ORDER = ['open', 'close', 'account', 'instrument', 'direction', 'dayTrade', 'pnl'] as const;
const EPISODE = ['account', 'instrument', 'direction', 'dayTrade', 'open', 'close', 'pnl', 'invested', 'rate', 'mfe', 'mae', 'giveback', 'averagedDown'];

/** 整理成和 oracle.py 的輸出一樣的樣子。 */
function flat(a: Analysis, period: Period): unknown {
  const r = a.report(period);
  const stop = a.stopLoss(LIMIT, period);
  return {
    from: r.from, to: r.to,
    totals: only(r.totals, ['pnl', 'realized', 'unrealized', 'dividends', 'refunds', 'brokerRealized', 'rebates']),
    curve: r.curve,
    returns: only(r.returns, ['total', 'year', 'market', 'excess', 'volatility', 'sharpe', 'sortino', 'beta', 'xirr', 'marketXirr']),
    drawdown: { max: r.drawdown.max.value, longest: r.drawdown.longest, top: r.drawdown.top.map((t) => [t.depth, t.days]) },
    months: r.months.map((m) => [m.month, m.pnl, m.rate.value, m.market.value, m.costs, m.fee, m.tax, m.turnover.value]),
    costs: only(r.costs, ['fee', 'tax', 'interest', 'borrowFee', 'total', 'priceGain', 'ofGross', 'perEpisode', 'breakEven', 'turnover', 'turnoverYear']),
    episodes: r.episodes.list.map((e) => ({ ...only(e, EPISODE), trips: e.trips.length, tripPnl: e.trips.reduce((n, t) => n + t.pnl, 0) } as Record<string, unknown>))
      .sort((x, y) => { for (const k of ORDER) if (x[k] !== y[k]) return x[k]! < y[k]! ? -1 : 1; return 0; }),
    stats: only(r.episodes.stats, ['count', 'wins', 'losses', 'winRate', 'averageWin', 'averageLoss', 'payoff', 'profitFactor', 'expectancy', 'expectancyRate', 'largestLoss', 'largestLossRate']),
    trips: (['winRate', 'payoff', 'profitFactor', 'expectancy'] as const).map((k) => r.episodes.trips[k].value),
    stocks: [Object.fromEntries(r.contributions.map((c) => [c.instrument, [c.sold, c.costs]])), r.costs.traded],
    top3: r.concentration.daily3,
    afterPaths: r.episodes.list.flatMap((e) => {
      const p = a.afterPath(e.id);
      return p ? [[e.account, e.instrument, e.close, e.open, e.dayTrade, p.own.length - 1, ...[p.own, p.market].flatMap((x) => [1, 20, 60].map((k) => x[Math.min(k, x.length - 1)]!))]] : [];
    }).sort((x, y) => { for (const k of [0, 1, 2, 3, 4]) if (x[k] !== y[k]) return x[k]! < y[k]! ? -1 : 1; return 0; }),
    dust: r.episodes.dust,
    stopLoss: { stopped: stop.stopped, better: stop.better, worse: stop.worse, recovered: stop.recovered, pnl: stop.after.pnl, winRate: stop.after.stats.winRate.value },
    afterSales: r.episodes.afterSales.map((x) => [x.days, x.count, x.average.value, x.excess.value, x.higher.value]),
    longTerm: r.longTerm.map((x) => only(x, ['instrument', 'quantity', 'cost', 'value', 'averageCost', 'dividends', 'pnl', 'rate', 'yieldOnCost'])).sort((x, y) => (x.instrument! < y.instrument! ? -1 : 1)),
  };
}
/** 每一段的金額這邊四捨五入到分，另一套沒有：差不到半分。 */
const CENTS = /\.(?:pnl|mfe|mae|giveback|averageWin|averageLoss|expectancy|largestLoss)$/;
/** 逐格比：其他的數字差不到十萬分之一；回傳比了幾個數字。 */
function compare(ours: unknown, theirs: unknown, path: string): number {
  if (typeof ours === 'number' && typeof theirs === 'number') {
    assert.ok(Math.abs(ours - theirs) <= Math.max(CENTS.test(path) ? 0.00501 : 1e-5, 1e-5 * Math.abs(theirs)), `${path}：${ours}，另一套算 ${theirs}`);
    return 1;
  }
  if (typeof ours !== 'object' || typeof theirs !== 'object' || !ours || !theirs) { assert.equal(ours, theirs, path); return 0; }
  assert.deepEqual(Object.keys(ours).sort(), Object.keys(theirs).sort(), `${path} 的欄位或筆數`);
  return Object.keys(theirs).reduce((n, k) => n + compare((ours as Record<string, unknown>)[k], (theirs as Record<string, unknown>)[k], `${path}.${k}`), 0);
}
function check(options: SampleOptions, sales: number): number {
  const { input, truth } = makeSample(options);
  assert.ok(truth.sales >= sales, `要有 ${sales} 筆平倉，只有 ${truth.sales}`);
  const periods: Period[] = [{}, { from: input.days[100]!, to: input.days[400]! }, { from: input.days[250]!, selection: 'trade' }];
  const theirs = python(JSON.stringify({ input: { ...input, bars: Object.fromEntries(input.bars), marks: Object.fromEntries(input.marks!), taxClass: Object.fromEntries(input.taxClass!) }, periods, limit: LIMIT })) as unknown[];
  const a = analyze(input);
  return periods.reduce((n, period, i) => n + compare(flat(a, period), theirs[i], `期間 ${i + 1}`), 0);
}

test('一萬筆虛構交易：三個期間的每個數字，兩套算法一樣', () => {
  assert.ok(check({ seed: 11, days: 900, instruments: 24, activity: 0.5 }, 10_000) > 50_000);
});
test('買賣很密的小樣本：另外三個種子也一樣', () => {
  for (const seed of [2, 5, 7]) check({ seed, instruments: 9, activity: 0.5 }, 1000);
});
