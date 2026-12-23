// 換日照市場分（docs/tasks/taifex-futures.md 第 3 段）：台指期 15:00 換日，台股的走勢、報價與提醒不動；台股 08:00 換日，夜盤的也不動。
// 真的資料中心接假的 WebSocket 與 HTTP（瀏覽器的東西只補用得到的）。
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { encodeBars, encodeSnapshots, localTextToMicros, microsToLocalText } from '@istock/sdk';
import type { Bar, InstrumentInfo, ServerMessage, Snapshot } from '@istock/sdk';

const TW = 'SIM:A001';
const TX = 'TAIFEX:TXFR1';
const at = (text: string) => localTextToMicros(text, 'SIM');
const bar = (instrument: string, start: string, tradingDay: string, close = 100): Bar => ({
  type: 'bar', v: 0, source: 'core', instrument, interval: '1m', start: at(start), ts: at(start), tradingDay, open: close, high: close, low: close, close, volume: 1, final: true,
});
const snapshot = (instrument: string, ts: string, tradingDay: string, last?: number): Snapshot => ({
  type: 'snapshot', v: 0, source: 'core', instrument, ts: at(ts), tradingDay, referencePrice: 100, volume: last === undefined ? 0 : 1,
  ...(last === undefined ? {} : { last, open: last, high: last, low: last }),
});
const info = (instrument: string, kind: InstrumentInfo['kind']): InstrumentInfo => ({ instrument, symbol: instrument.slice(instrument.indexOf(':') + 1), name: instrument, kind, priceDecimals: 0, tickRule: 'tw-stock' } as InstrumentInfo);

async function open(t: TestContext, now: string, today = now.slice(0, 10)) {
  const bars = new Map<string, Bar[]>();
  const asked: string[] = [];
  const froms: [string, string][] = [];
  /** 分 K 的回應要等它（沒給就馬上回）。 */
  const gate: { bars?: Promise<void> } = {};
  const sockets: { onmessage?: (e: { data: string }) => void; onclose?: () => void; readyState: number }[] = [];
  const json = (value: unknown) => new Response(JSON.stringify(value));
  let snapshots: Snapshot[] = [];
  const saved = new Map<string, unknown>();
  const stub = (name: string, value: unknown) => {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  };
  stub('document', { visibilityState: 'visible', addEventListener() {} });
  stub('window', { addEventListener() {} });
  stub('location', { protocol: 'http:', host: 'test' });
  stub('requestAnimationFrame', (fn: () => void) => setTimeout(fn, 0));
  stub('setInterval', () => 0);
  stub('WebSocket', class {
    static OPEN = 1;
    readyState = 1;
    constructor() { sockets.push(this as never); }
    send() {}
    close() {}
  });
  stub('fetch', async (path: string) => {
    const url = new URL(path, 'http://test');
    switch (url.pathname) {
      case '/api/instruments': return json({ tradingDay: today, instruments: [info(TW, 'stock'), info(TX, 'future')] });
      case '/api/watchlist': return json({ format: 0, groupsRevision: 0, groups: [] });
      case '/api/snapshot': return new Response(encodeSnapshots(snapshots) as never);
      case '/api/alerts': return json({ tradingDay: today, alerts: [], events: [], snapshotMode: [] });
      case '/api/settings': return json({ revision: 0, settings: {} });
      case '/api/actions': return json({ actions: [] });
      case '/api/bars': {
        const id = url.searchParams.get('instrument')!;
        const from = Number(url.searchParams.get('from'));
        const interval = url.searchParams.get('interval')!;
        asked.push(`${id} ${interval}`);
        froms.push([`${id} ${interval}`, microsToLocalText(from, 'SIM')]);
        const body = encodeBars((bars.get(`${id} ${interval}`) ?? []).filter((b) => b.start >= from));
        await gate.bars;
        return new Response(body as never);
      }
      default: throw new Error(path);
    }
  });
  t.after(() => { for (const [name, d] of saved) { if (d) Object.defineProperty(globalThis, name, d as PropertyDescriptor); else delete (globalThis as Record<string, unknown>)[name]; } });
  const { DataCenter } = await import('../src/data/center.ts');
  const center = new DataCenter({ cache: undefined, loadIndicator: async () => { throw new Error('用不到'); }, indicators: [], onUnauthorized() {}, onIncompatible() {} });
  const receive = (message: unknown) => sockets.at(-1)!.onmessage!({ data: JSON.stringify(message as ServerMessage) });
  const push = (data: { type: string; instrument: string }) => receive({ type: 'data', stream: `${data.type}|${data.instrument}|regular`, generation: 'g', data });
  const started = center.start();
  while (!sockets.length) await new Promise((r) => setTimeout(r, 1));
  const hello = (text: string, tradingDay: string) => receive({ type: 'hello', protocol: 0, now: at(text), tradingDay, source: 'connected', market: 'continuous' });
  hello(now, today);
  await started;
  center.setViewing([TW, TX]);
  const stale: [string, boolean, boolean][] = [];
  center.onStale((scope, touches) => stale.push([scope, touches(TW), touches(TX)]));
  return {
    center, bars, asked, froms, sockets, stale, receive, push, hello, gate,
    async reconnect(text: string, tradingDay: string) {
      const before = sockets.length;
      sockets.at(-1)!.onclose!();
      while (sockets.length === before) await new Promise((r) => setTimeout(r, 10));
      hello(text, tradingDay);
    },
    setSnapshots(list: Snapshot[]) { snapshots = list; },
    minutes: async (id: string) => { const r = await center.series(id, '1m', false); return [r.origin, ...r.bars.map((b) => b.tradingDay)]; },
  };
}

