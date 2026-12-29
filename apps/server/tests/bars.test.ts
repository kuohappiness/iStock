// 3-1～3-3 K 棒的合成、合併與收完（docs/tasks/skeleton.md 第 3 段）。預期值是手算的寫死的數字，或直接從逐筆切出來的（不經過合成器）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bucketStart, localTextToMicros, mergeBars, minuteBarStart, parseInterval } from '@istock/sdk';
import type { Bar, Trade } from '@istock/sdk';
import { createClock, createSimAdapter, DEFAULT_CONFIG } from '@istock/adapter-sim';
import type { ManualClock } from '@istock/adapter-sim';
import { createBarSynthesizer } from '../src/core/bars.ts';
import type { BarChange } from '../src/core/bars.ts';
import { at, DAY, ohlcv, startHarness, tempDir } from './harness.ts';

const ID = 'SIM:T1';
const t = (hms: string) => localTextToMicros(`${DAY}T${hms}`, 'SIM');
const trade = (hms: string, price: number, size: number, extra: Partial<Trade> = {}): Trade => ({
  type: 'trade', v: 0, instrument: ID, source: 'test', ts: t(hms), price, size, side: 'unknown', ...extra,
});

/** 合成器；ids 在開盤前就訂到了（合成器只合成「正在收」的那幾檔）。 */
function synth(grace = 2_000_000, ids: string[] = [ID]) {
  const events: { bar: Bar; change: BarChange }[] = [];
  const live: Bar[] = [];
  const s = createBarSynthesizer({
    priceDecimals: () => 2, graceMicros: grace,
    events: { onBar: (bar, change) => events.push({ bar, change }), onLiveBar: (bar) => live.push(bar), onGap() {}, onGapResolved() {} },
  });
  s.reset(DAY);
  for (const id of ids) s.liveStarted(id as Trade['instrument'], t('08:59:00'));
  return { s, events, live };
}

const pick = (b: Bar) => ({ start: b.start, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, turnover: b.turnover });

test('3-1 一組寫死的逐筆算出寫死的 1 分 K；邊界、試撮、零股、收盤與盤後定價', () => {
  const { s } = synth();
  const trades = [
    trade('09:04:10', 10000, 1000),
    trade('09:04:20', 20000, 9999, { trial: true }),
    trade('09:04:30', 9950, 500),
    trade('09:04:40', 30000, 7, { session: 'oddlot' }),
    trade('09:04:59.999999', 10050, 2000),
    trade('09:05:00.000000', 10100, 100),
    // 09:06 沒有成交：沒有這一根。
    trade('09:07:05', 10000, 300),
    trade('13:24:59', 10150, 100),
    trade('13:30:00', 10200, 3000),
    trade('13:32:10', 10210, 500),
    trade('14:30:00', 10300, 4000, { session: 'fixed' }),
  ];
  for (const x of trades) s.trade(x);
  s.tick(t('14:10:00'));
  assert.deepEqual(s.bars(ID).map(pick), [
    // (10000×1000 + 9950×500 + 10050×2000) / 100 = 350,750
    { start: t('09:04:00'), open: 10000, high: 10050, low: 9950, close: 10050, volume: 3500, turnover: 350750 },
    { start: t('09:05:00'), open: 10100, high: 10100, low: 10100, close: 10100, volume: 100, turnover: 10100 },
    { start: t('09:07:00'), open: 10000, high: 10000, low: 10000, close: 10000, volume: 300, turnover: 30000 },
    { start: t('13:24:00'), open: 10150, high: 10150, low: 10150, close: 10150, volume: 100, turnover: 10150 },
    // 13:30 收盤與 13:32 延後收盤的整股成交歸 13:29：(10200×3000 + 10210×500) / 100 = 357,050
    { start: t('13:29:00'), open: 10200, high: 10210, low: 10200, close: 10210, volume: 3500, turnover: 357050 },
  ]);
  assert.ok(s.bars(ID).every((b) => b.final));
});

test('3-1 一天最多 270 根；同一分鐘的成交打亂順序送進來，開高低收一樣', () => {
  const { s } = synth();
  const all: Trade[] = [];
  for (let minute = 9 * 60; minute < 13 * 60 + 40; minute++) {
    const hh = String(Math.floor(minute / 60)).padStart(2, '0');
    const mm = String(minute % 60).padStart(2, '0');
    all.push(trade(`${hh}:${mm}:01`, 10000 + minute, 1), trade(`${hh}:${mm}:30`, 9000 + minute, 2), trade(`${hh}:${mm}:59`, 11000 + minute, 3));
  }
  for (const x of all) s.trade(x);
  s.tick(t('14:10:00'));
  assert.equal(s.bars(ID).length, 270);

  // 同一分鐘的三筆倒過來送：開盤價仍是時間最早的那一筆、收盤價是最晚的那一筆。
  const a = synth();
  const b = synth();
  const minute = [trade('10:00:01', 100, 1), trade('10:00:02', 300, 1), trade('10:00:03', 50, 1), trade('10:00:04', 200, 1)];
  for (const x of minute) a.s.trade(x);
  for (const x of [...minute].reverse()) b.s.trade(x);
  a.s.tick(t('10:05:00'));
  b.s.tick(t('10:05:00'));
  assert.deepEqual(a.s.bars(ID).map(pick), [{ start: t('10:00:00'), open: 100, high: 300, low: 50, close: 200, volume: 4, turnover: 7 }]);
  assert.deepEqual(b.s.bars(ID).map(pick), a.s.bars(ID).map(pick));
});

test('3-2 合併：寫死的例子裡 60 分 K 的最後一根是 13:00～13:30', () => {
  const bar = (hms: string, o: number, h: number, l: number, c: number, v: number): Bar => ({
    type: 'bar', v: 0, instrument: ID, source: 'core', ts: t(hms), interval: '1m', start: t(hms), tradingDay: DAY,
    open: o, high: h, low: l, close: c, volume: v, turnover: v * 10, final: true,
  });
  const merged = mergeBars([bar('12:59:00', 10, 12, 9, 11, 1), bar('13:00:00', 11, 15, 10, 14, 2), bar('13:29:00', 14, 14, 8, 9, 3)], '60m');
  assert.deepEqual(merged.map((b) => ({ start: b.start, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, turnover: b.turnover })), [
    { start: t('12:00:00'), open: 10, high: 12, low: 9, close: 11, volume: 1, turnover: 10 },
    { start: t('13:00:00'), open: 11, high: 15, low: 8, close: 9, volume: 5, turnover: 50 },
  ]);
});

test('3-2 隨機的模擬交易日：1 分 K 合成的 5 分、60 分 K，和直接從逐筆切出來的一樣', async () => {
  for (const seed of [3, 11]) {
    const clock = createClock({ kind: 'manual', day: DAY }) as ManualClock;
    const trades: Trade[] = [];
    const sim = createSimAdapter({ config: { ...DEFAULT_CONFIG, seed, instruments: 20 }, clock, emit: (d) => { if (d.type === 'trade') trades.push(d); } });
    const ids = sim.market.instruments.slice(0, 5).map((i) => i.id);
    for (const id of ids) assert.equal((await sim.subscribe(id, 'trade')).ok, true);
    const { s } = synth(undefined, ids);
    sim.pump();
    while (clock.now() < at('14:10:00')) { clock.advance(30_000_000); sim.pump(); }
    for (const x of trades) s.trade(x);
    s.tick(at('14:10:00'));
    for (const id of ids) {
      for (const interval of ['5m', '60m']) {
        // 直接從逐筆切：每一筆照它的 1 分 K 再歸到 N 分 K，不經過合成器。
        const direct = new Map<number, { open: number; high: number; low: number; close: number; volume: number; sum: number }>();
        for (const x of trades) {
          if (x.instrument !== id) continue;
          const minute = minuteBarStart(x, 'SIM');
          if (minute === undefined || (x.session ?? 'regular') !== 'regular') continue;
          const start = bucketStart(minute, parseInterval(interval), 'SIM');
          const cur = direct.get(start);
          if (!cur) direct.set(start, { open: x.price, high: x.price, low: x.price, close: x.price, volume: x.size, sum: x.price * x.size });
          else { cur.high = Math.max(cur.high, x.price); cur.low = Math.min(cur.low, x.price); cur.close = x.price; cur.volume += x.size; cur.sum += x.price * x.size; }
        }
        const expected = [...direct].map(([start, b]) => ({ start, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume }));
        const merged = mergeBars(s.bars(id), interval).map((b) => ({ start: b.start, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume }));
        assert.deepEqual(merged, expected, `${id} ${interval}`);
      }
    }
  }
});

