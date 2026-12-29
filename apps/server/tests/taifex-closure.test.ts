// 台指期第 2 段：真的期貨市場規則（modules/market-taifex）在核心裡跑一整天，日 K 由 1 分 K 合，颱風這類臨時休市標在夜盤開始之後。
// 台股用模擬行情的 SIM 一起跑，看它不受影響。日期：2026-12-01 星期二～12-04 星期五都是交易日，12-07 是下一個星期一。行情是自編的。
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { marketDays } from '@istock/sdk';
import type { Bar, HistoryBarRequest } from '@istock/sdk';
import { createBarSynthesizer } from '../src/core/bars.ts';
import { createCalendar, holidayTables } from '../src/core/calendar.ts';
import { dailyFromMinutes } from '../src/core/daily.ts';
import type { GapRecord } from '../src/storage/market-db.ts';
import type { Storage } from '../src/storage/storage.ts';
import { connectTestAdmin, startServer } from './server-harness.ts';
import { FUTURE as TX, hm, startTwo, time, trade, turn, TW } from './support/two-markets.ts';

type Harness = Awaited<ReturnType<typeof startTwo>>;
/** 來源的快照不回台指期（只看送進來的成交）、歷史 K 是空的；要別的在 setup 改。 */
const start = (t: TestContext, at: string, options: Parameters<typeof startTwo>[2] = {}) => startTwo(t, at, {
  night: TX, ...options,
  setup(s) { s.snapshot = (id) => (id === TX ? undefined : {}); s.history = () => []; options.setup?.(s); },
});

/** 資料庫裡這一檔的 K 棒：開始、收盤價、量、交易日。 */
async function stored(h: Harness, interval: '1m' | '1d' = '1m', live = false) {
  await h.core.rolled(); // 日 K 在背景寫
  await h.storage.flush();
  const read = await h.storage.readBars({ instrument: TX, interval, from: time('2026-11-01T00:00:00'), to: time('2027-01-01T00:00:00'), live });
  return read.bars.map((b) => (interval === '1m' ? [hm(b.start), b.close, b.tradingDay] : [b.tradingDay, b.open, b.high, b.low, b.close, b.volume]));
}
const minute = (text: string, close: number, tradingDay = text.slice(0, 10)): Bar => ({ type: 'bar', v: 0, instrument: TX, source: 'fake', ts: time(text), interval: '1m', start: time(text), tradingDay, open: close, high: close, low: close, close, volume: 1, final: true });
/** 來源的歷史 K：只有問的那一檔是台指期時才有。 */
const history = (...bars: Bar[]) => ({ instrument }: HistoryBarRequest) => (instrument === TX ? bars : []);
const mark = (h: Harness, day: string) => h.calendar.markClosed('TAIFEX', day);
const unmark = (h: Harness, day: string) => h.calendar.unmarkClosed('TAIFEX', day);
const txDay = (h: Harness) => h.core.status().markets!.taifex!.tradingDay;
/** 缺口的歷史 K 回來了，再走一個 tick（日 K 在 tick 裡合）。查詢要先存帳，電腦忙的時候會比走時鐘慢。 */
async function filledGap(h: Harness) { await h.until(() => h.core.bars.pending(TX) === undefined); await h.tick(); }
/** 之後推給畫面的日 K：交易日、收盤價。 */
function pushedDaily(h: Harness) {
  const list: [string, number][] = [];
  const { publish } = h.core.bus;
  h.core.bus.publish = (data) => { if (data.type === 'bar' && data.interval === '1d') list.push([data.tradingDay, data.close]); return publish.call(h.core.bus, data); };
  return list;
}
/** 標記之後，背景改資料庫的那一半做完。 */
async function settled(h: Harness) { await h.core.rolled(); await h.settle(); }

test('一整天：14:59 還是今天、15:00 第一筆就換日，跨午夜算同一天；收盤後日 K 由兩段的 1 分 K 合成一根', async (t) => {
  const h = await start(t, '2026-12-01T14:58:00');
  h.send(trade(TX, '2026-12-01T14:59:00', 9_000)); // 收單時段裡推來的不是成交
  await h.walk('2026-12-01T14:59:59');
  assert.equal(txDay(h), '2026-12-01');
  h.set('2026-12-01T15:00:00.050');
  h.send(trade(TX, '2026-12-01T15:00:00.010', 10_000, 2));
  await h.walk('2026-12-01T15:01:00');
  assert.equal(txDay(h), '2026-12-02');
  await h.walk('2026-12-01T23:59:59');
  h.send(trade(TX, '2026-12-01T23:59:59', 10_300));
  await h.walk('2026-12-02T00:00:01');
  h.send(trade(TX, '2026-12-02T00:00:00', 10_200));
  await h.walk('2026-12-02T04:59:59');
  h.send(trade(TX, '2026-12-02T04:59:59', 9_900));
  await h.walk('2026-12-02T05:00:01');
  h.send(trade(TX, '2026-12-02T05:00:00', 9_950)); // 剛好在收盤那一刻的，併進 04:59
  await h.walk('2026-12-02T08:45:01');
  h.send(trade(TX, '2026-12-02T08:45:00', 10_050));
  await h.walk('2026-12-02T13:45:01');
  h.send(trade(TX, '2026-12-02T13:45:00', 10_100, 3));
  await h.walk('2026-12-02T13:49:59');
  assert.deepEqual(await stored(h, '1d'), [], '還沒收完');
  await h.walk('2026-12-02T13:51:00');
  assert.deepEqual(await stored(h), [
    ['12-01T15:00', 10_000, '2026-12-02'], ['12-01T23:59', 10_300, '2026-12-02'], ['12-02T00:00', 10_200, '2026-12-02'],
    ['12-02T04:59', 9_950, '2026-12-02'], ['12-02T08:45', 10_050, '2026-12-02'], ['12-02T13:44', 10_100, '2026-12-02'],
  ]);
  assert.deepEqual(await stored(h, '1d'), [['2026-12-02', 10_000, 10_300, 9_900, 10_100, 10]]);
  const [daily] = (await h.storage.readBars({ instrument: TX, interval: '1d', from: time('2026-12-02T00:00:00'), to: time('2026-12-03T00:00:00') })).bars;
  assert.equal(daily!.turnover, (10_000 * 2 + 10_300 + 10_200 + 9_900 + 9_950 + 10_050 + 10_100 * 3) * 200, '契約乘數');
  await h.walk('2026-12-02T15:00:01');
  assert.equal(txDay(h), '2026-12-03');
});

test('日 K：夜盤斷過線的那一天，等歷史 K 補好才寫；補不到就不寫，不留少一段的', async (t) => {
  for (const filled of [true, false]) {
    const h = await start(t, '2026-12-01T14:59:00', { viewing: [TW] });
    h.core.setDemand('d2', 'watchlist', [TX]); // 沒有人正在看：盤中不補
    await h.settle();
    await h.walk('2026-12-01T15:00:01');
    h.send(trade(TX, '2026-12-01T15:00:00', 10_000));
    await h.walk('2026-12-01T20:00:00');
    h.state('reconnecting');
    await h.walk('2026-12-01T20:10:00');
    h.state('connected');
    h.send(trade(TX, '2026-12-01T20:10:00', 10_100));
    await h.walk('2026-12-02T13:44:00');
    h.send(trade(TX, '2026-12-02T13:44:00', 10_050));
    const real = [minute('2026-12-01T20:05:00', 10_500), minute('2026-12-01T20:10:00', 10_100)];
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    h.source.historyGate = () => gate;
    h.source.history = history(...(filled ? real : [])); // 來源沒有 20:10 那一分鐘：還沒更新到那裡
    await h.walk('2026-12-02T13:52:00');
    assert.deepEqual(await stored(h, '1d'), [], '還在等歷史 K');
    open();
    await h.walk('2026-12-02T14:10:00');
    if (filled) await filledGap(h);
    assert.deepEqual(await stored(h, '1d'), filled ? [['2026-12-02', 10_000, 10_500, 10_000, 10_050, 4]] : [], String(filled));
    await h.core.stop();
  }
});

test('日 K：收盤後才重開也寫得出來（重開之前收的在資料庫）；寫過之後才補上的歷史 K 會重合', async (t) => {
  const h = await start(t, '2026-12-01T14:59:00');
  await h.walk('2026-12-01T15:00:01');
  h.send(trade(TX, '2026-12-01T15:00:00', 10_000));
  await h.walk('2026-12-02T13:44:30');
  h.send(trade(TX, '2026-12-02T13:44:30', 10_050));
  await h.walk('2026-12-02T13:50:01'); // 最後一根收完要再等 2 秒的寬限
  await h.core.stop();
  let drop!: (gaps: GapRecord[]) => void;
  const again = await start(t, '2026-12-02T14:20:00', {
    dir: h.dir, setup(s) { s.history = history(minute('2026-12-02T13:44:00', 10_050)); },
    wrapStorage: (storage) => Object.assign(Object.create(storage) as Storage, { onDropped(listener: typeof drop) { drop = listener; return () => {}; } }),
  });
  await again.walk('2026-12-02T14:25:00');
  await filledGap(again);
  assert.deepEqual(await stored(again, '1d'), [['2026-12-02', 10_000, 10_050, 10_000, 10_050, 2]]);
  // 佇列滿了丟掉的那一段，歷史 K 補上之後
  again.source.history = history(minute('2026-12-02T09:00:00', 10_400));
  const at = time('2026-12-02T09:00:00');
  drop([{ instrument: TX, interval: '1m', tradingDay: '2026-12-02', from: at, to: at, reason: 'queue' }]);
  await again.walk('2026-12-02T14:30:00');
  await filledGap(again);
  assert.deepEqual(await stored(again, '1d'), [['2026-12-02', 10_000, 10_400, 10_000, 10_050, 3]]);
});

/** 星期三晚上的夜盤收了兩筆（一筆已經存好、一筆還在合），那時候以為是 12 月 3 日的。 */
async function eveningBefore(t: TestContext, options: Parameters<typeof startTwo>[2] = {}) {
  const h = await start(t, '2026-12-02T14:59:00', options);
  await h.walk('2026-12-02T15:00:01');
  h.send(trade(TX, '2026-12-02T15:00:00', 10_000), trade(TW, '2026-12-02T13:29:00', 10_000));
  await h.walk('2026-12-02T21:00:10');
  h.send(trade(TX, '2026-12-02T21:00:10', 10_200, 2));
  assert.equal(txDay(h), '2026-12-03');
  h.asked.history.length = 0;
  return h;
}

