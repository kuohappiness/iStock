// 美股送裝置的量（docs/tasks/us-stocks.md 第 1 段第 6、10 點）：整個市場的清單留在伺服器、只查有人要的那幾檔、盤外的快照只在換段時刷新、
// 買賣價先合併再送裝置。前半只測合併與清單那兩塊，後半在核心裡跑（support/us-core.ts）。
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { marketDays, microsToLocalText } from '@istock/model';
import type { Book, Micros, Trade } from '@istock/sdk';
import { createBookGate } from '../src/core/book-gate.ts';
import { CATALOG_SEARCH_LIMIT, createCatalog } from '../src/core/catalog.ts';
import { backupSlots, refreshSlots } from '../src/core/snapshots.ts';
import { at, deal, et, ny, startUs, TW, US, usd } from './support/us-core.ts';
import { openTestStorage, tempDir } from './harness.ts';

const SECOND = 1_000_000;
const quote = (instrument: string, ts: Micros, price: number, extra: Partial<Book> = {}): Book => ({ type: 'book', v: 0, instrument, source: 'fake', ts, bids: [{ price, size: 1 }], asks: [{ price: price + 100, size: 1 }], ...extra });

// ---- 買賣價合併 ----

function gate(rate: number | 'any' = 4) {
  const sent: [string, number, number][] = [];
  let now = 0;
  const g = createBookGate({ perSecond: () => (rate === 'any' ? undefined : rate), publish: (b) => { sent.push([b.instrument, b.bids[0]!.price!, now]); }, now: () => now });
  return { g, sent, set(ts: number) { now = ts; }, offer(price: number, instrument = 'A', extra: Partial<Book> = {}) { g.offer(quote(instrument, now, price, extra)); } };
}

test('買賣價合併：每檔每秒最多 4 次、間隔 0.25 秒，中間的只留最新；停下來時最後一筆在下一次 flush 送出、只送一次', () => {
  const h = gate();
  h.offer(1); h.offer(2); h.offer(3);
  assert.deepEqual(h.sent, [['A', 1, 0]], '第一筆馬上送');
  h.set(249_999); h.g.flush();
  assert.equal(h.sent.length, 1, '還沒滿 0.25 秒');
  h.set(250_000); h.g.flush();
  assert.deepEqual(h.sent.slice(1), [['A', 3, 250_000]], '中間的 2 不送');
  h.set(400_000); h.offer(3);
  assert.equal(h.sent.length, 2, 'flush 送的也算一次：還要等 0.25 秒');
  h.g.drop(() => true);
  h.set(900_000); h.g.flush();
  assert.equal(h.sent.length, 2, '送過的、丟掉的不再送');
  h.offer(4);
  assert.deepEqual(h.sent.at(-1), ['A', 4, 900_000], '隔很久才來的馬上送');
  // 還有一筆在等的時候，時間到了來一筆更新的：送新的，舊的不再補送
  h.offer(5); h.set(1_150_000); h.offer(6); h.g.flush(); h.set(2_000_000); h.g.flush();
  assert.deepEqual(h.sent.slice(3).map((s) => s[1]), [6]);
  h.offer(7); h.offer(8);
  for (const ts of [2_250_000, 2_600_000, 3_000_000]) { h.set(ts); h.g.flush(); }
  assert.deepEqual(h.sent.slice(4).map((s) => s[1]), [7, 8], '最後一筆只送一次');
});

test('買賣價合併：每檔、每個 session 各算各的；沒寫上限的市場每一筆照送；時鐘往回調的馬上送；換世代時還沒送的丟掉', () => {
  const h = gate();
  h.offer(1); h.offer(2, 'B'); h.offer(3, 'A', { session: 'oddlot' });
  assert.deepEqual(h.sent.map((s) => s[1]), [1, 2, 3]);
  h.offer(4); h.offer(5, 'B');
  h.g.drop((id) => id === 'A');
  h.set(SECOND); h.g.flush();
  assert.deepEqual(h.sent.slice(3).map((s) => s[1]), [5], 'A 還沒送的那一筆丟掉，B 的照送');
  h.set(500_000); h.offer(6);
  h.set(400_000); h.offer(7, 'B');
  assert.deepEqual(h.sent.slice(4).map((s) => s[1]), [6, 7]);
  const free = gate('any');
  for (let i = 0; i < 130; i++) free.offer(i);
  free.g.flush();
  assert.equal(free.sent.length, 130);
});

// ---- 整個市場的清單 ----

async function catalogOf(t: TestContext, symbols: string[], dir = tempDir(t)) {
  const storage = await openTestStorage({ dir });
  let now = 0;
  const state = { symbols, asked: 0, fail: false };
  const catalog = createCatalog({
    venue: 'US', storage, systemNow: () => now,
    query: async () => { state.asked++; return state.fail ? { ok: false, reason: 'failed' } : { ok: true, value: state.symbols.map((symbol) => ({ symbol, exchange: `X${symbol}` })) }; },
  });
  return { catalog, storage, state, dir, pass(ms: number) { now += ms * 1000; } };
}
const known = (names: Record<string, string>) => new Map(Object.entries(names).map(([id, name]) => [id, { name } as never]));

