// 裝置上資料中心的純函式（docs/tasks/skeleton.md 5a 第 2 點）：行情時鐘、快照與成交合起來（5-8）、資料是不是活的（5-9）、逐筆的缺口（5-7）。
// 預期值都是寫死的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localTextToMicros, localToMicros } from '@istock/sdk';
import type { ConnectionState, Snapshot, Trade } from '@istock/sdk';
import { addTrade, applySnapshot, applyTrade, ClockEstimate, emptyQuote, emptyTape, freshSnapshot, isLive, resetTape, startTape, TAPE_LIMIT, toQuote, tradedOf } from '../src/data/state.ts';

const ID = 'SIM:A001';
const at = (time: string, day = '2026-12-01') => {
  const [h, m, s] = time.split(':').map(Number) as [number, number, number];
  return localToMicros('SIM', day, h, m, s);
};
const snapshot = (ts: number, last: number, extra: Partial<Snapshot> = {}): Snapshot => ({
  type: 'snapshot', v: 0, source: 'core', ts, instrument: ID, tradingDay: '2026-12-01', referencePrice: 10000,
  last, open: 9900, high: 10100, low: 9800, volume: 500, ...extra,
});
const trade = (ts: number, price: number, extra: Partial<Trade> = {}): Trade => ({
  type: 'trade', v: 0, source: 'sim', ts, instrument: ID, price, size: 2, side: 'buy', ...extra,
});

test('行情時鐘：hello 之後照單調時鐘往前走；pong 補上一半的來回時間；太久或負的來回時間不用', () => {
  let mono = 1000;
  const clock = new ClockEstimate(() => mono, () => 42);
  assert.equal(clock.now(), 42, '還沒連上過用備用的時鐘');
  clock.hello(5_000_000);
  mono += 250;
  assert.equal(clock.now(), 5_250_000);
  assert.equal(clock.rttMs(), null);
  const sent = mono;
  mono += 40;
  clock.pong(sent, 9_000_000);
  assert.equal(clock.rttMs(), 40);
  assert.equal(clock.now(), 9_020_000, '加上來回時間的一半（20 毫秒）');
  // 下一次 hello 用量過的來回時間補
  clock.hello(20_000_000);
  assert.equal(clock.now(), 20_020_000);
  // 6 秒的來回時間不用
  const late = mono;
  mono += 6000;
  clock.pong(late, 1);
  assert.equal(clock.rttMs(), 40);
  assert.equal(clock.now(), 26_020_000);
});

test('5-8 快照晚到：先有即時成交，再來資料時間比較舊的快照，價格不變；新的快照照用', () => {
  const q = emptyQuote(ID);
  assert.equal(applySnapshot(q, snapshot(at('09:30:00'), 9980)), true);
  assert.equal(applyTrade(q, trade(at('10:00:05'), 10050, { cumVolume: 520 })), true);
  assert.equal(applySnapshot(q, snapshot(at('10:00:00'), 9990)), false);
  assert.deepEqual([q.last, q.volume, q.fromSnapshot, q.dataTs], [10050, 520, false, at('10:00:05')]);
  // 手上沒有參考價時，舊的快照補參考價、不動價格
  const r = emptyQuote(ID);
  applyTrade(r, trade(at('10:00:05'), 10050));
  assert.equal(applySnapshot(r, snapshot(at('10:00:00'), 9990, { referencePrice: 9950 })), true);
  assert.deepEqual([r.referencePrice, r.last], [9950, 10050]);
  // 比較新的快照蓋過去
  assert.equal(applySnapshot(q, snapshot(at('10:30:00'), 10010, { volume: 600 })), true);
  assert.deepEqual([q.last, q.volume, q.fromSnapshot], [10010, 600, true]);
});

