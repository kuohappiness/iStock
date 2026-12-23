// 今日走勢面板換股時的先後（docs/tasks/desktop-layout.md 第 6 段；電腦版第 1 段查核的 R2-S9）：資料到之前不寫「還沒有今天的成交」。
// 瀏覽器裡碰不碰得到要看誰先跑，所以用最小的假畫面（只有這個模組用到的那幾樣），畫圖與「瀏覽器空下來」由測試決定什麼時候跑。
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { localToMicros } from '@istock/sdk';
import type { Bar, InstrumentId, PanelContext, StaleListener, TodayScale, TodayView } from '@istock/sdk';
import { panels } from '../src/index.ts';

class FakeElement {
  /** 整頁藏著（在別的分頁後面）。 */
  static hidden = false;
  hidden = false;
  textContent = '';
  className = '';
  readonly children: FakeElement[] = [];
  readonly attrs = new Map<string, string>();
  readonly classes = new Set<string>();
  readonly classList = {
    add: (...c: string[]) => { for (const x of c) this.classes.add(x); },
    remove: (...c: string[]) => { for (const x of c) this.classes.delete(x); },
    contains: (c: string) => this.classes.has(c),
    toggle: (c: string, on: boolean) => { if (on) this.classes.add(c); else this.classes.delete(c); },
  };
  clientWidth = 300;
  clientHeight = 200;
  parent: FakeElement | undefined;
  get childElementCount() { return this.children.length; }
  get lastElementChild() { return this.children.at(-1); }
  append(...e: FakeElement[]) { for (const x of e) x.parent = this; this.children.push(...e); }
  prepend(...e: FakeElement[]) { this.children.unshift(...e); }
  replaceChildren(...e: FakeElement[]) { this.children.splice(0, this.children.length, ...e); }
  remove() { const all = this.parent?.children; all?.splice(all.indexOf(this), 1); }
  setAttribute(k: string, v: string) { this.attrs.set(k, v); }
  /** 一個字 10 像素；藏著的量不到。 */
  getComputedTextLength() { return FakeElement.hidden || this.classes.has('off') ? 0 : this.textContent.length * 10; }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
}

const REAL = ['document', 'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback', 'setTimeout', 'ResizeObserver'] as const;
const g = globalThis as unknown as Record<string, unknown>;
const real = Object.fromEntries(REAL.map((k) => [k, g[k]]));
let frames: (() => void)[];
let idle: (() => void)[];
let observers: (() => void)[];
beforeEach(() => {
  frames = [];
  idle = [];
  observers = [];
  g.ResizeObserver = class { constructor(fn: () => void) { observers.push(fn); } observe() {} disconnect() {} };
  const queue = (list: () => (() => void)[]) => (fn: () => void) => { list().push(fn); return list().length; };
  g.document = { createElement: () => new FakeElement(), createElementNS: () => new FakeElement() };
  // 節流的計時器也當成下一格：測試不等真的時間
  g.requestAnimationFrame = g.setTimeout = queue(() => frames);
  g.requestIdleCallback = queue(() => idle);
  g.cancelAnimationFrame = g.cancelIdleCallback = () => {};
});
afterEach(() => { for (const k of REAL) g[k] = real[k]; });
const run = (list: (() => void)[]) => { for (let i = 0; i < 5 && list.length; i++) for (const fn of list.splice(0)) fn(); };

const A = 'SIM:9101' as InstrumentId, B = 'SIM:9102' as InstrumentId;
const bar = (instrument: InstrumentId, close: number) => ({
  instrument, interval: '1m', start: localToMicros('SIM', '2026-12-01', 9, 0, 0), tradingDay: '2026-12-01', open: close, high: close + 100, low: close - 100, close, volume: 5,
}) as unknown as Bar;

