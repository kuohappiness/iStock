// 用虛構券商自己記的帳核對：每天的損益、市值、股利與費用，都要算回一樣的數字（AC-T-4、AC-T-7、AC-T-7b）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { analyze, underwater } from '../src/index.ts';
import { makeSample } from '../src/sample.ts';

/** 整份報表很大，不一樣時 deepEqual 會排出差異、吃光記憶體：只說一不一樣。 */
const same = (a: unknown, b: unknown, what: string): void => assert.ok(isDeepStrictEqual(a, b), what);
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
    near(all.totals.brokerRealized, sum(input.realized.filter((r) => r.closeDay >= period.from && r.closeDay <= period.to).map((r) => r.pnl)), 0.01, '券商的已實現，看賣出那天');
    for (const r of [all, trade, long]) assert.deepEqual(r.totals.check, { difference: 0, ok: true });
    for (const key of ['pnl', 'realized', 'unrealized', 'dividends', 'refunds', 'brokerRealized', 'rebates'] as const) near(trade.totals[key] + long.totals[key], all.totals[key], 0.01, key);
    near(trade.costs.total + long.costs.total, all.costs.total, 0.01, '費用');
    near(sum(all.months.map((x) => x.pnl)), all.totals.pnl, 0.01, '每月加起來');
    near(sum(all.contributions.map((x) => x.pnl)), all.totals.pnl, 0.01, '各檔加起來');
  }
});

test('一段的明細：買賣、股利與退還的股款合起來是那一段的損益，股數買進加變動等於賣出', () => {
  for (const seed of [1, 2, 3]) {
    const { input } = makeSample({ seed });
    const a = analyze(input);
    const { list } = a.report().episodes;
    assert.ok(list.some((e) => a.episode(e.id)!.changes.some((c) => c.refund > 0)) && list.some((e) => a.episode(e.id)!.dividends.length), '樣本裡要有減資與股利');
    for (const e of list) {
      const d = a.episode(e.id)!;
      const side = (s: 'buy' | 'sell'): typeof d.trades => d.trades.filter((t) => t.side === s);
      const amount = (s: 'buy' | 'sell'): number => sum(side(s).map((t) => t.price * t.quantity));
      const costs = sum(d.trades.map((t) => t.fee + t.tax + t.other));
      near(costs, e.costs, 0.01, '費用');
      near(amount('sell') - amount('buy') - costs + sum(d.dividends.map((x) => x.amount)) + sum(d.changes.map((c) => c.refund)), e.pnl, 0.02, `第 ${e.id} 段的損益`);
      const sign = e.direction === 'short' ? -1 : 1;
      near(sum(side('buy').map((t) => t.quantity)) + sign * sum(d.changes.map((c) => c.quantity)), sum(side('sell').map((t) => t.quantity)), 1e-6, `第 ${e.id} 段的股數`);
      near(a.path(e.id)!.at(-1)!, e.rate, 1e-4, '最後一天的累計報酬率');
      assert.deepEqual(d.trips.map((t) => [t.kind, t.from, t.to]), e.trips.map((t) => [t.kind, input.days[t.from], input.days[t.to]]));
    }
  }
});

