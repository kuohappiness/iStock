// P5（docs/tasks/twse-tpex-adapter.md 3.5、3.6）：exchange-sync 把官方的事件與日 K 寫進 market.sqlite；之後的事件只從上次抓到的那天往前 30 天抓；
// 自動排程在 18:00 以後、上次成功早於最近一個已過的 18:00 才跑。
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { Instrument } from '@istock/sdk';
import { localToMicros } from '@istock/sdk';
import { eventsSeen, exchangeCommands } from '../src/sources/exchange.ts';
import type { CommandHost } from '../src/server.ts';
import { openTestStorage, tempDir } from './harness.ts';

const ID = 'TWSE:000055';
const inst = { type: 'instrument', v: 0, ts: 0, instrument: ID, symbol: '000055', venue: 'TWSE', name: '000055', kind: 'stock', currency: 'TWD', priceDecimals: 2, lotSize: 1000, tickRule: 'TW' } as Instrument;
const fields = ['證券代號', '證券名稱', '成交股數', '成交筆數', '成交金額', '開盤價', '最高價', '最低價', '收盤價'];

async function setup(t: TestContext, clock: { now: number }, list: Instrument[] = [inst], events: [string, string, string?][] = [['115/12/01', '000055']], down = { tpex: false }) {
  const dir = tempDir(t);
  const storage = await openTestStorage({ dir });
  const stopHooks: (() => Promise<void> | void)[] = [];
  const host = { dataDir: dir, storage, core: { instrumentList: () => list }, log: { info() {}, warn() {} }, onStop(fn: () => Promise<void> | void) { stopHooks.push(fn); } } as unknown as CommandHost;
  const urls: string[] = [];
  const client = {
    now: () => 0,
    sleep: async () => {},
    fetch: async (url: string) => {
      urls.push(url);
      if (down.tpex && !url.includes('twse')) return { status: 500, text: async () => '' };
      let body: unknown = url.includes('twse') ? { stat: '很抱歉，沒有符合條件的資料!' } : { tables: [{ data: [] }] };
      if (url.includes('TWT49U')) {
        // 只回這次查的日期範圍裡的（民國年的日期換成 8 位數比）。
        const q = new URL(url, 'https://x').searchParams;
        const ad = (d: string) => { const [y, m, dd] = d.split('/'); return `${Number(y) + 1911}${m}${dd}`; };
        const rows = events.filter(([d]) => ad(d) >= q.get('startDate')! && ad(d) <= q.get('endDate')!).map(([d, code, price]) => [d, code, '甲', '100.00', price ?? '95.00']);
        if (rows.length) body = { stat: 'OK', data: rows };
      }
      if (url.includes('MI_INDEX') && url.includes('date=20261204')) body = { stat: 'OK', tables: [{ fields, data: [['000055', '甲', '1000', '1', '96000', '96.00', '97.00', '95.00', '96.50']] }] };
      return { status: 200, text: async () => JSON.stringify(body) };
    },
  };
  let tick: (() => void) | undefined;
  const commands = exchangeCommands(host, { client, systemNow: () => clock.now, setTimer: (fn) => { tick = fn; return 1; }, clearTimer: () => {} });
  const settle = async () => { for (let i = 0; i < 200; i++) { if (!((await commands['exchange-status']!({})) as { running: boolean }).running) return; await new Promise((r) => setTimeout(r, 5)); } };
  return { storage, commands, urls, settle, tick: () => tick?.(), stop: async () => { for (const h of stopHooks) await h(); } };
}

