// 日 K（docs/tasks/skeleton.md 3a 第 3 點、第 6 點）：收盤後那一份全市場快照（13:45，沒拿到時 14:15、14:45）查完，
// 當天有成交的每一檔寫一根，不查歷史 K。預期值是模擬行情自己的整天 1 分 K（不經過核心）在這裡逐根加起來，加上一組寫死的數字。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localToMicros } from '@istock/sdk';
import type { Bar } from '@istock/sdk';
import { at, DAY, openTestStorage, startHarness, tempDir } from './harness.ts';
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

/** 日 K 在背景寫：等寫進資料庫。 */
async function waitDaily(h: Harness, instrument: string): Promise<Bar[]> {
  await h.waitFor(async () => (await storedDaily(h, instrument)).length > 0);
  return storedDaily(h, instrument);
}

const pick = (b: Bar) => ({ open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, turnover: b.turnover });

/** 這一天有成交的那幾檔（模擬行情自己的 1 分 K，不經過核心）。 */
const tradedIndexes = (h: Harness) => h.sim.market.instruments.flatMap((inst, index) => (h.sim.market.minuteBars(inst, DAY).length ? [index] : []));

/** 每一檔存了的日 K。 */
async function allDaily(h: Harness): Promise<Bar[]> {
  const out: Bar[] = [];
  for (const inst of h.sim.market.instruments) out.push(...await storedDaily(h, inst.id));
  return out;
}

/** 收盤後的刷新先失敗 times 次（之後照常）。 */
function failSnapshots(h: Harness, times: number) {
  const real = h.sim.snapshots.bind(h.sim);
  let left = times;
  h.sim.snapshots = async (ids) => (left-- > 0 ? { ok: false, error: { code: 'disconnected', message: 'test' } } : real(ids));
}

test('日 K：收盤後那一份快照查完，當天有成交的每一檔都寫一根（沒訂過、沒看過的也有），和整天的 1 分 K 加起來一樣；13:45 之前不寫、不查歷史 K', async (t) => {
  const h = await startHarness({ dir: tempDir(t), start: at('08:55:00') });
  await h.settle();
  const id = h.sim.market.instruments[8]!.id;
  const device = h.core.bus.attach();
  device.subscribe(`bar|${id}|regular|1d`);
  await h.advance(at('13:44:50'), 10_000_000);
  await h.settle();
  assert.deepEqual(await allDaily(h), [], '13:45 之前不寫');
  await h.advance(at('13:46:00'), 5_000_000);
  const daily = await waitDaily(h, id);
  assert.equal(daily.length, 1);
  assert.deepEqual(pick(daily[0]!), expectedDaily(h, 8));
  // 寫死的數字（模擬行情的種子固定）。
  assert.deepEqual(pick(daily[0]!), DAILY_8);
  assert.equal(daily[0]!.final, true);
  assert.equal(daily[0]!.incomplete, undefined);
  const pushed = device.take().flatMap((item) => (item.type === 'data' && item.data.type === 'bar' ? [item.data] : []));
  assert.deepEqual(pushed.map(pick), [DAILY_8], '日 K 也推給看著那一檔的裝置');
  const traded = tradedIndexes(h);
  assert.ok(traded.length > 30, '模擬行情大部分的商品這一天有成交');
  for (const [index, inst] of h.sim.market.instruments.entries()) {
    assert.deepEqual((await storedDaily(h, inst.id)).map(pick), traded.includes(index) ? [expectedDaily(h, index)] : [], inst.id);
  }
  assert.equal(h.adapterCalls.filter((c) => c.kind === 'history').length, 0, '日 K 不查歷史 K');
  await h.stop();
});

test('日 K：指數的快照量是 0（真的指數成交只有價格）也照開高低收寫一根', async (t) => {
  const h = await startHarness({ dir: tempDir(t), start: at('08:55:00') });
  const index = h.sim.market.instruments.findIndex((i) => i.kind === 'index');
  assert.ok(index >= 0, '模擬行情有一檔指數');
  const id = h.sim.market.instruments[index]!.id;
  const real = h.sim.snapshots.bind(h.sim);
  h.sim.snapshots = async (ids) => {
    const r = await real(ids);
    return r.ok ? { ok: true, value: r.value.map((s) => (s.instrument === id ? { ...s, volume: 0 } : s)) } : r;
  };
  await h.settle();
  await h.advance(at('13:46:00'), 5_000_000);
  const daily = await waitDaily(h, id);
  const { volume: _v, turnover: _t, ...prices } = expectedDaily(h, index);
  assert.deepEqual({ ...pick(daily[0]!), turnover: undefined }, { ...prices, volume: 0, turnover: undefined });
  await h.stop();
});