test('抱著過的每一段都列得到、不重複：任選期間，賺賠加起來是總數；還抱著的看到期間的最後一天', () => {
  const { input } = makeSample({ seed: 4 });
  const marks = new Map([[input.realized[0]!.instrument, 'long' as const]]);
  const a = analyze({ ...input, marks });
  const at = (day: string): number => input.days.indexOf(day);
  for (const [from, to] of [[0, input.days.length - 1], [120, 260]] as const) {
    const period = { from: input.days[from]!, to: input.days[to]! };
    const { list } = a.report(period).episodes;
    const spans = a.spans(period);
    const ids = [...list, ...spans].map((x) => x.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.deepEqual(ids.sort((x, y) => x - y), a.units.filter((u) => u.start <= to && u.end >= from).map((u) => u.id));
    for (const s of spans) {
      const u = a.units[s.id]!;
      assert.equal(s.close, u.closed && u.end <= to ? input.days[u.end] : null);
      assert.equal(at(s.open!), u.start);
      if (s.close !== null && !s.dust && s.mark === 'trade') assert.fail('結束了、算得出來的交易在 list');
      if (s.close === null) near(s.pnl!, sum([...u.daily!.pnl].slice(0, to - u.start + 1)), 0.01, '算到期間的最後一天');
    }
    assert.ok(spans.some((s) => s.mark === 'long') && spans.some((s) => s.close === null) && (from > 0 || spans.every((s) => s.rate !== null)));
    if (from === 0) near(sum([...list, ...spans].map((x) => x.pnl!)), a.report().totals.pnl, 1, '總損益');
    assert.deepEqual([...a.spans({ ...period, selection: 'long' }), ...a.spans({ ...period, selection: 'trade' })].map((s) => s.id).sort((x, y) => x - y), spans.map((s) => s.id));
  }
  assert.deepEqual(a.spans({ from: '2020-01-01', to: '2020-02-01' }), []);
  const { curve, drawdown } = a.report();
  near(Math.min(...underwater(curve.own).map((v) => v ?? 0)), -(drawdown.max.value ?? 0), 1e-9, '最大回撤');
});

test('同樣的輸入每次都一樣，順序不同也一樣', () => {
  const { input } = makeSample({ seed: 8, days: 300 });
  const first = analyze(input).report();
  assert.deepEqual(analyze(input).report(), first);
  const mixed = analyze({ ...input, realized: [...input.realized].reverse(), openLots: [...input.openLots].reverse(), events: [...input.events].reverse() }).report();
  near(mixed.totals.pnl, first.totals.pnl, 0.01, '總損益');
  assert.equal(mixed.episodes.stats.count, first.episodes.stats.count);
});

test('日 K 只讀一次、照先後就好，算好就能放掉：之後問的每一種都和留著的一樣', () => {
  const sample = makeSample({ seed: 5, accounts: 2 }).input;
  // 沒買賣過的也一開始就讀：之後才問就來不及了。
  const input = { ...sample, bars: new Map([...sample.bars, ['UNTRADED', [{ day: sample.days[3]!, close: 50 }]]]) };
  let read = 0;
  const once = new Map([...input.bars].map(([id, list]) => { const left = [...list]; return [id, { *[Symbol.iterator]() { read++; while (left.length) yield left.shift()!; } }] as const; }));
  const [kept, freed] = [analyze(input), analyze({ ...input, bars: once })];
  assert.equal(read, input.bars.size);
  once.clear();
  const all = (a: typeof kept) => [a.checks, a.report(), a.report({ from: input.days[60]!, to: input.days[200]!, selection: 'trade' }), a.stopLoss(0.05), a.units.map((u) => [a.episode(u.id), a.path(u.id), a.afterPath(u.id), a.priceChart(u.instrument)])];
  same(all(freed), all(kept), '放掉日 K 之後問的要一樣');
});

test('收盤價不是正數的當成那天沒成交；日 K 的先後亂掉也一樣', () => {
  const { input } = makeSample({ seed: 6 });
  const all = (bars: typeof input.bars) => { const a = analyze({ ...input, bars }); return [a.checks, a.report(), a.units.map((u) => [a.path(u.id), a.priceChart(u.instrument)])]; };
  const bad = [0, -5, Number.NaN, Number.POSITIVE_INFINITY];
  const gone = (i: number) => i % 7 === 3;
  const listed = [...input.bars].map(([id, list]) => [id, [...list]] as const);
  const without = all(new Map(listed.map(([id, list]) => [id, list.filter((_, i) => !gone(i))])));
  same(all(new Map(listed.map(([id, list]) => [id, list.map((b, i) => (gone(i) ? { ...b, close: bad[i % 4]! } : b))]))), without, '收盤價不是正數的當成沒有');
  same(all(new Map(listed.map(([id, list]) => [id, list.toReversed()]))), all(input.bars), '先後亂掉要一樣');
});