test('exchange-sync：官方的事件與日 K 寫進去（來源 exchange）；第二次的事件只從上次那天往前 30 天抓', async (t) => {
  const clock = { now: localToMicros('TWSE', '2026-12-04', 19, 0) };
  const s = await setup(t, clock);
  assert.deepEqual(await s.commands['exchange-sync']!({}), { result: 'started' });
  await s.settle();
  const actions = await s.storage.loadCorporateActions(ID);
  assert.deepEqual(actions.map((a) => [a.tradingDay, a.prevClose, a.referencePrice, a.kind, a.source]), [['2026-12-01', 10_000, 9_500, 'dividend', 'exchange']]);
  const bars = await s.storage.readBars({ instrument: ID, interval: '1d', from: 0, to: Number.MAX_SAFE_INTEGER });
  assert.deepEqual(bars.bars.map((b) => [b.tradingDay, b.close, b.source]), [['2026-12-04', 9_650, 'exchange']]);
  const status = await s.commands['exchange-status']!({}) as { last: { lastResult: string; eventsThrough: string } };
  assert.deepEqual([status.last.lastResult, status.last.eventsThrough], ['ok', '2026-12-04']);
  assert.equal((await eventsSeen(s.storage)).through, '2026-12-04');
  assert.ok(s.urls.some((u) => u.includes('TWT49U') && u.includes('startDate=20030505')), '第一次從最早抓');

  s.urls.length = 0;
  clock.now = localToMicros('TWSE', '2026-12-07', 19, 0);
  await s.commands['exchange-sync']!({});
  await s.settle();
  const eventUrls = s.urls.filter((u) => u.includes('TWT49U'));
  assert.deepEqual(eventUrls.map((u) => /startDate=(\d+)/.exec(u)?.[1]), ['20261104'], '從上次那天往前 30 天');
  assert.ok(!s.urls.some((u) => u.includes('MI_INDEX') && u.includes('date=20261204')), '抓過的日 K 不再抓');
});

test('自動排程：還沒成功過就跑；成功之後同一個 18:00 之前不再跑；過了下一個 18:00 再跑', async (t) => {
  const clock = { now: localToMicros('TWSE', '2026-12-04', 19, 0) };
  const s = await setup(t, clock);
  s.tick();
  await new Promise((r) => setTimeout(r, 20));
  await s.settle();
  const first = s.urls.length;
  assert.ok(first > 0, '還沒成功過就跑');
  clock.now = localToMicros('TWSE', '2026-12-05', 17, 0);
  s.tick();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(s.urls.length, first, '同一個 18:00 之前不再跑');
  clock.now = localToMicros('TWSE', '2026-12-05', 18, 30);
  s.tick();
  await new Promise((r) => setTimeout(r, 20));
  await s.settle();
  assert.ok(s.urls.length > first, '過了下一個 18:00 再跑');
});

test('關機：等跑到一半的那次停好、存下「stopped」才回；之後不再開新的', async (t) => {
  const clock = { now: localToMicros('TWSE', '2026-12-04', 19, 0) };
  const s = await setup(t, clock);
  await s.commands['exchange-sync']!({});
  await s.stop();
  const status = await s.commands['exchange-status']!({}) as { running: boolean; last: { lastResult: string } };
  assert.deepEqual([status.running, status.last.lastResult], [false, 'stopped']);
  assert.deepEqual(await s.commands['exchange-sync']!({}), { result: 'stopping' });
});

test('exchange-audit：只數不是交易所給的事件；官方表最早那天之前的另外算；回的東西裡沒有代號', async (t) => {
  const clock = { now: localToMicros('TWSE', '2026-12-04', 19, 0) };
  const s = await setup(t, clock);
  await s.commands['exchange-sync']!({});
  await s.settle();
  await s.storage.importCorporateActions([
    { type: 'corporateAction', v: 0, instrument: ID, source: 'finlab', ts: 1, tradingDay: '2003-03-03', prevClose: 10_000, referencePrice: 5_000, kind: 'capitalReduction' },
    { type: 'corporateAction', v: 0, instrument: ID, source: 'finlab', ts: 1, tradingDay: '2026-12-07', prevClose: 9_650, referencePrice: 9_000 },
  ]);
  const r = await s.commands['exchange-audit']!({}) as { total: number; beforeTables: number; rest: { prevCloseMatches: number; ratio: Record<string, number> }; bars: Record<string, unknown> };
  assert.deepEqual([r.total, r.beforeTables, r.rest.prevCloseMatches, r.rest.ratio['0.9-0.999']], [2, 1, 1, 1]);
  assert.deepEqual(r.bars, { TWSE: { instruments: 1, withExchangeBars: 1, bySource: { exchange: 1 }, firstExchangeDay: '2026-12-04' } });
  assert.doesNotMatch(JSON.stringify(r), /000055/);
});