test('日 K：收盤後那一份沒查完時不寫（不用盤中的那一份），14:15 的備用時段拿到了才寫；三個時段都沒拿到，當天沒有日 K', async (t) => {
  const h = await startHarness({ dir: tempDir(t), start: at('13:40:00') });
  await h.settle();
  const id = h.sim.market.instruments[8]!.id;
  failSnapshots(h, 1);
  await h.advance(at('13:50:00'), 10_000_000);
  await h.settle();
  assert.deepEqual(await allDaily(h), [], '13:45 沒拿到：不用啟動時（算在 13:05 的時段）那一份寫');
  await h.advance(at('14:16:00'), 10_000_000);
  const daily = await waitDaily(h, id);
  assert.deepEqual(pick(daily[0]!), expectedDaily(h, 8));
  assert.equal((await allDaily(h)).length, tradedIndexes(h).length);
  await h.stop();

  // 13:45、14:15 都沒拿到：14:45 再試一次。
  const twice = await startHarness({ dir: tempDir(t), start: at('13:40:00') });
  await twice.settle();
  failSnapshots(twice, 2);
  await twice.advance(at('14:40:00'), 10_000_000);
  await twice.settle();
  assert.deepEqual(await allDaily(twice), [], '13:45、14:15 都沒拿到');
  await twice.advance(at('14:46:00'), 10_000_000);
  assert.ok(await twice.waitFor(async () => (await allDaily(twice)).length === tradedIndexes(twice).length), '14:45 拿到了才寫');
  await twice.stop();

  const never = await startHarness({ dir: tempDir(t), start: at('13:40:00') });
  await never.settle();
  failSnapshots(never, Infinity);
  await never.advance(at('15:00:00'), 10_000_000);
  await never.settle();
  assert.deepEqual(await allDaily(never), [], '收盤後那一份都沒拿到：不寫');
  await never.stop();
});

test('日 K：寫的時候佇列滿了丟掉的那幾根記成缺口，從收盤後那一份重寫，日 K 的缺口都標成補好', async (t) => {
  const h = await startHarness({ dir: tempDir(t), start: at('13:40:00'), storage: { maxQueue: 5 } });
  await h.settle();
  await h.advance(at('13:46:00'), 10_000_000);
  const traded = tradedIndexes(h);
  assert.ok(await h.waitFor(async () => (await allDaily(h)).length === traded.length), '每一檔都寫進去了');
  assert.ok(h.storage.stats().dropped > 0, '寫的時候有丟掉過');
  for (const index of traded) assert.deepEqual((await storedDaily(h, h.sim.market.instruments[index]!.id)).map(pick), [expectedDaily(h, index)]);
  assert.deepEqual((await h.storage.openGaps()).filter((g) => g.interval === '1d'), [], '日 K 的缺口都標成補好');
  await h.stop();
});

test('日 K：一直寫不進去（每一根都被丟掉）：連續 3 輪之後不再試、記一行，日 K 的缺口留著', async (t) => {
  const events: string[] = [];
  const note = (event: string) => { events.push(event); };
  const log = { info: note, warn: note, error: note, flush: async () => {}, close: async () => {} };
  const h = await startHarness({ dir: tempDir(t), start: at('13:40:00'), storage: { maxQueue: 0 }, core: { log } });
  await h.settle();
  await h.advance(at('13:46:00'), 10_000_000);
  assert.ok(await h.waitFor(async () => events.includes('core.daily-gave-up')), '不再試');
  const passes = events.filter((e) => e === 'core.daily-written').length;
  assert.equal(passes, 3, '試了 3 輪');
  await h.advance(at('13:50:00'), 1_000_000);
  await h.settle();
  assert.equal(events.filter((e) => e === 'core.daily-written').length, passes, '之後不再每個 tick 試一輪');
  assert.equal(events.filter((e) => e === 'core.daily-gave-up').length, 1);
  assert.deepEqual(await allDaily(h), []);
  const open = new Set((await h.storage.openGaps()).filter((g) => g.interval === '1d').map((g) => g.instrument));
  assert.equal(open.size, tradedIndexes(h).length, '每一檔的日 K 缺口都留著');
  await h.stop();
});