test('颱風：夜盤開始之後才標隔天休市，那一晚改算進再下一個交易日，什麼都不清掉；那天晚上沒有夜盤，再隔天的日盤接著合', async (t) => {
  const h = await eveningBefore(t);
  const { revision } = h.core.marketDays()[0]!;
  const streams = [`bar|${TX}|regular|1m`, `bar|${TW}|regular|1m`];
  const generations = () => streams.map((s) => h.core.bus.stream(s)?.generation);
  const [before, twDay] = [generations(), h.core.tradingDay];
  h.told.length = 0;
  mark(h, '2026-12-03');
  // 當場就改好了，不等資料庫
  assert.equal(txDay(h), '2026-12-04');
  assert.deepEqual(h.bars(TX), [['12-02T15:00', 10_000, '2026-12-04'], ['12-02T21:00', 10_200, '2026-12-04']]);
  const { last, open, volume, referencePrice, tradingDay } = h.core.snapshots.get(TX)!;
  assert.deepEqual([last, open, volume, referencePrice, tradingDay], [10_200, 10_000, 3, 10_000, '2026-12-04']);
  await settled(h);
  assert.deepEqual(await stored(h), [['12-02T15:00', 10_000, '2026-12-04']]);
  assert.deepEqual(await stored(h, '1m', true), [['12-02T15:00', 10_000, '2026-12-04']], '即時合成的那一份也改');
  assert.deepEqual(generations().map((g, i) => g === before[i]), [false, true], '只換自己的資料流');
  assert.deepEqual(h.told.filter(([key]) => key === 'tradingDay'), [revision, revision + 1].map((r) => ['tradingDay', {
    tradingDay: twDay, others: [{ market: 'taifex', tradingDay: '2026-12-04', from: time('2026-12-02T15:00:00'), to: time('2026-12-04T13:45:00'), revision: r }],
  }]), '當場先說換到哪一天，資料庫改好再說一次：裝置重新拿清單、快照與改過歸屬的 K 棒');

  h.send(trade(TX, '2026-12-02T21:00:20', 10_250));
  await h.walk('2026-12-03T04:00:00');
  h.send(trade(TX, '2026-12-03T04:00:00', 9_800));
  await h.walk('2026-12-03T15:00:30');
  assert.equal(txDay(h), '2026-12-04', '休市那天 15:00 不換日');
  assert.deepEqual(await stored(h, '1d'), []);
  await h.walk('2026-12-04T08:45:01');
  h.send(trade(TX, '2026-12-04T08:45:00', 10_100));
  await h.walk('2026-12-04T13:52:00');
  assert.deepEqual(await stored(h), [['12-02T15:00', 10_000, '2026-12-04'], ['12-02T21:00', 10_250, '2026-12-04'], ['12-03T04:00', 9_800, '2026-12-04'], ['12-04T08:45', 10_100, '2026-12-04']]);
  assert.deepEqual(await stored(h, '1d'), [['2026-12-04', 10_000, 10_250, 9_800, 10_100, 6]]);
  assert.equal(h.core.bars.pending(TX), undefined);
  assert.equal(h.asked.history.filter((r) => r.instrument === TX).length, 0, '沒有缺，不用查歷史');
  await h.walk('2026-12-04T15:00:01');
  assert.equal(txDay(h), '2026-12-07');
});

test('颱風：凌晨、白天、收盤後才標都一樣；只有夜盤的那一根日 K 刪掉', async (t) => {
  for (const at of ['2026-12-03T03:00:00', '2026-12-03T07:00:00', '2026-12-03T10:00:00', '2026-12-03T14:30:00']) {
    const h = await eveningBefore(t);
    await h.walk(at);
    if (at.includes('T14')) assert.deepEqual((await stored(h, '1d')).map((d) => d[0]), ['2026-12-03'], '以為有開盤，合過一根');
    mark(h, '2026-12-03');
    await settled(h);
    assert.equal(txDay(h), '2026-12-04', at);
    assert.deepEqual(await stored(h, '1d'), [], at);
    assert.deepEqual(await stored(h), [['12-02T15:00', 10_000, '2026-12-04'], ['12-02T21:00', 10_200, '2026-12-04']], at);
    await h.walk('2026-12-04T08:45:01');
    h.send(trade(TX, '2026-12-04T08:45:00', 10_100));
    await h.walk('2026-12-04T13:52:00');
    assert.deepEqual(await stored(h, '1d'), [['2026-12-04', 10_000, 10_200, 10_000, 10_100, 4]], at);
    assert.equal(h.asked.history.filter((r) => r.instrument === TX).length, 0, `${at}：沒有缺，不用查歷史`);
    await h.core.stop();
  }
});

test('颱風：休市那天 15:00 之後才標（已經又換過一次日），那一晚的從歷史 K 補回來', async (t) => {
  const h = await eveningBefore(t);
  await h.walk('2026-12-03T15:30:00');
  assert.equal(txDay(h), '2026-12-04');
  assert.deepEqual(h.bars(TX), []);
  h.source.history = history(minute('2026-12-02T15:00:00', 10_000), minute('2026-12-02T21:00:00', 10_200));
  mark(h, '2026-12-03');
  await settled(h);
  await filledGap(h);
  assert.equal(txDay(h), '2026-12-04');
  assert.deepEqual(await stored(h), [['12-02T15:00', 10_000, '2026-12-04'], ['12-02T21:00', 10_200, '2026-12-04']]);
  assert.deepEqual(await stored(h, '1d'), []);
  await h.walk('2026-12-04T08:45:01');
  h.send(trade(TX, '2026-12-04T08:45:00', 10_100));
  h.source.history = history(minute('2026-12-02T15:00:00', 10_000), minute('2026-12-02T21:00:00', 10_200), minute('2026-12-04T08:45:00', 10_100));
  await h.walk('2026-12-04T13:55:00');
  await filledGap(h);
  assert.deepEqual(h.bars(TX).map((b) => b[2]), ['2026-12-04', '2026-12-04', '2026-12-04']);
  assert.deepEqual((await stored(h, '1d')).map((d) => [d[0], d[1], d[4]]), [['2026-12-04', 10_000, 10_100]]);
});

test('隔天已經收完才想到要標：下一個交易日的日 K 加上那一晚重合，只有夜盤的那一根刪掉', async (t) => {
  const h = await eveningBefore(t);
  await h.walk('2026-12-04T08:45:01');
  h.send(trade(TX, '2026-12-04T08:45:00', 10_100));
  await h.walk('2026-12-04T15:10:00');
  assert.deepEqual((await stored(h, '1d')).map((d) => [d[0], d[1], d[5]]), [['2026-12-03', 10_000, 3], ['2026-12-04', 10_100, 1]]);
  const pushed = pushedDaily(h);
  mark(h, '2026-12-03');
  await settled(h);
  assert.equal(txDay(h), '2026-12-07', '現在這一天不受影響');
  assert.deepEqual(pushed, [['2026-12-04', 10_100]], '重合的推給畫面');
  assert.deepEqual(await stored(h, '1d'), [['2026-12-04', 10_000, 10_200, 10_000, 10_100, 4]]);
});

test('標錯了取消：夜盤中取消，全部改回來；白天取消，以為休市時沒收的那一段記成缺口用歷史 K 補', async (t) => {
  const h = await eveningBefore(t);
  mark(h, '2026-12-03');
  await settled(h);
  unmark(h, '2026-12-03');
  await settled(h);
  assert.equal(txDay(h), '2026-12-03');
  assert.deepEqual(h.bars(TX).map((b) => b[2]), ['2026-12-03', '2026-12-03']);
  assert.deepEqual(await stored(h), [['12-02T15:00', 10_000, '2026-12-03']]);
  assert.equal(h.core.bars.pending(TX), undefined);

  mark(h, '2026-12-03');
  await h.walk('2026-12-03T09:59:00');
  h.send(trade(TX, '2026-12-03T09:59:00', 10_300)); // 以為休市：不收
  await h.walk('2026-12-03T10:00:10');
  h.source.history = history(minute('2026-12-03T09:59:00', 10_300, '2026-12-04'), minute('2026-12-03T10:00:00', 10_400, '2026-12-04')); // 日期寫錯也照核心的
  unmark(h, '2026-12-03');
  h.send(trade(TX, '2026-12-03T10:00:20', 10_400));
  assert.deepEqual([hm(h.core.bars.pending(TX)!.from), hm(h.core.bars.pending(TX)!.to)], ['12-03T08:45', '12-03T10:00']);
  await settled(h);
  await h.walk('2026-12-03T13:52:00');
  await filledGap(h);
  assert.deepEqual(await stored(h), [['12-02T15:00', 10_000, '2026-12-03'], ['12-02T21:00', 10_200, '2026-12-03'], ['12-03T09:59', 10_300, '2026-12-03'], ['12-03T10:00', 10_400, '2026-12-03']]);
  assert.deepEqual(await stored(h, '1d'), [['2026-12-03', 10_000, 10_400, 10_000, 10_400, 5]]);
  await h.walk('2026-12-03T15:00:01');
  assert.equal(txDay(h), '2026-12-04', '照常換日');
});

test('標錯了，那天 15:00 之後才取消：前一晚改回那一天，15:00 起是下一個交易日、從頭補', async (t) => {
  const h = await eveningBefore(t);
  mark(h, '2026-12-03');
  await h.walk('2026-12-03T15:10:00');
  assert.equal(txDay(h), '2026-12-04');
  h.asked.lists.length = 0;
  unmark(h, '2026-12-03');
  await settled(h);
  assert.deepEqual(h.asked.lists, ['12-03T15:10'], '參考價要重新問：存著的那一份 12 月 4 日的，是前一晚以為休市時拿的');
  assert.deepEqual([txDay(h), h.bars(TX), h.core.snapshots.get(TX)!.last], ['2026-12-04', [], undefined], '前一晚的價格不留給新的一天');
  assert.deepEqual((await stored(h)).map((b) => b[2]), ['2026-12-03', '2026-12-03']);
  h.send(trade(TX, '2026-12-03T15:10:10', 10_500));
  assert.deepEqual([hm(h.core.bars.pending(TX)!.from), hm(h.core.bars.pending(TX)!.to)], ['12-03T15:00', '12-03T15:10']);
});

test('換日換到一半（在等商品清單）標臨時休市：照新的日期換好，途中收到的都在', async (t) => {
  const h = await start(t, '2026-12-02T14:58:00');
  await h.walk('2026-12-02T14:59:59');
  const open = h.holdList();
  h.set('2026-12-02T15:00:00.050');
  h.send(trade(TX, '2026-12-02T15:00:00.010', 10_000, 2));
  void h.core.tick();
  await turn();
  mark(h, '2026-12-03');
  h.send(trade(TX, '2026-12-02T15:00:00.040', 10_100));
  open();
  await settled(h);
  assert.deepEqual([txDay(h), h.core.snapshots.get(TX)!.last, h.core.snapshots.get(TX)!.volume], ['2026-12-04', 10_100, 3]);
  assert.deepEqual(h.bars(TX), [['12-02T15:00', 10_100, '2026-12-04']]);
  assert.equal(h.core.bars.pending(TX), undefined);
  assert.equal(h.core.status().markets!.taifex!.instruments, 2 - 1);
});