test('清單的搜尋：代號一樣 > 代號開頭 > 名稱開頭 > 名稱包含，同一級短的在前再照字母；大小寫、全形不分；最多 20 檔', async (t) => {
  const { catalog } = await catalogOf(t, ['SPYG', 'BB', 'SPY', 'SPYAA', 'SPXL', 'SPYD', 'AA', 'A', 'BRK.B', 'ZZSPY']);
  await catalog.refresh('2026-12-02');
  const names = known({ 'US:AA': '虛構 spy', 'US:BB': 'Spy 虛構' });
  assert.deepEqual(catalog.search('spy', names), ['US:SPY', 'US:SPYD', 'US:SPYG', 'US:SPYAA', 'US:BB', 'US:AA'], '代號中間有的不算');
  assert.deepEqual(catalog.search(' ｓｐｙ ', names), catalog.search('SPY', names));
  assert.deepEqual(catalog.search('brk.b', new Map()), ['US:BRK.B']);
  assert.deepEqual(catalog.search('  ', new Map()), []);
  assert.deepEqual(catalog.search('QQQ', new Map()), []);
  assert.deepEqual(catalog.search('虛構', new Map()), [], '還沒查過商品資料的沒有名稱可以找');
  assert.deepEqual(catalog.find(['bb', 'SPYX', ' ｓｐｙ ', 'SPY', 'SP', '', 'brk.b']), ['US:BB', 'US:SPY', 'US:BRK.B'], '一次問幾個代號：完全一樣的才算，重複的只回一次');
  const many = await catalogOf(t, Array.from({ length: 30 }, (_, i) => `M${String.fromCharCode(65 + i % 26)}${i < 26 ? '' : 'X'}`));
  await many.catalog.refresh('2026-12-02');
  assert.equal(many.catalog.search('M', new Map()).length, CATALOG_SEARCH_LIMIT);
});

test('清單：代號寫法不對的不收；一個交易日問一次、查不到或回空的留著手上的、隔 5、10、20、30 分鐘再問，問到之後從頭算；重開先用存著的', async (t) => {
  const a = await catalogOf(t, ['SPY', 'bad symbol', 'QQQ']);
  await a.catalog.refresh('2026-12-02');
  assert.equal(a.catalog.size, 2);
  assert.equal(a.catalog.exchange('US:QQQ'), 'XQQQ');
  assert.equal(a.catalog.exchange('US:NOPE'), undefined);
  assert.equal(a.catalog.refresh('2026-12-02'), undefined, '今天問過了');
  a.pass(5 * 60_000);
  assert.equal(a.catalog.refresh('2026-12-02'), undefined);
  a.state.fail = true;
  await a.catalog.refresh('2026-12-03');
  for (const minutes of [5, 10, 20, 30, 30]) {
    a.pass(minutes * 60_000 - 1);
    assert.equal(a.catalog.refresh('2026-12-03'), undefined, `還沒滿 ${minutes} 分鐘`);
    a.pass(1);
    a.state.fail = !a.state.fail; a.state.symbols = []; // 查不到與回空輪流
    await a.catalog.refresh('2026-12-03');
  }
  assert.deepEqual([a.catalog.size, a.state.asked], [2, 7], '回空的不換掉手上的');
  a.pass(30 * 60_000);
  a.state.fail = false; a.state.symbols = ['SPY'];
  await a.catalog.refresh('2026-12-03');
  assert.deepEqual([a.catalog.size, a.catalog.exchange('US:QQQ')], [1, undefined], '下市的拿掉');
  a.state.fail = true;
  await a.catalog.refresh('2026-12-04');
  a.pass(5 * 60_000);
  a.state.fail = false;
  await a.catalog.refresh('2026-12-04');
  await a.catalog.refresh('2026-12-03');
  assert.equal(a.state.asked, 11);
  await a.storage.close();
  const b = await catalogOf(t, ['SPY', 'NEW'], a.dir);
  await b.catalog.load();
  assert.deepEqual([b.catalog.size, b.catalog.exchange('US:SPY')], [1, 'XSPY']);
  assert.equal(b.catalog.refresh('2026-12-03'), undefined, '同一個交易日重開不再問');
  await b.catalog.refresh('2026-12-04');
  assert.equal(b.catalog.size, 2);
  assert.deepEqual(b.catalog.provisional('US:NEW'), { type: 'instrument', v: 0, source: 'core', ts: 0, instrument: 'US:NEW', symbol: 'NEW', venue: 'US', name: 'NEW', kind: 'stock', currency: 'USD', priceDecimals: 4, lotSize: 1, tickRule: 'us-stock' });
  assert.equal(b.catalog.provisional('US:NOPE'), undefined);
});

// ---- 快照的次數 ----

test('盤外的快照每一段只刷新一次、收盤後再一次，一天 17 次；提早收盤那天照提早的時刻', () => {
  const list = (slots: Micros[]) => slots.map(et);
  const slots = list(refreshSlots('US', '2026-12-02'));
  assert.deepEqual(slots, ['12-01T21:05', '12-02T04:05', ...['09:15', '09:35', '10:05', '10:35', '11:05', '11:35', '12:05', '12:35', '13:05', '13:35', '14:05', '14:35', '15:05', '15:35'].map((h) => `12-02T${h}`), '12-02T16:05'].sort());
  const early = list(refreshSlots('US', '2026-12-24'));
  assert.deepEqual([early[0], early[1], early.at(-1)], ['12-23T21:05', '12-24T04:05', '12-24T13:05']);
  assert.ok(early.length < slots.length);
  assert.deepEqual(list(backupSlots('US', '2026-12-02')), ['12-02T16:45', '12-02T17:15', '12-02T18:15', '12-02T19:15', '12-02T20:15'], '補查從正規盤收盤起算、在換日之前');
  assert.equal(marketDays('US').sessions('2026-12-02').length, 4);
});