test('快照帶試撮價：成交價那一格用試撮價、標試撮，K 線的收盤價照樣是真的成交；之後沒帶試撮價的快照、真的成交都拿掉標記', () => {
  const q = emptyQuote(ID);
  // 開盤前：還沒成交、只有試撮價
  applySnapshot(q, { type: 'snapshot', v: 0, source: 'core', ts: at('08:45:05'), instrument: ID, tradingDay: '2026-12-01', referencePrice: 10000, volume: 0, trialPrice: 10200 });
  assert.deepEqual([q.last, q.close, q.trial, q.volume], [10200, undefined, true, 0]);
  assert.deepEqual([toQuote(q, undefined, true, false).last, toQuote(q, undefined, true, false).trial], [10200, true]);
  // 開盤那一筆
  applyTrade(q, trade(at('09:00:00'), 10150, { cumVolume: 1000 }));
  assert.deepEqual([q.last, q.close, q.trial], [10150, 10150, false]);
  // 收盤前試撮：快照帶試撮價，收盤價留著真的成交
  applySnapshot(q, snapshot(at('13:25:05'), 10180, { trialPrice: 10300 }));
  assert.deepEqual([q.last, q.close, q.trial], [10300, 10180, true]);
  applySnapshot(q, snapshot(at('13:30:00'), 10250));
  assert.deepEqual([q.last, q.close, q.trial], [10250, 10250, false]);
});

test('成交：開高低與量跟著改；沒有累計量時自己加；試撮只改成交價與標記；重送的舊成交不用', () => {
  const q = emptyQuote(ID);
  applyTrade(q, trade(at('09:00:01'), 10000));
  applyTrade(q, trade(at('09:00:02'), 10100));
  applyTrade(q, trade(at('09:00:03'), 9950));
  assert.deepEqual([q.open, q.high, q.low, q.last, q.volume], [10000, 10100, 9950, 9950, 6]);
  assert.equal(applyTrade(q, trade(at('09:00:02'), 12000)), false);
  applyTrade(q, trade(at('13:25:01'), 10500, { trial: true }));
  // 試撮價可以超出今天的最高：K 線用的收盤價（close）停在最後一筆真的成交（審查 R1-S3）
  assert.deepEqual([q.high, q.last, q.close, q.volume, q.trial], [10100, 10500, 9950, 6, true]);
  applyTrade(q, trade(at('13:30:00'), 10020, { cumVolume: 900 }));
  assert.deepEqual([q.last, q.close, q.volume, q.trial], [10020, 10020, 900, false]);
  // 隔天的第一筆：昨天的開高低量不混進來（第二輪審查 R2-M2）
  applyTrade(q, trade(at('09:00:01', '2026-12-02'), 9900, { cumVolume: 3 }));
  assert.deepEqual([q.day, q.open, q.high, q.low, q.close, q.volume], ['2026-12-02', 9900, 9900, 9900, 9900, 3]);
});

const open: ConnectionState = { device: 'open', source: 'connected', market: 'normal' };
const live = (connection: ConnectionState, input: Partial<Parameters<typeof isLive>[1]>) =>
  isLive(connection, { instrument: ID, subscribed: false, dataTs: at('10:00:00'), refreshedAt: undefined, now: at('10:10:00'), ...input });

test('5-9 資料是不是活的：裝置或來源斷線就灰；有訂閱的不看多久沒成交；只有快照的超過刷新間隔 2 倍才灰', () => {
  assert.equal(live({ ...open, device: 'closed' }, { subscribed: true }), false);
  assert.equal(live({ ...open, source: 'down' }, { subscribed: true }), false);
  assert.equal(live({ ...open, source: 'reconnecting' }, { subscribed: true }), false);
  assert.equal(live({ ...open, market: 'sourceDown' }, { subscribed: true }), false);
  assert.equal(live({ ...open, source: null }, { subscribed: true }), true, '伺服器沒回報來源狀態不算斷線');
  // 有即時訂閱、兩小時沒成交：不灰
  assert.equal(live(open, { subscribed: true, dataTs: at('08:00:00'), now: at('10:00:00') }), true);
  // 只有快照：60 分鐘整還算活的，多一微秒就灰
  assert.equal(live(open, { dataTs: at('09:00:00'), now: at('10:00:00') }), true);
  assert.equal(live(open, { dataTs: at('09:00:00'), now: at('10:00:00') + 1 }), false);
  // 伺服器最近刷新過（那一檔很久沒成交）：不灰
  assert.equal(live(open, { dataTs: at('08:30:00'), refreshedAt: at('09:30:00'), now: at('10:00:00') + 1 }), true);
  // 快照不會再刷新的時段（收盤後、08:45 以前）與休市：不灰
  assert.equal(live(open, { dataTs: at('09:00:00'), now: at('14:30:00') }), true);
  assert.equal(live(open, { dataTs: undefined, now: at('08:00:00') }), true);
  assert.equal(live({ ...open, market: 'closed' }, { dataTs: at('09:00:00'), now: at('12:00:00') }), true);
  // 沒有任何資料、在刷新時段：灰
  assert.equal(live(open, { dataTs: undefined, now: at('10:00:00') }), false);
});