test('改算之後，今天響過的提醒不會再響一次；還沒到的照樣等', async (t) => {
  const h = await start(t, '2026-12-02T14:59:00');
  await h.walk('2026-12-02T15:00:01');
  h.send(trade(TX, '2026-12-02T15:00:00', 10_000));
  await h.alert({ op: 'create', alertId: 'hit', instrument: TX, condition: 'price.gte', value: 10_200, daily: true });
  await h.alert({ op: 'create', alertId: 'wait', instrument: TX, condition: 'price.gte', value: 10_500, daily: true });
  await h.alert({ op: 'create', alertId: 'low', instrument: TX, condition: 'day.low', value: 0, daily: true });
  h.send(trade(TX, '2026-12-02T15:00:01', 10_300));
  await h.core.alerts.idle();
  const heard = async () => { await h.core.alerts.idle(); return (await h.core.alerts.events()).map((e) => e.alertId).sort(); };
  assert.deepEqual(await heard(), ['hit']);
  mark(h, '2026-12-03');
  await settled(h);
  const alert = (id: string) => h.core.alerts.list().find((a) => a.id === id)!;
  assert.deepEqual([alert('hit').lastTriggeredDay, alert('wait').levelDay, alert('low').level], ['2026-12-04', '2026-12-04', 10_000 - 1]);
  const saved = await h.storage.loadAlerts();
  assert.deepEqual(['hit', 'wait'].map((id) => saved.find((a) => a.id === id)!).map((a) => [a.lastTriggeredDay, a.levelDay]), [['2026-12-04', '2026-12-04'], [undefined, '2026-12-04']], '存好的也改了');
  await h.walk('2026-12-02T15:05:00');
  h.send(trade(TX, '2026-12-02T15:05:00', 10_100));
  h.send(trade(TX, '2026-12-02T15:05:00', 10_350));
  assert.deepEqual(await heard(), ['hit'], '同一個交易日只響一次');
  h.send(trade(TX, '2026-12-02T15:05:00', 10_500));
  assert.deepEqual(await heard(), ['hit', 'wait']);
});

test('重開：標過的照樣算；標了還沒改完資料庫就關掉（或更新程式帶來的休市日），重開時改過來', async (t) => {
  for (const known of [true, false]) {
    const h = await eveningBefore(t);
    if (known) { mark(h, '2026-12-03'); await settled(h); }
    await h.walk('2026-12-02T21:05:00');
    const before = h.asked.lists.length;
    await h.core.stop();
    const again = await start(t, '2026-12-02T21:06:00', { dir: h.dir, closed: ['2026-12-03'] });
    assert.deepEqual([txDay(again), await stored(again)], ['2026-12-04', [['12-02T15:00', 10_000, '2026-12-04'], ['12-02T21:00', 10_200, '2026-12-04']]], String(known));
    assert.ok(before > 0);
    if (known) assert.equal(again.core.snapshots.get(TX)!.last, 10_200, '存起來的快照接著用');
    again.send(trade(TX, '2026-12-02T21:06:10', 10_300));
    assert.deepEqual([hm(again.core.bars.pending(TX)!.from), hm(again.core.bars.pending(TX)!.to)], ['12-02T21:01', '12-02T21:06'], '只補重開那幾分鐘');
    await again.core.stop();
  }
});

test('颱風之前還沒補好的缺口跟著改日期，重開之後照樣補', async (t) => {
  const h = await eveningBefore(t, { viewing: [TW] });
  h.core.setDemand('d2', 'watchlist', [TX]);
  await h.settle();
  await h.walk('2026-12-02T21:03:00');
  h.send(trade(TX, '2026-12-02T21:03:00', 10_200)); // 第一次訂到：前面都缺
  mark(h, '2026-12-03');
  await settled(h);
  assert.deepEqual((await h.storage.openGaps()).filter((g) => g.instrument === TX).map((g) => [g.tradingDay, hm(g.from)]), [['2026-12-04', '12-02T15:00']]);
});

test('台股標臨時休市照舊：手上這一天的不動，只是那一天不換日', async (t) => {
  const h = await start(t, '2026-12-02T10:00:00');
  h.send(trade(TW, '2026-12-02T10:00:00', 10_000));
  await h.walk('2026-12-02T10:02:00');
  h.calendar.markClosed('SIM', '2026-12-02'); // 盤中才標今天
  h.calendar.markClosed('SIM', '2026-12-03');
  await settled(h);
  assert.deepEqual([h.core.tradingDay, h.bars(TW), txDay(h)], ['2026-12-02', [['12-02T10:00', 10_000, '2026-12-02']], '2026-12-02']);
  assert.ok(!h.logs.some((line) => line.startsWith('core.day-changed')));
  await h.walk('2026-12-03T09:00:00');
  assert.equal(h.core.tradingDay, '2026-12-02');
});

test('管理指令 mark-closed 沒寫市場：在跑的每一個都標，取消也是', async (t) => {
  const calendar = createCalendar(holidayTables({ simHolidays: [] }));
  const open = () => ['SIM', 'TAIFEX'].map((venue) => calendar.days(venue).isOpen('2026-12-03'));
  const s = await startServer(t, { start: time('2026-12-02T10:00:00'), server: { calendar, otherVenues: ['TAIFEX'] } });
  const admin = await connectTestAdmin(s);
  t.after(() => admin.close());
  await admin.call('mark-closed', { day: '2026-12-03' });
  assert.deepEqual((await s.storage.closedDays()).map((d) => [d.venue, d.tradingDay]).sort(), [['SIM', '2026-12-03'], ['TAIFEX', '2026-12-03']]);
  assert.deepEqual(open(), [false, false]);
  assert.deepEqual(await admin.call('unmark-closed', { day: '2026-12-03' }), { unmarked: true });
  assert.deepEqual([await s.storage.closedDays(), open()], [[], [true, true]]);
  assert.deepEqual(await admin.call('unmark-closed', { day: '2026-12-03' }), { unmarked: false });
  await admin.call('mark-closed', { day: '2026-12-03', venue: 'SIM' });
  assert.deepEqual(await admin.call('unmark-closed', { day: '2026-12-03' }), { unmarked: true }, '只標過其中一個也算取消了');
});

test('日 K 合成：別天的不算；有一分鐘沒收完整就不合；有一分鐘不知道成交金額，整天的就不知道', () => {
  const day = '2026-12-02';
  const list = [
    minute('2026-12-01T14:59:00', 9_000, '2026-12-01'),
    { ...minute('2026-12-01T15:00:00', 10_000, day), high: 10_050, turnover: 100 },
    { ...minute('2026-12-02T08:45:00', 10_020, day), low: 9_990, turnover: 200 },
  ];
  const sessions = marketDays('TAIFEX').sessions(day);
  const daily = dailyFromMinutes(list, day, sessions)!;
  assert.deepEqual([daily.open, daily.high, daily.low, daily.close, daily.volume, daily.turnover, daily.interval, daily.tradingDay, daily.start], [10_000, 10_050, 9_990, 10_020, 2, 300, '1d', day, time('2026-12-02T00:00:00')]);
  assert.equal(dailyFromMinutes([...list, { ...minute('2026-12-02T08:46:00', 10_030, day), incomplete: true }], day, sessions), undefined);
  const unknown = dailyFromMinutes([...list, minute('2026-12-02T08:46:00', 10_030, day)], day, sessions)!;
  assert.deepEqual([unknown.close, 'turnover' in unknown], [10_030, false]);
  assert.equal(dailyFromMinutes(list, '2026-12-03', sessions), undefined);
  // 記成同一天、卻在兩段中間或收盤那一刻的不算（取消臨時休市之後還沒對好的）
  const outside = [minute('2026-12-02T05:00:00', 1, day), minute('2026-12-02T07:00:00', 99_999, day), minute('2026-12-02T13:45:00', 99_999, day)];
  assert.deepEqual(dailyFromMinutes([...list, ...outside], day, sessions), daily);
});

/** 只有合成器：12-03 這一天（12-02 晚上開的夜盤），14:30 才標臨時休市、改算進 12-04。 */
function synthOnTheThird() {
  const calendar = createCalendar(holidayTables());
  const gaps: string[] = [];
  const resolved: string[] = [];
  const text = (g: { tradingDay: string; from: number; to: number }) => `${g.tradingDay} ${hm(g.from)}～${hm(g.to)}`;
  const s = createBarSynthesizer({
    priceDecimals: () => 0, days: calendar.days,
    events: { onBar() {}, onLiveBar() {}, onGap: (g) => gaps.push(text(g)), onGapResolved: (g) => resolved.push(text(g)) },
  });
  s.reset('2026-12-03');
  return { s, gaps, resolved, late() { calendar.markClosed('TAIFEX', '2026-12-03'); s.reassign('2026-12-04', time('2026-12-03T14:30:00')); } };
}

test('收盤後才標：收盤記過的不算，隔天的日盤收完再收一次盤；一直在收的不會多出一段缺口', () => {
  const { s, gaps, late } = synthOnTheThird();
  s.liveStarted(TX, time('2026-12-03T02:00:00'));
  s.tick(time('2026-12-03T13:50:02'));
  assert.deepEqual([gaps, s.closed(TX)], [['2026-12-03 12-02T15:00～12-03T13:44'], true]);
  late();
  assert.equal(s.closed(TX), false);
  assert.equal(s.pending(TX)!.tradingDay, '2026-12-04');
  s.trade(trade(TX, '2026-12-04T08:45:00', 10_000));
  s.tick(time('2026-12-04T13:50:02'));
  assert.deepEqual([gaps.length, s.closed(TX)], [1, true]);
});

test('夜盤剛收、還在等延後的成交時重開：最後一根照舊從那裡補；過了那幾分鐘才重開的不用', () => {
  for (const [at, pending] of [['2026-12-03T05:02:00', '12-03T05:00～12-03T08:45'], ['2026-12-03T05:05:00', undefined]] as const) {
    const { s } = synthOnTheThird();
    s.resumeAfter(TX, time('2026-12-03T04:59:00'));
    s.liveStarted(TX, time(at));
    s.trade(trade(TX, '2026-12-03T08:45:00', 10_000));
    const gap = s.pending(TX);
    assert.equal(gap && `${hm(gap.from)}～${hm(gap.to)}`, pending, at);
  }
});

test('要補的整段都在休市的那個白天：不補了，記下的缺口也結掉', () => {
  const { s, gaps, resolved, late } = synthOnTheThird();
  s.liveStarted(TX, time('2026-12-02T14:59:00'));
  s.trade(trade(TX, '2026-12-02T15:00:00', 10_000));
  s.tick(time('2026-12-02T15:01:02'));
  s.liveStopped(TX, time('2026-12-03T08:50:00'));
  s.tick(time('2026-12-03T13:50:02'));
  assert.equal(gaps.at(-1), '2026-12-03 12-03T08:50～12-03T13:44');
  late();
  assert.deepEqual([s.pending(TX), resolved.at(-1)], [undefined, '2026-12-03 12-03T08:50～12-03T13:44']);
  // 從夜盤收盤那一刻開始的也一樣（資料庫合日 K 時也不算它）
  const other = synthOnTheThird();
  other.s.addPending({ instrument: TX, tradingDay: '2026-12-03', from: time('2026-12-03T05:00:00'), to: time('2026-12-03T05:02:00') });
  other.late();
  assert.equal(other.s.pending(TX), undefined);
});

test('歷史 K 補一段跨過夜盤與日盤中間的：中間的、不屬於今天任何一段的不收', () => {
  const { s, late } = synthOnTheThird();
  s.addPending({ instrument: TX, tradingDay: '2026-12-03', from: time('2026-12-03T04:59:00'), to: time('2026-12-03T08:45:00') });
  assert.equal(s.applyHistory(s.pending(TX)!, [minute('2026-12-03T04:59:00', 1), minute('2026-12-03T05:00:00', 2), minute('2026-12-03T07:00:00', 3), minute('2026-12-03T08:45:00', 4)]), 2);
  assert.deepEqual(s.bars(TX).map((b) => b.close), [1, 4]);
  late(); // 12-03 休市：手上這一段只剩夜盤那半
  s.addPending({ instrument: TX, tradingDay: '2026-12-04', from: time('2026-12-03T04:58:00'), to: time('2026-12-04T08:45:00') });
  assert.equal(s.applyHistory(s.pending(TX)!, [minute('2026-12-03T04:58:00', 5), minute('2026-12-03T15:00:00', 6), minute('2026-12-04T08:45:00', 7)]), 2);
});

