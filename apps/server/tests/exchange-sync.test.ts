// P5（docs/tasks/twse-tpex-adapter.md 3.5、3.6）：exchange-sync 把官方的事件與日 K 寫進 market.sqlite；之後的事件只從上次抓到的那天往前 30 天抓；
// 自動排程在 18:00 以後、上次成功早於最近一個已過的 18:00 才跑。
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createSiteClient } from '@istock/adapter-twse-tpex';
import type { Instrument, InstrumentId } from '@istock/sdk';
import { localToMicros } from '@istock/sdk';
import { delistedStocks } from '../src/sources/delisted.ts';
import { eventsSeen, exchangeCommands } from '../src/sources/exchange.ts';
import type { CommandHost } from '../src/server.ts';
import type { Storage } from '../src/storage/storage.ts';
import { openTestStorage, tempDir } from './harness.ts';
import { request, startServer } from './server-harness.ts';

const ID = 'TWSE:000055';
const inst = { type: 'instrument', v: 0, ts: 0, instrument: ID, symbol: '000055', venue: 'TWSE', name: '000055', kind: 'stock', currency: 'TWD', priceDecimals: 2, lotSize: 1000, tickRule: 'TW' } as Instrument;
const fields = ['證券代號', '證券名稱', '成交股數', '成交筆數', '成交金額', '開盤價', '最高價', '最低價', '收盤價'];