test('有夜盤的市場只有快照時，變不變灰照它自己的時段：從開盤算起超過一小時沒有新的才灰；台股的休市與刷新時段不看', () => {
  const TX = 'TAIFEX:TXFR1' as typeof ID;
  const tx = (day: string, hour: number, minute: number) => localToMicros('TAIFEX', day, hour, minute);
  const shown = (now: number, dataTs: number, more: Partial<ConnectionState> = {}, refreshedAt?: number) => live({ ...open, ...more }, { instrument: TX, now, dataTs, refreshedAt });
  const lastOfDay = tx('2026-12-01', 13, 44);
  assert.equal(shown(tx('2026-12-01', 14, 30), lastOfDay), true, '兩段中間不會再刷新');
  assert.equal(shown(tx('2026-12-01', 15, 30), lastOfDay), true, '開盤不到一小時');
  assert.equal(shown(tx('2026-12-01', 22, 0), lastOfDay), false);
  assert.equal(shown(tx('2026-12-01', 22, 0), lastOfDay, {}, tx('2026-12-01', 21, 55)), false, '台股的刷新時間不算它的');
  assert.equal(shown(tx('2026-12-01', 22, 0), tx('2026-12-01', 21, 30)), true);
  assert.equal(shown(tx('2026-12-01', 22, 0), lastOfDay, { market: 'closed' }), false, '伺服器說的休市是台股的');
});

test('toQuote：期貨標出來（量是口），股票不標', () => {
  const q = emptyQuote(ID);
  assert.equal(toQuote(q, { name: '台指期', priceDecimals: 0, kind: 'future' }, true, true).future, true);
  assert.equal('future' in toQuote(q, { name: '模擬一', priceDecimals: 2, kind: 'stock' }, true, true), false);
  // 哪個交易日的：畫面照它換日，不看日期
  assert.equal('tradingDay' in toQuote(q, undefined, true, true), false);
  assert.equal(toQuote({ ...q, day: '2026-12-02' }, undefined, true, true).tradingDay, '2026-12-02');
});

test('toQuote：沒有即時訂閱的價格標成快照的', () => {
  const q = emptyQuote(ID);
  applyTrade(q, trade(at('10:00:05'), 10050));
  assert.equal(toQuote(q, { name: '模擬一', priceDecimals: 2 }, true, false).fromSnapshot, true);
  const quote = toQuote(q, { name: '模擬一', priceDecimals: 2 }, true, true);
  assert.deepEqual([quote.fromSnapshot, quote.name, quote.last, quote.ts], [false, '模擬一', 10050, at('10:00:05')]);
  assert.equal(toQuote(q, undefined, false, true).name, ID);
});

test('toQuote（自選股第 2 段）：realtime 照資料中心算的（伺服器的 mode）；沒給時自己訂了逐筆的算即時；不知道的不帶', () => {
  const q = emptyQuote(ID);
  applyTrade(q, trade(at('10:00:05'), 10050));
  const info = { name: '模擬一', priceDecimals: 2 };
  assert.equal(toQuote(q, info, true, false, false).realtime, false);
  assert.equal(toQuote(q, info, true, false, true).realtime, true);
  assert.equal(toQuote(q, info, true, true, false).realtime, false, '自己訂了逐筆、伺服器沒有名額：照伺服器的');
  assert.equal(toQuote(q, info, true, true).realtime, true, '自己訂了逐筆、不知道伺服器的：算即時');
  assert.equal('realtime' in toQuote(q, info, true, false), false);
  assert.equal('realtime' in toQuote(q, info, true, false, undefined), false);
});

