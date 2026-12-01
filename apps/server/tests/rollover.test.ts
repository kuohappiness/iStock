// 3-12 換日與交易日（docs/tasks/skeleton.md 3a 第 8 點）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCalendar, holidayTables } from '../src/core/calendar.ts';
import { at, DAY, ohlcv, startHarness, tempDir } from './harness.ts';

test('3-12 休市日的表上的日子沒有盤中；表上沒有的年份是「不知道」，照交易日處理', () => {
  const calendar = createCalendar(holidayTables({ simHolidays: ['2026-12-02'] }));
  assert.equal(calendar.isTradingDay('SIM', '2026-12-02'), false);
  assert.equal(calendar.isTradingDay('SIM', '2026-12-05'), false, '星期六');
  assert.equal(calendar.isTradingDay('SIM', '2026-12-03'), true);
  for (let minute = 0; minute < 24 * 60; minute += 5) {
    const hms = `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}:00`;
    assert.equal(calendar.phaseAt('SIM', at(hms, '2026-12-02')), 'closed', hms);
  }
  assert.equal(calendar.tradingDayAt('SIM', at('10:00:00', '2026-12-02')), '2026-12-01', '休市日不換日');
  assert.equal(calendar.tradingDayAt('SIM', at('07:59:59', '2026-12-03')), '2026-12-01');
  assert.equal(calendar.tradingDayAt('SIM', at('08:00:00', '2026-12-03')), '2026-12-03');
  const unknown = createCalendar({});
  assert.equal(unknown.isTradingDay('TWSE', '2026-12-01'), undefined);
  assert.equal(unknown.phaseAt('TWSE', at('10:00:00')), 'continuous');
  unknown.markClosed('TWSE', '2026-12-01');
  assert.equal(unknown.phaseAt('TWSE', at('10:00:00')), 'closed', '使用者標記休市');
});

test('3-12 換日之後換世代、流水號從 1 開始、前一天的即時狀態清掉；休市日不換日、狀態是休市', async (t) => {
  const h = await startHarness({ dir: tempDir(t), start: at('13:00:00'), sim: { holidays: ['2026-12-02'] } });
  const id = h.sim.market.instruments[0]!.id;
  const stream = `trade|${id}|regular`;
  h.core.setDemand('d1', 'viewing', [id]);
  await h.settle();
  await h.advance(at('13:31:00'));
  const before = h.core.bus.stream(stream)!;
  assert.ok(before.seq > 0);
  assert.ok(h.core.bars.bars(id).length > 0);
  await h.advance(at('10:00:00', '2026-12-02'), 60_000_000);
  assert.equal(h.core.tradingDay, '2026-12-01', '休市日繼續顯示上一個交易日');
  assert.equal(h.core.status().market, 'closed');
  assert.equal(h.core.bus.stream(stream)!.generation, before.generation);
  await h.advance(at('08:00:01', '2026-12-03'), 60_000_000);
  await h.settle();
  assert.equal(h.core.tradingDay, '2026-12-03');
  assert.notEqual(h.core.bus.stream(stream)!.generation, before.generation);
  assert.equal(h.core.bus.stream(stream)!.seq, 0);
  assert.deepEqual(h.core.bars.bars(id), [], '前一天的 K 棒清掉');
  assert.ok(h.core.snapshots.all().every((s) => s.tradingDay === '2026-12-03'), '前一天的快照清掉');
  await h.advance(at('09:00:10', '2026-12-03'));
  const consumer = h.core.bus.attach();
  consumer.subscribe(stream);
  await h.advance(at('09:00:30', '2026-12-03'));
  const first = consumer.take().find((i) => i.type === 'data');
  assert.ok(first && first.type === 'data' && first.seq > 1);
  assert.equal(h.core.bus.stream(stream)!.generation, first.generation);
  await h.stop();
});

test('3a-4 全市場快照的每個時段都刷新：08:00 啟動（tick 的時間有零頭）08:45 與 09:05 都有；08:50 啟動 09:05 照樣有；13:28 啟動拿得到收盤的', async (t) => {
  const refreshes = (h: { adapterCalls: { kind: string }[] }) => h.adapterCalls.filter((c) => c.kind === 'snapshots').length;
  const early = await startHarness({ dir: tempDir(t), start: at('08:00:00') });
  await early.settle();
  assert.equal(refreshes(early), 1, '啟動時一次');
  // 每一步 7.013 秒：tick 的時間落在時段之後幾毫秒到幾秒，兩次之間不會剛好 20 分鐘。
  await early.advance(at('08:46:00'), 7_013_000);
  await early.settle();
  assert.equal(refreshes(early), 2, '08:45');
  await early.advance(at('09:06:00'), 6_997_000);
  await early.settle();
  assert.equal(refreshes(early), 3, '09:05');
  await early.stop();

  const late = await startHarness({ dir: tempDir(t), start: at('08:50:00') });
  await late.settle();
  await late.advance(at('09:06:00'), 10_000_000);
  await late.settle();
  assert.equal(refreshes(late), 2, '08:50 啟動（算在 08:45）之後 09:05 照樣刷新');
  await late.stop();

  const close = await startHarness({ dir: tempDir(t), start: at('13:28:00') });
  const index = 8;
  const inst = close.sim.market.instruments[index]!;
  await close.settle();
  await close.advance(at('13:46:00'), 10_000_000);
  await close.settle();
  const minutes = close.sim.market.minuteBars(inst, DAY);
  const snap = close.core.snapshots.get(inst.id)!;
  assert.deepEqual(
    { last: snap.last, volume: snap.volume },
    { last: minutes.at(-1)!.close, volume: minutes.reduce((sum, m) => sum + m.volume, 0) },
    '13:45 那一次拿到收盤的價量',
  );
  await close.stop();
});