// ---- 在核心裡 ----

const detailsOf = (h: { asked: { details: string[][] } }) => h.asked.details.map((ids) => ids.join(','));

test('清單留在伺服器：美股一萬檔也不進商品清單，只查有人要的那幾檔；打字找得到還沒查過的（名稱先寫代號），加進自選股後查商品資料、推給裝置、快照跟著有', async (t) => {
  const others = Array.from({ length: 10_000 }, (_, i) => `Q${[...i.toString().padStart(4, '0')].map((d) => String.fromCharCode(65 + Number(d))).join('')}`.slice(0, 5));
  const h = await startUs(t, '2026-12-02T10:00:00', { viewing: [TW], listed: false, setup(s) { s.catalog = ['SPY', 'NEW', ...new Set(others)]; s.listed = [TW, US, 'US:NEW']; s.snapshot = () => ({}); } });
  await h.go('2026-12-02T10:00:05');
  await h.until(() => h.core.search('SPY').length > 0);
  assert.deepEqual(h.core.instrumentList().map((i) => i.instrument), [TW]);
  assert.deepEqual([h.asked.details, h.asked.catalogs.length], [[], 1], '沒有人要的不查');
  assert.deepEqual(h.core.search('spy').map((i) => [i.instrument, i.name]), [[US, 'SPY']]);
  assert.equal(h.core.search('Q').length, 20);
  assert.equal(h.core.instrument(US)?.name, 'SPY');
  assert.equal(h.core.instrument('US:NOPE'), undefined);
  h.asked.snapshots.length = 0;
  h.core.setDemand('d2', 'watchlist', [US]);
  await h.go('2026-12-02T10:00:06');
  await h.until(() => h.core.snapshots.get(US) !== undefined);
  assert.deepEqual(detailsOf(h), [US]);
  assert.deepEqual(h.core.instrument(US)?.name, '虛構SPY');
  assert.deepEqual(h.core.instrumentList().map((i) => i.instrument).sort(), [TW, US].sort());
  assert.deepEqual(h.told.filter(([key]) => key.startsWith('instrument|')).map(([key, m]) => [key, (m as { instrument: { name: string } }).instrument.name]), [[`instrument|${US}`, '虛構SPY']]);
  await h.until(() => h.asked.snapshots.some((s) => s.includes('US:')));
  assert.deepEqual(h.asked.snapshots.map((s) => s.split(' ')[1]).filter((ids) => ids?.includes('US:')), [US], '快照只查新的那一檔');
  h.core.setDemand('d3', 'viewing', ['US:NEW']);
  h.core.setDemand('d4', 'viewing', ['US:NEW']); // 兩台都在看：只查一次
  await h.go('2026-12-02T10:00:07');
  await h.until(() => h.core.instrument('US:NEW')?.name === '虛構NEW');
  assert.deepEqual(detailsOf(h), [US, 'US:NEW'], '查過的不再查');
  assert.deepEqual(h.asked.exchanges, ['NYSE', 'NYSE'], '帶著清單裡的交易所');
  h.asked.snapshots.length = 0;
  await h.walkTo('2026-12-02T10:40:00');
  assert.ok(h.asked.snapshots.includes('12-02T23:35 US:NEW,US:SPY'), `排定的刷新也有新加的那幾檔：${h.asked.snapshots.join('；')}`);
  assert.equal(h.asked.details.length, 2);
  assert.equal(h.asked.catalogs.length, 1);
});

test('美股的清單回空、要的那一檔來源沒有：不算來源出問題，台股的查詢照常', async (t) => {
  const h = await startUs(t, '2026-12-02T10:00:00', { viewing: [TW], listed: false, setup(s) { s.catalog = []; } });
  h.core.setDemand('d2', 'watchlist', ['US:GONE']);
  await h.go('2026-12-02T10:00:05');
  await h.until(() => h.asked.catalogs.length > 0 && h.logs.some((l) => l.startsWith('core.looked-up')));
  await h.go('2026-12-02T10:00:10');
  assert.equal(h.core.status().scheduler?.halted, undefined);
  h.asked.snapshots.length = 0;
  await h.core.snapshots.query([TW]);
  assert.equal(h.asked.snapshots.length, 1);
});

test('商品資料查不到的 30 秒後再試；清單裡有、商品資料回空的 30 分鐘才再試，不擋別檔', async (t) => {
  const h = await startUs(t, '2026-12-02T10:00:00', { viewing: [TW], listed: false, setup(s) { s.catalog = ['SPY', 'GONE']; } });
  await h.go('2026-12-02T10:00:05');
  h.source.listFails = true;
  h.core.setDemand('d2', 'watchlist', [US, 'US:GONE']);
  await h.go('2026-12-02T10:00:06');
  await h.until(() => h.logs.some((l) => l.startsWith('core.lookup-failed')));
  await h.go('2026-12-02T10:00:20');
  assert.equal(h.asked.details.length, 1, '30 秒內不再試');
  h.source.listFails = false;
  await h.walkTo('2026-12-02T10:01:10');
  await h.until(() => h.core.instrument(US)?.name === '虛構SPY');
  assert.deepEqual(detailsOf(h), ['US:GONE,US:SPY', 'US:GONE,US:SPY']);
  await h.walkTo('2026-12-02T10:29:00');
  assert.equal(h.asked.details.length, 2);
  await h.walkTo('2026-12-02T10:33:00');
  await h.until(() => h.asked.details.length > 2);
  assert.deepEqual(detailsOf(h).slice(2), ['US:GONE'], '只再查那一檔');
  assert.equal(h.core.instrument('US:GONE')?.name, 'GONE');
});