test('期貨 15:00 換日：台股的走勢、報價、提醒都不動，只有期貨的圖重拿；分 K 從前一晚 15:00 拿起', async (t) => {
  const h = await open(t, '2026-12-23T14:59:50');
  h.bars.set(`${TW} 1m`, [bar(TW, '2026-12-23T09:00:00', '2026-12-23')]);
  h.bars.set(`${TX} 1m`, [bar(TX, '2026-12-22T15:00:00', '2026-12-23'), bar(TX, '2026-12-23T08:45:00', '2026-12-23')]);
  h.push(snapshot(TW, '2026-12-23T13:30:00', '2026-12-23', 101));
  h.push(snapshot(TX, '2026-12-23T13:45:00', '2026-12-23', 102));
  assert.deepEqual(await h.minutes(TW), ['network', '2026-12-23']);
  assert.deepEqual(await h.minutes(TX), ['network', '2026-12-23', '2026-12-23']);
  assert.deepEqual((await h.center.intraday(TX)).length, 2, '今天的走勢含前一晚的夜盤');

  h.push(snapshot(TX, '2026-12-23T15:00:00', '2026-12-24'));
  assert.equal(h.center.tradingDay, '2026-12-23');
  assert.deepEqual(h.stale, [['all', false, true]]);
  assert.deepEqual(await h.minutes(TW), ['memory', '2026-12-23'], '台股的分 K 還在手上');
  assert.equal(h.center.quote(TW)!.last, 101);
  h.push(snapshot(TW, '2026-12-23T15:00:01', '2026-12-23', 103));
  assert.equal(h.center.quote(TW)!.last, 103, '台股同一天的快照照收');
  h.push(snapshot(TX, '2026-12-23T15:00:01', '2026-12-23', 104));
  assert.equal(h.center.quote(TX)!.last, undefined, '期貨前一天的快照不蓋回來');
  assert.deepEqual([h.center.alerts.tradingDay(), h.center.alerts.tradingDay(TW), h.center.alerts.tradingDay(TX)], ['2026-12-23', '2026-12-23', '2026-12-24']);

  // 夜盤的成交算進隔天：形成中的日 K 是 12-24 的；過了午夜也是
  h.bars.get(`${TX} 1m`)!.push(bar(TX, '2026-12-23T15:00:00', '2026-12-24'));
  assert.deepEqual(await h.minutes(TX), ['network', '2026-12-23', '2026-12-23', '2026-12-24']);
  h.push({ type: 'trade', v: 0, source: 'x', instrument: TX, ts: at('2026-12-24T00:10:00'), price: 105, size: 1, side: 'buy', seq: 1 } as never);
  await h.center.series(TX, '1d', false);
  assert.deepEqual([h.center.barFor(TX, '1d', false, 0)!.tradingDay, h.center.quote(TX)!.last], ['2026-12-24', 105]);

  // 台股 08:00 換日：換台股的，夜盤的留在手上
  h.stale.length = 0;
  h.receive({ type: 'tradingDay', tradingDay: '2026-12-24' });
  assert.deepEqual(h.stale, [['all', true, false]]);
  assert.equal((await h.minutes(TX))[0], 'memory');
  assert.equal((await h.minutes(TW))[0], 'network');
  h.center.stop();
});