/** 等到條件成立（真的時間，最多 ms 毫秒；不推時鐘、不等刷新做完）。 */
async function until(cond: () => boolean, ms = 10_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 5));
  return cond();
}

test('日 K：收盤後那一份的查詢還在路上時正常關機，回應在關機等的時間裡回來：日 K 照樣寫完', async (t) => {
  const dir = tempDir(t);
  const h = await startHarness({ dir, start: at('13:40:00') });
  await h.settle();
  const real = h.sim.snapshots.bind(h.sim);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let sent = false;
  h.sim.snapshots = async (ids) => { sent = true; await gate; return real(ids); };
  await h.advance(at('13:45:10'), 5_000_000);
  assert.ok(await until(() => sent), '收盤後那一份送出去了');
  const stopping = h.core.stop();
  release();
  await stopping;
  const storage = await openTestStorage({ dir });
  const from = localToMicros('SIM', DAY);
  let written = 0;
  for (const inst of h.sim.market.instruments) {
    written += (await storage.readBars({ instrument: inst.id, interval: '1d', from, to: from + 24 * 3600 * 1_000_000 })).bars.length;
  }
  assert.equal(written, tradedIndexes(h).length, '每一檔都寫進去了');
});

test('日 K：超過 1,000 檔分好幾批寫，第一批在寫的時候正常關機：剩下的批照樣寫完', async (t) => {
  const h = await startHarness({ dir: tempDir(t), start: at('13:40:00'), sim: { instruments: 1200 } });
  await h.settle();
  let queued = 0;
  const enqueue = h.storage.enqueueBars.bind(h.storage);
  h.storage.enqueueBars = (rows) => { queued += rows.filter((r) => r.bar.interval === '1d').length; enqueue(rows); };
  const flush = h.storage.flush.bind(h.storage);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let held = false;
  h.storage.flush = async () => {
    if (queued > 0 && !held) { held = true; await gate; }
    return flush();
  };
  await h.advance(at('13:45:10'), 5_000_000);
  assert.ok(await until(() => held, 60_000), '第一批排進去了');
  assert.equal(queued, 1000, '一批 1,000 根');
  const stopping = h.core.stop();
  release();
  await stopping;
  const traded = h.core.snapshots.all().filter((s) => s.tradingDay === DAY && s.volume > 0).length;
  assert.ok(traded > 1000);
  assert.equal(queued, traded, '剩下的批也排進去了');
  assert.equal(h.storage.stats().written, traded, '都寫進去了');
});