test('商品資料還沒查到就收到成交：1 分 K 的成交金額照這個市場的小數位數算', async (t) => {
  const h = await startUs(t, '2026-12-02T10:00:00', { viewing: [TW], listed: false });
  await h.go('2026-12-02T10:00:05');
  await h.until(() => h.core.search('SPY').length > 0);
  h.source.listFails = true;
  h.core.setDemand('d2', 'viewing', [US]);
  await h.go('2026-12-02T10:00:10');
  await h.deal('2026-12-02T10:00:20', 600, { size: 10 });
  assert.deepEqual(h.core.bars.bars(US).map((b) => b.turnover), [6_000]);
  // 連清單都還沒拿到過
  const none = await startUs(t, '2026-12-02T10:00:00', { viewing: [TW, US], listed: false, setup(s) { s.catalogFails = true; s.listed = [TW]; } });
  await none.go('2026-12-02T10:00:05');
  await none.deal('2026-12-02T10:00:20', 600, { size: 10 });
  assert.deepEqual(none.core.bars.bars(US).map((b) => b.turnover), [6_000]);
});

test('商品資料一直查不到：隔 0.5、1、2、4、5、5 分鐘再試；查到之後從頭算', async (t) => {
  const h = await startUs(t, '2026-12-02T10:00:00', { viewing: [TW], listed: false, setup(s) { s.catalog = ['SPY', 'NEW']; s.listed = [TW, US, 'US:NEW']; } });
  await h.go('2026-12-02T10:00:05');
  h.source.listFails = true;
  h.core.setDemand('d2', 'watchlist', [US]);
  /** 走到 seconds 秒後，問過幾次。 */
  const after = async (seconds: number, count: number) => {
    await h.go(microsToLocalText(h.now() + seconds * SECOND, 'US').slice(0, 19));
    if (count > h.logs.filter((l) => l.startsWith('core.lookup-failed')).length) await h.until(() => h.logs.filter((l) => l.startsWith('core.lookup-failed')).length >= count);
    await h.settle();
    assert.equal(h.asked.details.length, count, `${seconds} 秒後`);
  };
  await after(1, 1);
  let count = 1;
  for (const wait of [30, 60, 120, 240, 300, 300]) { await after(wait - 2, count); await after(32, ++count); }
  h.source.listFails = false;
  await h.go(microsToLocalText(h.now() + 330 * SECOND, 'US').slice(0, 19));
  await h.until(() => h.core.instrument(US)?.name === '虛構SPY');
  await h.settle();
  h.source.listFails = true;
  h.core.setDemand('d2', 'watchlist', [US, 'US:NEW']);
  const asked = h.asked.details.length;
  await h.after(5);
  await h.until(() => h.asked.details.length === asked + 1);
  await h.after(75);
  await h.until(() => h.asked.details.length > asked + 1);
});

test('只有一檔沒有參考價的 30 分鐘後另外再查；整個市場都沒有的照重查參考價的節奏，不多查一次', async (t) => {
  const h = await startUs(t, '2026-12-02T10:00:00', { viewing: [TW], setup(s) { s.listed = [TW, US, 'US:NEW']; const { dated } = s; s.dated = (id) => (id === 'US:NEW' ? '2026-12-01' : dated(id)); s.snapshot = (id) => (id === TW ? {} : undefined); } });
  h.core.setDemand('d3', 'viewing', ['US:NEW']);
  await h.go('2026-12-02T10:00:05');
  await h.until(() => h.core.instrument('US:NEW')?.name === '虛構NEW');
  assert.equal(h.core.snapshots.get('US:NEW'), undefined, '前一天的參考價不能用');
  await h.walkTo('2026-12-02T10:29:00');
  const before = h.asked.details.length;
  await h.walkTo('2026-12-02T10:33:00');
  await h.until(() => h.asked.details.length > before);
  assert.deepEqual(detailsOf(h).slice(before), ['US:NEW']);
  // 換日時一起查：一檔停在前一天，不擋別檔的
  await h.go('2026-12-02T21:00:01');
  await h.core.rolled();
  await h.go('2026-12-02T21:00:05');
  assert.deepEqual([h.core.snapshots.get(US)?.tradingDay, h.core.snapshots.get(US)?.referencePrice, h.core.snapshots.get('US:NEW')], ['2026-12-03', usd(600), undefined]);

  const none = await startUs(t, '2026-12-02T10:00:00', { viewing: [TW], setup(s) { const { dated } = s; s.dated = (id) => (id === US ? undefined : dated(id)); } });
  const first = none.asked.details.length;
  for (const [i, when] of ['10:11', '10:22', '10:33'].entries()) {
    await none.go(`2026-12-02T${when}:00`);
    await none.until(() => none.asked.details.length > first + i);
    await none.settle();
  }
  await none.go('2026-12-02T10:34:00');
  assert.equal(none.asked.details.length - first, 3, '隔 10 分鐘各一次');
});

