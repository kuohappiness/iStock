// 抱著的期間遇到除權配股、現金增資、換股數的各幾筆（src/crossed.ts）：只數件數，和原因無關。
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { AnalysisInput, ShareEvent } from '../src/index.ts';
import { A, B, closes, day, held, input, run, sale } from './support/kit.ts';

const event = (part: Partial<ShareEvent>, at = day(3)): ShareEvent => ({ instrument: A, day: at, ...part });
const bought = (i: number) => ({ openDay: day(i), openPrice: 100, quantity: 1000 });
const sold = (kind: 'cash' | 'margin' | 'short' = 'margin', buys: Parameters<typeof sale>[2] = [bought(1)], at = day(5)) => sale(at, 100, buys, { kind, direction: kind === 'short' ? 'short' : 'long' });
/** 每一格照 [除權配股、現金增資、換股數、還沒補齊]；數不到的另外放。 */
const of = (part: Partial<AnalysisInput>) => {
  const { cash, margin } = run({ ...input({ bars: { [A]: closes([100]) } }), ...part }).a.checks.crossed;
  const four = (c: typeof cash.open) => [c.stock, c.rights, c.resized, c.pending];
  return { cash: [four(cash.closed), four(cash.open)], margin: [four(margin.closed), four(margin.open)], missing: [cash.closed, cash.open, margin.closed, margin.open].map((c) => c.missing) };
};
const NONE = [0, 0, 0, 0];

describe('抱著的期間遇到的', () => {
  test('每一種各算各的；只有現金股利的、沒遇到的都是 0', () => {
    const cases: [Partial<ShareEvent>, number[]][] = [[{ cash: 2 }, NONE], [{ stock: 0.1 }, [1, 0, 0, 0]], [{ rightsIssue: true }, [0, 1, 0, 0]], [{ ratio: 0.8 }, [0, 0, 1, 0]], [{ ratio: 1, refund: 1 }, [0, 0, 1, 0]], [{ cash: 2, stock: 0.1, rightsIssue: true }, [1, 1, 0, 0]],
      [{ cash: null }, NONE], [{ stock: null }, [0, 0, 0, 1]], [{ ratio: null }, [0, 0, 0, 1]], [{ refund: null }, [0, 0, 0, 1]], [{ stock: null, rightsIssue: true }, [0, 1, 0, 1]]];
    for (const [part, expected] of cases) assert.deepEqual(of({ realized: [sold()], events: [event(part)] }).margin, [expected, NONE], JSON.stringify(part));
  });
  test('現股與融資、賣掉的與還抱著的分開；融券不算', () => {
    const got = of({ realized: [sold('cash'), sold('margin'), sold('margin'), sold('short')], openLots: [held(day(1), 100, 1000), ...[1, 2, 2].map((i) => held(day(i), 100, 1000, { kind: 'margin' })), held(day(1), 100, 1000, { kind: 'short', direction: 'short' })], events: [event({ stock: 0.1 })] });
    assert.deepEqual(got, { cash: [[1, 0, 0, 0], [1, 0, 0, 0]], margin: [[2, 0, 0, 0], [3, 0, 0, 0]], missing: NONE });
  });
  test('買進那天的不算、賣出那天的算；一筆有好幾批、遇到好幾次都只算一筆；算到的那天以後的不算', () => {
    const on = (at: string) => of({ realized: [sold()], events: [event({ stock: 0.1 }, at)] }).margin[0];
    assert.deepEqual([0, 1, 2, 5, 6].map((i) => on(day(i))![0]), [0, 0, 1, 1, 0]);
    assert.deepEqual(of({ realized: [sold('margin', [bought(1), bought(2)])], events: [event({ stock: 0.1 }), event({ stock: 0.1 }, day(4))] }).margin[0], [1, 0, 0, 0]);
    assert.deepEqual(of({ realized: [sold('margin', [bought(4), bought(2)])], events: [event({ stock: 0.1 })] }).margin[0], [1, 0, 0, 0], '只有一批遇到');
    const later = { realized: [sold('margin', [bought(1)], day(8))], openLots: [held(day(1), 100, 1000)], events: [event({ stock: 0.1 }, day(6))], through: day(4) };
    assert.deepEqual(of(later), { cash: [NONE, NONE], margin: [NONE, NONE], missing: NONE });
  });
  test('算到的那天以後才賣的，算還抱著；那天以後才買的還沒有', () => {
    const part = { realized: [sold('margin', [bought(1), bought(2), bought(6)], day(8))], openLots: [held(day(6), 100, 1000)], events: [event({ rightsIssue: true }), event({ stock: 0.1 }, day(7))], through: day(5) };
    assert.deepEqual(of(part), { cash: [NONE, NONE], margin: [NONE, [0, 2, 0, 0]], missing: NONE });
  });
  test('配股的那一批：帶來它的那次除權不算，後來遇到的照算', () => {
    assert.deepEqual(of({ openLots: [held(day(1), 100, 1000), held(day(4), 0, 100)], events: [event({ stock: 0.1 }), event({ ratio: 2 }, day(6))] }).cash[1], [1, 0, 2, 0]);
  });
  test('沒有明細、日子不是交易日、沒有行情的，寫數不到，不寫 0', () => {
    const events = [event({ stock: 0.1 })];
    const lost = of({ realized: [{ ...sold(), lots: null }, sold('cash', [{ ...bought(1), openDay: '2026-01-10' }]), sold('cash', [bought(1)], '2026-01-10'), { ...sold('cash'), instrument: B }], openLots: [held(day(1), 100, 1000, { instrument: B })], holdings: [{ account: 'sample-1', instrument: A, kind: 'margin', direction: 'long', quantity: 1000, averagePrice: null, unrealized: null }], events });
    assert.deepEqual(lost, { cash: [NONE, NONE], margin: [NONE, NONE], missing: [3, 1, 1, 1] });
    assert.deepEqual(of({ realized: [{ ...sold('margin', [bought(1)], day(8)), lots: null }], events, through: day(5) }).missing, [0, 0, 0, 1]);
  });
  test('還沒查到的日子算還沒補齊；別檔的不算', () => {
    const unknown = (from: number, to: number) => of({ realized: [sold()], unknown: [{ instrument: A, from: day(from), to: day(to) }] }).margin[0];
    assert.equal(of({ realized: [sold('cash', [bought(5)])], unknown: [{ instrument: A, from: day(0), to: day(9) }] }).cash[0]![3], 0, '當天買當天賣的沒有中間');
    assert.deepEqual(of({ realized: [sold()], unknown: [{ instrument: B, from: day(0), to: day(9) }] }).margin[0], NONE);
    assert.deepEqual([unknown(0, 1), unknown(2, 3), unknown(5, 9), unknown(6, 9)].map((c) => c![3]), [0, 1, 1, 0]);
  });
  test('原因寫的是別的，也照樣數得到', () => {
    const far = sale(day(5), 100, [{ ...bought(1), openPrice: 1000 }], { kind: 'margin' });
    const { r, a } = run({ ...input({ bars: { [A]: closes([100]) } }), realized: [far], events: [event({ rightsIssue: true })] });
    assert.deepEqual([r.totals.coarse.items.map((x) => x.reason), a.checks.crossed.margin.closed.rights], [['priceFar'], 1]);
  });
});