test('3-3 寬限一到就送收完的那一根；之後才到的成交讓那一根再送一次、晚到的次數加 1', () => {
  const { s, events, live } = synth(2_000_000);
  s.trade(trade('09:04:10', 100, 1));
  s.tick(t('09:05:01.999999'));
  assert.equal(events.filter((e) => e.change === 'final').length, 0, '寬限還沒到');
  s.tick(t('09:05:02'));
  assert.deepEqual(events.filter((e) => e.change === 'final').map((e) => e.bar.start), [t('09:04:00')]);
  s.trade(trade('09:04:50', 120, 2));
  const late = events.filter((e) => e.change === 'late');
  assert.equal(late.length, 1);
  assert.deepEqual(pick(late[0]!.bar), { start: t('09:04:00'), open: 100, high: 120, low: 100, close: 120, volume: 3, turnover: 3 });
  assert.equal(s.lateCount, 1);
  assert.equal(live.at(-1)!.volume, 3, '即時合成的那一份也跟著改');
  // 收到下一分鐘的成交時，前一根馬上收完（不等寬限）。
  s.trade(trade('09:06:00.5', 130, 1));
  s.trade(trade('09:07:00', 131, 1));
  assert.ok(events.some((e) => e.change === 'final' && e.bar.start === t('09:06:00')));
});

test('3-3 晚到的成交讓資料庫那一列跟著改；沒有中斷的一天，收完的 1 分 K 的量加起來等於最後一筆整股成交的 cumVolume', async (tt) => {
  const dir = tempDir(tt);
  const h = await startHarness({ dir, start: at('08:30:00') });
  const id = h.sim.market.instruments[5]!.id;
  const consumer = h.core.bus.attach();
  consumer.subscribe(`trade|${id}|regular`);
  h.core.setDemand('d1', 'viewing', [id]);
  await h.settle();
  await h.advance(at('14:05:00'), 2_000_000);
  await h.settle();
  const trades = consumer.take().flatMap((item) => (item.type === 'data' && item.data.type === 'trade' ? [item.data] : []));
  const last = trades.filter((x) => !x.trial && (x.session ?? 'regular') === 'regular').at(-1)!;
  const bars = h.core.bars.bars(id);
  assert.ok(bars.every((b) => b.final && !b.incomplete));
  assert.equal(bars.reduce((n, b) => n + b.volume, 0), last.cumVolume);

  // 收完之後才到一筆 10:00 的成交：那一根再送一次、資料庫那一列跟著改。
  const before = bars.find((b) => b.start === at('10:00:00'))!;
  const sub = h.core.bus.attach();
  sub.subscribe(`bar|${id}|regular|1m`);
  h.inject({ type: 'trade', v: 0, instrument: id, source: 'sim', ts: at('10:00:30'), price: before.close, size: 7000, side: 'unknown' });
  await h.settle();
  const resent = sub.take().flatMap((item) => (item.type === 'data' && item.data.type === 'bar' ? [item.data] : []));
  assert.deepEqual(resent.map((b) => [b.start, b.volume]), [[before.start, before.volume + 7000]]);
  assert.equal(h.core.status().lateBars, 1);
  const stored = await h.storage.readBars({ instrument: id, interval: '1m', from: before.start, to: before.start + 1 });
  assert.equal(stored.bars[0]!.volume, before.volume + 7000);
  await h.stop();
});

test('3-4 在 09:04:30 啟動：回補之後和沒有中斷的那一次一樣；交接分鐘在換掉之前標成不完整；即時合成的那一份沒有被蓋掉', async (tt) => {
  const full = await startHarness({ dir: tempDir(tt), start: at('08:30:00') });
  const id = full.sim.market.instruments[7]!.id;
  full.core.setDemand('d1', 'viewing', [id]);
  await full.settle();
  await full.advance(at('14:05:00'), 2_000_000);
  await full.settle();
  const reference = ohlcv(full.core.bars.bars(id));
  await full.stop();

  const h = await startHarness({ dir: tempDir(tt), start: at('09:04:30') });
  h.core.setDemand('d1', 'viewing', [id]);
  await h.settle();
  await h.advance(at('09:04:59'), 1_000_000);
  const handoff = h.core.bars.bars(id).find((b) => b.start === at('09:04:00'));
  assert.equal(handoff?.incomplete, true, '交接分鐘標成不完整');
  assert.deepEqual(h.core.bars.pending(id) && [h.core.bars.pending(id)!.from, h.core.bars.pending(id)!.to], [at('09:00:00'), at('09:04:00')]);
  await h.advance(at('14:05:00'), 2_000_000);
  await h.waitFor(async () => !h.core.bars.pending(id) && (await h.storage.openGaps()).length === 0);
  assert.deepEqual(ohlcv(h.core.bars.bars(id)), reference, '回補之後當天的 1 分 K 一樣（量沒有重複算）');
  assert.equal(h.adapterCalls.filter((c) => c.kind === 'history').length, 1);
  const stored = await h.storage.readBars({ instrument: id, interval: '1m', from: at('09:00:00'), to: at('14:00:00') });
  assert.deepEqual(ohlcv(stored.bars), reference);
  const live = await h.storage.readBars({ instrument: id, interval: '1m', from: at('09:00:00'), to: at('14:00:00'), live: true });
  const liveHandoff = live.bars.find((b) => b.start === at('09:04:00'))!;
  assert.equal(liveHandoff.incomplete, true, '即時合成的交接分鐘留著，沒有被歷史 K 蓋掉');
  assert.ok(liveHandoff.volume < reference.find((b) => b.start === at('09:04:00'))!.volume);
  assert.ok(!live.bars.some((b) => b.start < at('09:04:00')), '交接以前的分鐘沒有即時合成的那一份');
  assert.deepEqual(await h.storage.openGaps(), []);
  await h.stop();
});

test('3-4 斷線 3 分鐘、在一分鐘的中間恢復：回補之後一樣；補不到的那幾分鐘記成缺口，盤後補好', async (tt) => {
  const sim = { disconnect: { at: '10:00:30', seconds: 180 } };
  const full = await startHarness({ dir: tempDir(tt), start: at('08:30:00') });
  const ids = [full.sim.market.instruments[2]!.id, full.sim.market.instruments[9]!.id];
  full.core.setDemand('d1', 'viewing', [ids[0]!]);
  full.core.setDemand('d1', 'recent', [ids[1]!]);
  await full.settle();
  await full.advance(at('14:05:00'), 2_000_000);
  await full.settle();
  const reference = ids.map((id) => ohlcv(full.core.bars.bars(id)));
  await full.stop();

  const h = await startHarness({ dir: tempDir(tt), start: at('08:30:00'), sim });
  const generation = () => h.core.bus.stream(`trade|${ids[0]}|regular`)?.generation;
  h.core.setDemand('d1', 'viewing', [ids[0]!]);
  h.core.setDemand('d1', 'recent', [ids[1]!]);
  await h.settle();
  await h.advance(at('10:00:00'), 2_000_000);
  const before = generation();
  // 盤中的回補送出前要先存帳（寫磁碟），花的是真的時間；手動時鐘不會等它，直接走到 11:00 的話機器一慢就還沒補完。
  await h.advance(at('10:05:00'), 2_000_000);
  assert.ok(await h.waitFor(() => !h.core.bars.pending(ids[0]!)), '正在看的那一檔盤中補好');
  await h.advance(at('11:00:00'), 2_000_000);
  await h.settle();
  assert.notEqual(generation(), before, '重連換世代');
  // 正在看的那一檔盤中補好了；最近看過的那一檔只記成缺口，等盤後。
  assert.deepEqual(ohlcv(h.core.bars.bars(ids[0]!)).filter((b) => b.start < at('11:00:00')), reference[0]!.filter((b) => b.start < at('11:00:00')));
  const gaps = await h.storage.openGaps();
  assert.deepEqual(gaps.map((g) => [g.instrument, g.from, g.to, g.reason]), [[ids[1], at('10:00:00'), at('10:03:00'), 'handoff']]);
  await h.advance(at('14:05:00'), 2_000_000);
  await h.waitFor(async () => ids.every((id) => !h.core.bars.pending(id)) && (await h.storage.openGaps()).length === 0);
  for (const [i, id] of ids.entries()) assert.deepEqual(ohlcv(h.core.bars.bars(id)), reference[i], id);
  assert.deepEqual(await h.storage.openGaps(), [], '盤後補好，缺口記成已補');
  await h.stop();
});