test('5-7 逐筆：同一個世代的重送不加；換世代或 reset 標一個缺口；超過上限丟最舊的、缺口跟著移', () => {
  const tape = emptyTape();
  const t = (seq: number) => trade(at('10:00:00') + seq, 10000 + seq, { seq });
  startTape(tape, 'g1', 0);
  assert.equal(addTrade(tape, 'g1', t(1)), true);
  assert.equal(addTrade(tape, 'g1', t(2)), true);
  assert.equal(addTrade(tape, 'g1', t(2)), false, '重送的');
  assert.equal(addTrade(tape, 'g1', t(1)), false);
  // 重連後同一個世代、接得上：沒有缺口
  startTape(tape, 'g1', 2);
  addTrade(tape, 'g1', t(3));
  assert.deepEqual(tape.gaps, []);
  // 換世代：缺口在第 3 筆之後
  startTape(tape, 'g2', 0);
  addTrade(tape, 'g2', t(1));
  assert.deepEqual(tape.gaps, [3]);
  // reset：再標一個；同一個位置不重複標
  resetTape(tape, 'g2', 10);
  resetTape(tape, 'g2', 11);
  assert.deepEqual(tape.gaps, [3, 4]);
  assert.equal(addTrade(tape, 'g2', t(11)), false, 'reset 之後只接 seq 以後的');
  assert.equal(addTrade(tape, 'g2', t(12)), true);
  // 上限：丟最舊的，缺口位置一起往前移，移到開頭以前的拿掉
  for (let seq = 13; seq < 13 + TAPE_LIMIT - 2; seq++) addTrade(tape, 'g2', t(seq));
  assert.equal(tape.trades.length, TAPE_LIMIT);
  assert.deepEqual(tape.gaps, [1], '丟了 3 筆：位置 3 的缺口到了開頭、拿掉；位置 4 的變成 1');
  assert.deepEqual([tape.trades[0]!.seq, tape.trades[1]!.seq], [1, 12]);
});

test('第 5 段（閃色）：訂閱時補送的最新一份快照不算剛發生的，之後推來的才算', () => {
  const at = { stream: 'snapshot|A001|regular', generation: 'g1', seq: 10 };
  assert.equal(freshSnapshot(at, 'g1', 10), false, '訂上時補送的那一份');
  assert.equal(freshSnapshot(at, 'g1', 9), false);
  assert.equal(freshSnapshot(at, 'g1', 11), true, '之後推來的');
  assert.equal(freshSnapshot(at, 'g2', 3), true, '換了世代（伺服器重開）流水號重新算');
  assert.equal(freshSnapshot(undefined, 'g1', 1), true, '還沒收到 subscribed');
  assert.equal(freshSnapshot(at, 'g1', undefined), true);
});

test('漲停、跌停：股票照參考價的 10% 往內取到升降單位；其他商品與認不得的規則不算', async () => {
  const { limitOf } = await import('../src/data/state.ts');
  const stock = { kind: 'stock', tickRule: 'tw-stock' };
  // 參考價 86.00：漲停 94.60、跌停 77.40
  assert.equal(limitOf(9460, 8600, stock), 'up');
  assert.equal(limitOf(9450, 8600, stock), undefined);
  assert.equal(limitOf(7740, 8600, stock), 'down');
  assert.equal(limitOf(7750, 8600, stock), undefined);
  // 參考價 100.00：漲停 110.00（110 元以上的升降單位是 0.5）
  assert.equal(limitOf(11000, 10000, stock), 'up');
  assert.equal(limitOf(10950, 10000, stock), undefined);
  assert.equal(limitOf(9460, 8600, { kind: 'etf', tickRule: 'tw-etf' }), undefined);
  assert.equal(limitOf(9460, 8600, { kind: 'stock', tickRule: 'nope' }), undefined);
  assert.equal(limitOf(undefined, 8600, stock), undefined);
  assert.equal(limitOf(9460, undefined, stock), undefined);
});

