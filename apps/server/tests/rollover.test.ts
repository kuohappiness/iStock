// 3-12 換日與交易日（docs/tasks/skeleton.md 3a 第 8 點）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCalendar, holidayTables } from '../src/core/calendar.ts';
import { at, startHarness, tempDir } from './harness.ts';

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