/** 合成器加上缺口與補好的紀錄。 */
function synthWithGaps(isIndex?: () => boolean, partialTrades = false) {
  const gaps: { from: number; to: number }[] = [];
  const resolved: { from: number; to: number }[] = [];
  const published: { bar: Bar; change: BarChange }[] = [];
  const s = createBarSynthesizer({
    priceDecimals: () => 2, graceMicros: 2_000_000, ...(isIndex ? { isIndex } : {}), partialTrades,
    events: { onBar: (bar, change) => published.push({ bar, change }), onLiveBar() {}, onGap: (g) => gaps.push({ from: g.from, to: g.to }), onGapResolved: (g) => resolved.push({ from: g.from, to: g.to }) },
  });
  s.reset(DAY);
  return { s, gaps, resolved, published };
}

const historyBar = (hms: string, price: number, volume: number): Bar => ({
  type: 'bar', v: 0, instrument: ID, source: 'test', ts: t(hms) + 59_000_000, interval: '1m', start: t(hms), tradingDay: DAY,
  open: price, high: price, low: price, close: price, volume, turnover: price * volume / 100, final: true,
});

test('3-4 收盤時還在等第一筆成交（09:04:30 開始收、之後整天沒有成交）：09:00 到 13:29 記成缺口，盤後補', () => {
  const { s, gaps } = synthWithGaps();
  s.liveStarted(ID, t('09:04:30'));
  s.tick(t('14:00:01'));
  assert.deepEqual(gaps, [], '14:00 加寬限之前還沒收盤');
  assert.equal(s.closed(ID), false);
  s.tick(t('14:00:02'));
  assert.deepEqual(gaps, [{ from: t('09:00:00'), to: t('13:29:00') }]);
  assert.deepEqual(s.pending(ID) && { from: s.pending(ID)!.from, to: s.pending(ID)!.to }, { from: t('09:00:00'), to: t('13:29:00') });
  assert.equal(s.closed(ID), true);
  assert.deepEqual(s.readyBackfills(t('14:00:02')).map((b) => [b.from, b.to]), [[t('09:00:00'), t('13:29:00')]]);
});

test('3-4 10:00:30 停掉之後沒再開始：收盤時從 10:00 那一根（標了不完整）記到 13:29；之後再開始收不再從頭算', () => {
  const { s, gaps } = synthWithGaps();
  s.liveStarted(ID, t('08:59:00'));
  s.trade(trade('09:00:05', 10000, 1000));
  s.trade(trade('10:00:10', 10100, 1000));
  s.liveStopped(ID, t('10:00:30'));
  s.tick(t('14:00:02'));
  assert.deepEqual(gaps, [{ from: t('10:00:00'), to: t('13:29:00') }]);
  assert.equal(s.bars(ID).find((b) => b.start === t('10:00:00'))?.incomplete, true, '停掉時形成中的那一根標成不完整');
  assert.equal(s.bars(ID).find((b) => b.start === t('09:00:00'))?.incomplete, undefined, '之前收完的那一根不動');
  s.liveStarted(ID, t('15:00:00'));
  assert.equal(gaps.length, 1, '盤後再開始收：這一段已經記過了');
});

test('3-4 停在 13:31（最後一根到 14:00 才收完）：收盤時只補 13:29 那一根；最後一根收完之後才停的什麼都不用補', () => {
  for (const [stop, expected] of [['13:31:00', [{ from: t('13:29:00'), to: t('13:29:00') }]], ['14:00:03', []]] as const) {
    const { s, gaps } = synthWithGaps();
    s.liveStarted(ID, t('08:59:00'));
    s.trade(trade('13:29:10', 10000, 1000));
    if (stop === '14:00:03') s.tick(t('14:00:02'));
    s.liveStopped(ID, t(stop));
    s.tick(t('14:00:05'));
    assert.deepEqual(gaps, expected, stop);
  }
});

test('3-4 伺服器重開之後沒再收這一檔：收盤時從水位的下一分鐘記到 13:29；水位已經是 13:29 的不用補', () => {
  for (const [last, expected] of [['11:00:00', [{ from: t('11:01:00'), to: t('13:29:00') }]], ['13:29:00', []]] as const) {
    const { s, gaps } = synthWithGaps();
    s.resumeAfter(ID, t(last));
    s.tick(t('14:00:02'));
    assert.deepEqual(gaps, expected, last);
  }
});

test('3-4 收盤後重開（延後收盤的時間裡、過了之後都一樣）：水位已經是 13:29，那一根照樣再補一次（延後收盤的那一筆可能沒收到）', () => {
  for (const at of ['13:45:00', '16:00:00']) {
    const { s, gaps } = synthWithGaps();
    s.resumeAfter(ID, t('13:29:00'));
    s.liveStarted(ID, t(at));
    assert.deepEqual(gaps, [{ from: t('13:29:00'), to: t('13:29:00') }], at);
  }
});

test('3-4 收盤後重開、來源晚幾秒才連上（先走過收盤、再開始收）：水位已經是 13:29 的不用補；水位在中間的只補後面那一段，一次就好', () => {
  for (const [last, expected] of [['13:29:00', []], ['11:00:00', [{ from: t('11:01:00'), to: t('13:29:00') }]]] as const) {
    const { s, gaps } = synthWithGaps();
    s.resumeAfter(ID, t(last));
    s.tick(t('17:30:00'));
    s.liveStarted(ID, t('17:30:10'));
    s.liveStopped(ID, t('17:50:00'));
    s.liveStarted(ID, t('17:55:00'));
    assert.deepEqual(gaps, expected, last);
  }
});

test('3-4 收盤後重開、資料庫裡只有缺口沒有水位（一根都還沒寫就重開）：不當成收過了，開始收時從開盤補', () => {
  const { s, gaps } = synthWithGaps();
  s.addPending({ instrument: ID, tradingDay: DAY, from: t('09:00:00'), to: t('10:05:00') });
  s.tick(t('17:30:00'));
  s.liveStarted(ID, t('17:30:10'));
  assert.deepEqual(gaps, [{ from: t('09:00:00'), to: t('13:29:00') }]);
});