test('報價帶著漲停、跌停價（手機今日走勢圖左邊的價格軸）：股票才有，參考價 86.00 是 94.60 與 77.40', async () => {
  const { toQuote } = await import('../src/data/state.ts');
  const q = { instrument: 'SIM:X', referencePrice: 8600, last: 8700, open: 8600, high: 8700, low: 8600, volume: 1, dataTs: undefined, streamed: false, trial: false } as never;
  const stock = toQuote(q, { name: 'x', priceDecimals: 2, kind: 'stock', tickRule: 'tw-stock' }, true, true);
  assert.deepEqual([stock.limitUp, stock.limitDown], [9460, 7740]);
  const etf = toQuote(q, { name: 'x', priceDecimals: 2, kind: 'etf', tickRule: 'tw-etf' }, true, true);
  assert.deepEqual([etf.limitUp, etf.limitDown], [undefined, undefined]);
});

test('加快打開 App：先畫的那一份（上次存的）不算即時；伺服器的快照一到就整份換掉，比它舊也換；成交不會讓它變成即時', () => {
  const q = { ...emptyQuote(ID), referencePrice: 10000, last: 10500, close: 10500, day: '2026-12-01', open: 10000, high: 10600, low: 9900, volume: 900, dataTs: at('10:30:00'), cached: true };
  assert.equal(applySnapshot(q, snapshot(at('10:05:00'), 10200)), true, '伺服器的快照比上次存的舊也換掉');
  assert.deepEqual([q.last, q.high, q.volume, q.dataTs, q.cached], [10200, 10100, 500, at('10:05:00'), false]);
  assert.equal(applySnapshot(q, snapshot(at('10:04:00'), 10100)), false, '換掉之後照以前：比手上舊的不用');
  assert.equal(toQuote({ ...q, cached: true }, undefined, true, true).cached, true, '交給畫面的報價帶著 cached');
  assert.equal(toQuote(q, undefined, true, true).cached, undefined);
});

test('先畫的那一份之後、快照之前先到成交（獨立查核 3）：不再是上次存的；開高低量不接著用、只更新成交價，等快照補齊', () => {
  const saved = { ...emptyQuote(ID), referencePrice: 10000, last: 10500, close: 10500, day: '2026-12-01', open: 10000, high: 10600, low: 9900, volume: 900, dataTs: at('10:40:00'), cached: true };
  const q = { ...saved };
  assert.equal(applyTrade(q, trade(at('10:31:00'), 10550, { cumVolume: 1200 })), true, '比上次存的時間早的成交也收（上次存的不比新舊）');
  assert.deepEqual([q.cached, q.partial, q.last, q.close, q.volume, q.open, q.high, q.low, q.referencePrice], [false, true, 10550, 10550, 1200, undefined, undefined, undefined, 10000]);
  applyTrade(q, trade(at('10:32:00'), 10700));
  assert.deepEqual([q.last, q.open, q.high, q.volume], [10700, undefined, undefined, 1200], '快照之前的成交只改成交價');
  applySnapshot(q, snapshot(at('10:32:00'), 10700, { high: 10800 }));
  assert.deepEqual([q.partial, q.open, q.high, q.volume], [false, 9900, 10800, 500], '快照補齊');
  // 上次存的是前一天的：參考價也不用
  const old = { ...saved, day: '2026-11-30' };
  applyTrade(old, trade(at('09:01:00'), 10300));
  assert.deepEqual([old.referencePrice, old.day, old.last], [undefined, '2026-12-01', 10300]);
});