test('收盤後才標：收盤那一份快照要重新拿', async (t) => {
  const h = await start(t, '2026-12-02T14:50:00');
  await h.walk('2026-12-03T13:52:00');
  const slots = h.core.scheduler.market('taifex');
  await slots.markClosingFetched('2026-12-03');
  assert.equal(slots.closingFetched, true);
  mark(h, '2026-12-03');
  await settled(h);
  assert.deepEqual([txDay(h), slots.closingFetched], ['2026-12-04', false]);
});

test('改算之後，「改用快照」的標記不拿掉、也不再說一次', async (t) => {
  const h = await start(t, '2026-12-02T15:00:01', { viewing: [], setup(s) { s.refused = [TX]; } });
  await h.alert({ op: 'create', alertId: 'far', instrument: TX, condition: 'price.gte', value: 99_000, daily: true });
  await h.walk('2026-12-02T15:10:00');
  assert.deepEqual(h.core.alerts.snapshotMode(), [TX]);
  const told: string[][] = [];
  h.core.alerts.onMode((list) => told.push(list));
  mark(h, '2026-12-03');
  await settled(h);
  await h.walk('2026-12-02T15:20:00');
  assert.deepEqual([txDay(h), h.core.alerts.snapshotMode(), told], ['2026-12-04', [TX], []]);
});

test('改算時只刪自己合的日 K，交易所公布的留著', async (t) => {
  const h = await eveningBefore(t);
  await h.walk('2026-12-04T08:45:01');
  h.send(trade(TX, '2026-12-04T08:45:00', 10_100));
  await h.walk('2026-12-04T15:10:00');
  await h.core.rolled();
  await h.storage.importDailyBars([{ ...minute('2026-12-04T00:00:00', 10_111), source: 'exchange', interval: '1d' }]);
  mark(h, '2026-12-03');
  await settled(h);
  assert.deepEqual((await stored(h, '1d')).map((d) => [d[0], d[4]]), [['2026-12-04', 10_111]]);
});

test('收盤前就有交易所的日 K：自己合的不蓋，也不推給畫面', async (t) => {
  for (const source of ['exchange', undefined]) {
    const h = await start(t, '2026-12-01T14:59:00');
    await h.walk('2026-12-01T15:00:01');
    h.send(trade(TX, '2026-12-01T15:00:01', 10_000));
    await h.walk('2026-12-02T08:45:01');
    h.send(trade(TX, '2026-12-02T08:45:00', 10_100));
    if (source) await h.storage.importDailyBars([{ ...minute('2026-12-02T00:00:00', 10_111), source, interval: '1d' }]);
    const pushed = pushedDaily(h);
    await h.walk('2026-12-02T13:55:00');
    assert.deepEqual((await stored(h, '1d')).map((d) => [d[0], d[4]]), [['2026-12-02', source ? 10_111 : 10_100]]);
    assert.deepEqual(pushed, source ? [] : [['2026-12-02', 10_100]]);
    await h.core.stop();
  }
});

test('三個多月前的休市日才標：那一晚一樣改到下一個交易日；重開後裝置看得出要重拿', async (t) => {
  const h = await start(t, '2026-12-07T10:00:00', { viewing: [TW] });
  await h.storage.importMinuteBars([minute('2026-09-01T21:00:00', 10_000, '2026-09-02'), minute('2026-12-04T08:45:00', 9_800)]);
  mark(h, '2026-09-02');
  await settled(h);
  const read = await h.storage.readBars({ instrument: TX, interval: '1m', from: time('2026-09-01T00:00:00'), to: time('2026-09-04T00:00:00') });
  assert.deepEqual(read.bars.map((b) => b.tradingDay), ['2026-09-03']);
  assert.equal(await h.storage.getMarketMeta('realign.taifex'), undefined, '改好了，重開不用再從那一天看起');
  const { revision } = h.core.marketDays()[0]!;
  await h.core.stop();
  const seen = [revision];
  for (const at of ['2026-12-07T10:05:00', '2026-12-07T10:10:00']) {
    const again = await start(t, at, { dir: h.dir, viewing: [TW] });
    seen.push(again.core.marketDays()[0]!.revision);
    await again.core.stop();
  }
  assert.equal(new Set(seen).size, 3, '每次啟動都不一樣');
});

test('剛標完就關：資料庫改完才關；關掉之後再標也不會動到它', async (t) => {
  const first = await eveningBefore(t);
  mark(first, '2026-12-03');
  await first.core.stop();
  assert.deepEqual(first.logs.filter((l) => /failed/.test(l)), []);

  const h = await eveningBefore(t);
  await h.core.stop();
  mark(h, '2026-12-03');
  assert.equal(txDay(h), '2026-12-03');
});

test('參考價還沒拿到就標臨時休市：照樣隔一陣子再查，拿到的算新的那一天', async (t) => {
  const h = await start(t, '2026-12-02T14:59:00');
  const { dated } = h.source;
  h.source.dated = (id) => (id === TX ? '2026-12-02' : dated(id)); // 來源的商品資料還是前一天的
  await h.walk('2026-12-02T15:00:30');
  assert.ok(h.logs.some((l) => l.startsWith('core.references-missing')));
  mark(h, '2026-12-03');
  await settled(h);
  h.source.dated = dated;
  await h.walk('2026-12-02T15:15:00');
  await h.until(() => h.logs.some((l) => l.startsWith('core.references-loaded') && l.includes('2026-12-04')));
  mark(h, '2026-12-04'); // 又多停一天：存好的參考價也跟著改日期
  await settled(h);
  const saved = await h.storage.loadInstruments('2026-12-07', 'taifex');
  assert.deepEqual([txDay(h), saved?.days.map((d) => [d.instrument, d.tradingDay])], ['2026-12-07', [[TX, '2026-12-07']]]);
});

test('剛收完、還在寫入佇列裡的那一根也改到', async (t) => {
  const h = await eveningBefore(t, { storage: { flushEveryMs: 60_000 } });
  h.set('2026-12-02T21:01:05');
  void h.core.tick(); // 21:00 那一根收完，排進佇列
  mark(h, '2026-12-03');
  await settled(h);
  assert.deepEqual((await stored(h)).map((b) => [b[0], b[2]]), [['12-02T15:00', '2026-12-04'], ['12-02T21:00', '2026-12-04']]);
});

test('日 K 寫不進資料庫：下一個 tick 再試；連續試 3 次就不再試', async (t) => {
  for (const [failures, tries, days] of [[2, 3, 1], [99, 3, 0]] as const) {
    let calls = 0;
    const h = await start(t, '2026-12-01T14:59:00', {
      wrapStorage: (storage) => Object.assign(Object.create(storage) as Storage, {
        importDailyBars(bars: readonly Bar[]) { return ++calls <= failures ? Promise.reject(new Error('test')) : storage.importDailyBars(bars); },
      }),
    });
    await h.walk('2026-12-01T15:00:01');
    h.send(trade(TX, '2026-12-01T15:00:00', 10_000));
    await h.walk('2026-12-02T13:50:00');
    for (let i = 1; i <= 8; i++) { await h.tick(`2026-12-02T13:50:${10 + i * 5}`); await h.core.rolled(); }
    assert.deepEqual([calls, (await stored(h, '1d')).length], [tries, days]);
    await h.core.stop();
  }
});

test('事後才標：休市那個白天留下的缺口不擋下一個交易日的日 K 重合', async (t) => {
  const h = await eveningBefore(t);
  await h.walk('2026-12-04T08:45:01');
  h.send(trade(TX, '2026-12-04T08:45:00', 10_100));
  await h.walk('2026-12-04T15:10:00');
  await h.core.rolled();
  h.storage.recordGaps([{ instrument: TX, interval: '1m', tradingDay: '2026-12-03', from: time('2026-12-03T09:00:00'), to: time('2026-12-03T09:05:00'), reason: 'handoff' }]);
  mark(h, '2026-12-03');
  await settled(h);
  assert.deepEqual(await stored(h, '1d'), [['2026-12-04', 10_000, 10_200, 10_000, 10_100, 4]]);
});

/** 12-02 晚上（以為是 12-03 的夜盤）響過一次「10,200 以上」。 */
async function rungOnTheNight(t: TestContext) {
  const h = await start(t, '2026-12-02T14:59:00');
  await h.walk('2026-12-02T15:00:01');
  h.send(trade(TX, '2026-12-02T15:00:00', 10_000));
  await h.alert({ op: 'create', alertId: 'hit', instrument: TX, condition: 'price.gte', value: 10_200, daily: true });
  h.send(trade(TX, '2026-12-02T15:00:01', 10_300));
  assert.equal(await rings(h), 1);
  return h;
}
async function rings(h: Harness) { await h.core.alerts.idle(); return (await h.core.alerts.events()).length; }
/** 台股那一檔也響一次。 */
async function ringTaiwan(h: Harness, at: string) {
  h.send(trade(TW, at, 10_000));
  await h.alert({ op: 'create', alertId: 'tw', instrument: TW, condition: 'price.gte', value: 10_200, daily: true });
  h.send(trade(TW, at, 10_300));
  await h.core.alerts.idle();
}
const taiwanRang = (h: Harness) => h.core.alerts.list().find((a) => a.id === 'tw')!.lastTriggeredDay;
/** 離開再穿過 10,200 一次。 */
const cross = (h: Harness, at: string) => h.send(trade(TX, at, 10_100), trade(TX, at, 10_350));

test('提醒跟著收到的那一段走：下午三點之後才取消，新的一天照常會響', async (t) => {
  const h = await rungOnTheNight(t);
  mark(h, '2026-12-03');
  await h.walk('2026-12-03T15:10:00');
  unmark(h, '2026-12-03');
  await settled(h);
  assert.equal(txDay(h), '2026-12-04');
  cross(h, '2026-12-03T15:10:10');
  assert.equal(await rings(h), 2, '12-03 晚上開始是真的 12-04');
  cross(h, '2026-12-03T15:10:20');
  assert.equal(await rings(h), 2);
});

test('提醒跟著收到的那一段走：休市那天下午三點之後才標，同一個交易日不再響一次', async (t) => {
  const h = await rungOnTheNight(t);
  await h.walk('2026-12-03T10:00:00');
  await ringTaiwan(h, '2026-12-03T10:00:00');
  await h.walk('2026-12-03T15:30:00');
  mark(h, '2026-12-03');
  await settled(h);
  assert.equal(taiwanRang(h), '2026-12-03', '台股的提醒不跟著改');
  await h.walk('2026-12-04T08:45:01');
  cross(h, '2026-12-04T08:45:00');
  assert.equal(await rings(h), 2, '台指期那一晚的一次、台股的一次');
});

test('隔天白天才取消：只動期貨的提醒', async (t) => {
  const h = await rungOnTheNight(t);
  mark(h, '2026-12-03');
  await h.walk('2026-12-04T10:00:00');
  await ringTaiwan(h, '2026-12-04T10:00:00');
  unmark(h, '2026-12-03');
  await settled(h);
  assert.deepEqual([txDay(h), taiwanRang(h)], ['2026-12-04', '2026-12-04']);
});