test('3a-4 收盤後（13:45）那一次查失敗：14:15 再試一次拿到收盤的，拿到了 14:45 就不再查；失敗之後重開，同一個時段會再查', async (t) => {
  const refreshes = (h: { adapterCalls: { kind: string }[] }) => h.adapterCalls.filter((c) => c.kind === 'snapshots').length;
  const closing = (h: Awaited<ReturnType<typeof startHarness>>, index: number) => {
    const minutes = h.sim.market.minuteBars(h.sim.market.instruments[index]!, DAY);
    return { last: minutes.at(-1)!.close, volume: minutes.reduce((sum, m) => sum + m.volume, 0) };
  };
  const pick = (h: Awaited<ReturnType<typeof startHarness>>, index: number) => {
    const snap = h.core.snapshots.get(h.sim.market.instruments[index]!.id)!;
    return { last: snap.last, volume: snap.volume };
  };
  const failOnce = (h: Awaited<ReturnType<typeof startHarness>>) => {
    const real = h.sim.snapshots.bind(h.sim);
    h.sim.snapshots = async (ids) => { h.sim.snapshots = real; return { ok: false, error: { code: 'disconnected', message: 'test' } }; };
  };

  const dir = tempDir(t);
  const h = await startHarness({ dir, start: at('13:00:00') });
  await h.settle();
  // 13:05 那一次先等它做完：時鐘一步 10 秒地走、不等刷新，它要是到收盤後才送出去，拿到的就已經是收盤的價量。
  await h.advance(at('13:05:10'), 10_000_000);
  await h.settle();
  await h.advance(at('13:44:50'), 10_000_000);
  failOnce(h);
  await h.advance(at('13:46:00'), 10_000_000);
  await h.settle();
  const failed = refreshes(h);
  assert.notDeepEqual(pick(h, 8), closing(h, 8), '13:45 那一次沒拿到');
  await h.advance(at('14:16:00'), 10_000_000);
  await h.settle();
  assert.equal(refreshes(h), failed + 1, '14:15 再試一次');
  assert.deepEqual(pick(h, 8), closing(h, 8), '拿到收盤的價量');
  await h.advance(at('15:00:00'), 10_000_000);
  await h.settle();
  assert.equal(refreshes(h), failed + 1, '拿到了，14:45 不再查');
  await h.stop();

  // 13:45 那一次失敗、13:50 重開：同一個時段再查一次。
  const dir2 = tempDir(t);
  const first = await startHarness({ dir: dir2, start: at('13:40:00') });
  await first.settle();
  failOnce(first);
  await first.advance(at('13:46:00'), 10_000_000);
  await first.settle();
  await first.stop();
  const again = await startHarness({ dir: dir2, start: at('13:50:00') });
  await again.settle();
  assert.equal(refreshes(again), 1, '重開時再查');
  assert.deepEqual(pick(again, 8), closing(again, 8));
  await again.stop();
});

test('3a-4 重開之後才開始看的那一檔：開盤價、最高最低用存起來的與之後刷新回來的合起來', async (t) => {
  const dir = tempDir(t);
  const index = 8;
  const first = await startHarness({ dir, start: at('08:55:00') });
  await first.settle();
  await first.advance(at('10:06:00'), 10_000_000);
  await first.settle();
  await first.stop();

  const again = await startHarness({ dir, start: at('10:12:00') });
  const inst = again.sim.market.instruments[index]!;
  again.core.setDemand('d1', 'viewing', [inst.id]);
  await again.settle();
  assert.ok((again.core.snapshots.get(inst.id)?.volume ?? 0) > 0, '重開時就有存起來的那一份');
  await again.advance(at('10:36:00'), 5_000_000);
  await again.settle();
  const minutes = again.sim.market.minuteBars(inst, DAY).filter((m) => m.start < at('10:36:00'));
  const snap = again.core.snapshots.get(inst.id)!;
  assert.deepEqual(
    { open: snap.open, high: snap.high, low: snap.low },
    { open: minutes[0]!.open, high: Math.max(...minutes.map((m) => m.high)), low: Math.min(...minutes.map((m) => m.low)) },
  );
  await again.stop();
});