test('只有成交價的那一份（第 2～4 輪）：同一天的快照比成交早也整份換上（開高低量以快照為準）；前一天的快照不用；跨日的成交連參考價也不用', () => {
  const q = { ...emptyQuote(ID), referencePrice: 10000, last: 10500, close: 10500, day: '2026-12-01', open: 10000, high: 10600, low: 9900, volume: 900, dataTs: at('10:40:00'), cached: true };
  applyTrade(q, trade(at('10:31:00'), 10900, { cumVolume: 1200 }));
  assert.equal(applySnapshot(q, snapshot(at('10:30:00'), 10200, { high: 10300 })), true, '比成交早的快照照樣用');
  assert.deepEqual([q.partial, q.last, q.close, q.open, q.high, q.volume, q.dataTs], [false, 10200, 10200, 9900, 10300, 500, at('10:30:00')], '以快照為準');
  assert.equal(applyTrade(q, trade(at('10:30:30'), 10950, { cumVolume: 1300 })), true, '快照之後的下一筆成交照常接上');
  assert.deepEqual([q.last, q.high, q.volume], [10950, 10950, 1300]);
  assert.equal(applySnapshot(q, snapshot(at('10:29:00'), 10100)), false, '補齊之後照以前：比手上舊的不用');
  // 只有成交價的那一份，下一筆成交是隔天的：參考價（前一天的）也不用，前一天的快照也不補回來
  const p = { ...emptyQuote(ID), referencePrice: 10000, last: 10500, close: 10500, day: '2026-12-01', dataTs: at('10:40:00'), cached: true };
  applyTrade(p, trade(at('10:31:00'), 10600));
  applyTrade(p, trade(at('10:31:00', '2026-12-02'), 10700, { cumVolume: 30 }));
  assert.deepEqual([p.partial, p.referencePrice, p.day, p.last, p.close, p.volume], [true, undefined, '2026-12-02', 10700, 10700, 30]);
  assert.equal(applySnapshot(p, snapshot(at('10:30:00'), 10200)), false, '前一天的快照不補到新的一天');
});

test('換日的第一筆成交（第 3 輪）：前一天的參考價也不用，等新的一天的快照', () => {
  const q = { ...emptyQuote(ID) };
  applySnapshot(q, snapshot(at('13:30:00'), 10200));
  applyTrade(q, trade(at('09:00:00', '2026-12-02'), 10300));
  assert.deepEqual([q.referencePrice, q.day, q.open, q.close], [undefined, '2026-12-02', 10300, 10300]);
  assert.equal(applySnapshot(q, snapshot(at('13:31:00'), 10200)), false, '前一天晚到的快照不把參考價補回來（第 4 輪）');
  assert.equal(q.referencePrice, undefined);
  assert.equal(applySnapshot(q, snapshot(at('08:59:00', '2026-12-02'), 10200, { tradingDay: '2026-12-02', referencePrice: 10250 })), true, '新的一天比成交早的快照補參考價');
  assert.equal(q.referencePrice, 10250);
});

test('成交金額（大盤指數第 3 段）：快照的 turnover、成交帶的累計成交金額跟著改；換日清掉；報價帶 turnover，指數標 index', () => {
  const q = emptyQuote(ID);
  applySnapshot(q, snapshot(at('09:30:00'), 10000, { turnover: 5_000_000 }));
  assert.equal(q.turnover, 5_000_000);
  applyTrade(q, trade(at('09:30:05'), 10010, { cumVolume: 520, cumTurnover: 5_200_000 }));
  assert.equal(q.turnover, 5_200_000);
  applyTrade(q, trade(at('09:30:10'), 10020, { cumVolume: 530 }));
  assert.equal(q.turnover, 5_200_000, '沒帶累計成交金額的成交不改');
  const stock = toQuote(q, { name: '股', priceDecimals: 2, kind: 'stock' }, true, true);
  assert.deepEqual([stock.turnover, stock.index], [5_200_000, undefined]);
  const index = toQuote(q, { name: '指', priceDecimals: 2, kind: 'index' }, true, true);
  assert.deepEqual([index.turnover, index.index], [5_200_000, true]);
  applyTrade(q, trade(at('09:30:15'), 10040, { trial: true, cumTurnover: 9_999_999 }));
  assert.equal(q.turnover, 5_200_000, '試撮不改');
  applyTrade(q, trade(at('09:00:05', '2026-12-02'), 10030));
  assert.equal(q.turnover, undefined, '換日的第一筆：昨天的不接著用');
});

