// 日 K（docs/tasks/skeleton.md 3a 第 3 點、第 6 點）：整天的 1 分 K 都齊了才合，盤中只看了一段、伺服器重開過的都一樣。
// 預期值是模擬行情自己的整天 1 分 K（不經過核心）在這裡逐根加起來，加上一組寫死的數字。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localToMicros } from '@istock/sdk';
import type { Bar } from '@istock/sdk';
import { at, DAY, startHarness, tempDir } from './harness.ts';
import type { Harness } from './harness.ts';

/** 模擬行情這一檔整天的 1 分 K，逐根加起來的日 K。 */
function expectedDaily(h: Harness, index: number) {
  const inst = h.sim.market.instruments[index]!;
  const minutes = h.sim.market.minuteBars(inst, DAY);
  let high = -Infinity;
  let low = Infinity;
  let volume = 0;
  let turnover = 0;
  for (const m of minutes) {
    if (m.high > high) high = m.high;
    if (m.low < low) low = m.low;
    volume += m.volume;
    turnover += m.turnover ?? 0;
  }
  return { open: minutes[0]!.open, high, low, close: minutes.at(-1)!.close, volume, turnover };
}

async function storedDaily(h: Harness, instrument: string): Promise<Bar[]> {
  await h.storage.flush();
  const from = localToMicros('SIM', DAY);
  return (await h.storage.readBars({ instrument, interval: '1d', from, to: from + 24 * 3600 * 1_000_000 })).bars;
}

/** 回補與日 K 都在背景做（回補回來之後的 tick 才合日 K）：等日 K 寫進資料庫。 */
async function waitDaily(h: Harness, instrument: string): Promise<Bar[]> {
  await h.waitFor(async () => (await storedDaily(h, instrument)).length > 0);
  return storedDaily(h, instrument);
}

const pick = (b: Bar) => ({ open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, turnover: b.turnover });

test('日 K：只在 09:00～10:00 看過的那一檔，收盤前不寫；收盤後把缺的那一段補齊才寫，和整天的一樣', async (t) => {
  const h = await startHarness({ dir: tempDir(t), start: at('08:55:00') });
  const index = 8;
  const id = h.sim.market.instruments[index]!.id;
  h.core.setDemand('d1', 'viewing', [id]);
  await h.settle();
  await h.advance(at('10:00:00'), 5_000_000);
  h.core.setDemand('d1', 'viewing', []);
  await h.advance(at('13:59:00'), 10_000_000);
  await h.settle();
  assert.deepEqual(await storedDaily(h, id), [], '收盤前不寫');
  await h.advance(at('14:10:00'), 5_000_000);
  await h.settle();
  const daily = await waitDaily(h, id);
  assert.equal(daily.length, 1);
  assert.deepEqual(pick(daily[0]!), expectedDaily(h, index));
  // 寫死的數字（模擬行情的種子固定）：和只用 09:00～10:00 合出來的不一樣。
  assert.deepEqual(pick(daily[0]!), DAILY_8);
  const morning = h.sim.market.minuteBars(h.sim.market.instruments[index]!, DAY).filter((m) => m.start < at('10:00:00'));
  assert.notEqual(morning.reduce((sum, m) => sum + m.volume, 0), DAILY_8.volume);
  assert.equal(daily[0]!.incomplete, undefined);
  assert.deepEqual((await h.storage.openGaps()).filter((g) => g.instrument === id), [], '缺口都補好了');
  await h.stop();
});

test('日 K：伺服器在盤中重開、之後沒再看那一檔：收盤後補齊，重開之前寫進去的也算進去', async (t) => {
  const dir = tempDir(t);
  const index = 8;
  const first = await startHarness({ dir, start: at('08:55:00') });
  const id = first.sim.market.instruments[index]!.id;
  first.core.setDemand('d1', 'viewing', [id]);
  await first.settle();
  await first.advance(at('11:00:00'), 5_000_000);
  await first.settle();
  await first.stop();

  const again = await startHarness({ dir, start: at('11:00:30') });
  await again.settle();
  await again.advance(at('14:10:00'), 10_000_000);
  await again.settle();
  const daily = await waitDaily(again, id);
  assert.equal(daily.length, 1);
  assert.deepEqual(pick(daily[0]!), expectedDaily(again, index));
  await again.stop();
});