test('提醒跟著收到的那一段走：重開時才知道休市的，同一晚不再響一次', async (t) => {
  const h = await rungOnTheNight(t);
  await h.walk('2026-12-02T21:05:00');
  await h.core.stop();
  const again = await start(t, '2026-12-02T21:06:00', { dir: h.dir, closed: ['2026-12-03'] });
  cross(again, '2026-12-02T21:06:10');
  assert.equal(await rings(again), 1);
});

test('下午三點之後才取消、那一次清單查不到：之後重查來源，不用前一晚存的參考價；重開也一樣', async (t) => {
  for (const restart of [false, true]) {
    const h = await eveningBefore(t);
    mark(h, '2026-12-03');
    await settled(h);
    await h.walk('2026-12-03T15:10:00');
    h.source.listFails = true;
    unmark(h, '2026-12-03');
    await settled(h);
    let now = h;
    if (restart) { await h.core.stop(); now = await start(t, '2026-12-03T15:11:00', { dir: h.dir }); } else h.source.listFails = false;
    now.asked.lists.length = restart ? now.asked.lists.length : 0;
    await now.walk('2026-12-03T15:25:00');
    // 重查在背景跑（先讀資料庫、記次數才問來源）：電腦忙的時候走完了它還沒問到，等它問了再看。
    await now.until(() => now.asked.lists.length > 0);
    await settled(now);
    assert.equal(now.core.snapshots.get(TX)!.last, undefined);
    await now.core.stop();
  }
});

test('夜盤收了、日盤還沒開時重開：夜盤已經收完，沒有缺口，收盤後日 K 照樣合得出來', async (t) => {
  const h = await eveningBefore(t);
  await h.walk('2026-12-03T04:59:10');
  h.send(trade(TX, '2026-12-03T04:59:10', 10_300));
  await h.walk('2026-12-03T05:06:00');
  await h.core.stop();
  const again = await start(t, '2026-12-03T07:00:00', { dir: h.dir });
  await again.walk('2026-12-03T08:45:01');
  again.send(trade(TX, '2026-12-03T08:45:00', 10_100));
  assert.equal(again.core.bars.pending(TX), undefined);
  await again.walk('2026-12-03T13:55:00');
  assert.deepEqual(await stored(again, '1d'), [['2026-12-03', 10_000, 10_300, 10_000, 10_100, 5]]);
});

test('資料庫裡的缺口跟著改日期：從夜盤裡、從兩段中間開始的都算；別的日子的不動', async (t) => {
  const h = await start(t, '2026-12-02T10:00:00');
  const gap = (from: string, to: string): GapRecord => ({ instrument: TX, interval: '1m', tradingDay: '2026-12-04', from: time(from), to: time(to), reason: 'handoff' });
  h.storage.recordGaps([gap('2026-12-02T16:00:00', '2026-12-02T16:05:00'), gap('2026-12-03T06:00:00', '2026-12-03T08:50:00'), gap('2026-12-03T14:00:00', '2026-12-03T15:05:00'), { ...gap('2026-12-03T13:50:00', '2026-12-03T14:30:00'), tradingDay: '2026-12-02' }]);
  const span = (tradingDay: string, from: string, to: string) => ({ tradingDay, from: time(from), to: time(to) });
  const { days } = await h.storage.reassignDays([TX], [
    span('2026-12-03', '2026-12-02T15:00:00', '2026-12-03T05:00:00'), span('2026-12-03', '2026-12-03T08:45:00', '2026-12-03T13:45:00'),
    span('2026-12-04', '2026-12-03T15:00:00', '2026-12-04T05:00:00'),
  ]);
  assert.deepEqual(days.map((d) => d.tradingDay).sort(), ['2026-12-03', '2026-12-04']);
  assert.deepEqual((await h.storage.openGaps()).filter((g) => g.instrument === TX).map((g) => [hm(g.from), g.tradingDay]).sort(), [
    ['12-02T16:00', '2026-12-03'], ['12-03T06:00', '2026-12-03'], ['12-03T13:50', '2026-12-02'], ['12-03T14:00', '2026-12-04'],
  ]);
});

test('改日期只重合伺服器自己合的日 K：來源給的不動；沒有記錯天的一根都不碰', async (t) => {
  const h = await start(t, '2026-12-05T10:00:00', { viewing: [TW] });
  const daily = (day: string, close: number, source: string): Bar => ({ ...minute(`${day}T00:00:00`, close), source, interval: '1d' });
  const span = (tradingDay: string, from: string, to: string) => ({ tradingDay, from: time(from), to: time(to) });
  const spans = [
    span('2026-12-02', '2026-12-02T08:45:00', '2026-12-02T13:45:00'), span('2026-12-03', '2026-12-02T15:00:00', '2026-12-03T05:00:00'),
    span('2026-12-03', '2026-12-03T08:45:00', '2026-12-03T13:45:00'), span('2026-12-04', '2026-12-03T15:00:00', '2026-12-04T05:00:00'), span('2026-12-04', '2026-12-04T08:45:00', '2026-12-04T13:45:00'),
  ];
  for (const [source, expected] of [
    ['core', [['2026-12-02', 1], ['2026-12-03', 10_200]]],
    ['twse', [['2026-12-02', 1], ['2026-12-03', 2]]],
  ] as const) {
    // 12-02 晚上那一根記錯天；12-02 的日 K 寫著看得出來的假數字，沒被重合就還在
    await h.storage.importMinuteBars([minute('2026-12-02T21:00:00', 10_000, '2026-12-04'), minute('2026-12-03T08:45:00', 10_200)]);
    await h.storage.importDailyBars([daily('2026-12-02', 1, 'core'), daily('2026-12-03', 2, source)]);
    const { written, days } = await h.storage.reassignDays([TX], spans);
    assert.deepEqual(days.map((d) => d.tradingDay).sort(), ['2026-12-03', '2026-12-04']);
    assert.deepEqual((await stored(h, '1d')).map((b) => [b[0], b[4]]), expected);
    assert.equal(written.length, expected.some(([, close]) => close === 10_200) ? 1 : 0);
    assert.deepEqual(await h.storage.reassignDays([TX], spans), { written: [], days: [] }, '對過了就不再改');
  }
});

test('颱風過了幾天才由更新程式補進休市日表：重開時那一晚改到下一個交易日，休市那天的日 K 刪掉、下一個交易日的重合', async (t) => {
  // 12-03 休市但沒有人標：前一晚的夜盤記成 12-03，12-04 只有日盤（那天晚上沒有夜盤）。
  const h = await start(t, '2026-12-02T14:59:00');
  await h.walk('2026-12-02T15:00:01');
  h.send(trade(TX, '2026-12-02T15:00:01', 10_000));
  await h.walk('2026-12-02T21:00:00');
  h.send(trade(TX, '2026-12-02T21:00:00', 10_200, 2));
  await h.walk('2026-12-03T13:51:00');
  await h.walk('2026-12-04T08:45:01');
  h.send(trade(TX, '2026-12-04T08:45:01', 9_800));
  await h.walk('2026-12-04T13:51:00');
  assert.deepEqual((await stored(h, '1d')).map(([day]) => day), ['2026-12-03', '2026-12-04']);
  await h.walk('2026-12-04T15:01:00');
  await h.core.stop();
  const again = await start(t, '2026-12-05T06:00:00', { dir: h.dir, closed: ['2026-12-03'] });
  assert.deepEqual(await stored(again), [['12-02T15:00', 10_000, '2026-12-04'], ['12-02T21:00', 10_200, '2026-12-04'], ['12-04T08:45', 9_800, '2026-12-04']]);
  assert.deepEqual(await stored(again, '1d'), [['2026-12-04', 10_000, 10_200, 9_800, 9_800, 4]]);
  assert.equal(again.logs.filter((l) => l.startsWith('core.day-adopted')).length, 1);
  await again.core.stop();
  const third = await start(t, '2026-12-05T06:30:00', { dir: h.dir, closed: ['2026-12-03'] });
  assert.ok(!third.logs.some((l) => l.startsWith('core.day-adopted')), '改好了就不再改');
});

test('標休市或取消，資料庫還沒改就被強制結束：下次重開照新的休市日整件重做，1 分 K、缺口與日 K 對得上', async (t) => {
  for (const cancel of [false, true]) {
    const h = await start(t, '2026-12-07T10:00:00', { viewing: [TW], ...(cancel ? { closed: ['2026-12-03'] } : {}) });
    const was = cancel ? '2026-12-04' : '2026-12-03';
    await h.storage.importMinuteBars([minute('2026-12-02T21:00:00', 10_000, was), minute('2026-12-04T08:45:00', 9_800)]);
    // 標著休市時，12-02 晚上到 12-04 日盤是同一天，一個缺口可以跨過去
    h.storage.recordGaps([{ instrument: TX, interval: '1m', tradingDay: was, from: time('2026-12-02T22:00:00'), to: cancel ? time('2026-12-04T09:00:00') : time('2026-12-02T23:00:00'), reason: 'handoff' }]);
    await h.storage.importDailyBars([{ ...minute('2026-12-04T00:00:00', 9_800), source: 'core', interval: '1d' }]);
    await h.storage.flush();
    await h.core.stop();
    // 標記（或取消）已經存了，K 棒還沒改：和被結束的那一刻一樣
    const again = await start(t, '2026-12-07T10:10:00', { dir: h.dir, viewing: [TW], ...(cancel ? {} : { closed: ['2026-12-03'] }) });
    const now = cancel ? '2026-12-03' : '2026-12-04';
    assert.deepEqual((await stored(again)).map(([, , day]) => day), [now, '2026-12-04'], String(cancel));
    const gaps = (await again.storage.openGaps()).filter((g) => g.instrument === TX && g.from < time('2026-12-05T00:00:00')).map((g) => [hm(g.from), hm(g.to), g.tradingDay]);
    assert.deepEqual(gaps, cancel
      ? [['12-02T22:00', '12-03T13:44', '2026-12-03'], ['12-03T15:00', '12-04T09:00', '2026-12-04']]
      : [['12-02T22:00', '12-02T23:00', '2026-12-04']], '跨兩天的切開');
    assert.deepEqual(await stored(again, '1d'), [], '少一段的日 K 不留');
    await again.core.stop();
  }
});

test('收盤後、15:00 前重開才知道昨天休市：今天的日 K 加上前一晚；有缺口的刪掉，不留只有日盤的', async (t) => {
  for (const gap of [false, true]) {
    const h = await start(t, '2026-12-07T10:00:00', { viewing: [TW] });
    await h.storage.importMinuteBars([minute('2026-12-02T21:00:00', 10_000, '2026-12-03'), minute('2026-12-04T08:45:00', 9_800)]);
    if (gap) h.storage.recordGaps([{ instrument: TX, interval: '1m', tradingDay: '2026-12-03', from: time('2026-12-02T22:00:00'), to: time('2026-12-02T23:00:00'), reason: 'handoff' }]);
    await h.storage.importDailyBars([{ ...minute('2026-12-04T00:00:00', 9_800), source: 'core', interval: '1d' }]);
    await h.storage.flush();
    await h.core.stop();
    const again = await start(t, '2026-12-04T14:10:00', { dir: h.dir, closed: ['2026-12-03'], viewing: [TW] });
    assert.deepEqual(await stored(again, '1d'), gap ? [] : [['2026-12-04', 10_000, 10_000, 9_800, 9_800, 2]], String(gap));
    await again.core.stop();
  }
});