test('收盤後每日流量用完：沒補到的那幾檔各記一行、今天不再試（不會每分鐘一行）', async (t) => {
  const events: { event: string; fields?: Record<string, unknown> }[] = [];
  const note = (event: string, fields?: Record<string, unknown>) => { events.push({ event, ...(fields ? { fields } : {}) }); };
  const log = { info: note, warn: note, error: (event: string) => note(event), flush: async () => {}, close: async () => {} };
  // 09:30 才啟動：自選股的 3 檔都從 09:00 缺，盤中不補（沒在看），收盤後補。收盤後的 K 線歷史不算一天的次數
  // （docs/tasks/minute-kbars.md 3.1），這裡用每日流量擋：到 14:00 帳上是 2,120,000（商品清單與快照估的），
  // 預算 2,200,000 只放得下 1 次歷史 K（估 67,500）。
  const h = await startHarness({ dir: tempDir(t), start: at('09:30:00'), core: { log, schedulerLimits: { historyPerDay: 1, dailyBytesFraction: 2_200_000 / 524_288_000, afterCloseBytesFraction: 2_200_000 / 524_288_000 } } });
  const ids = h.sim.market.instruments.slice(8, 11).map((i) => i.id);
  h.core.setDemand('d1', 'watchlist', ids);
  await h.settle();
  // 每一步都等快照查完：機器忙的時候查得慢，會漏掉幾個時段，帳上就少記，預算放得下 2 次。
  while (h.clock.now() < at('14:10:00')) {
    await h.advance(h.clock.now() + 10_000_000, 10_000_000);
    await h.core.snapshots.idle();
  }
  const gaveUp = () => events.filter((e) => e.event === 'core.backfill-gave-up');
  const skipped = () => events.filter((e) => e.event === 'core.backfill-skipped');
  await h.waitFor(() => gaveUp().length === 2 && h.adapterCalls.some((c) => c.kind === 'history'));
  assert.equal(h.adapterCalls.filter((c) => c.kind === 'history').length, 1, '只查了 1 次');
  assert.deepEqual(gaveUp().map((e) => e.fields?.venue), ['SIM', 'SIM'], '沒補到的那幾檔各一行，只寫市場（寫了代號就等於寫了持有哪幾檔，帳務 AC-3-4）');
  assert.equal(ids.filter((id) => h.core.bars.pending(id)).length, 2);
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

test('日 K（R4-S2）：收盤後那一份查到一半時正常關機，重開之後備用的時段照樣再查，當天有日 K', async (t) => {
  const dir = tempDir(t);
  const first = await startHarness({ dir, start: at('13:40:00') });
  await first.settle();
  // 13:45 的那一次一直不回（查詢卡住）：正常關機時還在等。
  first.sim.snapshots = () => new Promise(() => {});
  await first.advance(at('13:46:00'), 10_000_000);
  // 等那一次真的送出去（送出之前就關機的，帳會退回去，是另一條已經測過的路）。
  const sent = () => first.adapterCalls.filter((c) => c.kind === 'snapshots').length === 2;
  for (let i = 0; i < 1000 && !sent(); i++) await new Promise((resolve) => setTimeout(resolve, 2));
  assert.ok(sent(), '13:45 那一次送出去了');
  await first.stop();

  const again = await startHarness({ dir, start: at('13:50:00') });
  await again.settle();
  assert.deepEqual(await allDaily(again), [], '13:45 的時段帳上記過了，重開不再查');
  await again.advance(at('14:16:00'), 10_000_000);
  assert.ok(await again.waitFor(async () => (await allDaily(again)).length === tradedIndexes(again).length), '14:15 的備用時段拿到了');
  await again.stop();
});

test('日 K（R4-S2）：14:45 之後才啟動、啟動那一次失敗：之後還有備用的時段（到當天 23:45），拿到了就寫', async (t) => {
  let failing = true;
  const h = await startHarness({
    dir: tempDir(t), start: at('15:00:00'),
    onAdapter(sim) {
      const real = sim.snapshots.bind(sim);
      sim.snapshots = async (ids) => (failing ? { ok: false, error: { code: 'disconnected', message: 'test' } } : real(ids));
    },
  });
  await h.settle();
  assert.deepEqual(await allDaily(h), [], '啟動那一次失敗');
  failing = false;
  await h.advance(at('15:50:00'), 10_000_000);
  assert.ok(await h.waitFor(async () => (await allDaily(h)).length === tradedIndexes(h).length), '15:45 的備用時段拿到了');
  const calls = h.adapterCalls.filter((c) => c.kind === 'snapshots').length;
  await h.advance(at('17:00:00'), 60_000_000);
  await h.settle();
  assert.equal(h.adapterCalls.filter((c) => c.kind === 'snapshots').length, calls, '拿到了之後備用的時段不再查');
  await h.stop();
});

test('日 K（R4-S3）：收盤後那一份每一批都回成功、但少回幾檔：只寫這一次有回來的那幾檔，少回的那一檔不用盤中的價量寫', async (t) => {
  const h = await startHarness({ dir: tempDir(t), start: at('09:00:00') });
  await h.settle();
  const traded = tradedIndexes(h);
  const missing = h.sim.market.instruments[traded[0]!]!.id;
  // 盤中看著少回的那一檔：手上有它盤中的價量。
  h.core.setDemand('d1', 'viewing', [missing]);
  await h.advance(at('13:40:00'), 10_000_000);
  await h.settle();
  assert.ok((h.core.snapshots.get(missing)?.volume ?? 0) > 0, '盤中有成交');
  const real = h.sim.snapshots.bind(h.sim);
  h.sim.snapshots = async (ids) => {
    const result = await real(ids);
    return result.ok ? { ok: true, value: result.value.filter((s) => s.instrument !== missing) } : result;
  };
  await h.advance(at('13:46:00'), 10_000_000);
  assert.ok(await h.waitFor(async () => (await allDaily(h)).length === traded.length - 1), '有回來的那幾檔都寫了');
  assert.deepEqual(await storedDaily(h, missing), [], '少回的那一檔不寫');
  await h.stop();
});