test('日 K：資料庫裡有不完整的 1 分 K 時標成不完整；寫好之後才補好的那一分鐘讓日 K 重寫', async (t) => {
  const h = await startHarness({ dir: tempDir(t), start: at('08:55:00') });
  const index = 8;
  const inst = h.sim.market.instruments[index]!;
  h.core.setDemand('d1', 'viewing', [inst.id]);
  await h.settle();
  await h.advance(at('13:59:00'), 10_000_000);
  await h.settle();
  // 10:30 那一根在資料庫裡是錯的、標了不完整（像寫進去之後才知道少了成交）。
  const minute = h.sim.market.minuteBars(inst, DAY).find((m) => m.start === at('10:30:00'))!;
  h.storage.enqueueBars([{ table: 'bar', bar: { ...minute, source: 'core', final: true, volume: minute.volume + 1000, incomplete: true } }]);
  await h.storage.flush();
  await h.advance(at('14:05:00'), 5_000_000);
  await h.settle();
  const expected = expectedDaily(h, index);
  const first = await waitDaily(h, inst.id);
  assert.equal(first[0]!.volume, expected.volume + 1000);
  assert.equal(first[0]!.incomplete, true, '合進了不完整的 1 分 K：日 K 標成不完整');
  // 之後才知道那一分鐘要補：補好之後日 K 重寫。
  h.core.bars.addPending({ instrument: inst.id, tradingDay: DAY, from: minute.start, to: minute.start });
  await h.advance(at('14:10:00'), 5_000_000);
  await h.waitFor(async () => (await storedDaily(h, inst.id))[0]?.volume === expected.volume);
  const again = await storedDaily(h, inst.id);
  assert.deepEqual(pick(again[0]!), expected);
  assert.equal(again[0]!.incomplete, undefined);
  await h.stop();
});

test('收盤後 K 線歷史的次數用完：沒補到的那幾檔各記一行、今天不再試（不會每分鐘一行）', async (t) => {
  const events: { event: string; fields?: Record<string, unknown> }[] = [];
  const note = (event: string, fields?: Record<string, unknown>) => { events.push({ event, ...(fields ? { fields } : {}) }); };
  const log = { info: note, warn: note, error: (event: string) => note(event), flush: async () => {}, close: async () => {} };
  // 09:30 才啟動：自選股的 3 檔都從 09:00 缺，盤中不補（沒在看），收盤後補；一天只准查 1 次。
  const h = await startHarness({ dir: tempDir(t), start: at('09:30:00'), core: { log, schedulerLimits: { historyPerDay: 1 } } });
  const ids = h.sim.market.instruments.slice(8, 11).map((i) => i.id);
  h.core.setDemand('d1', 'watchlist', ids);
  await h.settle();
  await h.advance(at('14:10:00'), 10_000_000);
  await h.settle();
  const gaveUp = () => events.filter((e) => e.event === 'core.backfill-gave-up');
  const skipped = () => events.filter((e) => e.event === 'core.backfill-skipped');
  assert.equal(h.adapterCalls.filter((c) => c.kind === 'history').length, 1, '只查了 1 次');
  assert.deepEqual(gaveUp().map((e) => e.fields?.instrument).sort(), ids.filter((id) => h.core.bars.pending(id)).sort(), '沒補到的那幾檔各一行，帶是哪一檔');
  assert.equal(gaveUp().length, 2);
  const before = skipped().length;
  await h.advance(at('15:10:00'), 10_000_000);
  await h.settle();
  assert.equal(skipped().length, before, '之後不再每分鐘試一次、記一行');
  assert.equal(gaveUp().length, 2);
  await h.stop();
});

/** 第 8 檔在 2026-12-01 整天的日 K（模擬行情的預設種子）。 */
const DAILY_8 = { open: 9700, high: 9780, low: 9520, close: 9670, volume: 28_385_000, turnover: 2_740_106_900 };