test('換日之後期貨的 K 棒比快照早到：照 K 棒換日，前一天的不混進來', async (t) => {
  const h = await open(t, '2026-12-23T14:59:50');
  h.push(snapshot(TX, '2026-12-23T13:45:00', '2026-12-23', 102));
  await h.minutes(TX);
  h.push({ ...bar(TX, '2026-12-23T15:00:00', '2026-12-24'), final: false });
  assert.deepEqual(h.stale, [['all', false, true]]);
  assert.equal(h.center.alerts.tradingDay(TX), '2026-12-24');
  h.bars.set(`${TX} 1m`, []);
  assert.deepEqual(await h.minutes(TX), ['network', '2026-12-24'], '推來的那一根留著');
  h.center.stop();
});

test('還沒收到期貨的任何資料：交易日照行事曆，15:00 起是下一個交易日；主要市場不猜', async (t) => {
  const h = await open(t, '2026-12-24T15:00:10');
  assert.equal(h.center.alerts.tradingDay(TX), '2026-12-28', '12-25 休市、接著週末');
  assert.equal(h.center.alerts.tradingDay(TW), '2026-12-24');
  h.center.stop();
});

test('期貨夜裡觸發的提醒：不把台股的今天往前推', async (t) => {
  const h = await open(t, '2026-12-23T16:00:00');
  h.receive({ type: 'alert.event', event: { id: 1, alertId: 'a', instrument: TX, tradingDay: '2026-12-24', kind: 'trigger', recvTs: 0, late: 'no', via: 'trade', push: 'pending', createdAt: 0 } });
  assert.deepEqual([h.center.alerts.tradingDay(TX), h.center.alerts.tradingDay()], ['2026-12-24', '2026-12-23']);
  h.receive({ type: 'alert.event', event: { id: 2, tradingDay: '2026-12-24', kind: 'noBackfill', recvTs: 0, late: 'unknown', via: 'backfill', push: 'pending', createdAt: 0 } });
  assert.equal(h.center.alerts.tradingDay(), '2026-12-23', '沒寫商品的、台股還沒到那一天：是夜盤的，不學');
  h.center.stop();
});

test('走勢還沒有分 K 時自己拿今天的：台股從 00:00，期貨從前一晚 15:00；分 K 往前幾天的也從那一天的夜盤開始', async (t) => {
  const h = await open(t, '2026-12-23T10:00:00');
  h.bars.set(`${TX} 1m`, [bar(TX, '2026-12-22T15:00:00', '2026-12-23')]);
  assert.equal((await h.center.intraday(TX)).length, 1);
  await h.center.intraday(TW);
  assert.deepEqual(h.froms.map(([k, from]) => [k, from.slice(0, 16)]), [[`${TX} 1m`, '2026-12-22T15:00'], [`${TW} 1m`, '2026-12-23T00:00']]);
  h.froms.length = 0;
  await h.minutes(TX);
  assert.match(h.froms[0]![1], /T15:00/);
  h.push(snapshot(TX, '2026-12-23T10:00:00', '2026-12-23', 102));
  assert.deepEqual(h.stale, [], '第一次收到的和照行事曆算的同一天：不用重拿');
  h.center.stop();
});