test('3-4 來源沒連上時訂到的（開始之後馬上停）：說連上時從真的缺的那一分鐘算；一直沒連上的，收盤時整天記成缺口', () => {
  // 盤中重開（水位 09:30）→ 10:00:10 訂到、還沒連上 → 10:02:05 說連上 → 10:03 第一筆。
  const a = synthWithGaps();
  a.s.resumeAfter(ID, t('09:30:00'));
  a.s.liveStarted(ID, t('10:00:10'));
  a.s.liveStopped(ID, t('10:00:10'));
  a.s.liveStarted(ID, t('10:02:05'));
  a.s.trade(trade('10:03:00', 10000, 1000));
  assert.deepEqual(a.gaps, [{ from: t('09:31:00'), to: t('10:03:00') }]);
  // 開盤前就斷著，收盤後才連上：收盤時記一次，連上時不再記。
  const b = synthWithGaps();
  b.s.liveStarted(ID, t('08:00:00'));
  b.s.liveStopped(ID, t('08:00:00'));
  b.s.tick(t('14:00:02'));
  b.s.liveStarted(ID, t('14:05:00'));
  assert.deepEqual(b.gaps, [{ from: t('09:00:00'), to: t('13:29:00') }]);
  // 收盤後第一次收、那時還沒連上：整天只記一次。
  const c = synthWithGaps();
  c.s.liveStarted(ID, t('17:30:00'));
  c.s.liveStopped(ID, t('17:30:00'));
  c.s.liveStarted(ID, t('17:30:10'));
  c.s.tick(t('17:30:11'));
  assert.deepEqual(c.gaps, [{ from: t('09:00:00'), to: t('13:29:00') }]);
});

test('3-4 停掉時保留最早缺資料的那一分鐘：還在等第一筆就停、停了兩次、重開後第一筆之前就停', () => {
  // 09:04:30 開始收（09:00 起缺）→ 09:10 停 → 09:12 再開始 → 09:15:10 第一筆：缺口從 09:00 起。
  const a = synthWithGaps();
  a.s.liveStarted(ID, t('09:04:30'));
  a.s.liveStopped(ID, t('09:10:00'));
  a.s.liveStarted(ID, t('09:12:00'));
  a.s.trade(trade('09:15:10', 10000, 1000));
  assert.deepEqual(a.gaps, [{ from: t('09:00:00'), to: t('09:15:00') }]);
  // 同上，但停了之後沒再開始：收盤時從 09:00 起。
  const b = synthWithGaps();
  b.s.liveStarted(ID, t('09:04:30'));
  b.s.liveStopped(ID, t('09:10:00'));
  b.s.tick(t('14:00:02'));
  assert.deepEqual(b.gaps, [{ from: t('09:00:00'), to: t('13:29:00') }]);
  // 10:04:20 來源斷線 → 10:06:30 斷線中又被退訂 → 10:30 再開始 → 10:31 第一筆：缺口從 10:04 起。
  const c = synthWithGaps();
  c.s.liveStarted(ID, t('08:55:00'));
  c.s.trade(trade('09:00:05', 10000, 1000));
  c.s.trade(trade('10:03:10', 10000, 1000));
  c.s.tick(t('10:04:03'));
  c.s.liveStopped(ID, t('10:04:20'));
  c.s.liveStopped(ID, t('10:06:30'));
  c.s.liveStarted(ID, t('10:30:00'));
  c.s.trade(trade('10:31:00', 10000, 1000));
  assert.deepEqual(c.gaps, [{ from: t('10:04:00'), to: t('10:31:00') }]);
  // 重開、水位 09:30 → 10:00 開始收 → 10:02 第一筆之前就停 → 收盤：從 09:31 起。
  const d = synthWithGaps();
  d.s.resumeAfter(ID, t('09:30:00'));
  d.s.liveStarted(ID, t('10:00:00'));
  d.s.liveStopped(ID, t('10:02:00'));
  d.s.tick(t('14:00:02'));
  assert.deepEqual(d.gaps, [{ from: t('09:31:00'), to: t('13:29:00') }]);
});

test('3-4 重新開始收之後才送到的舊成交（睡著前送到一半、重連時重播的）不算接上：缺口記到開始收之後的第一筆', () => {
  const { s, gaps } = synthWithGaps();
  s.liveStarted(ID, t('08:55:00'));
  s.trade(trade('09:58:10', 10000, 1000));
  s.trade(trade('10:00:10', 10000, 1000));
  s.liveStopped(ID, t('10:00:30'));
  s.liveStarted(ID, t('10:20:20'));
  s.trade(trade('10:00:29', 10050, 500));
  // 09:59 那一分鐘的也晚到：缺口從那裡算；只有這一筆，不合成一根
  s.trade(trade('09:59:50', 9990, 200));
  assert.deepEqual(gaps, [], '還在等開始收之後的第一筆');
  s.trade(trade('10:20:25', 10100, 300));
  assert.deepEqual(gaps, [{ from: t('09:59:00'), to: t('10:20:00') }]);
  const incomplete = s.bars(ID).filter((b) => b.incomplete).map((b) => b.start);
  assert.deepEqual(incomplete, [t('10:00:00'), t('10:20:00')]);
  assert.equal(s.bars(ID).some((b) => b.start === t('09:59:00')), false);
  // 接上之後，停之前就收齊的那一分鐘又晚到一筆：算進那一根就好，不用另外去查
  s.trade(trade('09:58:50', 10000, 100));
  assert.equal(gaps.length, 1);
  assert.equal(s.bars(ID)[0]!.volume, 1100);
  // 收盤前都沒有新的成交：收盤時從那裡記到最後一根
  const b = synthWithGaps();
  b.s.liveStarted(ID, t('08:55:00'));
  b.s.trade(trade('10:00:10', 10000, 1000));
  b.s.liveStopped(ID, t('10:00:30'));
  b.s.liveStarted(ID, t('10:20:20'));
  b.s.trade(trade('10:00:29', 10050, 500));
  b.s.tick(t('14:00:02'));
  assert.deepEqual(b.gaps, [{ from: t('10:00:00'), to: t('13:29:00') }]);
});

test('3-4 伺服器重開之後，重開之前那幾分鐘的舊成交才到（在新的成交之前或之後）：不合成，不蓋掉已經寫好的那一根；當成缺口等歷史 K', () => {
  for (const order of ['先到', '後到'] as const) {
    const { s, gaps, resolved, published } = synthWithGaps();
    s.resumeAfter(ID, t('10:00:00'));
    s.liveStarted(ID, t('10:20:30'));
    if (order === '先到') s.trade(trade('09:59:50', 9990, 1));
    s.trade(trade('10:20:40', 10000, 1000));
    if (order === '後到') {
      s.trade(trade('09:59:50', 9990, 1));
      // 缺口裡面的那幾分鐘：本來就會補，不另外記
      s.trade(trade('10:05:00', 9990, 1));
      s.trade(trade('09:59:55', 9990, 1));
    }
    s.tick(t('10:21:02'));
    assert.deepEqual(published.map((p) => p.bar.start).filter((x) => x !== t('10:20:00')), [], `${order}：只有接上的那一根`);
    assert.deepEqual(gaps, order === '先到' ? [{ from: t('09:59:00'), to: t('10:20:00') }]
      : [{ from: t('10:01:00'), to: t('10:20:00') }, { from: t('09:59:00'), to: t('09:59:00') }]);
    const range = s.readyBackfills(t('10:21:02'))[0]!;
    assert.deepEqual([range.from, range.to], [t('09:59:00'), t('10:20:00')]);
    // 舊的那一筆到之前就送出去的查詢：只補到後面那一段，前面多出來的還留著
    s.applyHistory({ ...range, from: t('10:01:00') }, [historyBar('09:59:00', 9990, 10), historyBar('10:20:00', 10000, 1000)]);
    assert.deepEqual([s.pending(ID)?.from, resolved], [t('09:59:00'), []]);
    s.applyHistory(range, [historyBar('09:59:00', 9990, 10), historyBar('10:20:00', 10000, 1000)]);
    assert.deepEqual(resolved, [{ from: t('09:59:00'), to: t('10:20:00') }]);
    assert.equal(s.pending(ID), undefined);
    // 補好之後又到一筆：歷史 K 已經有那一分鐘，不再記
    s.trade(trade('09:59:58', 9990, 1));
    assert.equal(s.pending(ID), undefined);
    assert.equal(s.bars(ID).find((b) => b.start === t('09:59:00'))?.volume, 10);
  }
});