test('重查參考價在路上時剛好查到別檔的：兩邊的參考價都留著', async (t) => {
  let ready = false;
  const h = await startUs(t, '2026-12-02T10:00:00', { viewing: [TW], setup(s) { s.listed = [TW, US, 'US:NEW']; const { dated } = s; s.dated = (id) => (id === US && !ready ? undefined : dated(id)); } });
  await h.walkTo('2026-12-02T10:09:00');
  ready = true;
  const before = h.asked.details.length;
  const open = h.holdList();
  await h.walkTo('2026-12-02T10:11:00');
  await h.until(() => h.asked.details.length > before);
  h.freeList(); // 之後的查詢馬上回，重查參考價的那一次還卡著
  h.core.setDemand('d3', 'viewing', ['US:NEW']);
  await h.go('2026-12-02T10:11:05');
  await h.until(() => h.core.instrument('US:NEW')?.name === '虛構NEW');
  open();
  await h.settle();
  await h.go('2026-12-02T10:11:10');
  for (const id of ['US:NEW', US]) { await h.until(() => h.core.snapshots.get(id)?.referencePrice !== undefined); }
  const after = h.asked.details.length;
  await h.walkTo('2026-12-02T10:45:00');
  assert.equal(h.asked.details.length, after, '兩檔都有今天的參考價了：不用再查');
});

test('重新連上時，還沒送出去的買賣價丟掉，不混進新的一段', async (t) => {
  const h = await startUs(t, '2026-12-02T10:00:00', { viewing: [TW, US] });
  await h.go('2026-12-02T10:00:01');
  const sent: number[] = [];
  const { publish } = h.core.bus;
  h.core.bus.publish = (data) => { if (data.type === 'book' && data.instrument === US) sent.push(data.bids[0]!.price!); return publish.call(h.core.bus, data); };
  h.send(quote(US, h.now(), 1), quote(US, h.now(), 2));
  h.state('reconnecting'); h.state('connected');
  await h.go('2026-12-02T10:00:03');
  assert.deepEqual(sent, [1]);
  h.send(quote(US, h.now(), 3));
  assert.deepEqual(sent, [1, 3]);
});

test('夜盤開始後才標隔天休市、換回前一天時，還沒送出去的買賣價丟掉', async (t) => {
  const h = await startUs(t, '2026-12-02T20:59:50', { viewing: [TW, US] });
  await h.deal('2026-12-02T21:00:01', 600);
  await h.core.rolled();
  await h.go('2026-12-02T21:00:02');
  const sent: number[] = [];
  const { publish } = h.core.bus;
  h.core.bus.publish = (data) => { if (data.type === 'book' && data.instrument === US) sent.push(data.bids[0]!.price!); return publish.call(h.core.bus, data); };
  h.send(quote(US, h.now(), 1), quote(US, h.now(), 2));
  h.calendar.markClosed('US', '2026-12-03');
  await h.core.rolled();
  assert.equal(h.core.status().markets!.us!.tradingDay, '2026-12-02');
  await h.go('2026-12-02T21:00:05');
  assert.deepEqual(sent, [1]);
});

test('一次加很多檔：每次最多查 100 檔，剩的下一個 tick 接著查', async (t) => {
  const ids = Array.from({ length: 150 }, (_, i) => `US:L${String.fromCharCode(65 + Math.floor(i / 26), 65 + (i % 26))}`);
  const h = await startUs(t, '2026-12-02T10:00:00', { viewing: [TW], listed: false, setup(s) { s.listed = [TW, ...ids]; } });
  h.core.setDemand('d2', 'watchlist', ids);
  await h.go('2026-12-02T10:00:05');
  await h.until(() => h.core.instrumentList().length > 1);
  await h.settle();
  await h.go('2026-12-02T10:00:06');
  await h.until(() => h.core.instrumentList().length === 151);
  assert.deepEqual(h.asked.details.map((d) => d.length), [100, 50]);
  await h.go('2026-12-02T21:00:01');
  await h.core.rolled();
  await h.go('2026-12-02T21:00:05');
  await h.until(() => h.asked.details.length >= 4);
  await h.settle();
  assert.deepEqual(h.asked.details.slice(2).map((d) => d.length), [100, 50], '換日時也一樣');
  assert.equal(new Set(h.asked.details.slice(2).flat()).size, 150);
});

test('換日後前 100 檔都還沒有今天的參考價：後面那幾檔照樣問得到；來源換好之後不用再等 30 分鐘', async (t) => {
  const ids = Array.from({ length: 150 }, (_, i) => `US:L${String.fromCharCode(65 + Math.floor(i / 26), 65 + (i % 26))}`);
  const late = new Set([...ids.slice(0, 100), ids[149]!]);
  let ready = false;
  const h = await startUs(t, '2026-12-02T20:50:00', { viewing: [TW], listed: false, setup(s) {
    s.listed = [TW, ...ids]; s.snapshot = (id) => (id === TW ? {} : undefined);
    const { dated } = s; s.dated = (id) => (late.has(id) && !ready ? '2026-12-02' : dated(id));
  } });
  h.core.setDemand('d2', 'watchlist', ids);
  // 150 檔收盤後的回補會排到查詢的次數上限，要時間往前走才輪得到：不等它（beat）
  const to = (text: string) => h.beat(ny(`2026-12-02T${text}`));
  await to('20:51:00');
  await h.until(() => h.core.instrumentList().length === 151);
  await to('20:59:55');
  const before = h.asked.details.length;
  await to('21:00:30');
  const day = (id: string) => h.core.snapshots.get(id)?.tradingDay;
  await h.until(() => day(ids[148]!) === '2026-12-03');
  assert.equal(day(ids[0]!), undefined);
  assert.equal(h.asked.details.slice(before).filter((d) => d.includes(ids[0]!)).length, 1, '前 100 檔不多問一次');
  ready = true;
  await to('21:10:30');
  await h.until(() => day(ids[0]!) === '2026-12-03');
  await to('21:11:30');
  await h.until(() => day(ids[149]!) === '2026-12-03');
});