test('休市日補進表裡之後過了幾天才重開：那一晚只有缺口的也改到下一個交易日，少一段的日 K 刪掉；改好了不再改', async (t) => {
  const h = await start(t, '2026-12-02T14:59:00', { viewing: [TW] });
  await h.walk('2026-12-02T15:00:01');
  const gap = (tradingDay: string, from: string, to: string) => ({ instrument: TX, interval: '1m', tradingDay, from: time(from), to: time(to), reason: 'handoff' }) as GapRecord;
  h.storage.recordGaps([gap('2026-12-03', '2026-12-02T16:00:00', '2026-12-02T17:00:00'), gap('2026-12-03', '2026-12-03T09:00:00', '2026-12-03T10:00:00')]);
  await h.storage.importMinuteBars([minute('2026-12-04T08:45:00', 9_800)]);
  await h.storage.importDailyBars([{ ...minute('2026-12-04T00:00:00', 9_800), source: 'core', interval: '1d' }]);
  await h.storage.flush();
  await h.core.stop();
  const again = await start(t, '2026-12-07T06:00:00', { dir: h.dir, closed: ['2026-12-03'], viewing: [TW] });
  const gaps = (await again.storage.openGaps()).filter((g) => g.instrument === TX).map((g) => [hm(g.from), g.tradingDay]);
  assert.deepEqual(gaps.filter(([from]) => from === '12-02T16:00' || from === '12-03T09:00').sort(), [['12-02T16:00', '2026-12-04'], ['12-03T09:00', '2026-12-03']], '整段在休市那個白天的不動');
  assert.deepEqual(await stored(again, '1d'), []);
  await again.core.stop();
  const third = await start(t, '2026-12-07T06:10:00', { dir: h.dir, closed: ['2026-12-03'], viewing: [TW] });
  assert.ok(!third.logs.some((l) => l.startsWith('core.day-adopted')));
});

test('夜盤最後一分鐘斷線、還沒接回就關掉：收完之後才重開的，那一根照樣從歷史 K 補；收齊的不補', async (t) => {
  for (const cut of [true, false]) {
    const h = await start(t, '2026-12-01T14:59:00');
    await h.walk('2026-12-01T15:00:01');
    h.send(trade(TX, '2026-12-01T15:00:01', 10_000));
    await h.walk('2026-12-02T04:59:10');
    h.send(trade(TX, '2026-12-02T04:59:10', 10_100));
    await h.walk('2026-12-02T04:59:30');
    if (cut) h.state('reconnecting');
    await h.walk('2026-12-02T05:06:00');
    assert.deepEqual((await stored(h)).at(-1), ['12-02T04:59', 10_100, '2026-12-02'], '收到一半的也存了');
    await h.core.stop();
    const again = await start(t, '2026-12-02T06:00:00', { dir: h.dir, setup(s) { s.history = history(minute('2026-12-02T04:59:00', 10_300), minute('2026-12-02T08:45:00', 10_200)); } });
    await again.walk('2026-12-02T08:45:01');
    again.send(trade(TX, '2026-12-02T08:45:01', 10_200));
    await again.settle();
    const gap = again.core.bars.pending(TX);
    assert.equal(gap && `${hm(gap.from)}～${hm(gap.to)}`, cut ? '12-02T04:59～12-02T08:45' : undefined);
    if (cut) await again.walk('2026-12-02T08:47:00');
    if (cut) await filledGap(again);
    const { bars } = await again.storage.readBars({ instrument: TX, interval: '1m', from: time('2026-12-02T04:59:00'), to: time('2026-12-02T05:00:00') });
    assert.deepEqual(bars.map((b) => [b.close, b.incomplete ?? false]), [[cut ? 10_300 : 10_100, false]], '補回來的那一根寫進資料庫、收完整了');
    await again.core.stop();
  }
});

test('重開時才知道休市：那一晚只有缺口、還沒有 K 棒的，缺口也改到下一個交易日', async (t) => {
  const h = await start(t, '2026-12-02T14:59:00');
  await h.walk('2026-12-02T15:00:01');
  h.storage.recordGaps([{ instrument: TX, interval: '1m', tradingDay: '2026-12-03', from: time('2026-12-02T16:00:00'), to: time('2026-12-02T17:00:00'), reason: 'handoff' } as GapRecord]);
  await h.storage.flush();
  await h.core.stop();
  const again = await start(t, '2026-12-03T06:00:00', { dir: h.dir, closed: ['2026-12-03'], viewing: [TW] });
  assert.deepEqual((await again.storage.openGaps()).filter((g) => g.instrument === TX && hm(g.from) === '12-02T16:00').map((g) => g.tradingDay), ['2026-12-04']);
});

test('過了幾天才標休市、又取消：下一個交易日的日 K 跟著加上那一晚；取消後少一晚，刪掉；休市那個白天的 1 分 K 不算進去', async (t) => {
  const h = await start(t, '2026-12-07T10:00:00', { viewing: [TW] });
  const daily = (day: string, close: number): Bar => ({ ...minute(`${day}T00:00:00`, close), source: 'core', interval: '1d' });
  await h.storage.importMinuteBars([minute('2026-12-02T21:00:00', 10_000, '2026-12-03'), minute('2026-12-03T10:00:00', 11_000), minute('2026-12-04T08:45:00', 9_800)]);
  await h.storage.importDailyBars([daily('2026-12-03', 11_000), daily('2026-12-04', 9_800)]);
  mark(h, '2026-12-03');
  await settled(h);
  assert.deepEqual(await stored(h, '1d'), [['2026-12-04', 10_000, 10_000, 9_800, 9_800, 2]]);
  assert.deepEqual((await stored(h)).map(([, , day]) => day), ['2026-12-04', '2026-12-03', '2026-12-04']);
  unmark(h, '2026-12-03');
  await settled(h);
  assert.deepEqual(await stored(h, '1d'), [], '12-03 晚上的夜盤沒收到：12-04 不留一根只有日盤的');
  assert.deepEqual((await stored(h)).map(([, , day]) => day), ['2026-12-03', '2026-12-03', '2026-12-04']);
  // 本來就沒有日 K 的（1 分 K 沒收齊）：不寫一根少一段的
  const other = await start(t, '2026-12-07T10:00:00', { viewing: [TW] });
  await other.storage.importMinuteBars([minute('2026-12-02T21:00:00', 10_000, '2026-12-03'), minute('2026-12-04T08:45:00', 9_800)]);
  mark(other, '2026-12-03');
  await settled(other);
  assert.deepEqual(await stored(other, '1d'), []);
});

/** 換掉儲存的某幾個動作。 */
const storageWith = (change: (storage: Storage) => Partial<Storage>) => (storage: Storage): Storage => Object.assign(Object.create(storage) as Storage, change(storage));

test('正在合今天的日 K 時才標昨天休市：先讀的那一份少了前一晚，不寫；照新的時段補好再合，重開也一樣', async (t) => {
  const hold: { bars?: Promise<void> } = {};
  let reading = 0;
  const h = await eveningBefore(t, { wrapStorage: storageWith((storage) => ({
    readBars: async (...args) => {
      const read = await storage.readBars(...args);
      if (hold.bars && args[0].instrument === TX && args[0].interval === '1m') { reading++; await hold.bars; }
      return read;
    },
  })) });
  await h.walk('2026-12-04T08:45:01');
  h.send(trade(TX, '2026-12-04T08:45:00', 10_100));
  await h.walk('2026-12-04T13:49:30');
  let release = () => {};
  hold.bars = new Promise((r) => { release = r; });
  await h.beat('2026-12-04T13:50:30');
  await h.until(() => reading > 0);
  const { revision } = h.core.marketDays()[0]!;
  mark(h, '2026-12-03');
  // 改歸屬做完了，先讀的那一份才回來
  await h.until(() => h.core.marketDays()[0]!.revision !== revision);
  delete hold.bars;
  h.source.history = history(minute('2026-12-02T15:00:00', 10_000), minute('2026-12-02T21:00:00', 10_200), minute('2026-12-04T08:45:00', 10_100));
  release();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(await stored(h, '1d'), [], '先讀的那一份不寫');
  await h.walk('2026-12-04T13:56:00');
  await filledGap(h);
  const whole = [['2026-12-04', 10_000, 10_200, 10_000, 10_100, 3]];
  assert.deepEqual(await stored(h, '1d'), whole);
  await h.core.stop();
  const again = await start(t, '2026-12-04T14:00:00', { dir: h.dir, closed: ['2026-12-03'], viewing: [TW] });
  assert.deepEqual(await stored(again, '1d'), whole);
});

test('正在合今天的日 K 時才標今天休市：不留一根已經休市的日 K', async (t) => {
  let release = () => {};
  let hold: Promise<void> | undefined = new Promise((r) => { release = r; });
  let reading = 0;
  const h = await eveningBefore(t, { wrapStorage: storageWith((storage) => ({
    readBars: async (...args) => { const read = await storage.readBars(...args); if (args[0].interval === '1m' && hold) { reading++; await hold; } return read; },
  })) });
  await h.beat('2026-12-02T21:01:30');
  await h.walk('2026-12-03T13:49:30');
  await h.beat('2026-12-03T13:50:30');
  await h.until(() => reading > 0);
  const { revision } = h.core.marketDays()[0]!;
  mark(h, '2026-12-03');
  await h.until(() => h.core.marketDays()[0]!.revision !== revision);
  hold = undefined;
  release();
  await h.core.rolled();
  assert.deepEqual(await stored(h, '1d'), []);
});

test('補 K 還在排隊時標休市又換過日，日期的字串一樣：舊的那一次不送', async (t) => {
  const h = await eveningBefore(t);
  await h.walk('2026-12-03T15:10:00');
  h.state('reconnecting');
  await h.walk('2026-12-03T15:20:00');
  h.state('connected');
  h.asked.history.length = 0;
  h.set('2026-12-03T15:20:10');
  await Promise.all(Array.from({ length: 10 }, (_, i) => h.core.scheduler.request({ kind: 'snapshot', key: `fill${i}`, estimateBytes: 1, expectData: false, isEmpty: () => false, run: async () => ({ ok: true, value: [] }) })));
  h.send(trade(TX, '2026-12-03T15:20:10', 10_500));
  await h.core.tick();
  await h.until(() => h.core.scheduler.status().queued > 0);
  mark(h, '2026-12-03');
  assert.equal(txDay(h), '2026-12-04');
  await h.beat('2026-12-03T15:20:40'); // 換日自己的清單也排在後面：時間走了才輪得到
  await settled(h);
  await h.walk('2026-12-03T15:22:00');
  assert.deepEqual([h.core.scheduler.status().queued, h.asked.history.filter((q) => q.instrument === TX)], [0, []]);
});

