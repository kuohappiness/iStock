// 自選股裡美股的列（docs/tasks/us-stocks.md 第 3 段）：排序與群組摘要照畫面上寫的漲跌算；K 棒的小圖只算正規盤。預期值都是寫死的。
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { InstrumentId, Quote } from '@istock/sdk';
import { createRowMini } from '../src/mini.ts';
import { sortIds, sortValue } from '../src/sort.ts';
import { groupSummary } from '../src/summary.ts';

const A = 'US:AAA' as InstrumentId, B = 'US:BBB' as InstrumentId, C = 'SIM:A001' as InstrumentId;
// A：當天漲 10%，盤後比收盤跌 1；B：盤前漲 2；C 是台股，漲 1%
const quotes: Record<string, Partial<Quote>> = {
  [A]: { referencePrice: 1000, last: 1090, open: 1010, high: 1120, low: 1000, outside: { now: '盤後', regularLast: 1100, after: '盤後' } },
  [B]: { referencePrice: 100, last: 102, outside: { now: '盤前', regularLast: undefined, after: undefined } },
  [C]: { referencePrice: 500, last: 505 },
};
const quote = (id: InstrumentId) => ({ instrument: id, name: id, priceDecimals: 0, live: true, trial: false, ...quotes[id] }) as Quote;

test('照漲跌、幅度排：盤後的和當天的收盤比，和那一列寫的一樣', () => {
  assert.deepEqual([sortValue(A, quote(A), 'diff'), sortValue(B, quote(B), 'diff'), sortValue(C, quote(C), 'diff')], [-10, 2, 5]);
  assert.deepEqual(sortIds([A, B, C], { key: 'pct', dir: 'desc' }, quote), [B, C, A]);
});

test('台股、台指期、美股混在一組：成交、漲跌、量照畫面上寫的數字排，不管內部存幾位小數、一張幾股', () => {
  const F = 'TAIFEX:TXFR1' as InstrumentId;
  const mixed: Record<string, Partial<Quote>> = {
    [A]: { priceDecimals: 4, referencePrice: 131_000, last: 131_500, volume: 6_000 }, // 13.15、+0.05、6,000 股
    [C]: { priceDecimals: 2, referencePrice: 57_000, last: 57_500, volume: 5_000_000 }, // 575.00、+5.00、5,000 張
    [F]: { priceDecimals: 0, referencePrice: 23_001, last: 23_000, volume: 4_500, future: true }, // 23000、-1、4,500 口
  };
  const at = (id: InstrumentId) => ({ instrument: id, name: id, live: true, trial: false, ...mixed[id] }) as Quote;
  const sorted = (key: 'last' | 'diff' | 'volume') => sortIds([A, C, F], { key, dir: 'desc' }, at);
  assert.deepEqual(sorted('last'), [F, C, A]);
  assert.deepEqual(sorted('diff'), [C, A, F]);
  assert.deepEqual(sorted('volume'), [A, C, F]);
  // 還沒有量的（剛加進來）不管升冪降冪都排最後
  for (const dir of ['desc', 'asc'] as const) assert.equal(sortIds([B, A, C, F], { key: 'volume', dir }, (id) => (id === B ? quote(B) : at(id))).at(-1), B, dir);
});

test('群組摘要：盤後跌的那一檔算下跌，不算當天的漲', () => {
  const s = groupSummary([A, B, C], quote);
  assert.deepEqual([s.up, s.down, s.flat, s.avgPct!.toFixed(3)], [2, 1, 0, ((2 + 1 - 10 / 11) / 3).toFixed(3)]);
});

class FakeElement {
  readonly dataset: Record<string, string> = {};
  readonly attrs = new Map<string, string>();
  readonly classList = { toggle() {} };
  readonly children: FakeElement[] = [];
  append(...e: FakeElement[]) { this.children.push(...e); }
  setAttribute(k: string, v: string) { this.attrs.set(k, v); }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  removeAttribute(k: string) { this.attrs.delete(k); }
  toggleAttribute(k: string, on: boolean) { if (on) this.attrs.set(k, ''); else this.attrs.delete(k); }
}
const g = globalThis as unknown as Record<string, unknown>;
const real = { document: g.document, setTimeout: g.setTimeout };
let frames: (() => void)[];
beforeEach(() => {
  frames = [];
  g.document = { createElementNS: () => new FakeElement() };
  g.setTimeout = (fn: () => void) => { frames.push(fn); return frames.length; };
});
afterEach(() => { Object.assign(g, real); });

test('K 棒的小圖：盤後的價格跌破開盤，K 棒還是收在正規盤的收盤（紅的）；盤前還沒有今天的正規盤就不畫', () => {
  const draw = (q: Partial<Quote>) => {
    const mini = createRowMini(A, async () => []);
    mini.resize(100);
    mini.update({ ...quote(A), ...q });
    for (const fn of frames.splice(0)) fn();
    return (mini.candle as unknown as FakeElement).dataset;
  };
  assert.equal(draw({}).dir, 'up');
  assert.equal(draw({ last: 1005 }).dir, 'up', '盤後跌到比開盤低');
  assert.equal(draw({ last: 1005, outside: { now: '', regularLast: 1005, after: undefined } }).dir, 'down', '正規盤中');
  assert.equal(draw({ open: undefined, high: undefined, low: undefined, outside: { now: '盤前', regularLast: undefined, after: undefined } }).dir, '');
});
