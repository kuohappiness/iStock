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

/** 回補與日 K 都在背景做（回補回來之後的 tick 才合日 K）：時鐘一秒一秒走，等日 K 寫進資料庫，最多 5 秒。 */
async function waitDaily(h: Harness, instrument: string): Promise<Bar[]> {
  const end = Date.now() + 5_000;
  for (;;) {
    const daily = await storedDaily(h, instrument);
    if (daily.length || Date.now() > end) return daily;
    await h.advance(h.clock.now() + 1_000_000);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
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

/** 第 8 檔在 2026-12-01 整天的日 K（模擬行情的預設種子）。 */
const DAILY_8 = { open: 9700, high: 9780, low: 9520, close: 9670, volume: 28_385_000, turnover: 2_740_106_900 };