test('事件表裡清單沒有的代號，之後清單有了：下一次從那一筆的日期重抓，不只往前 30 天', async (t) => {
  const OTHER = 'TWSE:000066';
  const list = [inst];
  const clock = { now: localToMicros('TWSE', '2026-12-04', 19, 0) };
  const s = await setup(t, clock, list, [['115/12/01', '000055'], ['115/09/15', '000066']]);
  await s.commands['exchange-sync']!({});
  await s.settle();
  assert.deepEqual((await s.storage.loadCorporateActions(OTHER)).length, 0, '清單沒有，先不寫');

  list.push({ ...inst, instrument: OTHER, symbol: '000066', name: '000066' } as Instrument);
  s.urls.length = 0;
  clock.now = localToMicros('TWSE', '2026-12-07', 19, 0);
  await s.commands['exchange-sync']!({});
  await s.settle();
  assert.deepEqual(s.urls.filter((u) => u.includes('TWT49U')).map((u) => /startDate=(\d+)/.exec(u)?.[1]), ['20260915'], '從那一筆的日期起抓');
  assert.deepEqual((await s.storage.loadCorporateActions(OTHER)).map((a) => [a.tradingDay, a.source]), [['2026-09-15', 'exchange']]);
  const status = await s.commands['exchange-status']!({});
  assert.doesNotMatch(JSON.stringify(status), /000066/, '狀態裡沒有代號');

  s.urls.length = 0;
  clock.now = localToMicros('TWSE', '2026-12-08', 19, 0);
  await s.commands['exchange-sync']!({});
  await s.settle();
  assert.deepEqual(s.urls.filter((u) => u.includes('TWT49U')).map((u) => /startDate=(\d+)/.exec(u)?.[1]), ['20261107'], '補到了之後回到往前 30 天');
});

test('exchange-status：存下來的狀態放在 last 底下，欄位撞名蓋不掉即時的 running、counts', async (t) => {
  const clock = { now: localToMicros('TWSE', '2026-12-04', 19, 0) };
  const s = await setup(t, clock);
  await s.storage.setSetting('exchange.status', JSON.stringify({ running: true, counts: 'stale', lastResult: 'ok' }));
  const status = await s.commands['exchange-status']!({}) as { running: boolean; counts: unknown; last: { lastResult: string } };
  assert.deepEqual([status.running, status.counts, status.last.lastResult], [false, null, 'ok']);
});

test('清單外代號的表：還沒有這張表的舊資料庫先從最早抓一次；沒抓完或寫不進去時留著，下次再從那天抓', async (t) => {
  const OTHER = 'TWSE:000066';
  const list = [inst];
  const down = { tpex: false };
  const clock = { now: localToMicros('TWSE', '2026-12-04', 19, 0) };
  const s = await setup(t, clock, list, [['115/12/01', '000055'], ['115/09/15', '000066']], down);
  const eventStarts = () => s.urls.filter((u) => u.includes('TWT49U')).map((u) => /startDate=(\d+)/.exec(u)?.[1]);
  // 這個功能之前就同步過：有「抓到哪天」、沒有清單外代號的表。
  await s.storage.setSetting('exchange.status', JSON.stringify({ lastResult: 'ok', eventsThrough: '2026-12-01' }));
  await s.commands['exchange-sync']!({});
  await s.settle();
  assert.equal(eventStarts()[0], '20030505', '從最早抓一次');

  list.push({ ...inst, instrument: OTHER, symbol: '000066', name: '000066' } as Instrument);
  // 寫不進去：留著。
  const real = s.storage.importCorporateActions.bind(s.storage);
  s.storage.importCorporateActions = async () => { throw new Error('disk'); };
  s.urls.length = 0;
  clock.now = localToMicros('TWSE', '2026-12-07', 19, 0);
  await s.commands['exchange-sync']!({});
  await s.settle();
  assert.deepEqual(eventStarts(), ['20260915']);
  s.storage.importCorporateActions = real;
  // 上櫃那邊沒抓完：也留著。
  down.tpex = true;
  s.urls.length = 0;
  await s.commands['exchange-sync']!({});
  await s.settle();
  assert.deepEqual(eventStarts(), ['20260915'], '寫不進去之後照樣從那天抓');
  down.tpex = false;
  s.urls.length = 0;
  await s.commands['exchange-sync']!({});
  await s.settle();
  assert.deepEqual(eventStarts(), ['20260915'], '沒抓完之後照樣從那天抓');
  assert.deepEqual((await s.storage.loadCorporateActions(OTHER)).map((a) => a.tradingDay), ['2026-09-15']);
  s.urls.length = 0;
  await s.commands['exchange-sync']!({});
  await s.settle();
  assert.deepEqual(eventStarts(), ['20261107'], '補到了之後回到往前 30 天');
});