test('台股換日時清單查不到：手上的整份清單留著，不照有沒有人要拿掉', async (t) => {
  const h = await startUs(t, '2026-12-02T18:58:00', { viewing: [TW], setup(s) { s.listed = [TW, 'SIM:X2', US]; } });
  h.source.listFails = true;
  await h.go('2026-12-02T19:00:01');
  await h.core.rolled();
  assert.equal(h.core.tradingDay, '2026-12-03');
  assert.ok(h.core.instrumentList().some((i) => i.instrument === 'SIM:X2'));
});

test('換日：只重查還有人要的，沒有人要的從商品清單拿掉；整個市場的清單也再問一次', async (t) => {
  const h = await startUs(t, '2026-12-02T19:50:00', { viewing: [TW], setup(s) { s.listed = [TW, US, 'US:NEW']; } });
  h.core.setDemand('d3', 'viewing', ['US:NEW']);
  await h.go('2026-12-02T20:50:00');
  await h.until(() => h.core.instrumentList().length === 3);
  h.core.setDemand('d3', 'viewing', []);
  const before = h.asked.details.length;
  await h.go('2026-12-02T21:00:01');
  await h.core.rolled();
  await h.go('2026-12-02T21:00:05');
  await h.until(() => h.asked.catalogs.length > 1);
  assert.deepEqual(detailsOf(h).slice(before), [US]);
  assert.deepEqual(h.core.instrumentList().map((i) => i.instrument).sort(), [TW, US].sort());
  assert.equal(h.core.instrument('US:NEW')?.name, 'NEW', '清單裡還有：退回暫時的');
  h.core.setDemand('d3', 'viewing', ['US:NEW']);
  await h.go('2026-12-02T21:05:00');
  await h.until(() => h.core.instrument('US:NEW')?.name === '虛構NEW'); // 換日前剛查過的也馬上再查
});

test('查商品資料在路上時換了日：前一天的不用，新的一天自己查', async (t) => {
  const h = await startUs(t, '2026-12-02T19:50:00', { viewing: [TW], setup(s) { s.listed = [TW, US, 'US:NEW']; s.reference = (id) => (id === 'US:NEW' ? usd(50) : usd(600)); } });
  await h.go('2026-12-02T20:59:50');
  const before = h.asked.details.length;
  const open = h.holdList();
  h.core.setDemand('d3', 'viewing', ['US:NEW']);
  await h.go('2026-12-02T20:59:55');
  await h.until(() => h.asked.details.length > before);
  h.freeList();
  await h.go('2026-12-02T21:00:01');
  await h.core.rolled();
  await h.settle();
  const told = () => h.told.filter(([key]) => key === 'instrument|US:NEW').length;
  assert.equal(told(), 0);
  open();
  await h.settle();
  await h.go('2026-12-02T21:00:10');
  assert.equal(told(), 0);
  assert.deepEqual([h.core.snapshots.get('US:NEW')?.tradingDay, h.core.snapshots.get('US:NEW')?.referencePrice], ['2026-12-03', usd(50)]);
});

test('隔天重開，只有到價提醒要的那一檔：查到參考價後，漲跌幅換算成今天的價位', async (t) => {
  const h = await startUs(t, '2026-12-02T10:00:00', { viewing: [TW] });
  assert.ok((await h.alert({ op: 'create', alertId: 'up', instrument: US, condition: 'change.gte', value: 500, daily: true })).ok);
  await h.done();
  await h.core.stop();
  const again = await startUs(t, '2026-12-03T10:00:00', { viewing: [TW], listed: false, dir: h.dir, setup(s) { s.reference = (id) => (id === US ? usd(700) : undefined); } });
  await again.go('2026-12-03T10:00:05');
  await again.until(() => again.core.instrument(US)?.name === '虛構SPY');
  await again.done();
  assert.deepEqual(again.core.alerts.list().map((a) => a.level), [usd(735)]);
});

test('參考價是來源在盤中先送的（比商品資料早到）：查到之後漲跌幅的提醒照它換算，成交碰到就響', async (t) => {
  const h = await startUs(t, '2026-12-02T10:00:00', { viewing: [TW], setup(s) { s.listed = [TW, US, 'US:NEW']; const { dated } = s; s.dated = (id) => (id === 'US:NEW' ? '2026-12-01' : dated(id)); s.snapshot = (id) => (id === TW ? {} : undefined); } });
  h.send({ type: 'instrumentDay', v: 0, source: 'fake', ts: h.now(), instrument: 'US:NEW', tradingDay: '2026-12-02', referencePrice: usd(100) });
  assert.ok((await h.alert({ op: 'create', alertId: 'up', instrument: 'US:NEW', condition: 'change.gte', value: 300, daily: true })).ok);
  await h.go('2026-12-02T10:00:05');
  await h.until(() => h.core.instrument('US:NEW')?.name === '虛構NEW');
  await h.done();
  assert.deepEqual(h.core.alerts.list().map((a) => a.level), [usd(103)]);
  h.set(ny('2026-12-02T10:00:10'));
  h.send(deal('2026-12-02T10:00:10', 104, { instrument: 'US:NEW' }));
  await h.done();
  assert.equal(h.pushed.length, 1);
});

