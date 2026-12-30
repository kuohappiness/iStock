// 換日照市場分（docs/tasks/taifex-futures.md 第 3 段）：台指期 15:00 換日，台股的走勢、報價與提醒不動；台股 08:00 換日，夜盤的也不動。
// 真的資料中心接假的 WebSocket 與 HTTP（瀏覽器的東西只補用得到的）。
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { encodeBars, encodeSnapshots, localTextToMicros, marketDays, microsToLocalText } from '@istock/sdk';
import type { Bar, ContinuousRoll, InstrumentInfo, MarketDayInfo, ServerMessage, Snapshot } from '@istock/sdk';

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

/** 伺服器說期貨現在是哪一天；from 沒給就照行事曆。 */
const futures = (tradingDay: string, from?: string, revision = 0): MarketDayInfo => {
  const days = marketDays('TAIFEX');
  return { market: 'taifex', tradingDay, from: from === undefined ? days.startsAt(tradingDay) : at(from), to: days.sessions(tradingDay).at(-1)!.end, revision };
};

/** others 沒給就照行事曆說；null 是伺服器只跑台股。 */
async function open(t: TestContext, now: string, today = now.slice(0, 10), others: MarketDayInfo[] | null = [futures(marketDays('TAIFEX').current(at(now)))], cache?: object) {
  const bars = new Map<string, Bar[]>();
  /** 送給伺服器的訊息、問過伺服器哪些代號（searchDown 是連不上）。 */
  const sent: { type: string; opId?: string; command?: unknown }[] = [];
  const searched: string[] = [];
  const asked: string[] = [];
  const froms: [string, string][] = [];
  /** K 棒、快照的回應要等它（沒給就馬上回）；down 是 K 棒連不上。 */
  const extra: { rolls?: Record<string, ContinuousRoll[]>; note?: string | undefined; actionsAsked: string[]; listed: InstrumentInfo[] } = { actionsAsked: [], listed: [] };
  const gate: { instruments?: Promise<void>; listDown?: boolean; searchDown?: boolean; bars?: Promise<void>; snapshots?: Promise<void>; down?: boolean; actions?: Promise<void> } = {};
  /** 拿過幾次全市場快照、商品清單。 */
  const loads = { snapshots: 0, instruments: 0 };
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
    send(text: string) { sent.push(JSON.parse(text)); }
    close() {}
  });
  stub('fetch', async (path: string, init?: RequestInit) => {
    const url = new URL(path, 'http://test');
    switch (url.pathname) {
      case '/api/instruments': {
        const list = json({ tradingDay: today, instruments: [info(TW, 'stock'), info(TX, 'future'), ...extra.listed] });
        await gate.instruments;
        loads.instruments++;
        if (gate.listDown) throw new TypeError('test');
        return list;
      }
      case '/api/search': {
        searched.push(url.search);
        if (gate.searchDown) throw new TypeError('test');
        const codes = (url.searchParams.get('codes') ?? url.searchParams.get('q') ?? '').split(',').filter((c) => ['SPY', 'A001'].includes(c));
        return json({ instruments: codes.map((symbol) => ({ ...info(`US:${symbol}`, 'stock'), priceDecimals: 4 })) });
      }
      case '/api/watchlist': return json({ format: 0, groupsRevision: 0, groups: [] });
      case '/api/snapshot': {
        loads.snapshots++;
        const body = encodeSnapshots(snapshots);
        await gate.snapshots;
        return new Response(body as never);
      }
      case '/api/alerts': return json({ tradingDay: today, alerts: [], events: [], snapshotMode: [] });
      case '/api/settings': return json({ revision: 0, settings: {} });
      case '/api/actions': {
        const rolls = extra.rolls?.[url.searchParams.get('instrument')!];
        extra.actionsAsked.push(url.searchParams.get('instrument')!);
        await Promise.race([gate.actions, ...(gate.actions && init?.signal ? [new Promise((_, reject) => { init.signal!.addEventListener('abort', () => reject(init.signal!.reason)); })] : [])]); 
        return json({ actions: [], ...(rolls ? { rolls } : {}), ...(extra.note ? { note: extra.note } : {}) });
      }
      case '/api/bars': {
        if (gate.down) throw new TypeError('test');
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
  const center = new DataCenter({ cache: cache as never, loadIndicator: async () => { throw new Error('用不到'); }, indicators: [], onUnauthorized() {}, onIncompatible() {} });
  const receive = (message: unknown) => sockets.at(-1)!.onmessage!({ data: JSON.stringify(message as ServerMessage) });
  const push = (data: { type: string; instrument: string }) => receive({ type: 'data', stream: `${data.type}|${data.instrument}|regular`, generation: 'g', data });
  const started = center.start();
  while (!sockets.length) await new Promise((r) => setTimeout(r, 1));
  const hello = (text: string, tradingDay: string, list: MarketDayInfo[] | null = others) => receive({ type: 'hello', protocol: 0, now: at(text), tradingDay, source: 'connected', market: 'continuous', ...(list ? { others: list } : {}) });
  hello(now, today);
  await started;
  center.setViewing([TW, TX]);
  /** 範圍、台股要不要重拿、期貨要不要；手上的要先清掉的多一個 'clear'。 */
  const stale: [string, boolean, boolean, ...'clear'[]][] = [];
  center.onStale((scope, touches, clear) => stale.push([scope, touches(TW), touches(TX), ...(clear ? ['clear' as const] : [])]));
  return {
    center, bars, asked, sent, searched, froms, sockets, stale, receive, push, hello, gate, loads, extra,
    async reconnect(text: string, tradingDay: string, list?: MarketDayInfo[]) {
      const before = sockets.length;
      sockets.at(-1)!.onclose!();
      while (sockets.length === before) await new Promise((r) => setTimeout(r, 10));
      hello(text, tradingDay, list);
    },
    /** 伺服器有一個市場換日（或改過歸屬）做完了。 */
    announce(tradingDay: string, info: MarketDayInfo) { receive({ type: 'tradingDay', tradingDay, others: [info] }); },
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
  assert.deepEqual(h.stale, [['all', false, true, 'clear']]);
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
  const got: string[] = [];
  h.center.onBar(TX, (b) => { got.push(b.tradingDay); });
  let told = 0;
  h.center.alerts.onChange(() => { told++; });
  h.push({ ...bar(TX, '2026-12-23T15:00:00', '2026-12-24'), final: false });
  assert.equal(told, 1, '提醒的畫面也要重畫');
  h.push(bar(TX, '2026-12-23T13:44:00', '2026-12-23'));
  assert.deepEqual(got, ['2026-12-24'], '晚到的前一天的不給開著的面板');
  assert.deepEqual(h.stale, [['all', false, true, 'clear']]);
  assert.equal(h.center.alerts.tradingDay(TX), '2026-12-24');
  h.bars.set(`${TX} 1m`, []);
  assert.deepEqual(await h.minutes(TX), ['network', '2026-12-23', '2026-12-24'], '推來的留著');
  h.center.stop();
});

test('伺服器還沒說期貨是哪一天：照行事曆，15:00 起是下一個交易日；主要市場不猜', async (t) => {
  const h = await open(t, '2026-12-24T15:00:10', '2026-12-24', null);
  assert.equal(h.center.alerts.tradingDay(TX), '2026-12-28', '12-25 休市、接著週末');
  assert.equal(h.center.alerts.tradingDay(TW), '2026-12-24');
  h.center.stop();
});

test('期貨夜裡觸發的提醒：不把台股的今天往前推；兩個市場都跑時，沒寫商品的看不出是誰的，不學', async (t) => {
  const h = await open(t, '2026-12-23T16:00:00');
  h.receive({ type: 'alert.event', event: { id: 1, alertId: 'a', instrument: TX, tradingDay: '2026-12-24', kind: 'trigger', recvTs: 0, late: 'no', via: 'trade', push: 'pending', createdAt: 0 } });
  h.receive({ type: 'alert.event', event: { id: 2, tradingDay: '2026-12-24', kind: 'noBackfill', recvTs: 0, late: 'unknown', via: 'backfill', push: 'pending', createdAt: 0 } });
  assert.deepEqual([h.center.alerts.tradingDay(TX), h.center.alerts.tradingDay(TW), h.center.alerts.tradingDay()], ['2026-12-24', '2026-12-23', '2026-12-23']);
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
  const h = await open(t, '2026-12-23T16:00:00', '2026-12-23', [futures('2026-12-28', '2026-12-23T15:00:00')]);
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

test('只跑台股時，「沒補查到」的紀錄比換日的通知早到：提醒的今天跟著換', async (t) => {
  const h = await open(t, '2026-12-24T09:05:00', '2026-12-23', null);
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

test('一直連著、期貨一筆都還沒來：伺服器說換日了，圖照樣重拿新的一天', async (t) => {
  const h = await open(t, '2026-12-23T14:59:50');
  h.bars.set(`${TX} 1m`, [bar(TX, '2026-12-23T13:44:00', '2026-12-23')]);
  assert.deepEqual((await h.center.intraday(TX)).map((b) => b.tradingDay), ['2026-12-23']);
  h.announce('2026-12-23', futures('2026-12-24'));
  assert.deepEqual(h.stale, [['all', false, true, 'clear']]);
  h.bars.get(`${TX} 1m`)!.push(bar(TX, '2026-12-23T15:00:00', '2026-12-24'));
  assert.deepEqual((await h.center.intraday(TX)).map((b) => b.tradingDay), ['2026-12-24']);
  assert.equal(h.center.alerts.tradingDay(TX), '2026-12-24');
  h.announce('2026-12-24', futures('2026-12-24'));
  assert.equal(h.stale.filter(([, , tx]) => tx).length, 1, '台股換日那一則也帶著：一樣的不重拿');
  h.center.stop();
});

test('斷線跨過 15:00 才接回：伺服器在 hello 說的就是新的一天，走勢只重拿一次；台股的照平常', async (t) => {
  const h = await open(t, '2026-12-23T14:59:50');
  h.push(snapshot(TX, '2026-12-23T13:45:00', '2026-12-23', 102));
  h.bars.set(`${TX} 1m`, [bar(TX, '2026-12-23T13:44:00', '2026-12-23')]);
  assert.equal((await h.center.intraday(TX)).length, 1);
  h.bars.get(`${TX} 1m`)!.push(bar(TX, '2026-12-23T15:00:00', '2026-12-24'));
  h.stale.length = 0;
  await h.reconnect('2026-12-23T15:10:00', '2026-12-23', [futures('2026-12-24')]);
  assert.deepEqual(h.stale, [['minute', true, false], ['all', false, true, 'clear']]);
  assert.deepEqual((await h.center.intraday(TX)).map((b) => b.tradingDay), ['2026-12-24']);
  h.stale.length = 0;
  await h.reconnect('2026-12-23T15:20:00', '2026-12-23', [futures('2026-12-24')]);
  assert.deepEqual(h.stale, [['minute', true, true]], '再斷一次、沒有換日：和台股一樣');
  assert.deepEqual([h.center.alerts.tradingDay(TX), h.center.tradingDay], ['2026-12-24', '2026-12-23']);
  h.push(snapshot(TX, '2026-12-23T13:45:00', '2026-12-23', 102));
  assert.equal(h.center.alerts.tradingDay(TX), '2026-12-24', '晚到的前一天的不換回去');
  h.center.stop();
});

test('標了臨時休市又取消：伺服器往回換，提醒、報價、走勢都跟著；改之前就在拿的快照與分 K 不算', async (t) => {
  const h = await open(t, '2026-12-23T16:00:00', '2026-12-23', [futures('2026-12-28', '2026-12-23T15:00:00', 1)]);
  h.push({ ...snapshot(TX, '2026-12-23T16:00:00', '2026-12-28', 102), high: 109 } as Snapshot);
  h.bars.set(`${TX} 1m`, [bar(TX, '2026-12-23T15:00:00', '2026-12-28')]);
  assert.equal((await h.center.intraday(TX)).length, 1, '照伺服器說的 12-23 15:00 拿起，不是行事曆的');
  assert.equal(h.froms.at(-1)![1].slice(0, 16), '2026-12-23T15:00');
  h.push({ type: 'trade', v: 0, source: 'x', instrument: TX, ts: at('2026-12-23T16:00:05'), price: 105, size: 1, side: 'buy', seq: 1 } as never);
  assert.deepEqual([h.center.quote(TX)!.last, h.center.quote(TX)!.high], [105, 109], '成交算伺服器說的那一天，開高低留著');
  let release = () => {};
  h.gate.bars = new Promise((r) => { release = r; });
  const loading = h.minutes(TX);
  h.push(bar(TX, '2026-12-23T16:00:00', '2026-12-28')); // 還沒併進去的
  h.stale.length = 0;
  h.setSnapshots([snapshot(TX, '2026-12-23T15:59:00', '2026-12-24', 103)]);
  h.announce('2026-12-23', futures('2026-12-24', undefined, 2));
  assert.deepEqual(h.stale, [['all', false, true, 'clear']]);
  assert.equal(h.center.alerts.tradingDay(TX), '2026-12-24');
  delete h.gate.bars;
  release();
  await loading;
  h.bars.set(`${TX} 1m`, [bar(TX, '2026-12-23T15:00:00', '2026-12-24', 101)]);
  assert.deepEqual(await h.minutes(TX), ['network', '2026-12-24'], '改之前拿的不留在手上');
  assert.deepEqual((await h.center.intraday(TX)).map((b) => b.tradingDay), ['2026-12-24']);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.center.quote(TX)!.last, 103, '重拿的快照比手上的早也用');
  h.center.stop();
});

test('交易日沒變、伺服器改過 K 棒的歸屬：手上的分 K、走勢、日 K 都重拿；重新拿的舊快照不把日子往後推', async (t) => {
  const h = await open(t, '2026-12-23T16:00:00');
  h.push(snapshot(TX, '2026-12-23T16:00:00', '2026-12-24', 102));
  h.bars.set(`${TX} 1m`, [bar(TX, '2026-12-23T15:00:00', '2026-12-24')]);
  await h.center.intraday(TX);
  await h.minutes(TX);
  await h.center.series(TX, '1d', false);
  h.asked.length = 0;
  h.setSnapshots([snapshot(TX, '2026-12-23T16:00:01', '2026-12-28', 103)]);
  h.announce('2026-12-23', futures('2026-12-24', undefined, 1));
  await h.center.intraday(TX);
  await h.minutes(TX);
  await h.center.series(TX, '1d', false);
  assert.deepEqual(h.asked, [`${TX} 1m`, `${TX} 1m`, `${TX} 1d`]);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.center.alerts.tradingDay(TX), '2026-12-24');
  h.center.stop();
});

test('伺服器改歸屬的時候正在拿：改之前開始拿的分 K、日 K 不留在手上，也不和之後的共用一個請求', async (t) => {
  const h = await open(t, '2026-12-23T16:00:00');
  h.push(snapshot(TX, '2026-12-23T16:00:00', '2026-12-24', 102));
  const night = (day: string) => [bar(TX, '2026-12-22T21:00:00', day), bar(TX, '2026-12-23T15:00:00', '2026-12-24')];
  const daily = (close: number) => [{ ...bar(TX, '2026-12-22T00:00:00', '2026-12-22', close), interval: '1d' as const }];
  const hold = () => { let release!: () => void; h.gate.bars = new Promise((r) => { release = r; }); return release; };
  const sent = async (n: number) => { while (h.asked.length < n) await new Promise((r) => setTimeout(r, 1)); };
  const read = async () => { const r = await h.center.series(TX, '1d', false); return r.bars.filter((b) => b.tradingDay === '2026-12-22').map((b) => b.close); };
  h.bars.set(`${TX} 1m`, night('2026-12-22')).set(`${TX} 1d`, daily(1));
  const releaseOld = hold();
  const old = [h.minutes(TX), read()];
  await sent(2);
  h.announce('2026-12-23', futures('2026-12-24', undefined, 1));
  h.bars.set(`${TX} 1m`, night('2026-12-23')).set(`${TX} 1d`, daily(2));
  const releaseNew = hold();
  const fresh = [h.minutes(TX), read()];
  await sent(4);
  releaseOld();
  await Promise.all(old);
  h.asked.length = 0;
  const shared = read();
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(h.asked, [], '改之後的那一個還在拿：共用');
  delete h.gate.bars;
  releaseNew();
  assert.deepEqual([(await fresh[0]!).slice(1), await fresh[1], await shared], [['2026-12-23', '2026-12-24'], [2], [2]]);
  assert.deepEqual([(await h.minutes(TX)).slice(1), await read()], [['2026-12-23', '2026-12-24'], [2]]);
  h.center.stop();
});

test('改歸屬的時候只有改之前的那一次在拿：回來之後不放著，下一次整份重拿', async (t) => {
  const h = await open(t, '2026-12-23T16:00:00');
  h.push(snapshot(TX, '2026-12-23T16:00:00', '2026-12-24', 102));
  h.bars.set(`${TX} 1m`, [bar(TX, '2026-12-17T21:00:00', '2026-12-17'), bar(TX, '2026-12-22T21:00:00', '2026-12-22'), bar(TX, '2026-12-23T15:00:00', '2026-12-24')]);
  let release!: () => void;
  h.gate.bars = new Promise((r) => { release = r; });
  const old = h.minutes(TX);
  h.announce('2026-12-23', futures('2026-12-24', undefined, 1));
  delete h.gate.bars;
  release();
  await old;
  h.bars.set(`${TX} 1m`, [bar(TX, '2026-12-17T21:00:00', '2026-12-18'), bar(TX, '2026-12-22T21:00:00', '2026-12-23'), bar(TX, '2026-12-23T15:00:00', '2026-12-24')]);
  assert.deepEqual(await h.minutes(TX), ['network', '2026-12-18', '2026-12-23', '2026-12-24']);
  h.center.stop();
});

test('取消休市往回換：還沒併進去的 K 棒記著改之前的日子，之後真的到那一天時不混進來', async (t) => {
  const h = await open(t, '2026-12-23T16:00:00', '2026-12-23', [futures('2026-12-28', '2026-12-23T15:00:00', 1)]);
  h.push(bar(TX, '2026-12-23T16:00:00', '2026-12-28'));
  h.announce('2026-12-23', futures('2026-12-24', undefined, 2));
  h.announce('2026-12-24', futures('2026-12-28', undefined, 2));
  h.bars.set(`${TX} 1m`, [bar(TX, '2026-12-24T15:00:00', '2026-12-28')]);
  assert.deepEqual(await h.minutes(TX), ['network', '2026-12-28']);
  h.center.stop();
});

test('裝置上存著的日 K：台股今天存過的直接用；期貨的每次打開 App 整份重拿（不在線時可能改過歸屬），連不上才先用', async (t) => {
  const day = (instrument: string, tradingDay: string, close: number) => ({ ...bar(instrument, `${tradingDay}T00:00:00`, tradingDay, close), interval: '1d' as const });
  const stored = (instrument: string, tradingDay: string) => ({ instrument, bars: [day(instrument, '2026-12-21', 1), day(instrument, '2026-12-22', 1)], actions: [], tradingDay });
  const h = await open(t, '2026-12-23T10:00:00', undefined, undefined, { boot: async () => undefined, saveBoot: async () => {}, get: async (id: string) => stored(id, '2026-12-23'), put: async () => {}, touch: async () => {}, evict: async () => {} });
  h.bars.set(`${TX} 1d`, [day(TX, '2026-12-22', 2)]);
  const read = async (id: string) => { const r = await h.center.series(id, '1d', false); return [r.origin, ...r.bars.map((b) => [b.tradingDay, b.close])]; };
  assert.deepEqual(await read(TW), ['idb', ['2026-12-21', 1], ['2026-12-22', 1]]);
  assert.deepEqual(await read(TX), ['network', ['2026-12-22', 2]]);
  h.center.stop();
});

test('開著期貨的圖、還沒收到過它的快照：換日之後第一次收到的就是新的一天，圖照樣重拿', async (t) => {
  const h = await open(t, '2026-12-23T14:59:50');
  h.bars.set(`${TX} 1m`, [bar(TX, '2026-12-23T13:44:00', '2026-12-23')]);
  assert.deepEqual(await h.minutes(TX), ['network', '2026-12-23']);
  h.push(bar(TX, '2026-12-23T15:01:00', '2026-12-24'));
  assert.deepEqual(h.stale, [['all', false, true, 'clear']]);
  h.bars.get(`${TX} 1m`)!.push(bar(TX, '2026-12-23T15:00:00', '2026-12-24'));
  assert.deepEqual(await h.minutes(TX), ['network', '2026-12-23', '2026-12-24', '2026-12-24']);
  h.stale.length = 0;
  h.push(snapshot(TX, '2026-12-23T15:01:10', '2026-12-24', 102));
  assert.deepEqual(h.stale, [], '同一天的不再重拿');
  h.center.stop();
});

test('換日之前送出、還沒回來的日 K：換日之後另外拿，不等那一份', async (t) => {
  const daily = (instrument: string, day: string): Bar => ({ ...bar(instrument, `${day}T00:00:00`, day), interval: '1d' });
  const h = await open(t, '2026-12-23T14:59:50');
  h.bars.set(`${TX} 1d`, [daily(TX, '2026-12-22')]);
  h.bars.set(`${TW} 1d`, [daily(TW, '2026-12-22')]);
  let release = () => {};
  h.gate.bars = new Promise((r) => { release = r; });
  const read = async (id: string) => (await h.center.series(id, '1d', false)).bars.map((b) => b.tradingDay);
  const early = [read(TX), read(TW)];
  await new Promise((r) => setTimeout(r, 5));
  h.bars.set(`${TX} 1d`, [daily(TX, '2026-12-22'), daily(TX, '2026-12-23')]);
  h.announce('2026-12-23', futures('2026-12-24'));
  const later = [read(TX), read(TW)];
  release();
  await Promise.all(early);
  assert.deepEqual(await later[0], ['2026-12-22', '2026-12-23']);
  assert.equal(h.asked.filter((a) => a === `${TW} 1d`).length, 1, '台股沒換日，共用同一個');
  assert.deepEqual(await read(TX), ['2026-12-22', '2026-12-23']);
});

const soon = () => new Promise((r) => setTimeout(r, 20));

test('換日之後還沒有成交：前一天推來的報價不再算剛推來的，走勢圖不把它畫進新的一天；台股的不動', async (t) => {
  const h = await open(t, '2026-12-23T14:59:50');
  h.push(snapshot(TW, '2026-12-23T13:30:00', '2026-12-23', 101));
  h.push(snapshot(TX, '2026-12-23T13:45:00', '2026-12-23', 102));
  h.announce('2026-12-23', futures('2026-12-24'));
  await soon();
  assert.deepEqual([h.center.quote(TX)!.streamed, h.center.quote(TW)!.streamed], [false, true]);
  h.push(snapshot(TX, '2026-12-23T15:00:01', '2026-12-24', 103));
  assert.equal(h.center.quote(TX)!.streamed, true);
  h.center.stop();
});

test('拿全市場快照的途中期貨改過歸屬，晚到的那一份：期貨的不用（之後那一份沒有它也不留舊的），台股的照用', async (t) => {
  const h = await open(t, '2026-12-23T16:00:00');
  let release = () => {};
  h.gate.snapshots = new Promise((r) => { release = r; });
  h.setSnapshots([snapshot(TW, '2026-12-23T13:30:00', '2026-12-23', 101), snapshot(TX, '2026-12-23T16:00:00', '2026-12-24', 999)]);
  h.receive({ type: 'snapshot.version', version: 7, refreshedAt: null });
  h.announce('2026-12-23', futures('2026-12-24', undefined, 1));
  h.setSnapshots([snapshot(TW, '2026-12-23T13:30:00', '2026-12-23', 101)]);
  delete h.gate.snapshots;
  release();
  await soon();
  assert.deepEqual([h.center.quote(TW)!.last, h.center.quote(TX)?.last], [101, undefined]);
  h.center.stop();
});

test('台股自己還在換日，伺服器說的台股是前一天、期貨換了日：照樣重拿快照，台股不換回去', async (t) => {
  const h = await open(t, '2026-12-24T15:00:00', '2026-12-24', [futures('2026-12-24')]);
  await soon();
  const { snapshots } = h.loads;
  h.announce('2026-12-23', futures('2026-12-25'));
  await soon();
  assert.ok(h.loads.snapshots > snapshots);
  assert.deepEqual([h.center.alerts.tradingDay(TW), h.center.alerts.tradingDay(TX)], ['2026-12-24', '2026-12-25']);
  h.center.stop();
});

test('連不上時先用存著的期貨日 K（前一個交易日存的也用）：連上之後叫日 K 的圖重拿，台股的照舊只重拿分 K', async (t) => {
  const day = (tradingDay: string, close: number) => ({ ...bar(TX, `${tradingDay}T00:00:00`, tradingDay, close), interval: '1d' as const });
  for (const savedOn of ['2026-12-23', '2026-12-24']) {
    const h = await open(t, '2026-12-23T16:00:00', undefined, undefined, { boot: async () => undefined, saveBoot: async () => {}, get: async (id: string) => ({ instrument: id, bars: [day('2026-12-22', 1)], actions: [], tradingDay: savedOn }), put: async () => {}, touch: async () => {}, evict: async () => {} });
    const read = async () => { const r = await h.center.series(TX, '1d', false); return [r.origin, ...r.bars.map((b) => b.close)]; };
    h.bars.set(`${TX} 1d`, [day('2026-12-22', 2)]);
    h.gate.down = true;
    if (savedOn === '2026-12-23') await assert.rejects(read(), undefined, '連著時不拿前一天存的充數');
    h.sockets.at(-1)!.onclose!();
    assert.deepEqual(await read(), ['idb', 1], savedOn);
    h.gate.down = false;
    h.stale.length = 0;
    while (h.sockets.length < 2) await new Promise((r) => setTimeout(r, 10));
    h.hello('2026-12-23T16:01:00', '2026-12-23');
    assert.deepEqual(h.stale, [['minute', true, false], ['all', false, true]], savedOn);
    assert.deepEqual(await read(), ['network', 2]);
    h.stale.length = 0;
    await h.reconnect('2026-12-23T16:02:00', '2026-12-23');
    assert.deepEqual(h.stale, [['minute', true, true]], '重拿過了，下一次連上照平常');
    h.center.stop();
  }
});

test('抓期貨日 K 的途中連上了、之後才失敗：先用存著的，圖馬上再拿一次；再抓不到就不一直叫', async (t) => {
  const day = (tradingDay: string, close: number) => ({ ...bar(TX, `${tradingDay}T00:00:00`, tradingDay, close), interval: '1d' as const });
  const h = await open(t, '2026-12-23T16:00:00', undefined, undefined, { boot: async () => undefined, saveBoot: async () => {}, get: async (id: string) => ({ instrument: id, bars: [day('2026-12-22', 1)], actions: [], tradingDay: '2026-12-24' }), put: async () => {}, touch: async () => {}, evict: async () => {} });
  let fail = (_: Error) => {};
  h.gate.bars = new Promise((_, reject) => { fail = reject; });
  h.sockets.at(-1)!.onclose!();
  const early = h.center.series(TX, '1d', false);
  while (h.sockets.length < 2) await new Promise((r) => setTimeout(r, 10));
  h.hello('2026-12-23T16:01:00', '2026-12-23');
  h.stale.length = 0;
  fail(new Error('test'));
  assert.equal((await early).origin, 'idb');
  await soon();
  assert.deepEqual(h.stale, [['all', false, true]]);
  await h.center.series(TX, '1d', false);
  await soon();
  assert.equal(h.stale.length, 1);
  h.center.stop();
});

test('伺服器說期貨這一天比行事曆晚開始：分 K 從伺服器說的拿起', async (t) => {
  const h = await open(t, '2026-12-23T10:00:00', undefined, [futures('2026-12-23', '2026-12-23T08:45:00')]);
  await h.center.intraday(TX);
  assert.equal(h.froms.at(-1)![1].slice(0, 16), '2026-12-23T08:45');
  h.center.stop();
});

test('同一天改過歸屬：新的分 K 不等改之前那一次', async (t) => {
  const h = await open(t, '2026-12-23T16:00:00');
  h.bars.set(`${TX} 1m`, [bar(TX, '2026-12-23T15:00:00', '2026-12-24')]);
  let fail = (_: Error) => {};
  h.gate.bars = new Promise((_, reject) => { fail = reject; });
  const old = h.minutes(TX).catch(() => 'failed');
  await new Promise((r) => setTimeout(r, 5));
  h.announce('2026-12-23', futures('2026-12-24', undefined, 1));
  delete h.gate.bars;
  const started = performance.now();
  assert.deepEqual(await h.minutes(TX), ['network', '2026-12-24']);
  assert.ok(performance.now() - started < 2_000);
  fail(new Error('test'));
  assert.equal(await old, 'failed');
  assert.deepEqual(await h.minutes(TX), ['memory', '2026-12-24']);
  h.center.stop();
});

test('同一天改過歸屬，改之前的走勢晚一點才失敗：不丟掉新拿的', async (t) => {
  const h = await open(t, '2026-12-23T16:00:00');
  h.bars.set(`${TX} 1m`, [bar(TX, '2026-12-23T15:00:00', '2026-12-24')]);
  let fail = (_: Error) => {};
  h.gate.bars = new Promise((_, reject) => { fail = reject; });
  const old = h.center.intraday(TX).catch(() => 'failed');
  await new Promise((r) => setTimeout(r, 5));
  h.announce('2026-12-23', futures('2026-12-24', undefined, 1));
  delete h.gate.bars;
  assert.equal((await h.center.intraday(TX)).length, 1);
  fail(new Error('test'));
  assert.equal(await old, 'failed');
  await h.center.intraday(TX);
  assert.deepEqual(h.asked, [`${TX} 1m`, `${TX} 1m`]);
  h.center.stop();
});

test('伺服器的期貨交易日和照行事曆猜的不一樣、第一次是整份快照帶來的：同一份的每一檔都收', async (t) => {
  const h = await open(t, '2026-12-23T16:00:00', undefined, null);
  const TX2 = 'TAIFEX:TXFR2';
  await h.minutes(TX); // 開著圖：先照行事曆猜 12-24
  h.setSnapshots([snapshot(TX, '2026-12-23T16:00:00', '2026-12-25', 101), snapshot(TX2, '2026-12-23T16:00:00', '2026-12-25', 102)]);
  h.sockets.at(-1)!.onclose!();
  while (h.sockets.length < 2) await new Promise((r) => setTimeout(r, 10));
  h.hello('2026-12-23T16:01:00', '2026-12-23');
  await soon();
  assert.deepEqual([h.center.quote(TX)?.last, h.center.quote(TX2)?.last], [101, 102]);
  h.center.stop();
});

test('日 K 拿到了、除權息卡住：期限到了用存著的；沒有存著的就當成拿不到，不一直等', async (t) => {
  const day = (tradingDay: string, close: number) => ({ ...bar(TX, `${tradingDay}T00:00:00`, tradingDay, close), interval: '1d' as const });
  const { timeout } = AbortSignal;
  const limits: number[] = [];
  AbortSignal.timeout = (ms) => { limits.push(ms); return timeout.call(AbortSignal, 20); };
  t.after(() => { AbortSignal.timeout = timeout; });
  for (const kept of [true, false]) {
    const h = await open(t, '2026-12-23T16:00:00', undefined, undefined, { boot: async () => undefined, saveBoot: async () => {}, get: async (id: string) => (kept ? { instrument: id, bars: [day('2026-12-22', 1)], actions: [], tradingDay: '2026-12-24' } : undefined), put: async () => {}, touch: async () => {}, evict: async () => {} });
    h.bars.set(`${TX} 1d`, [day('2026-12-22', 2)]);
    h.gate.actions = new Promise(() => {});
    limits.length = 0;
    if (kept) assert.equal((await h.center.series(TX, '1d', false)).origin, 'idb');
    else await assert.rejects(h.center.series(TX, '1d', false));
    assert.equal(limits.at(-1), kept ? 10_000 : 30_000);
    delete h.gate.actions;
    assert.equal((await h.center.series(TX, '1d', false)).origin, 'network', '下一次照樣再拿');
    h.center.stop();
  }
});

test('還沒有報價的那一檔（15:00 剛換日、只有存著的 K 棒）：商品清單到了也叫看著它的畫面重畫', async (t) => {
  const h = await open(t, '2026-12-23T14:59:50');
  await soon();
  assert.equal(h.center.quote(TX), undefined);
  const told: string[] = [];
  h.center.watch([TX], (changed) => told.push(...changed));
  h.announce('2026-12-23', futures('2026-12-24'));
  await soon();
  assert.deepEqual([[...new Set(told)], h.center.info(TX)!.priceDecimals], [[TX], 0]);
  h.center.stop();
});

const daily = (instrument: string, day: string, close: number): Bar => ({ ...bar(instrument, `${day}T00:00:00`, day, close), interval: '1d' });
const closes = async (h: Awaited<ReturnType<typeof open>>, id: string, interval: '1m' | '5m' | '1d' | '1w' | '1mo') => (await h.center.series(id, interval, true)).bars.map((b) => b.close);

test('換月調平：分 K、日、週、月 K 都照價差調，最新的月份不動；還沒到的換月不調；報價是真價；台股不動', async (t) => {
  const h = await open(t, '2026-12-17T10:00:00');
  h.extra.rolls = { [TX]: [{ tradingDay: '2026-11-19', spread: -20 }, { tradingDay: '2026-12-17', spread: 70 }, { tradingDay: '2027-01-21', spread: 999 }] };
  h.bars.set(`${TX} 1d`, [daily(TX, '2026-11-18', 1000), daily(TX, '2026-12-16', 1000)]);
  h.bars.set(`${TX} 1m`, [bar(TX, '2026-12-16T13:44:00', '2026-12-16', 1000), bar(TX, '2026-12-16T15:00:00', '2026-12-17', 1072), bar(TX, '2026-12-17T09:59:00', '2026-12-17', 1080)]);
  h.bars.set(`${TW} 1d`, [daily(TW, '2026-12-16', 1000)]);
  h.bars.set(`${TW} 1m`, [bar(TW, '2026-12-17T09:00:00', '2026-12-17', 1000)]);
  // 先開分 K（日 K 還沒拿過）：換月的價差另外拿
  assert.deepEqual(await closes(h, TX, '1m'), [1070, 1072, 1080]);
  assert.deepEqual(await closes(h, TX, '5m'), [1070, 1072, 1080]);
  assert.deepEqual(h.extra.actionsAsked, [TX], '只問一次');
  h.push({ ...snapshot(TX, '2026-12-17T10:00:00', '2026-12-17', 1090), open: 1072, low: 1072 });
  assert.equal(h.center.quote(TX)!.last, 1090, '報價不調');
  assert.deepEqual(await closes(h, TX, '1d'), [1050, 1070, 1090]);
  assert.deepEqual(await closes(h, TX, '1w'), [1050, 1090]);
  const month = (await h.center.series(TX, '1mo', false)).bars;
  assert.deepEqual(month.map((b) => [b.open, b.low, b.close]), [[1050, 1050, 1050], [1070, 1070, 1090]], '不分還原不還原都調');
  assert.deepEqual((await h.center.series(TX, '1d', false)).rolls?.map((r) => r.tradingDay), ['2026-11-19', '2026-12-17'], '圖拿到的是已經換過的');
  // 即時更新用的最後一根：週 K 的開盤是換月前的那一天，也要調
  const week = h.center.barFor(TX, '1w', false, 0)!;
  assert.deepEqual([week.open, week.close], [1070, 1090]);
  // 晚到的成交改到換月以前的那一根：照調
  assert.equal(h.center.barFor(TX, '1m', false, at('2026-12-16T13:44:00'))!.close, 1070);
  assert.equal(h.center.barFor(TX, '1m', false, at('2026-12-16T15:00:00'))!.close, 1072);
  const tw = await h.center.series(TW, '1m', false);
  assert.deepEqual([tw.bars.map((b) => b.close), tw.rolls], [[1000], undefined]);
  assert.deepEqual(await closes(h, TW, '1d'), [1000]);
  assert.equal(h.extra.actionsAsked.filter((id) => id === TW).length, 1, '台股只有日 K 問除權息，分 K 不多問');
});

test('伺服器說期貨的歷史補好了：期貨的圖重拿（日 K、分 K、價差），看的位置留著；台股的還在手上', async (t) => {
  const h = await open(t, '2026-12-17T10:00:00');
  h.extra.rolls = { [TX]: [{ tradingDay: '2026-12-17', spread: null }] };
  h.bars.set(`${TX} 1d`, [daily(TX, '2026-12-16', 1000)]);
  h.bars.set(`${TX} 1m`, [bar(TX, '2026-12-16T13:44:00', '2026-12-16', 1000)]);
  h.bars.set(`${TW} 1d`, [daily(TW, '2026-12-16', 1000)]);
  assert.deepEqual(await closes(h, TX, '1m'), [1000], '沒有價差：不調');
  assert.deepEqual((await h.center.series(TX, '1m', false)).rolls, [{ tradingDay: '2026-12-17', spread: null }], '圖拿得到、可以標出來');
  assert.deepEqual(await closes(h, TX, '1d'), [1000]);
  await closes(h, TW, '1d');
  h.extra.rolls = { [TX]: [{ tradingDay: '2026-12-17', spread: 70 }] };
  h.bars.set(`${TX} 1d`, [daily(TX, '2026-12-15', 990), daily(TX, '2026-12-16', 1000)]);
  h.announce('2026-12-17', { ...futures('2026-12-17'), history: 1 });
  assert.deepEqual(h.stale, [['all', false, true]], '不清掉手上的圖');
  assert.deepEqual(await closes(h, TX, '1d'), [1060, 1070]);
  assert.deepEqual(await closes(h, TX, '1m'), [1070]);
  assert.equal((await h.center.series(TW, '1d', false)).origin, 'memory');
});

test('歷史補好的那一刻手機在背景：重新連上時才知道，日 K、分 K、價差都重拿一次；沒再補過的不重拿', async (t) => {
  const h = await open(t, '2026-12-17T10:00:00');
  h.extra.rolls = { [TX]: [{ tradingDay: '2026-12-17', spread: null }] };
  h.bars.set(`${TX} 1d`, [daily(TX, '2026-12-16', 1000)]);
  h.bars.set(`${TX} 1m`, [bar(TX, '2026-12-16T13:44:00', '2026-12-16', 1000)]);
  h.bars.set(`${TW} 1d`, [daily(TW, '2026-12-16', 1000)]);
  await closes(h, TX, '1m'); await closes(h, TX, '1d'); await closes(h, TW, '1d');
  h.push(snapshot(TX, '2026-12-17T10:00:00', '2026-12-17', 1090));
  h.extra.rolls = { [TX]: [{ tradingDay: '2026-12-17', spread: 70 }] };
  h.stale.length = 0;
  const later = [{ ...futures('2026-12-17'), history: 1 }];
  await h.reconnect('2026-12-17T10:10:00', '2026-12-17', later);
  assert.ok(h.stale.some(([scope, tw, tx, clear]) => scope === 'all' && !tw && tx && !clear), JSON.stringify(h.stale));
  assert.ok(!h.stale.some(([scope, , tx]) => scope === 'minute' && tx), '訂閱重送之後才叫圖重拿，只叫一次');
  assert.equal(h.center.quote(TX)!.last, 1090, '報價不清掉');
  assert.deepEqual(await closes(h, TX, '1m'), [1070], '先開分 K：價差也是新的');
  assert.deepEqual(await closes(h, TX, '1d'), [1070, 1090]);
  assert.equal((await h.center.series(TW, '1d', false)).origin, 'memory');
  h.stale.length = 0;
  await h.reconnect('2026-12-17T10:20:00', '2026-12-17', later);
  assert.ok(!h.stale.some(([scope]) => scope === 'all'), JSON.stringify(h.stale));
  h.center.stop();
});

test('問換月的價差在路上時歷史補好了：這一次的不留著，下一次問新的', async (t) => {
  const h = await open(t, '2026-12-17T10:00:00');
  h.extra.rolls = { [TX]: [{ tradingDay: '2026-12-17', spread: null }] };
  h.bars.set(`${TX} 1m`, [bar(TX, '2026-12-16T13:44:00', '2026-12-16', 1000)]);
  let release = () => {};
  h.gate.actions = new Promise<void>((r) => { release = r; });
  const first = closes(h, TX, '1m');
  while (!h.extra.actionsAsked.length) await new Promise((r) => setTimeout(r, 1));
  h.extra.rolls = { [TX]: [{ tradingDay: '2026-12-17', spread: 70 }] };
  h.announce('2026-12-17', { ...futures('2026-12-17'), history: 1 });
  release();
  await first;
  assert.deepEqual(await closes(h, TX, '1m'), [1070]);
  h.center.stop();
});

test('伺服器推來一檔剛查到的商品資料（美股的清單留在伺服器）：名稱、小數位數馬上用得到，搜尋也找得到；再推一次是換掉', async (t) => {
  const h = await open(t, '2026-12-23T10:00:00');
  const us = { ...info('US:SPY', 'etf'), name: '虛構基金', priceDecimals: 4 };
  assert.equal(h.center.info('US:SPY'), undefined);
  const drawn: string[] = [];
  const stop = h.center.watch(['US:SPY'], (changed) => drawn.push(...changed));
  await new Promise((r) => setTimeout(r, 5));
  drawn.length = 0;
  h.receive({ type: 'instrument', instrument: us });
  assert.deepEqual(h.center.info('US:SPY'), us);
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(drawn, ['US:SPY'], '正在畫的那一列重畫');
  stop();
  assert.deepEqual(h.center.search('spy').map((i) => i.instrument), ['US:SPY']);
  assert.equal(h.center.resolve('spy'), 'US:SPY');
  h.receive({ type: 'instrument', instrument: { ...us, name: '虛構新名' } });
  assert.deepEqual(h.center.instruments().map((i) => i.name), [TW, TX, '虛構新名']);
  assert.deepEqual(h.center.search('新名').map((i) => i.instrument), ['US:SPY']);
  // 重拿清單在路上時推來的：舊的那一份裡沒有它，也不會不見；之後才送出的那一份照伺服器的
  let release!: () => void;
  h.gate.instruments = new Promise((r) => { release = r; });
  const before = h.loads.instruments;
  h.receive({ type: 'tradingDay', tradingDay: '2026-12-24' });
  await new Promise((r) => setTimeout(r, 5));
  h.receive({ type: 'instrument', instrument: { ...us, name: '路上推來的' } });
  release();
  h.gate.instruments = undefined;
  while (h.loads.instruments === before) await new Promise((r) => setTimeout(r, 1));
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(h.center.info('US:SPY')?.name, '路上推來的');
  assert.deepEqual(h.center.search('路上').map((i) => i.instrument), ['US:SPY']);
  h.receive({ type: 'tradingDay', tradingDay: '2026-12-25' });
  while (h.loads.instruments === before + 1) await new Promise((r) => setTimeout(r, 1));
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(h.center.info('US:SPY'), undefined);
});

test('美股夜盤很久沒有成交：伺服器有即時訂閱的照樣算即時、寫夜盤；只有快照的太舊就不算；台股照舊看資料時間', async (t) => {
  const SPY = 'US:SPY';
  const usDay = { market: 'us', tradingDay: '2026-12-23', from: at('2026-12-23T10:00:00'), to: at('2026-12-24T09:05:00'), revision: 0 };
  const h = await open(t, '2026-12-23T13:00:00', '2026-12-23', [futures('2026-12-23'), usDay]);
  h.extra.listed = [{ ...info(SPY, 'etf'), priceDecimals: 4 }];
  h.receive({ type: 'instrument', instrument: h.extra.listed[0] });
  const viewer = h.center.watchlist.viewer();
  h.receive({ type: 'watchlist.change', change: { groupsRevision: 1, order: ['g1'], groups: [{ id: 'g1', name: 'g', items: [SPY, TW], revision: 1 }], deleted: [] } });
  viewer.show('g1');
  h.center.setViewing([]);
  h.receive({ type: 'subscribed', streams: [SPY, TW].map((id) => ({ stream: `snapshot|${id}|regular`, generation: 'g', seq: 0 })) });
  h.push(snapshot(SPY, '2026-12-23T10:05:00', '2026-12-23', 101));
  h.push(snapshot(TW, '2026-12-23T10:05:00', '2026-12-23', 102));
  const q = (id = SPY) => { const x = h.center.quote(id)!; return [x.live, x.realtime, x.outside?.now]; };
  h.receive({ type: 'mode', instrument: SPY, mode: 'snapshot' });
  assert.deepEqual(q(), [false, false, '夜盤']);
  h.receive({ type: 'mode', instrument: SPY, mode: 'realtime' });
  assert.deepEqual(q(), [true, true, '夜盤']);
  h.receive({ type: 'mode', instrument: TW, mode: 'realtime' });
  assert.deepEqual(q(TW), [false, true, undefined]);
});

test('斷線期間別台加的美股：重新連上、訂到它時沒有商品資料，重拿一次清單；同一次連線不一直重拿', async (t) => {
  const h = await open(t, '2026-12-23T10:00:00');
  const position = (id: string) => ({ stream: `snapshot|${id}|regular`, generation: 'g', seq: 0 });
  h.receive({ type: 'subscribed', streams: [position(TW)] });
  const before = h.loads.instruments;
  h.extra.listed = [{ ...info('US:SPY', 'etf'), priceDecimals: 4 }];
  await h.reconnect('2026-12-23T10:05:00', '2026-12-23');
  assert.equal(h.center.info('US:SPY'), undefined);
  h.receive({ type: 'subscribed', streams: [position('US:SPY'), position('US:NOPE')] });
  while (h.loads.instruments === before) await new Promise((r) => setTimeout(r, 1));
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(h.center.info('US:SPY')?.priceDecimals, 4);
  h.receive({ type: 'subscribed', streams: [position('US:NOPE')] });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(h.loads.instruments, before + 1);
  // 那一次沒拿到：再訂到時再試
  await h.reconnect('2026-12-23T10:10:00', '2026-12-23');
  h.gate.listDown = true;
  h.receive({ type: 'subscribed', streams: [position('US:NOPE')] });
  while (h.loads.instruments === before + 1) await new Promise((r) => setTimeout(r, 1));
  await new Promise((r) => setTimeout(r, 5));
  h.gate.listDown = false;
  h.receive({ type: 'subscribed', streams: [position('US:NOPE')] });
  while (h.loads.instruments === before + 2) await new Promise((r) => setTimeout(r, 1));
  await new Promise((r) => setTimeout(r, 5));
  // 換了日的重連已經在重拿：不多拿一次
  await h.reconnect('2026-12-24T09:00:00', '2026-12-24');
  h.receive({ type: 'subscribed', streams: [position('US:NOPE')] });
  while (h.loads.instruments === before + 3) await new Promise((r) => setTimeout(r, 1));
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(h.loads.instruments, before + 4);
});

const us = (tradingDay: string): MarketDayInfo => {
  const sessions = marketDays('US').sessions(tradingDay);
  return { market: 'us', tradingDay, from: sessions[0]!.start, to: sessions.at(-1)!.end, revision: 0 };
};

test('加進自選股：手上不認得的先問伺服器有沒有這一檔美股；沒有、連不上各有原因；伺服器沒跑美股時不問', async (t) => {
  const none = await open(t, '2026-12-23T10:30:00');
  assert.deepEqual(await none.center.watchlist.add('g1', 'SPY'), { ok: false, reason: '找不到這個代號' });
  assert.deepEqual(none.searched, []);
  assert.equal(none.center.info('US:SPY'), undefined, '沒跑美股：網址、最近選過的裡有美股也當成沒有這一檔');
  const h = await open(t, '2026-12-23T10:30:00', '2026-12-23', [us('2026-12-23')]);
  assert.equal(h.center.resolve('spy'), undefined);
  const added = h.center.watchlist.add('g1', 'spy');
  while (!h.sent.some((m) => m.type === 'watchlist.command')) await new Promise((r) => setTimeout(r, 1));
  const command = h.sent.find((m) => m.type === 'watchlist.command')!;
  assert.deepEqual(command.command, { op: 'add', groupId: 'g1', instrument: 'US:SPY' });
  h.receive({ type: 'watchlist.result', opId: command.opId, result: { ok: true } });
  assert.deepEqual(await added, { ok: true });
  assert.deepEqual([h.center.resolve('SPY'), h.center.resolve('us:spy')], ['US:SPY', 'US:SPY']);
  // 名稱還沒查到：先有一份暫時的，價格的小數位數是對的；查到之後換掉
  assert.deepEqual([h.center.info('US:SPY')!.name, h.center.info('US:SPY')!.priceDecimals], ['SPY', 4]);
  t.after(h.center.watch(['US:SPY'], () => {}));
  h.push({ type: 'trade', instrument: 'US:SPY', price: 600.25, ts: at('2026-12-23T10:30:00') } as never);
  assert.equal(h.center.quote('US:SPY')!.priceDecimals, 4);
  h.receive({ type: 'instrument', instrument: { ...info('US:SPY', 'etf'), name: '虛構基金', priceDecimals: 4 } });
  assert.equal(h.center.info('US:SPY')!.name, '虛構基金');
  assert.deepEqual(await h.center.watchlist.add('g1', 'NOPE'), { ok: false, reason: '找不到這個代號' });
  h.gate.searchDown = true;
  assert.deepEqual(await h.center.watchlist.add('g1', 'QQQ'), { ok: false, reason: '連不上伺服器，沒有找美股' });
  assert.deepEqual(h.searched, ['?codes=SPY', '?codes=NOPE', '?codes=QQQ']);
});

test('美股的代號和別的市場撞到時，打代號還是別的市場的那一檔；哪一邊先到都一樣', async (t) => {
  const h = await open(t, '2026-12-23T10:30:00', '2026-12-23', [us('2026-12-23')]);
  h.receive({ type: 'instrument', instrument: { ...info('US:A001', 'stock'), priceDecimals: 4 } });
  assert.equal(h.center.resolve('A001'), TW);
  await h.center.serverList.search('A001');
  assert.deepEqual([h.center.serverList.found('A001'), h.center.resolve('A001')], ['US:A001', TW], '搜尋查到過的也不搶');
  h.extra.listed = [{ ...info('US:B1', 'stock') }, { ...info('SIM:B1', 'stock') }, { ...info('US:B1', 'stock') },
    info('SIM:IX9', 'index'), { ...info('SIM:B9', 'stock'), symbol: 'IX9' }];
  h.receive({ type: 'tradingDay', tradingDay: '2026-12-23', others: [us('2026-12-23')] });
  while (!h.center.info('SIM:B1')) await new Promise((r) => setTimeout(r, 1));
  assert.deepEqual([h.center.resolve('B1'), h.center.resolve('US:B1')], ['SIM:B1', 'US:B1']);
  h.receive({ type: 'instrument', instrument: { ...info('SIM:X', 'stock'), instrument: 'NEWMARKET:B9', symbol: 'B9' } });
  assert.equal(h.center.resolve('B9'), 'NEWMARKET:B9', '裝置不認得的市場撞到代號，不會丟錯');
  assert.equal(h.center.resolve('IX9'), 'SIM:B9', '台股自己撞到的照舊：畫面上的代號優先');
  h.receive({ type: 'tradingDay', tradingDay: '2026-12-23' });
  assert.deepEqual(h.center.serverList.markets(), [], '伺服器改成沒有跑：不再問');
});

test('伺服器說來源為什麼沒有啟動：連線狀態帶著原因的代碼；之後接回來沒有說就拿掉', async (t) => {
  const h = await open(t, '2026-12-22T10:00:00');
  assert.equal(h.center.connection().sourceBlocked, undefined);
  h.receive({ type: 'hello', protocol: 0, now: at('2026-12-22T10:00:01'), tradingDay: '2026-12-22', source: 'down', market: 'continuous', sourceBlocked: 'VAULT_TAMPERED' });
  assert.deepEqual([h.center.connection().source, h.center.connection().sourceBlocked], ['down', 'VAULT_TAMPERED']);
  await h.reconnect('2026-12-22T10:00:02', '2026-12-22');
  assert.equal(h.center.connection().sourceBlocked, undefined);
});

test('AC-3-1 正在看庫存那一組：WatchlistAccess 的每一個方法都看不到裡面有哪幾檔；行情照訂、主程式照樣換得了上一檔下一檔；裝置要留哪幾檔也不含它', async (t) => {
  const kept: InstrumentId[][] = [];
  const h = await open(t, '2026-12-23T10:00:00', undefined, undefined, { boot: async () => undefined, saveBoot: async () => {}, get: async () => undefined, put: async () => {}, touch: async () => {}, evict: async (ids: Iterable<InstrumentId>) => { kept.push([...ids]); } });
  const { center, sent } = h;
  const { hostOf } = await import('../src/data/center.ts');
  const secret = ['SIM:9191', 'SIM:9192'] as const;
  await hostOf(center).autoGroups.start([{ module: 'test.held', id: 'held', title: '測試', panel: 'held', private: true }], async () => (ctx) => { ctx.setItems(secret); return { dispose() {} }; }, () => ({}) as never);
  const id = 'auto:test.held/held';
  const w = center.watchlist;
  w.setCurrent(id);
  const viewer = w.viewer();
  viewer.show(id);
  assert.match(JSON.stringify(sent), /"subscribe","purpose":"watchlist","instruments":\["SIM:9191","SIM:9192"\]/);
  // 別的模組硬報一個順序也不算
  w.setShownOrder(id, ['SIM:9191']);
  const seen = JSON.stringify([w.groups(), w.autoGroups(), w.shownOrder(), w.current(), w.note('SIM:9191') ?? null, w.notRealtime(id) ?? null, w.alwaysOver() ?? null]);
  assert.doesNotMatch(seen, /919[12]/);
  assert.deepEqual(hostOf(center).switchOrder(), { ids: secret, secret: true });
  assert.deepEqual(await w.addItems(id, ['SIM:9191']), { ok: false, reason: 'autoGroup' });
  assert.match(JSON.stringify(sent.filter((m) => m.type === 'watchlist.viewing').at(-1)), /9191/, '即時名額照樣申請');
  // 拿日 K 之後清快取：留哪幾檔的名單裡沒有它們
  await center.series(TW, '1d', false);
  await new Promise((r) => setTimeout(r, 5));
  assert.ok(kept.length > 0);
  assert.doesNotMatch(JSON.stringify(kept), /919[12]/);
  // 模組拿到的就是整個資料中心：從它身上每一個看得到的東西都找不到
  for (const name of [...Object.keys(center), ...Object.getOwnPropertyNames(Object.getPrototypeOf(center))]) assert.doesNotMatch(name, /autoGroups|switchOrder/);
  viewer.dispose();
});

test('AC-3-2 只是滑過的日 K 不存進裝置（自選股裡的才存）；點開時從記憶體存，不重抓；正在滑過載入時點開也存', async (t) => {
  const put: { instrument: InstrumentId; bytes: ArrayBuffer }[] = [];
  const cache = { boot: async () => undefined, saveBoot: async () => {}, get: async () => undefined, put: async (e: typeof put[number]) => { put.push(e); }, touch: async () => {}, evict: async () => {}, putActions: async () => {} };
  const { center } = await open(t, '2026-12-23T10:00:00', undefined, undefined, cache);
  const wait = () => new Promise((r) => setTimeout(r, 10));
  assert.equal(center.watchlist.groups().some((g) => g.items.includes(TW)), false, '這一檔不在自選股');
  center.preload(TW);
  await wait();
  assert.deepEqual(put, []);
  assert.equal((await center.series(TW, '1d', false)).origin, 'memory');
  assert.deepEqual(put.map((e) => e.instrument), [TW]);
  await center.series(TW, '1d', false);
  center.preload(TW);
  await wait();
  assert.equal(put.length, 1, '存過的不重存');
  // 還在載入時就點開
  const other = await open(t, '2026-12-23T10:00:00', undefined, undefined, cache);
  other.center.preload(TW);
  await other.center.series(TW, '1d', false);
  assert.equal(put.length, 2);
  // 一般自選股裡的，滑過就存（下次打開先有得畫）
  const { hostOf } = await import('../src/data/center.ts');
  const listed = await open(t, '2026-12-23T10:00:00', undefined, undefined, cache);
  await hostOf(listed.center).autoGroups.start([{ module: 'test.recent', id: 'recent', title: '測試' }], async () => (ctx) => { ctx.setItems([TW]); return { dispose() {} }; }, () => ({}) as never);
  listed.center.preload(TW);
  await wait();
  assert.equal(put.length, 3);
});

test('一般的自動群組：換上一檔、下一檔照畫面上的順序，不當成 private', async (t) => {
  const { center } = await open(t, '2026-12-23T10:00:00');
  const { hostOf } = await import('../src/data/center.ts');
  await hostOf(center).autoGroups.start([{ module: 'test.recent', id: 'recent', title: '測試' }], async () => (ctx) => { ctx.setItems(['SIM:9191', 'SIM:9192']); return { dispose() {} }; }, () => ({}) as never);
  const id = 'auto:test.recent/recent';
  center.watchlist.setCurrent(id);
  center.watchlist.setShownOrder(id, ['SIM:9192', 'SIM:9191']);
  assert.deepEqual(hostOf(center).switchOrder(), { ids: ['SIM:9192', 'SIM:9191'], secret: false });
});

test('庫存：只交給第一個登記的，別的拿不走；算損益的報價用真的成交，不用試撮、今天還沒成交的只有參考價', async (t) => {
  const s = await open(t, '2026-12-02 09:30:00');
  const got: unknown[] = [];
  const send = s.center.takeHoldings((state) => { got.push(state); });
  assert.throws(() => s.center.takeHoldings(() => {}));
  s.receive({ type: 'holdings', state: null });
  assert.deepEqual(got, [null]);
  send({ type: 'holdings.refresh' });
  assert.equal(s.sent.at(-1)!.type, 'holdings.refresh');
  assert.equal(s.center.tradedQuote('SIM:A009'), undefined);
  s.push(snapshot(TW, '2026-12-02 09:29:00', '2026-12-02', 105));
  assert.deepEqual(s.center.tradedQuote(TW), { tradingDay: '2026-12-02', priceDecimals: 0, last: 105, referencePrice: 100 });
  s.push({ ...snapshot(TW, '2026-12-02 09:29:30', '2026-12-02', 105), trialPrice: 110 } as Snapshot);
  assert.equal(s.center.quote(TW)?.last, 110);
  assert.equal(s.center.tradedQuote(TW)?.last, 105);
  s.push({ ...snapshot(TW, '2026-12-02 09:29:40', '2026-12-02'), last: 99 });
  assert.equal(s.center.tradedQuote(TW)?.last, undefined, '有的來源沒成交時也給前一天的價格');
});

test('日 K 只有最近幾個月的原因（美股第 4 段）：跟著日 K 給圖，分 K 沒有；伺服器補好之後重拿就不見', async (t) => {
  const h = await open(t, '2026-12-17T16:00:00');
  h.extra.note = 'noKey';
  assert.equal((await h.center.series(TX, '1d', true)).history?.note, 'noKey');
  assert.equal((await h.center.series(TX, '1w', false)).history?.note, 'noKey', '從記憶體拿的也有');
  assert.equal((await h.center.series(TX, '5m', false)).history?.note, undefined);
  h.extra.note = undefined;
  h.announce('2026-12-17', { ...futures('2026-12-17'), history: 1 });
  assert.equal((await h.center.series(TX, '1d', true)).history?.note, undefined);
  h.center.stop();
});

test('交易分析的三種訊息原樣交給帳務的入口，只能登記一次；畫線的入口只送畫線的', async (t) => {
  const h = await open(t, '2026-12-23T10:00:00');
  const heard: unknown[] = [];
  const send = h.center.takeAnalysis((m) => { heard.push(m); });
  assert.throws(() => h.center.takeAnalysis(() => {}), /已經有人收了/);
  const messages = [{ type: 'analysis', state: null }, { type: 'analysis.reply', id: 1, reply: { ok: false, code: 'busy' } }, { type: 'analysis.result', opId: 'a', result: { ok: true } }];
  for (const m of messages) h.receive(m);
  assert.deepEqual(heard, messages);
  const command = { type: 'analysis.command', opId: 'a', command: { op: 'mark', instrument: TW, mark: null } } as const;
  const before = h.sent.length;
  assert.equal(h.center.drawings().send(command as never), false);
  assert.equal(h.sent.length, before);
  assert.equal(send(command), true);
  assert.deepEqual(h.sent.slice(before), [command]);
  assert.equal(h.center.drawings().send({ type: 'drawing.command', opId: 'b', command: { op: 'delete', id: 'x' } }), true);
});