function setup(scale?: TodayScale, future = false) {
  const waiting = new Map<InstrumentId, (bars: Bar[]) => void>();
  let push = (_: Bar) => {};
  let stale: StaleListener = () => {};
  const element = new FakeElement();
  const panel = panels.intraday({
    element, layout: 'phone', ...(scale ? { scale } : {}),
    data: {
      quote: () => ({ referencePrice: 10_000, priceDecimals: 2, live: true, ...(future ? { volume: 12_345 } : {}) }), info: () => (future ? { kind: 'future', priceDecimals: 0, lotSize: 1 } : undefined),
      watch: () => () => {}, onBar: (_id: InstrumentId, fn: (b: Bar) => void) => { push = fn; return () => {}; }, onStale: (fn: StaleListener) => { stale = fn; return () => {}; },
      intraday: (id: InstrumentId) => new Promise<Bar[]>((done) => { waiting.set(id, done); }),
    },
  } as unknown as PanelContext<HTMLElement>);
  const empty = element.children.find((e) => e.className === 'ic-empty')!;
  const svg = element.children[0]!;
  const all = (e: FakeElement): FakeElement[] => [e, ...e.children.flatMap(all)];
  return {
    panel,
    /** 換成這麼寬，再來一根 K 棒，畫出來。 */
    resize(width: number, b: Bar) { element.clientWidth = width; push(b); run(frames); },
    observed() { for (const fn of observers) fn(); run(frames); },
    hide(on: boolean) { FakeElement.hidden = on; },
    /** 這一種字裡現在看得到的。 */
    texts: (cls: string) => all(svg).filter((e) => e.attrs.get('class') === cls && !e.classes.has('off')).map((e) => e.textContent),
    shown: () => !empty.hidden,
    blank: () => svg.classes.has('blank'),
    push(b: Bar) { push(b); run(frames); },
    /** 這一檔的市場換日了。 */
    stale(id: InstrumentId, clear: boolean) { stale('all', (x) => x === id, clear); run(frames); },
    /** 那一檔的 1 分 K 到了，畫出來。 */
    async arrive(id: InstrumentId, bars: Bar[]) { run(idle); waiting.get(id)!(bars); await Promise.resolve(); await Promise.resolve(); run(frames); },
  };
}
const view = (instrument: InstrumentId): TodayView => ({
  instrument, width: 300, minutes: 270, price: { top: 0, height: 100 }, volume: { top: 101, height: 40 }, axis: { top: 141, height: 20 }, ticks: [],
  xOf: (m) => m, minuteAt: (x) => x, yOf: (p) => 200 - p, priceAt: (y) => 200 - y,
});

test('換股後資料到之前不寫「還沒有今天的成交」；到了真的沒有才寫', async () => {
  const s = setup();
  s.panel.setInstrument(A);
  run(frames);
  assert.equal(s.shown(), false, '第一檔還沒到');
  await s.arrive(A, [bar(A, 10_100)]);
  assert.deepEqual([s.shown(), s.blank()], [false, false], '第一檔畫出來了');
  // 換股：先畫一格，瀏覽器才空下來去拿
  s.panel.setInstrument(B);
  run(frames);
  assert.deepEqual([s.shown(), s.blank()], [false, true], '第二檔還沒開始拿');
  run(idle);
  run(frames);
  assert.equal(s.shown(), false, '正在拿');
  await s.arrive(B, []);
  assert.equal(s.shown(), true, '今天真的沒有成交');
  s.panel.dispose();
});