test('3-4 「訂到了」回來之前、停掉之後才收到的成交不合成：訂到之後照常交接，停掉之後的那一段記成缺口', () => {
  const { s, gaps } = synthWithGaps();
  // 來源一收到訂閱就推，「訂到了」晚一點才回來：回來之前的那一筆不合成。
  s.trade(trade('10:00:05', 9000, 5000));
  assert.deepEqual(s.bars(ID), []);
  s.liveStarted(ID, t('10:00:06'));
  s.trade(trade('10:00:10', 10000, 1000));
  assert.deepEqual(s.bars(ID).map((b) => [b.start, b.volume, b.incomplete]), [[t('10:00:00'), 1000, true]]);
  assert.deepEqual(gaps, [{ from: t('09:00:00'), to: t('10:00:00') }]);
  s.trade(trade('10:01:10', 10100, 1000));
  // 停掉之後來源還在推（退訂還沒生效）：不合成，從停的那一分鐘記到收盤。
  s.tick(t('10:30:00'));
  s.liveStopped(ID, t('10:30:00'));
  s.trade(trade('10:40:00', 12000, 3000));
  // 停掉之前就在收的那一分鐘，晚到的成交照樣算進去（晚到的次數加 1）。
  s.trade(trade('10:01:30', 10150, 500));
  assert.deepEqual([s.bars(ID)[1]!.volume, s.lateCount], [1500, 1]);
  s.tick(t('14:00:02'));
  assert.deepEqual(s.bars(ID).map((b) => b.start), [t('10:00:00'), t('10:01:00')]);
  assert.deepEqual(gaps.at(-1), { from: t('10:30:00'), to: t('13:29:00') });
  // 從來沒訂到的那一檔：推來的成交不合成，也沒有它的狀態。
  s.trade({ ...trade('10:00:05', 9000, 5000), instrument: 'SIM:T2' });
  assert.deepEqual(s.bars('SIM:T2'), []);
  assert.deepEqual(s.instruments(), [ID]);
});

test('3-4 開始收、停、再開始、重開的任意順序：收盤時每一個有成交的分鐘，不是即時收齊了，就是在記下的缺口裡（或重開前已經寫進去）', () => {
  const r = rng(20261130);
  const SEC = 1_000_000;
  const MIN = 60 * SEC;
  const open = t('09:00:00');
  const last = t('13:29:00');
  let checked = 0;
  for (let k = 0; k < 500; k++) {
    // 來源那一天真的成交：每一檔的冷熱不同，有的分鐘沒有成交。
    const density = 1 + r(9);
    const truth: Trade[] = [];
    for (let m = open; m <= last; m += MIN) {
      if (r(10) >= density) continue;
      for (let i = 1 + r(3); i > 0; i--) truth.push({ ...trade('09:00:00', 10000 + r(50), 1 + r(9)), ts: m + r(60) * SEC });
    }
    truth.sort((x, y) => x.ts - y.ts);
    // 伺服器重開（三分之一）：重開前已經寫到 lastStart 那一根，之後的事件都在重開之後。
    const restart = r(3) === 0 ? open + r(240) * MIN + r(60) * SEC : undefined;
    const lastStart = restart === undefined ? undefined : open + r(Math.floor((restart - open) / MIN) + 1) * MIN - MIN;
    // 開始收與停的事件：有時幾秒之內接著發生（還在等第一筆就停、停了兩次），有時隔幾十分鐘。
    const events: { at: number; kind: 'start' | 'stop' }[] = [];
    let when = restart ?? t('08:50:00') + r(280) * MIN;
    for (let n = 1 + r(6); n > 0; n--) {
      when += r(2) === 0 ? r(90) * SEC + 500_000 : r(120) * MIN + 500_000;
      if (when > t('14:10:00')) break;
      events.push({ at: when, kind: r(2) === 0 ? 'start' : 'stop' });
    }
    // 核心只對訂著的那幾檔送「停」：第一次開始之前的停不會發生。
    while (events[0]?.kind === 'stop') events.shift();

    const { s, gaps } = synthWithGaps();
    if (lastStart !== undefined && lastStart >= open) s.resumeAfter(ID, lastStart);
    // 三分之一：停的前幾秒（或重開之前）那幾筆還在路上，重新開始收之後才送到（電腦睡著、來源重播）；有時已經收了幾分鐘新的才到。
    const inFlight: Trade[] = [];
    const delayed = r(3) === 0 ? (1 + r(90)) * SEC : 0;
    const lateBy = r(2) === 0 ? 0 : r(5 * 60) * SEC;
    let arrives = Infinity;
    if (delayed && restart !== undefined) inFlight.push(...truth.filter((x) => x.ts < restart && x.ts >= restart - delayed));
    // 成交任何時候都可能送進來：「訂到了」的回應回來之前來源就在推、停了之後還在推的也有（只有重開之前的伺服器沒在跑、收不到）。
    let next = 0;
    const deliverLate = () => { arrives = Infinity; for (const x of inFlight.splice(0)) s.trade(x); };
    const deliverUntil = (until: number) => {
      for (; next < truth.length && truth[next]!.ts < until; next++) {
        if (truth[next]!.ts >= arrives) deliverLate();
        if (restart === undefined || truth[next]!.ts >= restart) s.trade(truth[next]!);
      }
    };
    for (const e of events) {
      if (delayed && e.kind === 'stop' && events.some((later) => later.kind === 'start' && later.at > e.at)) {
        deliverUntil(e.at - delayed);
        for (; next < truth.length && truth[next]!.ts < e.at; next++) if (restart === undefined || truth[next]!.ts >= restart) inFlight.push(truth[next]!);
      }
      deliverUntil(e.at);
      if (arrives !== Infinity) deliverLate();
      s.tick(e.at);
      if (e.kind === 'start') {
        s.liveStarted(ID, e.at);
        if (inFlight.length) arrives = e.at + lateBy;
        if (!lateBy) deliverLate();
      } else s.liveStopped(ID, e.at);
    }
    deliverUntil(t('14:10:00'));
    deliverLate();
    s.tick(t('14:10:00'));
    // 沒開始收過、重開前也沒寫過今天的：這一檔核心不管，推來的成交也不合成。
    if (events.length === 0 && (lastStart === undefined || lastStart < open)) {
      assert.deepEqual(s.bars(ID), [], `沒開始收過卻合成了 K 棒：${JSON.stringify({ k, restart })}`);
      continue;
    }

    const byStart = new Map(s.bars(ID).map((b) => [b.start, b]));
    const volume = new Map<number, number>();
    for (const x of truth) volume.set(minuteBarStart(x, 'SIM')!, (volume.get(minuteBarStart(x, 'SIM')!) ?? 0) + x.size);
    for (const [minute, v] of volume) {
      const bar = byStart.get(minute);
      if (lastStart !== undefined && minute <= lastStart) {
        assert.equal(bar, undefined, `重開前寫好的那一根會被蓋掉：${JSON.stringify({ k, restart, lastStart, events })}`);
        continue;
      }
      if (bar && !bar.incomplete && bar.volume === v) continue;
      const covered = gaps.some((g) => g.from <= minute && minute <= g.to);
      const story = JSON.stringify({ k, restart, lastStart, events, gaps });
      assert.ok(covered, `${new Date(minute / 1000).toISOString()} 有成交卻沒收齊也沒記成缺口：${story}`);
    }
    checked++;
  }
  assert.ok(checked > 300, `檢查了 ${checked} 種`);
});

