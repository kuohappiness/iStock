// 分價面板換日時的先後（docs/tasks/taifex-futures.md 第 3 段）：用最小的假畫面（只有這個模組用到的那幾樣），畫圖由測試決定什麼時候跑。
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { localToMicros } from '@istock/sdk';
import type { Bar, InstrumentId, PanelContext, StaleListener } from '@istock/sdk';
import { panels } from '../src/index.ts';

class FakeElement {
  hidden = false;
  textContent = '';
  className = '';
  title = '';
  scrollTop = 0;
  offsetTop = 0;
  offsetHeight = 20;
  clientHeight = 200;
  readonly style: Record<string, string> = {};
  readonly dataset: Record<string, string> = {};
  readonly children: FakeElement[] = [];
  readonly classList = { add() {}, toggle() {} };
  parent: FakeElement | undefined;
  get childElementCount() { return this.children.length; }
  get lastElementChild() { return this.children.at(-1); }
  append(...e: FakeElement[]) { for (const x of e) x.parent = this; this.children.push(...e); }
  replaceChildren(...e: FakeElement[]) { this.children.splice(0, this.children.length, ...e); }
  remove() { const all = this.parent?.children; all?.splice(all.indexOf(this), 1); }
  setAttribute() {}
}

const REAL = ['document', 'requestAnimationFrame', 'setTimeout'] as const;
const g = globalThis as unknown as Record<string, unknown>;
const real = Object.fromEntries(REAL.map((k) => [k, g[k]]));
let frames: (() => void)[];
beforeEach(() => {
  frames = [];
  g.document = { createElement: () => new FakeElement() };
  g.requestAnimationFrame = g.setTimeout = (fn: () => void) => { frames.push(fn); return frames.length; };
});
afterEach(() => { for (const k of REAL) g[k] = real[k]; });

const A = 'SIM:9101' as InstrumentId;
const bar = (minute: number, tradingDay: string, close: number) => ({ instrument: A, interval: '1m', start: localToMicros('SIM', tradingDay, 9, minute, 0), tradingDay, open: close, high: close, low: close, close, volume: 5000 }) as unknown as Bar;

test('換日就開盤的市場換日：先清掉前一天的，新的一天還沒有成交也不留；台股換日前一天的留到第一根', async () => {
  for (const clear of [true, false]) {
    let push = (_: Bar) => {};
    let stale: StaleListener = () => {};
    let answer: Bar[] = [bar(0, '2026-12-01', 10_000), bar(1, '2026-12-01', 10_100)];
    const element = new FakeElement();
    const panel = panels['price-volume']({
      element, layout: 'phone',
      data: {
        info: () => ({ priceDecimals: 2 }), quote: () => ({ referencePrice: 10_000, live: true }), watch: () => () => {},
        onBar: (_id: InstrumentId, fn: (b: Bar) => void) => { push = fn; return () => {}; },
        onStale: (fn: StaleListener) => { stale = fn; return () => {}; },
        intraday: () => Promise.resolve(answer),
      },
    } as unknown as PanelContext<HTMLElement>);
    const list = element.children[2]!;
    const prices = async () => {
      await Promise.resolve();
      await Promise.resolve();
      for (let i = 0; i < 5 && frames.length; i++) for (const fn of frames.splice(0)) fn();
      return list.children.map((row) => row.children[0]!.textContent);
    };
    panel.setInstrument!(A);
    assert.deepEqual(await prices(), ['101.00', '100.00']);
    answer = [];
    stale('all', (id) => id !== A, clear);
    assert.deepEqual(await prices(), ['101.00', '100.00'], '別的市場的不動');
    stale('all', (id) => id === A, clear);
    assert.deepEqual(await prices(), clear ? [] : ['101.00', '100.00']);
    push(bar(0, '2026-12-02', 9_900));
    assert.deepEqual(await prices(), ['99.00']);
    panel.dispose();
  }
});

test('期貨的量寫口、不換算；標題照商品清單寫，清單晚到時跟著改', async () => {
  let kind: string | undefined;
  let notify = () => {};
  const element = new FakeElement();
  const panel = panels['price-volume']({
    element, layout: 'phone',
    data: {
      info: () => (kind === undefined ? undefined : { priceDecimals: 0, kind }), quote: () => ({ referencePrice: 10_000, live: true }),
      watch: (_ids: InstrumentId[], fn: () => void) => { notify = fn; return () => {}; },
      onBar: () => () => {}, onStale: () => () => {},
      intraday: () => Promise.resolve([{ ...bar(0, '2026-12-01', 10_000), volume: 85_321 }, { ...bar(1, '2026-12-01', 10_100), volume: 999 }]),
    },
  } as unknown as PanelContext<HTMLElement>);
  const shown = async () => {
    await Promise.resolve();
    await Promise.resolve();
    for (let i = 0; i < 5 && frames.length; i++) for (const fn of frames.splice(0)) fn();
    return [element.children[0]!.children.at(-1)!.textContent, ...element.children[2]!.children.map((row) => row.children[2]!.textContent)];
  };
  panel.setInstrument!(A);
  assert.deepEqual(await shown(), ['張數', '<1', '85']);
  kind = 'future';
  notify();
  assert.deepEqual(await shown(), ['口數', '999', '85,321']);
  panel.dispose();
});