test('事件表看過哪一天：當天 18:00 以前抓的不算看過當天（還沒公布），舊的紀錄沒寫幾點抓的也一樣；沒抓過、讀不懂的是沒有', async (t) => {
  const s = await setup(t, { now: localToMicros('TWSE', '2026-12-04', 10, 0) });
  assert.equal((await eventsSeen(s.storage)).through, undefined);
  for (const [value, want] of [
    [{ eventsThrough: '2026-12-04', eventsAt: localToMicros('TWSE', '2026-12-04', 17, 59) }, '2026-12-03'],
    [{ eventsThrough: '2026-12-04', eventsAt: localToMicros('TWSE', '2026-12-04', 18, 0) }, '2026-12-04'],
    [{ eventsThrough: '2026-12-04' }, '2026-12-03'],
  ] as const) {
    await s.storage.setSetting('exchange.status', JSON.stringify(value));
    assert.equal((await eventsSeen(s.storage)).through, want);
  }
  await s.storage.setSetting('exchange.status', '{');
  assert.equal((await eventsSeen(s.storage)).through, undefined);
});

test('價格看不懂、清單還沒有的那一檔：那幾天不能當成沒有公司行動；之後看得懂、清單有了就劃掉，沒抓完時留著', async (t) => {
  const clock = { now: localToMicros('TWSE', '2026-12-04', 19, 0) };
  const events: [string, string, string?][] = [['115/12/01', '000055', '95.005'], ['115/12/02', '000066'], ['115/12/03', '000077', '--']];
  const down = { tpex: false };
  const s = await setup(t, clock, [inst], events, down);
  const sync = async () => { await s.commands['exchange-sync']!({}); await s.settle(); const { through, missed } = await eventsSeen(s.storage); return [through, missed(ID, '2026-12-01'), missed(ID, '2026-12-02'), missed('TWSE:000066', '2026-12-01'), missed('TWSE:000066', '2026-12-02'), missed('TWSE:000066', '2026-12-03')]; };
  assert.deepEqual(await sync(), ['2026-12-04', true, false, false, true, true]);
  assert.equal((await eventsSeen(s.storage)).missed('TWSE:000077', '2026-12-03'), true);
  // 沒寫價格的一樣，不管清單有沒有這一檔
  for (const price of ['--', '0.00', '']) {
    events[0]![2] = events[1]![2] = price;
    assert.deepEqual(await sync(), ['2026-12-04', true, false, false, true, true], price);
  }
  events[0]![2] = '95.00';
  down.tpex = true;
  assert.deepEqual((await sync())[1], true, '沒抓完');
  down.tpex = false;
  assert.deepEqual((await sync())[1], false);
  // 30 天以前的不會再抓：留著
  events[0]![2] = '95.005';
  assert.deepEqual((await sync())[1], true);
  clock.now = localToMicros('TWSE', '2027-02-01', 19, 0);
  await sync();
  events.length = 0;
  clock.now = localToMicros('TWSE', '2027-03-10', 19, 0);
  assert.deepEqual((await sync())[1], true);
});