async function setup(t: TestContext, clock: { now: number }, list: Instrument[] = [inst], events: [string, string, string?][] = [['115/12/01', '000055']], down: { tpex: boolean; delisted?: { twse?: [string, string, string][]; tpex?: [string, string, string][] } } = { tpex: false }) {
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
      const { twse, tpex } = down.delisted ?? {};
      if (twse && url.includes('suspendListing')) body = twse.map(([Code, Company, DelistingDate]) => ({ DelistingDate, Company, Code }));
      if (tpex && url.includes('deListed')) body = { stat: 'ok', tables: [{ fields: ['股票代號', '公司名稱', '終止上櫃日期'], data: tpex, totalCount: tpex.length }] };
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

type Status = { last: { lastResult: string; delisted: Record<string, number | string>; events: { unknownCodes: number } } };
const unknownOf = async (s: { storage: Storage }) => JSON.parse((await s.storage.getSetting('exchange.eventsUnknown'))!) as Record<string, string>;
const daysOf = async (s: { storage: Storage }, id: string) => (await s.storage.loadCorporateActions(id as InstrumentId)).map((a) => a.tradingDay);

test('下市的：公司行動只認下市以前的，那天起的（代號給了別家）不認；清單與公司行動都不進商品清單', async (t) => {
  const clock = { now: localToMicros('TWSE', '2026-12-04', 19, 0) };
  const list = [inst];
  const s = await setup(t, clock, list, [['115/12/01', '000055'], ['103/01/10', '000066'], ['104/03/03', '000066'], ['104/03/02', '000066'], ['103/03/03', '000066', '--'], ['104/05/05', '000099', '--'], ['103/02/02', '000077'], ['103/02/02', '000088']],
    { tpex: false, delisted: { twse: [['000066', '虛構六', '104/03/02'], ['000099', '虛構九', '100/01/01']], tpex: [['000077', '虛構七', '104-05-06']] } });
  await s.commands['exchange-sync']!({});
  await s.settle();
  const status = await s.commands['exchange-status']!({}) as Status;
  assert.deepEqual([status.last.lastResult, status.last.delisted, status.last.events.unknownCodes], ['ok', { TWSE: 2, TPEX: 1 }, 4]);
  assert.deepEqual([await daysOf(s, 'TWSE:000066'), await daysOf(s, ID)], [['2014-01-10'], ['2026-12-01']]);
  // 000077 只在櫃買下櫃過：證交所的表寫的不是那一家。
  assert.deepEqual([await daysOf(s, 'TWSE:000077'), await daysOf(s, 'TPEX:000077')], [[], []]);
  assert.deepEqual(await unknownOf(s), { 'TWSE:000066': '2015-03-02', 'TWSE:000077': '2014-02-02', 'TWSE:000088': '2014-02-02', 'TWSE:000099': '2015-05-05' });
  const seen = await eventsSeen(s.storage);
  assert.deepEqual([seen.missed('TWSE:000066', '2014-03-03'), seen.missed('TWSE:000066', '2014-03-04'), JSON.parse((await s.storage.getSetting('exchange.eventsUnread'))!)], [true, false, { 'TWSE:000066': ['2014-03-03'] }], '下市以前、價格看不懂的記那一天；下市以後的只算不認得');
  assert.deepEqual(list, [inst]);
  assert.doesNotMatch(JSON.stringify(status), /0000[5-9]/, '狀態只有筆數');
  const asked = s.urls.filter((u) => /suspendListing|deListed/.test(u));
  assert.ok(asked.length === 2 && asked.every((u) => !/0000/.test(u)) && s.urls.indexOf(asked.at(-1)!) < s.urls.findIndex((u) => u.includes('TWT49U')), '先拿清單，各一次，不帶代號');
});

test('下市的清單晚幾天才拿到：之前認不出來的從最早那天重抓一次；之後不再重抓', async (t) => {
  const clock = { now: localToMicros('TWSE', '2026-12-04', 19, 0) };
  const site: Parameters<typeof setup>[4] = { tpex: false };
  const s = await setup(t, clock, [inst], [['103/01/10', '000066']], site);
  const sync = async (day: string) => { s.urls.length = 0; clock.now = localToMicros('TWSE', day, 19, 0); await s.commands['exchange-sync']!({}); await s.settle(); return s.urls.filter((u) => u.includes('TWT49U')).map((u) => /startDate=(\d+)/.exec(u)![1]!); };
  await sync('2026-12-04');
  const first = await s.commands['exchange-status']!({}) as Status;
  assert.deepEqual([first.last.lastResult, first.last.delisted], ['ok', { TWSE: 'FormatError', TPEX: 'FormatError' }], '拿不到清單不算這一次失敗');
  assert.deepEqual(await unknownOf(s), { 'TWSE:000066': '2014-01-10' });
  // 只拿到一邊：還不能認，會認錯市場。
  site.delisted = { twse: [['000066', '虛構六', '104/03/02']] };
  assert.deepEqual(await sync('2026-12-07'), ['20261104']);
  assert.deepEqual(await daysOf(s, 'TWSE:000066'), []);
  site.delisted.tpex = [['000077', '虛構七', '104-05-06']];
  assert.equal((await sync('2026-12-08'))[0], '20140110');
  assert.deepEqual([await daysOf(s, 'TWSE:000066'), await unknownOf(s)], [['2014-01-10'], {}]);
  assert.deepEqual(await sync('2026-12-09'), ['20261108']);
});

test('下市的清單：變短的不換、壞掉的留著上一份；重開從存的讀，內容沒變就是同一份', async (t) => {
  const storage = await openTestStorage({ dir: tempDir(t) });
  let twse: unknown = Array.from({ length: 10 }, (_, i) => ({ DelistingDate: '104/03/02', Company: '虛構', Code: `91${10 + i}` }));
  const client = { state: () => ({ requests: 0, blocks: 0, blockedUntil: 0 }), request: async (site: string) => (site === 'TPEX' ? { stat: 'ok', tables: [{ fields: ['股票代號', '公司名稱', '終止上櫃日期'], data: [['9201', '虛構', '104-03-02']], totalCount: 1 }] } : twse) };
  const stocks = delistedStocks();
  assert.equal(stocks.list(), undefined);
  assert.deepEqual(await stocks.fetch(client, storage), { TWSE: 10, TPEX: 1 });
  const first = stocks.list()!;
  assert.equal(first.size, 11);
  const all = twse as unknown[];
  for (const [body, why] of [[all.slice(0, 9), 'short'], [{}, 'FormatError']] as const) {
    twse = body;
    assert.deepEqual(await stocks.fetch(client, storage), { TWSE: why, TPEX: 1 });
    assert.equal(stocks.list(), first);
  }
  twse = [...all, { DelistingDate: '115/03/02', Company: '虛構', Code: '9199' }];
  assert.deepEqual([(await stocks.fetch(client, storage)).TWSE, stocks.list()!.size], [11, 12]);
  const again = delistedStocks();
  await again.load(storage);
  assert.deepEqual([...again.list()!], [...stocks.list()!]);
  // 剛重開、還沒讀過就抓，又拿不到：留著的是存的那一份。開機時自己會讀，不用等下一次抓。
  twse = {};
  const cold = delistedStocks();
  await cold.fetch(client, storage);
  assert.equal(cold.list()?.size, 12);
  const started = delistedStocks();
  exchangeCommands({ storage, core: { instrumentList: () => [] }, onStop() {} } as unknown as CommandHost, { delisted: started, autoStart: false });
  for (let i = 0; i < 100 && !started.list(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(started.list()?.size, 12);
  await storage.setSetting('exchange.delisted', '{');
  const broken = delistedStocks();
  await broken.load(storage);
  assert.equal(broken.list(), undefined);
});

test('下市的清單不進裝置拿的商品清單與搜尋', async (t) => {
  const client = { now: () => 0, sleep: async () => {}, fetch: async (url: string) => ({ status: 200, text: async () => JSON.stringify(url.includes('suspendListing') ? [{ DelistingDate: '104/03/02', Company: '虛構六', Code: '000066' }]
    : url.includes('deListed') ? { stat: 'ok', tables: [{ fields: ['股票代號', '公司名稱', '終止上櫃日期'], data: [['000077', '虛構七', '104-05-06']], totalCount: 1 }] } : { tables: [{ data: [] }] }) }) };
  const delisted = delistedStocks();
  const s = await startServer(t, { server: { commands: (host) => exchangeCommands(host, { client, delisted, autoStart: false }) } });
  const { cookie } = await s.pair();
  const get = async (path: string) => JSON.parse((await request(s.port, { path, headers: { Host: s.host, Cookie: cookie } })).body.toString()) as { instruments: { instrument: string }[] };
  const before = (await get('/api/instruments')).instruments;
  assert.ok(before.length > 0);
  await delisted.fetch(createSiteClient(client), s.storage);
  assert.equal(delisted.list()!.size, 2);
  assert.deepEqual((await get('/api/instruments')).instruments, before);
  assert.ok(!s.core.instrumentList().some((i) => ['000066', '000077'].includes(i.symbol)));
});