/** 測試用的亂數：固定種子，只用整數運算。 */
function rng(seed: number) {
  let s = seed >>> 0;
  return (n: number) => { s = (Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0; return s % n; };
}

test('指數（成交只有價格、量 0）：歷史 K 少了收過成交的那一分鐘，一樣不算補好', () => {
  const { s, resolved } = synthWithGaps(() => true);
  s.liveStarted(ID, t('09:02:30'));
  s.trade(trade('09:02:40', 10000, 0));
  s.tick(t('09:03:02'));
  s.trade(trade('09:03:10', 10010, 0));
  s.tick(t('09:04:02'));
  const range = s.readyBackfills(t('09:04:02'))[0]!;
  assert.deepEqual([range.from, range.to], [t('09:00:00'), t('09:02:00')]);
  assert.equal(s.applyHistory(range, [historyBar('09:00:00', 9900, 0), historyBar('09:01:00', 9950, 0)]), 2);
  assert.deepEqual(resolved, [], '09:02 收過成交、歷史 K 還沒有');
  assert.ok(s.pending(ID));
  assert.equal(s.applyHistory(range, [historyBar('09:00:00', 9900, 0), historyBar('09:01:00', 9950, 0), historyBar('09:02:00', 10000, 0)]), 3);
  assert.deepEqual(resolved, [{ from: t('09:00:00'), to: t('09:02:00') }]);
});

test('逐筆不是全部的市場（美股不送零股）：量與成交金額用累計的差；不知道前面累計多少的從第一筆算起；沒有累計的用加起來的', () => {
  const pickVT = (b: Bar) => [b.start, b.volume, b.turnover];
  // 價格 100.00：1 股 100。
  const feed = (s: ReturnType<typeof synthWithGaps>['s']) => {
    s.liveStarted(ID, t('08:59:00'));
    // 今天第一筆：前面已經累計 900 股，不算進來。
    s.trade(trade('09:00:00', 10000, 100, { cumVolume: 1000, cumTurnover: 100_000 }));
    s.trade(trade('09:00:30', 10000, 100, { cumVolume: 1250, cumTurnover: 125_000 }));
    // 上一分鐘最後一筆之後的 50 股零股算在這一分鐘。
    s.trade(trade('09:01:10', 10000, 200, { cumVolume: 1500, cumTurnover: 150_000 }));
    // 重送的舊的：累計比較小，不多加。
    s.trade(trade('09:00:30', 10000, 1, { cumVolume: 1250, cumTurnover: 125_000 }));
    // 隔了一分鐘沒有成交：從這一筆之前算起。
    s.trade(trade('09:03:10', 10000, 100, { cumVolume: 2000, cumTurnover: 200_000 }));
    s.trade(trade('09:03:20', 10000, 100, { cumVolume: 2130, cumTurnover: 213_000 }));
    // 來源沒給累計的。
    s.trade(trade('09:05:10', 10000, 100));
    s.tick(t('09:06:03'));
  };
  const us = synthWithGaps(undefined, true);
  feed(us.s);
  assert.deepEqual(us.s.bars(ID).map(pickVT), [
    [t('09:00:00'), 350, 35_000],
    [t('09:01:00'), 250, 25_000],
    [t('09:03:00'), 230, 23_000],
    [t('09:05:00'), 100, 10_000],
  ]);
  const sent = us.published.filter((p) => p.bar.start === t('09:01:00')).at(-1)!;
  assert.deepEqual([sent.change, sent.bar.volume, sent.bar.turnover], ['final', 250, 25_000], '推出去的那一根也是');
  // 收盤集合競價那一筆在下一分鐘的成交之後才到：只算在自己那一根，後面那一根不重複算。
  const closing = (rest: [string, number][]) => {
    const close = synthWithGaps(undefined, true);
    close.s.liveStarted(ID, t('08:59:00'));
    close.s.trade(trade('09:00:40', 10000, 100, { cumVolume: 750, cumTurnover: 75_000 }));
    close.s.trade(trade('09:00:50', 10000, 100, { cumVolume: 1000, cumTurnover: 100_000 }));
    close.s.trade(trade('09:01:01', 10000, 10, { cumVolume: 1010, cumTurnover: 101_000 }));
    close.s.trade(trade('09:00:59', 10000, 5000, { cumVolume: 6010, cumTurnover: 601_000 }));
    for (const [hms, total] of rest) close.s.trade(trade(hms, 10000, 10, { cumVolume: total, cumTurnover: total * 100 }));
    return close.s.bars(ID).map(pickVT);
  };
  assert.deepEqual(closing([['09:01:05', 6030], ['09:02:05', 6040]]), [[t('09:00:00'), 5350, 535_000], [t('09:01:00'), 30, 3000], [t('09:02:00'), 10, 1000]]);
  assert.deepEqual(closing([['09:02:05', 6040]]), [[t('09:00:00'), 5350, 535_000], [t('09:01:00'), 10, 1000], [t('09:02:00'), 30, 3000]], '那一筆之後這一分鐘沒有別的成交');
  // 後面那一根有零股（累計多了 500、只收到 10）、之後沒有別的成交：零股留在那一根，不因為晚到的那一筆變少。
  const quiet = synthWithGaps(undefined, true);
  quiet.s.liveStarted(ID, t('08:59:00'));
  quiet.s.trade(trade('09:00:50', 10000, 100, { cumVolume: 1000, cumTurnover: 100_000 }));
  quiet.s.trade(trade('09:01:01', 10000, 10, { cumVolume: 1500, cumTurnover: 150_000 }));
  quiet.s.trade(trade('09:00:59', 10000, 5000, { cumVolume: 6500, cumTurnover: 650_000 }));
  assert.deepEqual(quiet.s.bars(ID).map(pickVT), [[t('09:00:00'), 5100, 510_000], [t('09:01:00'), 500, 50_000]]);
  quiet.s.trade(trade('09:01:30', 10000, 10, { cumVolume: 6530, cumTurnover: 653_000 }));
  quiet.s.trade(trade('09:02:05', 10000, 10, { cumVolume: 6540, cumTurnover: 654_000 }));
  assert.deepEqual(quiet.s.bars(ID).map(pickVT).slice(1), [[t('09:01:00'), 530, 53_000], [t('09:02:00'), 10, 1000]]);
  // 後面那一根已經有比這一筆還晚的累計：早就含了，不再加。
  const after = synthWithGaps(undefined, true);
  after.s.liveStarted(ID, t('08:59:00'));
  after.s.trade(trade('09:00:50', 10000, 100, { cumVolume: 1000, cumTurnover: 100_000 }));
  after.s.trade(trade('09:01:01', 10000, 10, { cumVolume: 6510, cumTurnover: 651_000 }));
  after.s.trade(trade('09:00:59', 10000, 5000, { cumVolume: 6000, cumTurnover: 600_000 }));
  assert.deepEqual(after.s.bars(ID).map(pickVT), [[t('09:00:00'), 5100, 510_000], [t('09:01:00'), 510, 51_000]]);
  assert.deepEqual(after.published.filter((p) => p.bar.start === t('09:01:00')).map((p) => [p.change, p.bar.volume]), [['forming', 5510], ['forming', 510]], '改小的也馬上推出去');
  // 晚了一分多鐘：後面那一根已經收完，不再改它。
  const { s: slow, published: sent2 } = synthWithGaps(undefined, true);
  slow.liveStarted(ID, t('08:59:00'));
  slow.trade(trade('09:00:50', 10000, 100, { cumVolume: 1000 }));
  slow.trade(trade('09:01:01', 10000, 10, { cumVolume: 1040 }));
  slow.tick(t('09:02:10'));
  slow.trade(trade('09:00:59', 10000, 5000, { cumVolume: 6040 }));
  assert.deepEqual(slow.bars(ID).map((b) => b.volume), [5100, 40]);
  assert.equal(sent2.filter((p) => p.bar.start === t('09:01:00')).at(-1)!.change, 'final', '收完的不再推');
  // 每一筆都送的市場照每一筆加起來。
  const tw = synthWithGaps();
  feed(tw.s);
  assert.deepEqual(tw.s.bars(ID).map((b) => b.volume), [201, 200, 200, 100]);
});

test('逐筆不是全部的市場：斷線、中途才開始收、累計量變小、換日，都不會把前面那一大段算進一根；歷史 K 換上之後不重複算', () => {
  const pick = (s: ReturnType<typeof synthWithGaps>['s']) => s.bars(ID).map((b) => [b.start, b.volume]);
  const { s } = synthWithGaps(undefined, true);
  // 10:00:30 才開始收：前面已經有 100 萬股。
  s.liveStarted(ID, t('10:00:30'));
  s.trade(trade('10:00:40', 10000, 100, { cumVolume: 1_000_100 }));
  s.trade(trade('10:00:50', 10000, 100, { cumVolume: 1_000_300 }));
  // 斷到下一分鐘才接回，中間成交了 50 萬股。
  s.liveStopped(ID, t('10:00:55'));
  s.liveStarted(ID, t('10:01:20'));
  s.trade(trade('10:01:30', 10000, 100, { cumVolume: 1_500_400 }));
  s.trade(trade('10:01:40', 10000, 100, { cumVolume: 1_500_600 }));
  // 來源的累計變小（重新算起）：用加起來的，不是負的。
  s.trade(trade('10:02:10', 10000, 100, { cumVolume: 50 }));
  s.trade(trade('10:02:20', 10000, 100, { cumVolume: 250 }));
  assert.deepEqual(pick(s), [[t('10:00:00'), 300], [t('10:01:00'), 300], [t('10:02:00'), 200]]);
  // 缺口用歷史 K 補：那幾分鐘是歷史 K 的，之後的從原來的累計接著算。
  s.trade(trade('10:03:10', 10000, 100, { cumVolume: 1_501_000 }));
  s.applyHistory(s.pending(ID)!, [historyBar('10:00:00', 10000, 9000), historyBar('10:01:00', 10000, 500_000)]);
  s.trade(trade('10:03:20', 10000, 100, { cumVolume: 1_501_200 }));
  assert.deepEqual(pick(s), [[t('10:00:00'), 9000], [t('10:01:00'), 500_000], [t('10:02:00'), 200], [t('10:03:00'), 600]]);
  s.reset('2026-12-02');
  s.liveStarted(ID, t('08:59:00') + 86_400_000_000);
  s.trade({ ...trade('09:00:10', 10000, 100, { cumVolume: 7_000_000 }), ts: t('09:00:10') + 86_400_000_000 });
  assert.deepEqual(s.bars(ID).map((b) => b.volume), [100], '換日之後從第一筆算起');
});

test('指數的 1 分 K：量與成交金額用累計的差（不是價格 × 量）；補送的舊推播不多加；盤中才開始收的那一分鐘量用這幾筆的量、不寫成交金額', () => {
  const { s, published } = synthWithGaps(() => true);
  s.liveStarted(ID, t('08:59:00'));
  s.trade(trade('09:00:00', 2000000, 100, { cumVolume: 100, cumTurnover: 1000 }));
  s.trade(trade('09:00:05', 2000100, 50, { cumVolume: 150, cumTurnover: 1600 }));
  s.trade(trade('09:01:00', 2000200, 40, { cumVolume: 190, cumTurnover: 2000 }));
  // 訂上時補送的那一筆（舊的）：累計比較小，不改。
  s.trade(trade('09:00:05', 2000100, 50, { cumVolume: 150, cumTurnover: 1600 }));
  s.trade(trade('09:01:05', 2000300, 10, { cumVolume: 200, cumTurnover: 2150 }));
  s.tick(t('09:02:03'));
  const pickVT = (b: Bar) => ({ start: b.start, volume: b.volume, turnover: b.turnover });
  assert.deepEqual(s.bars(ID).map(pickVT), [
    // 開盤那一分鐘從 0 算：150、1600。
    { start: t('09:00:00'), volume: 150, turnover: 1600 },
    { start: t('09:01:00'), volume: 50, turnover: 550 },
  ]);
  const lastSent = published.filter((p) => p.bar.start === t('09:00:00')).at(-1)!.bar;
  assert.deepEqual([lastSent.volume, lastSent.turnover], [150, 1600], '推出去的那一根也是累計的差');

  // 盤中才開始收（10:00:30）：那一分鐘開始前的累計不知道。
  const late = synthWithGaps(() => true);
  late.s.liveStarted(ID, t('10:00:30'));
  late.s.trade(trade('10:00:35', 2000000, 5, { cumVolume: 500, cumTurnover: 9000 }));
  late.s.trade(trade('10:00:40', 2000000, 7, { cumVolume: 507, cumTurnover: 9100 }));
  late.s.trade(trade('10:01:00', 2000000, 3, { cumVolume: 510, cumTurnover: 9160 }));
  late.s.tick(t('10:02:03'));
  assert.deepEqual(late.s.bars(ID).map(pickVT), [
    { start: t('10:00:00'), volume: 12, turnover: undefined },
    { start: t('10:01:00'), volume: 3, turnover: 60 },
  ]);
});

test('指數的 1 分 K：停收再開（退訂再訂、重連）或推播自己停過，中間那段的量不算進下一根；同一分鐘停了又開照算；沒有累計成交金額不寫成交金額', () => {
  const pickVT = (b: Bar) => ({ start: b.start, volume: b.volume, turnover: b.turnover });
  // 停收 10:00:20、10:03:30 再開：10:03 那一根（交接）只算收到的這幾筆，10:04 接著 10:03 的累計。
  const restart = synthWithGaps(() => true);
  restart.s.liveStarted(ID, t('08:59:00'));
  restart.s.trade(trade('10:00:05', 2000000, 10, { cumVolume: 1000, cumTurnover: 50000 }));
  restart.s.liveStopped(ID, t('10:00:20'));
  restart.s.liveStarted(ID, t('10:03:30'));
  restart.s.trade(trade('10:03:35', 2000000, 4, { cumVolume: 1500, cumTurnover: 70000 }));
  restart.s.trade(trade('10:03:40', 2000000, 6, { cumVolume: 1506, cumTurnover: 70300 }));
  restart.s.trade(trade('10:04:05', 2000000, 9, { cumVolume: 1515, cumTurnover: 70800 }));
  restart.s.tick(t('10:05:03'));
  const after = restart.s.bars(ID).filter((b) => b.start >= t('10:03:00')).map(pickVT);
  assert.deepEqual(after, [
    { start: t('10:03:00'), volume: 10, turnover: undefined },
    { start: t('10:04:00'), volume: 9, turnover: 500 },
  ]);

  // 同一分鐘停了又開：那一分鐘的起點留著。
  const same = synthWithGaps(() => true);
  same.s.liveStarted(ID, t('08:59:00'));
  same.s.trade(trade('10:00:05', 2000000, 10, { cumVolume: 1000, cumTurnover: 50000 }));
  same.s.trade(trade('10:01:05', 2000000, 5, { cumVolume: 1005, cumTurnover: 50200 }));
  same.s.liveStopped(ID, t('10:01:10'));
  same.s.liveStarted(ID, t('10:01:20'));
  same.s.trade(trade('10:01:25', 2000000, 7, { cumVolume: 1012, cumTurnover: 50500 }));
  same.s.tick(t('10:02:03'));
  assert.deepEqual(same.s.bars(ID).filter((b) => b.start === t('10:01:00')).map(pickVT), [{ start: t('10:01:00'), volume: 12, turnover: 500 }]);

  // 停收不到兩分鐘、跨一個分鐘邊界再開：交接那一根一樣不知道起點。
  const short = synthWithGaps(() => true);
  short.s.liveStarted(ID, t('08:59:00'));
  short.s.trade(trade('10:00:05', 2000000, 10, { cumVolume: 1000, cumTurnover: 50000 }));
  short.s.liveStopped(ID, t('10:00:20'));
  short.s.liveStarted(ID, t('10:01:30'));
  short.s.trade(trade('10:01:35', 2000000, 4, { cumVolume: 1300, cumTurnover: 62000 }));
  short.s.trade(trade('10:01:40', 2000000, 6, { cumVolume: 1306, cumTurnover: 62300 }));
  short.s.trade(trade('10:02:05', 2000000, 9, { cumVolume: 1315, cumTurnover: 62800 }));
  short.s.tick(t('10:03:03'));
  assert.deepEqual(short.s.bars(ID).filter((b) => b.start >= t('10:01:00')).map(pickVT), [
    { start: t('10:01:00'), volume: 10, turnover: undefined },
    { start: t('10:02:00'), volume: 9, turnover: 500 },
  ]);

  // 開盤那一分鐘中途才開始收（09:00:30）：起點是 0，整分鐘的量與成交金額都對。
  const openLate = synthWithGaps(() => true);
  openLate.s.liveStarted(ID, t('09:00:30'));
  openLate.s.trade(trade('09:00:35', 2000000, 5, { cumVolume: 500, cumTurnover: 9000 }));
  openLate.s.trade(trade('09:00:40', 2000000, 7, { cumVolume: 507, cumTurnover: 9100 }));
  openLate.s.tick(t('09:01:03'));
  assert.deepEqual(openLate.s.bars(ID).map(pickVT), [{ start: t('09:00:00'), volume: 507, turnover: 9100 }]);

  // 中間幾分鐘只有累計量、沒有累計成交金額：之後那一根的成交金額不吃進中間那段。
  const partial = synthWithGaps(() => true);
  partial.s.liveStarted(ID, t('08:59:00'));
  partial.s.trade(trade('10:00:05', 2000000, 10, { cumVolume: 1000, cumTurnover: 50000 }));
  partial.s.trade(trade('10:01:05', 2000000, 10, { cumVolume: 1010 }));
  partial.s.trade(trade('10:02:05', 2000000, 10, { cumVolume: 1020, cumTurnover: 53000 }));
  partial.s.tick(t('10:03:03'));
  assert.deepEqual(partial.s.bars(ID).filter((b) => b.start === t('10:02:00')).map(pickVT), [{ start: t('10:02:00'), volume: 10, turnover: undefined }]);

  // 推播自己停了兩分鐘（沒有停收）：恢復後那一根不吃掉中間那段。
  const silent = synthWithGaps(() => true);
  silent.s.liveStarted(ID, t('08:59:00'));
  silent.s.trade(trade('10:00:05', 2000000, 10, { cumVolume: 1000, cumTurnover: 50000 }));
  silent.s.trade(trade('10:03:05', 2000000, 8, { cumVolume: 1400, cumTurnover: 66000 }));
  silent.s.tick(t('10:04:03'));
  assert.deepEqual(silent.s.bars(ID).filter((b) => b.start === t('10:03:00')).map(pickVT), [{ start: t('10:03:00'), volume: 8, turnover: undefined }]);

  // 只有累計量、沒有累計成交金額：成交金額不寫（不用價格 × 量）。
  const noAmount = synthWithGaps(() => true);
  noAmount.s.liveStarted(ID, t('08:59:00'));
  noAmount.s.trade(trade('09:00:05', 2000000, 10, { cumVolume: 10 }));
  noAmount.s.tick(t('09:01:03'));
  assert.deepEqual(noAmount.s.bars(ID).map(pickVT), [{ start: t('09:00:00'), volume: 10, turnover: undefined }]);
});

test('3-4 歷史 K 少了交接分鐘（來源還沒更新到那裡）：不算補好，交接分鐘還是不完整；再查到有那一分鐘才補好', () => {
  const { s, resolved, published } = synthWithGaps();
  s.liveStarted(ID, t('09:02:30'));
  s.trade(trade('09:02:40', 10000, 1000));
  s.tick(t('09:03:02'));
  const range = s.readyBackfills(t('09:03:02'))[0]!;
  assert.deepEqual([range.from, range.to], [t('09:00:00'), t('09:02:00')]);
  // 歷史 K 只到 09:01。
  assert.equal(s.applyHistory(range, [historyBar('09:00:00', 9900, 2000), historyBar('09:01:00', 9950, 1000)]), 2);
  assert.deepEqual(resolved, []);
  assert.ok(s.pending(ID), '還在等');
  assert.equal(s.bars(ID).find((b) => b.start === t('09:02:00'))?.incomplete, true, '交接分鐘還是不完整');
  // 之後交接分鐘的成交（照樣標不完整，因為前半段還沒有）。
  s.trade(trade('09:02:50', 10010, 500));
  assert.equal(s.bars(ID).find((b) => b.start === t('09:02:00'))?.incomplete, true);
  // 再查一次：這次有 09:02。
  assert.equal(s.applyHistory(range, [historyBar('09:00:00', 9900, 2000), historyBar('09:01:00', 9950, 1000), historyBar('09:02:00', 10000, 2500)]), 3);
  assert.deepEqual(resolved, [{ from: t('09:00:00'), to: t('09:02:00') }]);
  assert.equal(s.pending(ID), undefined);
  assert.equal(s.bars(ID).find((b) => b.start === t('09:02:00'))?.incomplete, undefined);
  // 換上歷史 K 之後才到的那一分鐘的成交：正式的那一根還是歷史 K，即時合成的那一份照樣更新。
  const sent = published.length;
  s.trade(trade('09:02:58', 12000, 300));
  assert.deepEqual(published.slice(sent), [], '換上歷史 K 的那一分鐘：即時的成交不再送出（裝置與資料庫留著歷史 K）');
  assert.deepEqual(pick(s.bars(ID).find((b) => b.start === t('09:02:00'))!), pick(historyBar('09:02:00', 10000, 2500)));
  assert.equal(s.liveBars(ID).find((b) => b.start === t('09:02:00'))?.high, 12000);
});

test('3-4 補的時候來源的歷史 K 回空，但今天有成交：當成來源出問題，停掉查詢（D-005）', async (tt) => {
  const h = await startHarness({ dir: tempDir(tt), start: at('09:04:30') });
  const id = h.sim.market.instruments[0]!.id;
  h.sim.historyBars = async () => ({ ok: true, value: [] });
  h.core.setDemand('d1', 'viewing', [id]);
  await h.settle();
  assert.ok((h.core.snapshots.get(id)?.volume ?? 0) > 0, '這一檔今天有成交');
  const halted = await h.waitFor(() => h.core.scheduler.halted);
  assert.equal(halted, true);
  await h.stop();
});

test('8-5 電腦睡著（兩次 tick 隔太久）：和斷線一樣，睡著那段記成缺口等歷史 K，醒來重新開始收（8-5 第三次）', async (tt) => {
  const h = await startHarness({ dir: tempDir(tt), start: at('08:30:00'), core: { sleepGapMicros: 60_000_000 } });
  const id = h.sim.market.instruments[9]!.id;
  h.core.setDemand('d1', 'recent', [id]);
  await h.settle();
  await h.advance(at('10:00:00'), 2_000_000);
  await h.settle();
  assert.deepEqual(await h.storage.openGaps(), [], '睡著之前沒有缺口');
  // 睡 5 分鐘：醒來先跑 tick（這段時間的成交還沒進來）。
  h.clock.set(at('10:05:00'));
  await h.core.tick();
  await h.advance(at('10:08:00'), 2_000_000);
  await h.settle();
  // 醒來後第一筆成交所在的那一分鐘之前都記成缺口（從睡著時形成中的那一根算）；沒有睡著偵測時一個缺口都沒有。
  // 模擬行情醒來後還會把睡著那段的成交補推（真的永豐不會）：那是醒來之前的，不算接上。
  const gaps = await h.storage.openGaps();
  assert.deepEqual(gaps.map((g) => [g.instrument, g.from, g.to, g.reason]), [[id, at('09:59:00'), at('10:05:00'), 'handoff']]);
  await h.stop();
});

test('價格的小數位數之後變了：bars() 的成交值還是送出去的那個（獨立查核第 7 點）', () => {
  let decimals = 2;
  const published: Bar[] = [];
  const s = createBarSynthesizer({
    priceDecimals: () => decimals, graceMicros: 2_000_000,
    events: { onBar: (bar) => published.push(bar), onLiveBar() {}, onGapResolved() {}, onGap() {} },
  });
  s.reset(DAY);
  s.liveStarted(ID, t('08:59:00'));
  s.trade(trade('09:04:10', 900, 1));
  s.tick(t('09:05:03'));
  const last = published.at(-1)!;
  assert.equal(last.final, true);
  assert.equal(last.turnover, 9);
  decimals = 3;
  assert.deepEqual(s.bars(ID).map((b) => b.turnover), [9]);
});