test('接在 K 線旁邊時：今天的高低告訴 K 線（實際價格）；換股、收掉時拿掉；K 線的座標還沒到就先空著', async () => {
  const fits: unknown[] = [];
  let now: TodayView | undefined = view(A);
  let changed = (_: TodayView | undefined) => {};
  const s = setup({ instrument: () => A, onInstrument: () => () => {}, view: () => now, onChange: (fn) => { changed = fn; return () => {}; }, fit: (r) => { fits.push(r); } });
  s.panel.setInstrument(A);
  await s.arrive(A, [bar(A, 10_100)]);
  assert.deepEqual(fits.at(-1), { instrument: A, high: 102, low: 100 });
  assert.equal(s.blank(), false);
  now = undefined;
  s.panel.setInstrument(B);
  run(frames);
  assert.equal(fits.at(-1), undefined, '換股後上一檔的高低拿掉');
  assert.deepEqual([s.shown(), s.blank()], [false, true]);
  // K 線的圖先到、今天的 1 分 K 還沒到
  now = view(B);
  changed(now);
  assert.deepEqual([s.shown(), s.blank()], [false, true], '座標到了、資料還沒到');
  await s.arrive(B, [bar(B, 10_050)]);
  assert.deepEqual(fits.at(-1), { instrument: B, high: 101.5, low: 99.5 });
  assert.equal(s.blank(), false);
  // 很快切回上一檔：K 線的座標先回到上一檔、面板還沒換過去的那一下，不拿上一檔的座標畫這一檔
  now = view(A);
  changed(now);
  assert.equal(s.blank(), true, 'K 線是上一檔、手上是這一檔');
  now = view(B);
  changed(now);
  assert.equal(s.blank(), false);
  s.panel.dispose();
  assert.equal(fits.at(-1), undefined);
});

test('換日就開盤的市場換日：先清掉前一天的，新的一天還沒有成交也不留；台股換日前一天的留到第一根', async () => {
  for (const clear of [true, false]) {
    const fits: ({ high: number } | undefined)[] = [];
    const s = setup({ instrument: () => A, onInstrument: () => () => {}, view: () => view(A), onChange: () => () => {}, fit: (r) => { fits.push(r); } });
    s.panel.setInstrument(A);
    await s.arrive(A, [bar(A, 10_100)]);
    assert.equal(fits.at(-1)!.high, 102);
    s.stale(B, clear);
    assert.equal(fits.at(-1)!.high, 102, '別的市場的不動');
    s.stale(A, clear);
    await s.arrive(A, []);
    assert.equal(fits.at(-1)?.high, clear ? undefined : 102);
    // 新的一天第一根不在開盤那一分鐘：前一天的也要整個清掉，不是只蓋掉同一分鐘
    s.push({ ...bar(A, 9_000), start: localToMicros('SIM', '2026-12-02', 9, 5, 0), tradingDay: '2026-12-02' });
    assert.equal(fits.at(-1)!.high, 91);
    s.panel.dispose();
  }
});

test('期貨：總量在左上角，擠到分界線時不寫前一段的名字；拉寬就回來', async () => {
  const TX = 'TAIFEX:TXFR1' as InstrumentId;
  const s = setup(undefined, true);
  s.panel.setInstrument(TX);
  const first = { ...bar(TX, 10_100), start: localToMicros('TAIFEX', '2026-11-30', 15, 0, 0) };
  await s.arrive(TX, [first]);
  s.resize(390, first);
  assert.deepEqual(s.texts('ic-session'), ['夜盤', '日盤']);
  // 一路變窄：從某個寬度起就不寫了，不會寬一點沒有、窄一點又跑出來
  const seen: number[] = [];
  for (let width = 389; width >= 200; width--) { s.resize(width, first); seen.push(s.texts('ic-session').length); }
  assert.deepEqual(seen, [...seen].sort((x, y) => y - x));
  assert.equal(seen.at(-1), 1);
  // 藏在別的分頁後面時（量到的都是 0）照樣有新的一根進來：切回來要重新量，不照藏著時的
  s.hide(true);
  s.resize(201, first);
  s.resize(200, first);
  s.hide(false);
  // 只有瀏覽器說大小變了（從藏著變成看得到），沒有新的報價與 K 棒
  s.observed();
  assert.deepEqual(s.texts('ic-session'), ['日盤']);
  s.resize(390, first);
  assert.deepEqual(s.texts('ic-session'), ['夜盤', '日盤']);
  s.panel.dispose();
});