test('正在合今天的日 K 時標了別天休市：和今天無關，照寫，不重讀', async (t) => {
  let release = () => {};
  let hold: Promise<void> | undefined = new Promise((r) => { release = r; });
  let reading = 0;
  const h = await eveningBefore(t, { wrapStorage: storageWith((storage) => ({
    readBars: async (...args) => { if (args[0].interval === '1m') { reading++; await hold; } return storage.readBars(...args); },
  })) });
  await h.beat('2026-12-02T21:01:30');
  await h.walk('2026-12-03T13:49:30');
  await h.beat('2026-12-03T13:50:30');
  await h.until(() => reading > 0);
  mark(h, '2026-12-10');
  hold = undefined;
  release();
  await h.core.rolled();
  assert.deepEqual((await stored(h, '1d')).map(([day]) => day), ['2026-12-03']);
  assert.equal(reading, 1);
});

test('歷史 K 還在路上時標休市又換過日，日期的字串一樣：晚回的那一份不用，照新的時段另外再查，不等它也不共用', async (t) => {
  for (const late of [false, true]) {
    let release = () => {};
    let gate: Promise<void> | undefined = new Promise((r) => { release = r; });
    const h = await eveningBefore(t);
    h.source.historyGate = () => gate;
    await h.walk('2026-12-03T15:10:00');
    h.state('reconnecting');
    await h.walk('2026-12-03T15:20:00');
    h.state('connected');
    h.send(trade(TX, '2026-12-03T15:20:00', 10_500));
    h.source.history = history(minute('2026-12-03T15:12:00', 10_400));
    h.asked.history.length = 0;
    for (let i = 0; i < 40 && !h.asked.history.length; i++) await h.beat(`2026-12-03T15:2${1 + Math.floor(i / 10)}:0${i % 10}`);
    await h.until(() => h.asked.history.some((q) => q.instrument === TX));
    assert.equal(txDay(h), '2026-12-04');
    mark(h, '2026-12-03');
    assert.equal(txDay(h), '2026-12-04');
    h.source.history = history(minute('2026-12-02T15:00:00', 10_000), minute('2026-12-02T21:00:00', 10_200), minute('2026-12-04T08:45:00', 10_100));
    const before = h.asked.history.length;
    let open = () => {};
    gate = late ? new Promise((r) => { open = r; }) : undefined;
    if (!late) release();
    await settled(h);
    await h.walk('2026-12-04T08:45:01');
    h.send(trade(TX, '2026-12-04T08:45:00', 10_100));
    await h.walk('2026-12-04T08:47:00');
    await h.until(() => h.asked.history.length > before);
    if (late) {
      // 舊的先回來：新的還在路上，不再多查一次
      const asked = h.asked.history.length;
      release();
      await new Promise((r) => setTimeout(r, 30));
      await h.beat('2026-12-04T08:47:20');
      assert.equal(h.asked.history.length, asked);
      open();
    }
    await filledGap(h);
    assert.deepEqual((await stored(h)).filter(([start]) => String(start).startsWith('12-03T15:1')), [], `取消的那一晚的不寫進來（${late}）`);
    assert.deepEqual(h.bars(TX), [['12-02T15:00', 10_000, '2026-12-04'], ['12-02T21:00', 10_200, '2026-12-04'], ['12-04T08:45', 10_100, '2026-12-04']]);
    await h.core.stop();
  }
});

test('三個多月前的休市日標了（或又標了更早的）、K 棒還沒改就被強制結束：重開時還記得從哪一天改起，改好才忘掉', async (t) => {
  const h = await start(t, '2026-12-07T10:00:00', { viewing: [TW], wrapStorage: storageWith(() => ({ reassignDays: () => Promise.reject(new Error('test')) })) });
  await h.storage.importMinuteBars([minute('2026-08-04T21:00:00', 10_000, '2026-08-05'), minute('2026-09-01T21:00:00', 10_000, '2026-09-02')]);
  for (const day of ['2026-09-02', '2026-08-05', '2026-12-03']) { mark(h, day); await settled(h); }
  await h.core.stop();
  const days = async (at: string) => {
    const spans: string[] = [];
    const again = await start(t, at, { dir: h.dir, viewing: [TW], closed: ['2026-08-05', '2026-09-02', '2026-12-03'], wrapStorage: storageWith((storage) => ({ reassignDays: (list, all) => { spans.push(all[0]!.tradingDay); return storage.reassignDays(list, all); } })) });
    const read = await again.storage.readBars({ instrument: TX, interval: '1m', from: time('2026-08-01T00:00:00'), to: time('2026-10-01T00:00:00') });
    await again.core.stop();
    return { spans, days: read.bars.map((b) => b.tradingDay) };
  };
  const first = await days('2026-12-07T10:10:00');
  assert.deepEqual(first.days, ['2026-08-06', '2026-09-03']);
  const second = await days('2026-12-07T10:20:00');
  assert.ok(first.spans[0]! < '2026-08-06' && second.spans[0]! > '2026-09-03', `改好了就只看最近的：${second.spans[0]}`);
});

test('改到一半又標了更早的一天，後面那一次還沒做就被強制結束：重開時從更早的那一天改起', async (t) => {
  let calls = 0;
  const h: Harness = await start(t, '2026-12-07T10:00:00', { viewing: [TW], wrapStorage: storageWith((storage) => ({ reassignDays: (...args) => {
    calls++;
    if (calls === 1) return storage.reassignDays(...args); // 啟動時對過一次
    if (calls > 2) return Promise.reject(new Error('test'));
    mark(h, '2026-08-05');
    return storage.reassignDays(...args);
  } })) });
  await h.storage.importMinuteBars([minute('2026-08-04T21:00:00', 10_000, '2026-08-05')]);
  mark(h, '2026-12-03');
  await h.until(() => calls > 2);
  await h.core.stop();
  const again = await start(t, '2026-12-07T10:10:00', { dir: h.dir, viewing: [TW], closed: ['2026-08-05', '2026-12-03'] });
  const read = await again.storage.readBars({ instrument: TX, interval: '1m', from: time('2026-08-01T00:00:00'), to: time('2026-09-01T00:00:00') });
  assert.deepEqual(read.bars.map((b) => b.tradingDay), ['2026-08-06']);
});

test('缺口整段在後來取消的那一晚裡：不擋日 K 重合，重開也不補；標錯了取消，還在', async (t) => {
  for (const restart of [false, true]) {
    const h = await eveningBefore(t);
    await h.walk('2026-12-04T08:45:01');
    h.send(trade(TX, '2026-12-04T08:45:00', 10_100));
    await h.walk(restart ? '2026-12-04T13:55:00' : '2026-12-04T15:10:00');
    await h.core.rolled();
    h.storage.recordGaps([{ instrument: TX, interval: '1m', tradingDay: '2026-12-04', from: time('2026-12-03T16:00:00'), to: time('2026-12-03T16:05:00'), reason: 'handoff' },
      { instrument: TX, interval: '1m', tradingDay: '2026-12-04', from: time('2026-12-03T05:00:00'), to: time('2026-12-03T05:02:00'), reason: 'handoff' }]); // 夜盤收盤那一刻起的，也不在時段裡
    let after = h;
    if (restart) {
      await h.core.stop();
      after = await start(t, '2026-12-04T14:00:00', { dir: h.dir, closed: ['2026-12-03'], viewing: [TW] });
      assert.equal(after.core.bars.pending(TX), undefined);
    } else {
      mark(h, '2026-12-03');
      await settled(h);
    }
    assert.deepEqual(await stored(after, '1d'), [['2026-12-04', 10_000, 10_200, 10_000, 10_100, 4]], String(restart));
    assert.deepEqual((await after.storage.openGaps()).filter((g) => g.instrument === TX && hm(g.from) === '12-03T16:00').map((g) => g.tradingDay), ['2026-12-04']);
    unmark(after, '2026-12-03');
    await settled(after);
    assert.deepEqual(await stored(after, '1d'), [], '那一晚又算進來了，少一段');
    await after.core.stop();
  }
});

test('改好歸屬之後快取寫不進去：K 棒已經改了，照樣叫裝置重拿', async (t) => {
  let broken = false;
  const h = await eveningBefore(t, { wrapStorage: storageWith((storage) => ({
    saveSnapshots: (...args) => (broken ? Promise.reject(new Error('test')) : storage.saveSnapshots(...args)),
    saveInstruments: (...args) => (broken ? Promise.reject(new Error('test')) : storage.saveInstruments(...args)),
  })) });
  const { revision } = h.core.marketDays()[0]!;
  h.told.length = 0;
  broken = true;
  mark(h, '2026-12-03');
  await settled(h);
  assert.deepEqual((await stored(h)).map(([, , day]) => day), ['2026-12-04'], '收完的那一根');
  assert.equal(h.core.marketDays()[0]!.revision, revision + 1);
  assert.equal((h.told.findLast(([key]) => key === 'tradingDay')![1] as { others: { revision: number }[] }).others[0]!.revision, revision + 1);
});

test('歷史 K 還在路上時標了和今天無關的休市日：照用，不多查一次', async (t) => {
  let release = () => {};
  let gate: Promise<void> | undefined = new Promise((r) => { release = r; });
  const h = await eveningBefore(t);
  h.source.historyGate = () => gate;
  h.logs.length = 0;
  h.state('reconnecting');
  await h.walk('2026-12-02T21:05:00');
  h.state('connected');
  h.send(trade(TX, '2026-12-02T21:05:00', 10_300));
  h.source.history = history(minute('2026-12-02T21:00:00', 10_200), ...[1, 2, 3, 4, 5].map((n) => minute(`2026-12-02T21:0${n}:00`, 10_250)));
  await h.beat('2026-12-02T21:07:10');
  await h.until(() => h.asked.history.some((q) => q.instrument === TX));
  mark(h, '2026-12-10');
  gate = undefined;
  release();
  const done = () => h.logs.filter((line) => line.startsWith('core.backfilled')).length;
  await h.until(() => done() === 1);
  await h.tick();
  await filledGap(h);
  assert.equal(h.asked.history.length, 2, '先補一次、交接那一分鐘結束再補完，和平常一樣');
  assert.equal(done(), 2);
  assert.deepEqual(h.bars(TX).map(([at]) => at), ['12-02T15:00', ...[0, 1, 2, 3, 4, 5].map((n) => `12-02T21:0${n}`)]);
});

test('直接改歸屬：資料庫還沒改完就先告訴裝置換到哪一天，排在新日子的 K 棒前面（裝置收得慢也一樣）；快取寫不完也不擋後面那一則', async (t) => {
  let free = () => {};
  let hold: Promise<void> | undefined;
  let caching: Promise<void> | undefined;
  let cached = () => {};
  const h = await eveningBefore(t, { wrapStorage: storageWith((storage) => ({
    reassignDays: async (...args) => { await hold; return storage.reassignDays(...args); },
    saveInstruments: async (...args) => { await caching; return storage.saveInstruments(...args); },
  })) });
  const slow = h.core.bus.attach();
  slow.subscribe(`bar|${TX}|regular|1m`);
  hold = new Promise((r) => { free = r; });
  const { revision } = h.core.marketDays()[0]!;
  h.told.length = 0;
  mark(h, '2026-12-03');
  h.send(trade(TX, '2026-12-02T21:00:30', 10_250));
  caching = new Promise((r) => { cached = r; });
  hold = undefined;
  free();
  await h.until(() => h.core.marketDays()[0]!.revision !== revision);
  cached();
  const items = slow.take().flatMap((i) => (i.type === 'control' && i.key === 'tradingDay' ? ['notice'] : i.type === 'data' && i.data.type === 'bar' ? [i.data.tradingDay] : []));
  assert.deepEqual(items.slice(0, 2), ['notice', '2026-12-04']);
  assert.equal(items.filter((x) => x === 'notice').length, 1);
  // 裝置收得快：資料庫還卡著時就先收到
  const told = h.told.filter(([key]) => key === 'tradingDay').map(([, m]) => (m as { others: { tradingDay: string; revision: number }[] }).others[0]!);
  assert.deepEqual(told.map((o) => [o.tradingDay, o.revision]), [['2026-12-04', revision], ['2026-12-04', revision + 1]]);
});

