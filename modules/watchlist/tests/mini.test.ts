// 自選股走勢簡圖換日（docs/tasks/taifex-futures.md 第 3 段）：換日就開盤的市場先清掉前一個交易日的。用最小的假畫面。
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { localToMicros } from '@istock/sdk';
import type { Bar, InstrumentId, Quote } from '@istock/sdk';
import { createRowMini } from '../src/mini.ts';

class FakeElement {
  readonly dataset: Record<string, string> = {};
  readonly attrs = new Map<string, string>();
  readonly classList = { toggle() {} };
  append() {}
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

const TX = 'TAIFEX:TXFR1' as InstrumentId;
const at = (hour: number, minute: number) => localToMicros('TAIFEX', '2026-12-01', hour, minute);
const bar = (hour: number, minute: number, close: number) => ({ start: at(hour, minute), close }) as unknown as Bar;
const quote = (hour: number, minute: number, last: number, referencePrice: number) => ({ last, referencePrice, ts: at(hour, minute), trial: false }) as unknown as Quote;

test('清掉之後不畫前一個交易日的線，也不收清掉之前問的那一份；之後再拿的照收', async () => {
  const answers: ((bars: Bar[]) => void)[] = [];
  const mini = createRowMini(TX, () => new Promise((done) => { answers.push(done); }));
  const spark = mini.spark as unknown as FakeElement;
  const settle = async () => { await Promise.resolve(); await Promise.resolve(); for (const fn of frames.splice(0)) fn(); };
  mini.resize(100);
  mini.update(quote(13, 44, 23010, 23020));
  mini.load();
  answers[0]!([bar(9, 0, 23000), bar(13, 43, 23005)]);
  await settle();
  assert.deepEqual([spark.dataset.empty, spark.dataset.end], [undefined, 'down']);
  // 前一份還在路上時換日
  mini.stale();
  mini.load();
  mini.clear();
  // 新的一天的報價還沒到，手上那一筆又送來一次
  mini.update(quote(13, 44, 23010, 23020));
  mini.update(quote(15, 0, 23100, 23020));
  answers[1]!([bar(9, 0, 23000), bar(13, 43, 23005)]);
  await settle();
  assert.equal(spark.dataset.empty, '1');
  mini.load();
  assert.equal(answers.length, 3, '看得到時再拿');
  answers[2]!([bar(9, 5, 23030)]);
  await settle();
  assert.equal(spark.dataset.empty, undefined);
  mini.dispose();
});
