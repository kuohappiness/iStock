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
  /** 走勢線畫過的點（最後一次的在最後）。 */
  static drawn: string[] = [];
  setAttribute(k: string, v: string) { this.attrs.set(k, v); if (k === 'points') FakeElement.drawn.push(v); }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  removeAttribute(k: string) { this.attrs.delete(k); }
  toggleAttribute(k: string, on: boolean) { if (on) this.attrs.set(k, ''); else this.attrs.delete(k); }
}
const g = globalThis as unknown as Record<string, unknown>;
const real = { document: g.document, setTimeout: g.setTimeout };
let frames: (() => void)[];
beforeEach(() => {
  frames = [];
  FakeElement.drawn = [];
  g.document = { createElementNS: () => new FakeElement() };
  g.setTimeout = (fn: () => void) => { frames.push(fn); return frames.length; };
});
afterEach(() => { Object.assign(g, real); });

const TX = 'TAIFEX:TXFR1' as InstrumentId;
const at = (hour: number, minute: number) => localToMicros('TAIFEX', '2026-12-01', hour, minute);
const bar = (hour: number, minute: number, close: number) => ({ start: at(hour, minute), tradingDay: hour < 15 ? '2026-12-01' : '2026-12-02', close }) as unknown as Bar;
const count = () => FakeElement.drawn.at(-1)!.split(' ').length;
const quote = (hour: number, minute: number, last: number, referencePrice: number) => ({ last, referencePrice, ts: at(hour, minute), tradingDay: hour < 15 ? '2026-12-01' : '2026-12-02', trial: false }) as unknown as Quote;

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
  assert.equal(count(), 1, '只有新的一天 15:00 那一點');
  mini.load();
  assert.equal(answers.length, 3, '看得到時再拿');
  answers[2]!([bar(15, 5, 23030)]);
  await settle();
  assert.deepEqual([spark.dataset.empty, count()], [undefined, 2]);
  mini.dispose();
});

test('期貨的簡圖：夜盤過了午夜接著畫、日盤接在後面；交易日照伺服器說的，不看日期', async () => {
  let give = (_: Bar[]) => {};
  const mini = createRowMini(TX, () => new Promise((done) => { give = done; }));
  const settle = async () => { await Promise.resolve(); await Promise.resolve(); for (const fn of frames.splice(0)) fn(); };
  const time = (day: string, hour: number, minute: number) => localToMicros('TAIFEX', day, hour, minute);
  // 12-02 臨時休市：前一晚的夜盤算進 12-03（伺服器說的；照日期或規則表都不是）
  const tradingDay = '2026-12-03';
  const b = (day: string, hour: number, minute: number, close: number) => ({ start: time(day, hour, minute), tradingDay, close }) as unknown as Bar;
  const q = (day: string, hour: number, minute: number, last: number) => ({ last, referencePrice: 100, ts: time(day, hour, minute), tradingDay, trial: false }) as unknown as Quote;
  mini.resize(1147); // 走勢那一格扣掉光環的空是 1139：一分鐘 1 px
  mini.update(q('2026-12-01', 23, 59, 110));
  mini.load();
  give([b('2026-12-01', 15, 0, 100), b('2026-12-01', 23, 58, 105)]);
  await settle();
  mini.update(q('2026-12-02', 0, 0, 120));
  mini.update(q('2026-12-03', 8, 45, 90));
  mini.update(q('2026-12-03', 13, 44, 95));
  // 兩段中間的不畫
  mini.update(q('2026-12-03', 14, 0, 500));
  await settle();
  assert.deepEqual(FakeElement.drawn.at(-1)!.split(' ').map((p) => Number(p.split(',')[0])), [0, 538, 539, 540, 840, 1139]);
  mini.dispose();
});