test('期貨換日時：台股推來還沒併的 K 棒、斷線前手上的都留著；期貨晚到的前一天 K 棒不把日子換回去', async (t) => {
  const h = await open(t, '2026-12-23T14:59:50');
  h.push(snapshot(TX, '2026-12-23T13:45:00', '2026-12-23', 102));
  h.push(bar(TW, '2026-12-23T13:29:00', '2026-12-23'));
  h.push(snapshot(TX, '2026-12-23T15:00:00', '2026-12-24'));
  assert.deepEqual(await h.minutes(TW), ['network', '2026-12-23'], '伺服器沒回的，推來的那一根還在');
  h.push(bar(TX, '2026-12-23T13:44:00', '2026-12-23'));
  assert.equal(h.center.alerts.tradingDay(TX), '2026-12-24');
  h.center.stop();
});

test('斷線接回之後期貨才換日：台股斷線前手上的分 K 只補今天，不整份重拿', async (t) => {
  const h = await open(t, '2026-12-23T14:59:50');
  h.push(snapshot(TX, '2026-12-23T13:45:00', '2026-12-23', 102));
  h.bars.set(`${TW} 1m`, [bar(TW, '2026-12-22T09:00:00', '2026-12-22'), bar(TW, '2026-12-23T09:00:00', '2026-12-23')]);
  assert.equal((await h.minutes(TW)).length, 3);
  const before = h.sockets.length;
  h.sockets.at(-1)!.onclose!();
  while (h.sockets.length === before) await new Promise((r) => setTimeout(r, 10));
  h.hello('2026-12-23T14:59:55', '2026-12-23');
  h.push(snapshot(TX, '2026-12-23T15:00:00', '2026-12-24'));
  h.froms.length = 0;
  assert.equal((await h.minutes(TW)).length, 3, '前一天的還在');
  assert.deepEqual(h.froms.filter(([k]) => k === `${TW} 1m`).map(([, from]) => from.slice(0, 16)), ['2026-12-22T08:55'], '從前一天最後一根往前 5 分鐘拿起，不是往前十幾天');
  h.center.stop();
});

test('伺服器標了臨時休市（比網頁的行事曆晚一天）：斷線接回時不換回行事曆的那一天', async (t) => {
  const h = await open(t, '2026-12-23T16:00:00');
  h.push(snapshot(TX, '2026-12-23T16:00:00', '2026-12-28', 102));
  await h.reconnect('2026-12-23T16:01:00', '2026-12-23');
  assert.ok(!h.stale.some(([scope]) => scope === 'all'), JSON.stringify(h.stale));
  assert.equal(h.center.alerts.tradingDay(TX), '2026-12-28');
  h.center.stop();
});

test('夜盤的成交：同一個交易日的參考價與開高低接著用；開著的日 K 圖收到的是隔天那一根', async (t) => {
  const h = await open(t, '2026-12-23T14:59:50');
  h.push({ ...snapshot(TX, '2026-12-23T15:00:01', '2026-12-24', 102), high: 109 } as Snapshot);
  h.push({ ...bar(TX, '2026-12-23T15:00:00', '2026-12-24'), final: false });
  const got: Bar[] = [];
  h.center.onBar(TX, (b) => { if (b.interval === '1d') got.push(b); });
  h.push({ type: 'trade', v: 0, source: 'x', instrument: TX, ts: at('2026-12-23T21:00:00'), price: 105, size: 1, side: 'buy', seq: 1 } as never);
  await new Promise((r) => setTimeout(r, 20));
  const q = h.center.quote(TX)!;
  assert.deepEqual([q.last, q.high, q.referencePrice], [105, 109, 100]);
  assert.deepEqual([...new Set(got.map((b) => b.tradingDay))], ['2026-12-24']);
  h.center.stop();
});