test('成交金額：開 App 先畫的那一份之後第一筆成交清掉存的、只有成交價時接累計成交金額，快照到了整份換上', () => {
  const q = { ...emptyQuote(ID), day: '2026-12-01' as const, last: 10000, close: 10000, volume: 400, turnover: 4_000_000, dataTs: at('09:00:00'), cached: true };
  applyTrade(q, trade(at('09:31:00'), 10010));
  assert.equal(q.turnover, undefined, '存的不接著用');
  applyTrade(q, trade(at('09:31:05'), 10020, { cumVolume: 600, cumTurnover: 6_000_000 }));
  assert.equal(q.turnover, 6_000_000);
  applySnapshot(q, snapshot(at('09:31:10'), 10020, { turnover: 6_100_000 }));
  assert.equal(q.turnover, 6_100_000);
});

test('有盤外時段的市場（美股）：盤外的成交只改最新價與量，今天那根日 K 的開高低收只算正規盤', () => {
  const US = 'US:SPY';
  const when = (text: string) => localTextToMicros(`2026-12-02T${text}`, 'US');
  const us = (text: string, price: number, extra: Partial<Trade> = {}) => trade(when(text), price, { instrument: US, ...extra });
  const q = emptyQuote(US);
  const day = () => [q.last, q.close, q.open, q.high, q.low, q.volume];
  applySnapshot(q, { type: 'snapshot', v: 0, source: 'core', ts: when('08:00:00'), instrument: US, tradingDay: '2026-12-02', referencePrice: 600, last: 605, volume: 10 });
  assert.deepEqual(day(), [605, undefined, undefined, undefined, undefined, 10], '盤前：正規盤還沒有成交');
  applyTrade(q, us('09:00:00', 700, { marketSession: 'pre' }));
  assert.deepEqual(day(), [700, undefined, undefined, undefined, undefined, 12]);
  applyTrade(q, us('09:30:00', 610, { marketSession: 'regular' }));
  applyTrade(q, us('16:00:03', 620, { marketSession: 'regular' }));
  applyTrade(q, us('17:00:00', 590, { marketSession: 'post' }));
  assert.deepEqual(day(), [590, 620, 610, 620, 610, 18]);
  applySnapshot(q, { type: 'snapshot', v: 0, source: 'core', ts: when('18:00:00'), instrument: US, tradingDay: '2026-12-02', referencePrice: 600, last: 588, regularLast: 621, open: 610, high: 621, low: 609, volume: 20 });
  assert.deepEqual(day(), [588, 621, 610, 621, 609, 20]);
});

test('算損益用的報價：開 App 先畫的那一份、接著先到的試撮都不算；真的成交、快照到了才算', () => {
  const saved = () => ({ ...emptyQuote(ID), referencePrice: 10000, last: 10500, close: 10500, day: '2026-12-01', open: 10000, high: 10600, low: 9900, volume: 900, dataTs: at('10:30:00'), cached: true });
  const q = saved();
  assert.equal(tradedOf(q, 2), undefined);
  applyTrade(q, trade(at('10:31:00'), 10800, { trial: true }));
  assert.equal(tradedOf(q, 2), undefined, '不拿存著的參考價算');
  applyTrade(q, trade(at('10:32:00'), 10700));
  assert.deepEqual(tradedOf(q, 2), { tradingDay: '2026-12-01', priceDecimals: 2, last: 10700, referencePrice: 10000 });
  const other = saved();
  applyTrade(other, trade(at('10:31:00'), 10800, { trial: true }));
  applySnapshot(other, snapshot(at('10:31:00'), 10200));
  assert.equal(tradedOf(other, 2)?.last, 10200);
});