test('來源的商品資料還沒換成今天的、先給了前收：夜盤剛加的那一檔馬上有參考價，提醒換算得出價位；不算來源給的，照樣再問，換好了用它的', async (t) => {
  const h = await startUs(t, '2026-12-01T21:30:00', { viewing: [TW], setup(s) { s.listed = [TW, US, 'US:NEW']; const { dated } = s; s.dated = (id) => (id === 'US:NEW' ? '2026-12-01' : dated(id)); s.snapshot = (id) => (id === TW ? {} : undefined); s.early = (id) => (id === 'US:NEW' ? usd(100) : undefined); } });
  assert.ok((await h.alert({ op: 'create', alertId: 'up', instrument: 'US:NEW', condition: 'change.gte', value: 300, daily: true })).ok);
  await h.go('2026-12-01T21:30:05');
  await h.until(() => h.core.instrument('US:NEW')?.name === '虛構NEW');
  await h.done();
  const now = () => [h.core.snapshots.get('US:NEW')?.referencePrice, h.core.alerts.list()[0]!.level, h.pushed.length];
  assert.deepEqual(now(), [usd(100), usd(103), 0]);
  h.set(ny('2026-12-01T21:30:10'));
  h.send(deal('2026-12-01T21:30:10', 101, { instrument: 'US:NEW' }));
  assert.equal(h.core.snapshots.get('US:NEW')?.last, usd(101), '成交進得了快照');
  // 30 分鐘後再問：來源換好了（那天配股，和前收不一樣）
  const before = h.asked.details.length;
  h.source.dated = () => '2026-12-02';
  h.source.reference = () => usd(98);
  await h.go('2026-12-01T22:01:00');
  await h.until(() => h.asked.details.length > before);
  await h.settle();
  await h.done();
  assert.deepEqual([detailsOf(h).slice(before), now()], [['US:NEW'], [usd(98), usd(100.94), 0]], '換算之前就已經超過新的價位：要先離開再回來才響');
  await h.go('2026-12-01T22:40:00');
  assert.equal(h.asked.details.length, before + 1, '有來源給的了就不再問');
});

test('換日時來源還沒換、先給了前收：用它給的，不用自己帶過來的收盤；它沒給的才用自己的，前一天給過的不留到今天', async (t) => {
  for (const [given, wanted] of [[611, 611], [undefined, 610]] as const) {
    let early: number | undefined = 599;
    const h = await startUs(t, '2026-12-02T15:00:00', { viewing: [TW], setup(s) { s.dated = () => '2026-12-01'; s.early = (id) => (id === US && early !== undefined ? usd(early) : undefined); } });
    assert.equal(h.snap()?.ref, usd(599));
    await h.deal('2026-12-02T15:30:00', 610);
    early = given;
    await h.go('2026-12-02T21:00:01');
    await h.core.rolled();
    await h.settle();
    assert.equal(h.core.status().markets!.us!.tradingDay, '2026-12-03');
    assert.equal(h.snap()?.ref, usd(wanted));
  }
});

test('美股把自己那一份查詢用完：台股照樣查得到；查清單與商品資料也算在它那一份裡，台指期沒有這個上限', async (t) => {
  // 台北 10:30：台股盤中（歷史 K 算次數），美股是夜盤
  const h = await startUs(t, '2026-12-01T21:30:00', { viewing: [TW, US], core: { schedulerLimits: { queryTimeoutMs: 24 * 3600_000, windowCount: 1_000 } } });
  const { scheduler } = h.core;
  const used = scheduler.status().shares!.us!;
  assert.ok(used.bytes >= 2_000_000 + 2_000, `清單與商品資料：${used.bytes}`);
  // 補今天的 1 分 K：從前一個日曆日查起、一天四段，照一檔 675 KB 算（台股的十倍）
  const before = used.bytes;
  await h.deal('2026-12-01T21:32:00', 601);
  for (const when of ['21:32:30', '21:33:30', '21:34:30', '21:36:00']) { await h.go(`2026-12-01T${when}`); await h.settle(); }
  const filled = scheduler.status().shares!.us!;
  assert.ok(filled.history > 0 && filled.bytes - before >= filled.history * 675_000, JSON.stringify(filled));
  const ask = async (market?: string) => {
    const request = { kind: 'history.bar' as const, key: `t${Math.random()}`, estimateBytes: 1, expectData: false, isEmpty: () => false, run: async () => ({ ok: true as const, value: [] }) };
    const got = await (market ? scheduler.market(market) : scheduler).request(request);
    return got.ok ? 'ok' : got.code;
  };
  let sent = filled.history;
  while (await ask('us') === 'ok') sent++;
  assert.equal(sent, 27, '一天 54 次的一半');
  assert.deepEqual([await ask(), await ask('taifex')], ['ok', 'ok']);
  // 流量：預算是 500 MB 的兩成，美股最多四分之一；用完之後台股的快照照查
  const bytes = async (market: string | undefined, estimateBytes: number) => { const got = await (market ? scheduler.market(market) : scheduler).request({ kind: 'snapshot', key: `b${Math.random()}`, estimateBytes, expectData: false, isEmpty: () => false, run: async () => ({ ok: true, value: [] }) }); return got.ok ? 'ok' : got.code; };
  assert.deepEqual([await bytes('us', 25_000_000), await bytes('us', 20_000_000), await bytes('us', 4_000_000), await bytes(undefined, 4_000_000)], ['marketBytes', 'ok', 'marketBytes', 'ok']);
});

