// 模擬行情的除權息與減資（docs/tasks/skeleton.md 5b「模擬行情加上除權息」、草案 2.10）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isOnTick } from '@istock/sdk';
import { createMarket } from '../src/market.ts';

const market = createMarket({ seed: 1, instruments: 60, scenario: 'normal', corporateActions: true });

test('每檔股票每年一次除息，事件那天的參考價和 instrumentDay 對得上，prevClose 是前一個交易日的收盤；指數沒有除權息', () => {
  const indexes = market.instruments.filter((i) => i.kind === 'index');
  assert.equal(indexes.length, 1);
  for (const inst of indexes) assert.deepEqual(market.corporateActions(inst, '2024-01-01', '2026-12-31'), [], `${inst.id} 指數沒有除權息`);
  for (const inst of market.instruments.filter((i) => i.kind !== 'index')) {
    const actions = market.corporateActions(inst, '2024-01-01', '2026-12-31');
    const dividends = actions.filter((a) => a.kind === 'dividend');
    assert.equal(dividends.length, 3, `${inst.id} 三年三次除息`);
    assert.deepEqual(dividends.map((a) => a.tradingDay.slice(0, 4)), ['2024', '2025', '2026']);
    for (const a of actions) {
      const ordinal = market.calendar.ordinal(a.tradingDay);
      const prevDay = market.calendar.fromOrdinal(ordinal - 1);
      assert.equal(a.prevClose, market.plan(inst, prevDay).close, `${inst.id} ${a.tradingDay} 的 prevClose`);
      const day = market.instrumentRecords(a.tradingDay, 0).days.find((d) => d.instrument === inst.id)!;
      assert.equal(a.referencePrice, day.referencePrice);
      assert.ok(isOnTick(inst.rule, a.referencePrice), '參考價在升降單位上');
      if (a.kind === 'dividend') assert.ok(a.referencePrice < a.prevClose, '除權息之後參考價變低');
      else assert.ok(a.referencePrice > a.prevClose, '減資之後參考價變高');
    }
  }
});

test('沒有事件的日子，參考價就是前一個交易日的收盤', () => {
  const inst = market.instruments[0]!;
  const eventDays = new Set(market.corporateActions(inst, '2024-01-01', '2026-12-31').map((a) => a.tradingDay));
  let checked = 0;
  for (let ordinal = 1; ordinal < 300; ordinal++) {
    const day = market.calendar.fromOrdinal(ordinal);
    if (eventDays.has(day)) continue;
    assert.equal(market.plan(inst, day).referencePrice, market.plan(inst, market.calendar.fromOrdinal(ordinal - 1)).close, day);
    checked++;
  }
  assert.ok(checked > 290);
});

test('約三分之一的檔配股，少數減資；種子相同結果一樣（寫死的例子）', () => {
  const all = market.instruments.flatMap((inst) => market.corporateActions(inst, '2024-01-01', '2026-12-31'));
  assert.equal(all.filter((a) => a.kind === 'capitalReduction').length, 1);
  assert.deepEqual(market.corporateActions(market.instruments[0]!, '2024-01-01', '2026-12-31').map((a) => [a.tradingDay, a.prevClose, a.referencePrice]), [
    ['2024-07-30', 43650, 40100], ['2025-09-03', 50800, 46250], ['2026-08-27', 52800, 50800],
  ]);
  // 只看一段日期。
  assert.deepEqual(market.corporateActions(market.instruments[0]!, '2025-01-01', '2025-12-31').map((a) => a.tradingDay), ['2025-09-03']);
});

test('沒打開時沒有事件、參考價都等於前一天收盤（第 1 段的雜湊不變）', () => {
  const plain = createMarket({ seed: 1, instruments: 3, scenario: 'normal' });
  const inst = plain.instruments[0]!;
  assert.deepEqual(plain.corporateActions(inst, '2024-01-01', '2026-12-31'), []);
  assert.equal(plain.plan(inst, '2024-07-30').referencePrice, plain.plan(inst, '2024-07-29').close);
});

test('session 的時鐘：從指定的時間開始，停住、恢復、往後跳；不准往回撥', async () => {
  const { createClock } = await import('../src/clock.ts');
  const { localTextToMicros } = await import('@istock/sdk');
  let ms = 1_000_000;
  const clock = createClock({ kind: 'session', day: '2026-12-01', startAt: '09:30', systemNow: () => ms });
  const at = (hms: string) => localTextToMicros(`2026-12-01T${hms}`);
  assert.equal(clock.now(), at('09:30:00'));
  ms += 2000;
  assert.equal(clock.now(), at('09:30:02'));
  clock.pause();
  ms += 5000;
  assert.equal(clock.now(), at('09:30:02'));
  assert.equal(clock.paused, true);
  clock.jumpTo(at('10:00:00'));
  ms += 1000;
  assert.equal(clock.now(), at('10:00:00'), '跳完還是停著');
  clock.resume();
  ms += 1500;
  assert.equal(clock.now(), at('10:00:01.5'));
  assert.throws(() => clock.jumpTo(at('09:00:00')));
  assert.throws(() => createClock({ kind: 'session', startAt: '25:00' }));
  const fast = createClock({ kind: 'fast', speed: 10, day: '2026-12-01', systemNow: () => ms });
  ms += 1000;
  assert.equal(fast.now(), at('08:30:10'));
});
