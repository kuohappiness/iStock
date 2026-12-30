// 用虛構券商自己記的帳核對：每天的損益、市值、股利與費用，都要算回一樣的數字（AC-T-4、AC-T-7、AC-T-7b）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyze } from '../src/index.ts';
import { makeSample } from '../src/sample.ts';

const near = (actual: number, expected: number, within: number, what: string): void => assert.ok(Math.abs(actual - expected) <= within, `${what}：算出 ${actual}，應該是 ${expected}`);
const sum = (list: readonly number[]): number => list.reduce((n, v) => n + v, 0);

for (const seed of [1, 2, 3, 4, 5, 6]) {
  test(`每天的損益和券商記的一樣（種子 ${seed}）`, () => {
    const { input, truth } = makeSample({ seed });
    const a = analyze(input);
    const all = a.report();
    assert.ok(truth.sales > 300, '樣本要夠多');
    assert.deepEqual(all.totals.coarse.items, [], '全部排得出每天的部位');
    assert.deepEqual(a.checks.quantity, [], '推出來的股數和每日庫存一樣');
    assert.equal(a.checks.unsplit, 0);
    assert.deepEqual(a.checks.plans.map((p) => p.resolved), ['list', 'net']);
    const start = input.days.indexOf(all.curve.days[0]!);
    truth.pnl.forEach((v, i) => near(i < start ? 0 : all.curve.pnl[i - start]!, v, 0.01, `${input.days[i]} 的損益`));
    truth.longValue.forEach((v, i) => near(i < start ? 0 : all.curve.value[i - start]!, v, 0.01, `${input.days[i]} 的市值`));
    near(all.totals.dividends, truth.dividends, 0.01, '股利');
    near(all.totals.refunds, truth.refunds, 0.01, '退還的股款');
    near(all.totals.rebates, truth.rebates, 0.01, '折讓');
    near(all.costs.total, truth.costs - truth.rebates, 0.01, '費用');
    near(all.totals.brokerRealized, truth.brokerPnl, 0.01, '券商的已實現');
    near(all.totals.pnl, sum(truth.pnl), 0.01, '總損益');
  });
}

test('帳務只到中間某一天：算到那天為止，和券商那天的帳一樣', () => {
  for (const seed of [9, 10]) {
    const { input, truth } = makeSample({ seed });
    const at = new Set([...input.events.slice(0, 6).flatMap((e) => { const i = input.days.indexOf(e.day); return [i - 1, i, i + 3]; }), 40, 260]);
    for (const i of at) {
      const a = analyze({ ...input, through: input.days[i]! });
      const { totals, curve } = a.report();
      near(totals.pnl, sum(truth.pnl.slice(0, i + 1)), 0.01, `到第 ${i} 天的總損益`);
      near(curve.value.at(-1) ?? 0, truth.longValue[i]!, 0.01, `第 ${i} 天的市值`);
      assert.deepEqual([totals.coarse.items, a.checks.quantity], [[], []]);
    }
  }
});

test('任選期間都加得起來，分成交易與長期持有加起來等於全部', () => {
  const { input, truth } = makeSample({ seed: 7 });
  const a = analyze(input);
  for (const [from, to] of [[0, 499], [10, 10], [100, 250], [190, 215], [333, 499], [0, 60]] as const) {
    const period = { from: input.days[from]!, to: input.days[to]! };
    const [all, trade, long] = [a.report(period), a.report({ ...period, selection: 'trade' }), a.report({ ...period, selection: 'long' })];
    near(all.totals.pnl, sum(truth.pnl.slice(from, to + 1)), 0.01, '期間的總損益');
    for (const r of [all, trade, long]) assert.deepEqual(r.totals.check, { difference: 0, ok: true });
    for (const key of ['pnl', 'realized', 'unrealized', 'dividends', 'refunds', 'brokerRealized', 'rebates'] as const) near(trade.totals[key] + long.totals[key], all.totals[key], 0.01, key);
    near(trade.costs.total + long.costs.total, all.costs.total, 0.01, '費用');
    near(sum(all.months.map((x) => x.pnl)), all.totals.pnl, 0.01, '每月加起來');
    near(sum(all.contributions.map((x) => x.pnl)), all.totals.pnl, 0.01, '各檔加起來');
  }
});

test('同樣的輸入每次都一樣，順序不同也一樣', () => {
  const { input } = makeSample({ seed: 8, days: 300 });
  const first = analyze(input).report();
  assert.deepEqual(analyze(input).report(), first);
  const mixed = analyze({ ...input, realized: [...input.realized].reverse(), openLots: [...input.openLots].reverse(), events: [...input.events].reverse() }).report();
  near(mixed.totals.pnl, first.totals.pnl, 0.01, '總損益');
  assert.equal(mixed.episodes.stats.count, first.episodes.stats.count);
});