test('3-12 換日：來源的參考價還是空的那一份不存（重開時再查）；兩天各用自己收盤後那一份寫日 K', async (t) => {
  const h = await startHarness({ dir: tempDir(t), start: at('13:40:00') });
  const inst = h.sim.market.instruments[8]!;
  await h.settle();
  const daily = async (day: string) => {
    await h.storage.flush();
    const from = at('00:00:00', day);
    return (await h.storage.readBars({ instrument: inst.id, interval: '1d', from, to: from + 24 * 3600 * 1_000_000 })).bars;
  };
  await h.advance(at('13:46:00'), 10_000_000);
  assert.ok(await h.waitFor(async () => (await daily(DAY)).length === 1), '第一天寫了日 K');
  // 隔天早上來源還沒換成新的一天的參考價。
  const instruments = h.sim.instruments.bind(h.sim);
  h.sim.instruments = async () => { const r = await instruments(); return r.ok ? { ok: true, value: { ...r.value, days: [] } } : r; };
  await h.advance(at('08:00:01', '2026-12-02'), 60_000_000);
  await h.settle();
  assert.equal(h.core.tradingDay, '2026-12-02');
  assert.equal(await h.storage.loadInstruments('2026-12-02'), undefined, '參考價是空的不存');
  assert.deepEqual(await daily('2026-12-02'), [], '新的一天收盤前沒有日 K');
  await h.advance(at('13:46:00', '2026-12-02'), 60_000_000);
  assert.ok(await h.waitFor(async () => (await daily('2026-12-02')).length === 1), '新的一天寫了日 K');
  const second = (await daily('2026-12-02'))[0]!;
  const minutes = h.sim.market.minuteBars(inst, '2026-12-02');
  assert.deepEqual({ close: second.close, volume: second.volume }, { close: minutes.at(-1)!.close, volume: minutes.reduce((sum, m) => sum + m.volume, 0) });
  assert.equal((await daily(DAY)).length, 1, '第一天的還在');
  await h.stop();
});

test('3-12 換日做到一半丟錯：訂著的那一檔照樣從換日的時候開始收（成交不會整天被丟掉、也不會沒有缺口）', async (t) => {
  const h = await startHarness({ dir: tempDir(t), start: at('13:00:00') });
  const inst = h.sim.market.instruments[8]!;
  h.core.setDemand('d1', 'viewing', [inst.id]);
  await h.settle();
  await h.advance(at('14:10:00'), 10_000_000);
  // 換日的中途丟錯（代替「清掉停掉查詢的狀態時寫不進去」這類儲存的錯）。
  const reset = h.core.snapshots.reset.bind(h.core.snapshots);
  h.core.snapshots.reset = () => { h.core.snapshots.reset = reset; throw new Error('test'); };
  await assert.rejects(h.advance(at('08:00:01', '2026-12-02'), 60_000_000));
  assert.equal(h.core.tradingDay, '2026-12-02');
  await h.advance(at('09:10:00', '2026-12-02'), 1_000_000);
  await h.settle();
  const expected = h.sim.market.minuteBars(inst, '2026-12-02').filter((m) => m.start < at('09:09:00', '2026-12-02'));
  const got = h.core.bars.bars(inst.id).filter((b) => b.start < at('09:09:00', '2026-12-02'));
  assert.ok(expected.length > 5);
  assert.deepEqual(ohlcv(got), ohlcv(expected));
  await h.stop();
});

test('3-12 交易日到 09:10 沒有資料時，狀態是「市場狀態不明」，不是休市；來源斷著時是「來源失聯」', async (t) => {
  // 模擬行情那天不開盤（像颱風假），但休市日的表上沒有：核心照交易日處理。
  const h = await startHarness({ dir: tempDir(t), start: at('08:30:00', '2026-12-02'), sim: { holidays: ['2026-12-02'] }, holidays: [] });
  assert.equal(h.core.tradingDay, '2026-12-02');
  await h.advance(at('09:09:59', '2026-12-02'), 10_000_000);
  assert.equal(h.core.status().market, 'normal');
  await h.advance(at('09:10:00', '2026-12-02'), 1_000_000);
  assert.equal(h.core.status().market, 'unknown');
  await h.stop();

  const down = await startHarness({ dir: tempDir(t), start: at('08:30:00', '2026-12-02'), sim: { holidays: ['2026-12-02'], disconnect: { at: '09:05:00', seconds: 900 } }, holidays: [] });
  await down.advance(at('09:11:00', '2026-12-02'), 10_000_000);
  assert.equal(down.core.status().market, 'sourceDown');
  await down.stop();
});