test('改歸屬還在做的時候又要標更早的一天：起點先存好，前一個做完也不拿掉；還沒標成就被強制結束，重開照樣從那一天對起', async (t) => {
  let free = () => {};
  let hold: Promise<void> | undefined;
  const h = await start(t, '2026-12-07T10:00:00', { viewing: [TW], wrapStorage: storageWith((storage) => ({ reassignDays: async (...args) => { await hold; return storage.reassignDays(...args); } })) });
  const saved = () => h.storage.getMarketMeta('realign.taifex');
  hold = new Promise((r) => { free = r; });
  mark(h, '2026-12-03');
  const done = await h.core.expectDayChange(['TAIFEX'], '2026-08-05');
  assert.equal(await saved(), '2026-08-05');
  free();
  await h.core.rolled();
  assert.equal(await saved(), '2026-08-05', '12-03 的改完了，08-05 的還沒標');
  (await h.core.expectDayChange(['TAIFEX'], '2026-12-10'))();
  assert.equal(await saved(), '2026-08-05', '後面的不蓋掉更早的');
  mark(h, '2026-08-05');
  done();
  await h.core.rolled();
  assert.equal(await saved(), undefined);
});

test('休市日先存好才生效：起點存不進去，指令失敗、什麼都不改；台股自己的不用起點', async (t) => {
  const calendar = createCalendar(holidayTables({ simHolidays: [] }));
  const s = await startServer(t, { start: time('2026-12-02T10:00:00'), server: { calendar, otherVenues: ['TAIFEX'] } });
  const admin = await connectTestAdmin(s);
  t.after(() => admin.close());
  const state = async () => [(await s.storage.closedDays()).map((d) => d.venue), ['SIM', 'TAIFEX'].map((venue) => calendar.days(venue).isOpen('2026-12-03'))];
  const { setMarketMeta, unmarkClosed } = s.storage;
  s.storage.setMarketMeta = () => Promise.reject(new Error('test'));
  await assert.rejects(admin.call('mark-closed', { day: '2026-12-03' }));
  assert.deepEqual(await state(), [[], [true, true]]);
  await admin.call('mark-closed', { day: '2026-12-03', venue: 'SIM' });
  assert.deepEqual(await state(), [['SIM'], [false, true]]);
  s.storage.setMarketMeta = setMarketMeta;
  // 幾個市場在同一次存：不會一個標成、一個沒標成
  const { markClosed } = s.storage;
  const batches: string[][] = [];
  s.storage.markClosed = (days) => { batches.push(days.map((d) => d.venue)); return markClosed.call(s.storage, days); };
  await admin.call('mark-closed', { day: '2026-12-03' });
  s.storage.markClosed = markClosed;
  assert.deepEqual(batches, [['SIM', 'TAIFEX']]);
  assert.deepEqual(await state(), [['SIM', 'TAIFEX'], [false, false]]);
  for (let i = 0; i < 200 && await s.storage.getMarketMeta('realign.taifex') !== undefined; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(await s.storage.getMarketMeta('realign.taifex'), undefined, '改完照樣忘掉起點，不因為前面失敗過就一直留著');
  s.storage.unmarkClosed = () => Promise.reject(new Error('test'));
  await assert.rejects(admin.call('unmark-closed', { day: '2026-12-03' }));
  assert.deepEqual(await state(), [['SIM', 'TAIFEX'], [false, false]], '取消的存不進去也一樣');
  const cancelled: (readonly string[])[] = [];
  s.storage.unmarkClosed = (venues, day) => { cancelled.push(venues); return unmarkClosed.call(s.storage, venues, day); };
  assert.deepEqual(await admin.call('unmark-closed', { day: '2026-12-03' }), { unmarked: true });
  assert.deepEqual([cancelled, await state()], [[['SIM', 'TAIFEX']], [[], [true, true]]]);
});

test('兩條管理連線同時標記與取消：一個做完才做下一個，存著的和正在用的一樣', async (t) => {
  const calendar = createCalendar(holidayTables({ simHolidays: [] }));
  const s = await startServer(t, { start: time('2026-12-02T10:00:00'), server: { calendar, otherVenues: ['TAIFEX'] } });
  const [one, two] = [await connectTestAdmin(s), await connectTestAdmin(s)];
  t.after(() => { one.close(); two.close(); });
  const { markClosed } = s.storage;
  let started = () => {};
  const marking = new Promise<void>((r) => { started = r; });
  let release = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  s.storage.markClosed = async (day) => { started(); await gate; return markClosed.call(s.storage, day); };
  const marked = one.call('mark-closed', { day: '2026-12-03' });
  await marking;
  const unmarked = two.call('unmark-closed', { day: '2026-12-03' });
  await new Promise((r) => setTimeout(r, 50));
  release();
  assert.deepEqual([await marked, await unmarked], [{ marked: true }, { unmarked: true }]);
  assert.deepEqual([await s.storage.closedDays(), ['SIM', 'TAIFEX'].map((venue) => calendar.days(venue).isOpen('2026-12-03'))], [[], [true, true]]);
});

test('標了休市、存著的快照還沒清掉就被強制結束：日期的字串一樣，重開也不拿取消的那一晚的快照來用', async (t) => {
  let killed = false;
  const h = await eveningBefore(t, { wrapStorage: storageWith((storage) => ({
    reassignDays: (...args) => (killed ? Promise.reject(new Error('test')) : storage.reassignDays(...args)),
    saveSnapshots: (...args) => (killed ? Promise.reject(new Error('test')) : storage.saveSnapshots(...args)),
    saveInstruments: (...args) => (killed ? Promise.reject(new Error('test')) : storage.saveInstruments(...args)),
  })) });
  await h.walk('2026-12-03T15:10:00');
  h.send(trade(TX, '2026-12-03T15:10:00', 10_900, 7));
  await h.settle();
  assert.deepEqual([h.core.snapshots.get(TX)!.tradingDay, h.core.snapshots.get(TX)!.last], ['2026-12-04', 10_900]);
  await h.storage.saveSnapshots('2026-12-04', h.core.snapshots.all().filter((s) => s.instrument === TX), 'taifex');
  killed = true;
  mark(h, '2026-12-03');
  await h.until(() => h.logs.some((l) => l.startsWith('core.instruments-cache-failed')));
  await h.core.stop();
  const again = await start(t, '2026-12-03T15:20:00', { dir: h.dir, closed: ['2026-12-03'] });
  assert.equal(txDay(again), '2026-12-04');
  // 用存著的 1 分 K 補的只有 12-02 那一晚的（改算 12-04），沒有取消的那一晚的 10,900。
  const kept = again.core.snapshots.get(TX)!;
  assert.deepEqual([kept.last, kept.open, kept.high, kept.volume], [10_200, 10_000, 10_200, 3]);
  await again.core.stop();
  // 改完了的照常用存著的
  const third = await start(t, '2026-12-03T15:30:00', { dir: h.dir, closed: ['2026-12-03'] });
  assert.equal(third.logs.some((l) => l.startsWith('core.instruments-cached')), true);
});

test('先補的那一次還在路上時標休市又換過日：舊的回來，不讓新的那一次先補再送一次', async (t) => {
  const gates: (() => void)[] = [];
  const h = await eveningBefore(t);
  h.source.historyGate = () => new Promise((r) => { gates.push(r); });
  const asked = () => h.asked.history.filter((q) => q.instrument === TX).length;
  const drop = async (from: string, to: string) => { h.state('reconnecting'); await h.beat(from); h.state('connected'); h.send(trade(TX, from, 10_500)); await h.beat(to); };
  await h.walk('2026-12-03T15:10:00');
  h.asked.history.length = 0;
  await drop('2026-12-03T15:20:00', '2026-12-03T15:20:20');
  await h.until(() => asked() === 1);
  mark(h, '2026-12-03');
  await h.until(() => h.core.marketDays()[0]!.tradingDay === '2026-12-04');
  await h.walk('2026-12-04T08:45:01');
  h.send(trade(TX, '2026-12-04T08:45:00', 10_100));
  await drop('2026-12-04T08:50:00', '2026-12-04T08:50:20');
  await h.until(() => asked() === 2);
  gates[0]!();
  await new Promise((r) => setTimeout(r, 30));
  gates[1]!();
  await new Promise((r) => setTimeout(r, 30));
  await h.beat('2026-12-04T08:50:50'); // 還在接回的那一分鐘裡：補完的那一次要等這一分鐘結束
  assert.equal(asked(), 2);
});

test('台股補缺口的時候，收全市場的 1 分 K 也要同一份：只向來源查一次', async (t) => {
  let release = () => {};
  const h = await start(t, '2026-12-01T13:20:00', { viewing: [TW] });
  h.source.history = ({ instrument }) => (instrument === TW ? [{ ...minute('2026-12-01T09:00:00', 10_000), instrument: TW }] : []);
  h.send(trade(TW, '2026-12-01T13:20:00', 10_000));
  await h.walk('2026-12-01T13:21:30');
  h.state('reconnecting');
  await h.walk('2026-12-01T13:23:00');
  await new Promise((r) => setTimeout(r, 30));
  h.asked.history.length = 0;
  const gate = new Promise<void>((r) => { release = r; });
  h.source.historyGate = () => gate;
  h.state('connected');
  h.send(trade(TW, '2026-12-01T13:23:00', 10_100));
  for (let m = 24; m < 30 && !h.asked.history.length; m++) { h.send(trade(TW, `2026-12-01T13:${m - 1}:30`, 10_100)); await h.beat(`2026-12-01T13:${m}:00`); }
  await h.until(() => h.asked.history.some((q) => q.instrument === TW));
  const shared = h.core.scheduler.request({ kind: 'history.bar', key: `history.bar|${TW}|2026-12-01`, estimateBytes: 1, expectData: false, isEmpty: () => false, run: () => h.core.adapter.historyBars({ instrument: TW, interval: '1m', start: '2026-12-01', end: '2026-12-01' }) });
  release();
  assert.equal((await shared).ok, true);
  assert.equal(h.asked.history.length, 1);
});

test('補了歷史：告訴開著的裝置；之後連上的也看得出來（history 加一），交易日與 revision 不變；主要市場與沒開的市場不理會', async (t) => {
  const h = await start(t, '2026-12-01T10:00:00', { viewing: [TW] });
  const before = h.core.marketDays()[0]!;
  assert.equal(before.history, undefined);
  h.told.length = 0;
  h.core.historyChanged('taifex');
  assert.deepEqual(h.core.marketDays(), [{ ...before, history: 1 }]);
  assert.deepEqual(h.told.filter(([key]) => key === 'tradingDay').map(([, m]) => (m as { others: unknown }).others), [[{ ...before, history: 1 }]]);
  h.core.historyChanged('taifex');
  h.core.historyChanged('tw');
  assert.equal(h.core.marketDays()[0]!.history, 2);
});