test('「沒補查到」的紀錄比換日的通知早到：台股已經到那一天的，提醒的今天跟著換', async (t) => {
  const h = await open(t, '2026-12-24T09:05:00', '2026-12-23');
  h.receive({ type: 'alert.event', event: { id: 2, tradingDay: '2026-12-24', kind: 'noBackfill', recvTs: 0, late: 'unknown', via: 'backfill', push: 'pending', createdAt: 0 } });
  assert.equal(h.center.alerts.tradingDay(), '2026-12-24');
  h.center.stop();
});

test('台股 08:00 換日時期貨的分 K 正在拿：拿到的照樣放進手上，之後推來的接得上', async (t) => {
  const h = await open(t, '2026-12-24T07:59:50', '2026-12-23');
  h.push(snapshot(TX, '2026-12-24T04:59:00', '2026-12-24', 102));
  h.bars.set(`${TX} 1m`, [bar(TX, '2026-12-24T04:59:00', '2026-12-24')]);
  let release = () => {};
  h.gate.bars = new Promise((r) => { release = r; });
  const loading = h.minutes(TX);
  h.receive({ type: 'tradingDay', tradingDay: '2026-12-24' });
  release();
  assert.deepEqual(await loading, ['network', '2026-12-24']);
  h.push(bar(TX, '2026-12-24T08:45:00', '2026-12-24', 105));
  assert.equal(h.center.barFor(TX, '1m', false, at('2026-12-24T08:45:00'))?.close, 105);
  assert.equal((await h.minutes(TX))[0], 'memory');
  h.center.stop();
});

test('開著期貨的圖、還沒收到過它的快照：換日之後第一次收到的就是新的一天，圖照樣重拿', async (t) => {
  const h = await open(t, '2026-12-23T14:59:50');
  h.bars.set(`${TX} 1m`, [bar(TX, '2026-12-23T13:44:00', '2026-12-23')]);
  assert.deepEqual(await h.minutes(TX), ['network', '2026-12-23']);
  h.push(bar(TX, '2026-12-23T15:01:00', '2026-12-24'));
  assert.deepEqual(h.stale, [['all', false, true]]);
  h.bars.get(`${TX} 1m`)!.push(bar(TX, '2026-12-23T15:00:00', '2026-12-24'));
  assert.deepEqual(await h.minutes(TX), ['network', '2026-12-23', '2026-12-24', '2026-12-24']);
  h.stale.length = 0;
  h.push(snapshot(TX, '2026-12-23T15:01:10', '2026-12-24', 102));
  assert.deepEqual(h.stale, [], '同一天的不再重拿');
  h.center.stop();
});

test('斷線跨過 15:00 才接回：不等期貨的快照，今日走勢就是新的一天；台股的不重拿整份；伺服器還沒換好的照它的', async (t) => {
  const h = await open(t, '2026-12-23T14:59:50');
  h.push(snapshot(TX, '2026-12-23T13:45:00', '2026-12-23', 102));
  h.bars.set(`${TX} 1m`, [bar(TX, '2026-12-23T13:44:00', '2026-12-23')]);
  assert.equal((await h.center.intraday(TX)).length, 1);
  h.bars.get(`${TX} 1m`)!.push(bar(TX, '2026-12-23T15:00:00', '2026-12-24'));
  h.stale.length = 0;
  await h.reconnect('2026-12-23T15:10:00', '2026-12-23');
  assert.ok(h.stale.some(([scope, tw, tx]) => scope === 'all' && !tw && tx), JSON.stringify(h.stale));
  assert.deepEqual((await h.center.intraday(TX)).map((b) => b.tradingDay), ['2026-12-24']);
  assert.deepEqual([h.center.alerts.tradingDay(TX), h.center.tradingDay], ['2026-12-24', '2026-12-23']);
  h.push(snapshot(TX, '2026-12-23T13:45:00', '2026-12-23', 102));
  assert.deepEqual((await h.center.intraday(TX)).map((b) => b.tradingDay), ['2026-12-23'], '伺服器還在換日');
  h.push(snapshot(TX, '2026-12-23T15:10:05', '2026-12-24', 103));
  assert.deepEqual((await h.center.intraday(TX)).map((b) => b.tradingDay), ['2026-12-24']);
  h.center.stop();
});