test('同一個交易日重開：存著的商品資料與清單直接用，不再問來源；開機後才有人要的另外查', async (t) => {
  const h = await startUs(t, '2026-12-02T10:00:00', { viewing: [TW], setup(s) { s.listed = [TW, US, 'US:NEW']; } });
  await h.storage.flush();
  await h.core.stop();
  const again = await startUs(t, '2026-12-02T10:05:00', { viewing: [TW], dir: h.dir, setup(s) { s.listed = [TW, US, 'US:NEW']; } });
  assert.equal(again.core.instrument(US)?.name, '虛構SPY');
  assert.deepEqual([again.asked.details, again.asked.catalogs], [[], []]);
  assert.deepEqual(again.core.search('NEW').map((i) => i.instrument), ['US:NEW']);
  again.core.setDemand('d3', 'viewing', ['US:NEW']);
  await again.go('2026-12-02T10:05:05');
  await again.until(() => again.core.instrument('US:NEW')?.name === '虛構NEW');
  assert.deepEqual(detailsOf(again), ['US:NEW']);
  assert.equal(again.core.instrument(US)?.name, '虛構SPY');
  // 後來查到的也存起來
  await again.storage.flush();
  await again.core.stop();
  const third = await startUs(t, '2026-12-02T10:10:00', { viewing: [TW, 'US:NEW'], dir: h.dir, setup(s) { s.listed = [TW, US, 'US:NEW']; } });
  assert.deepEqual([third.asked.details, third.core.instrument(US)?.name, third.core.instrument('US:NEW')?.name], [[], '虛構SPY', '虛構NEW']);
});

test('盤外整晚加盤前：全市場的快照只在換段後各刷新一次', async (t) => {
  const h = await startUs(t, '2026-12-01T20:59:00', { viewing: [TW], setup(s) { s.snapshot = () => ({}); } });
  h.asked.snapshots.length = 0;
  await h.walkTo('2026-12-02T09:29:00');
  const times = h.asked.snapshots.filter((s) => s.includes(US)).map((s) => s.split(' ')[0]!);
  // 台北時刻：換日 10:00（美東 21:00）時的一次、10:05、17:05（美東 04:05）、22:15（09:15）
  assert.deepEqual(times.filter((x) => x > '12-02T10:01'), ['12-02T10:05', '12-02T17:05', '12-02T22:15'], '最後一次是正規盤開盤前 15 分鐘的');
});

test('正規盤一秒 130 筆買賣價：裝置每秒最多收到 4 筆，停下來時收到的是最新的一筆；伺服器的快照用每一筆；逐筆成交一筆都不少；台股的買賣價照舊每一筆', async (t) => {
  const h = await startUs(t, '2026-12-02T10:00:00', { viewing: [TW, US], setup(s) { s.snapshot = () => ({}); } });
  await h.go('2026-12-02T10:00:01');
  const books: Book[] = [];
  const trades: Trade[] = [];
  const twBooks: Book[] = [];
  const { publish } = h.core.bus;
  h.core.bus.publish = (data) => {
    if (data.type === 'book') (data.instrument === US ? books : twBooks).push(data);
    if (data.type === 'trade' && data.instrument === US) trades.push(data);
    return publish.call(h.core.bus, data);
  };
  const start = at('2026-12-02T10:00:02');
  const sentAt: number[] = [];
  for (let i = 0; i < 390; i++) {
    const ts = start + Math.floor((i * SECOND) / 130);
    const text = `2026-12-02T10:00:${String(2 + Math.floor(i / 130)).padStart(2, '0')}.${String(Math.floor(((i % 130) * 1000) / 130)).padStart(3, '0')}`;
    h.set(ny(text));
    const seen = books.length;
    h.send(quote(US, ts, usd(600) + i));
    assert.equal(h.core.snapshots.get(US)?.bidPrice, usd(600) + i, '伺服器的快照用每一筆');
    if (i % 3 === 0) h.send(deal(text, 600 + i / 1000));
    if (i % 13 === 0) h.send(quote(TW, ts, 10_000 + i));
    if (i % 13 === 0) await h.core.tick();
    if (books.length > seen) sentAt.push(h.now());
  }
  const before = books.length;
  assert.ok(before >= 8 && before <= 12, `3 秒 ${before} 筆`);
  for (let i = 0; i < sentAt.length; i++) assert.ok(sentAt.filter((s) => s >= sentAt[i]! && s < sentAt[i]! + SECOND).length <= 4);
  await h.go('2026-12-02T10:00:05.500');
  assert.equal(books.at(-1)!.bids[0]!.price, usd(600) + 389, '停下來時送的是最新的');
  assert.ok(books.length - before <= 1);
  assert.equal(trades.length, 130);
  assert.equal(twBooks.length, 30);
});
