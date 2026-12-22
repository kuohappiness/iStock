// 斷線、電腦睡著之後補回缺的 1 分 K（docs/tasks/gap-backfill.md 第 4 節 GB-1～GB-9、GB-12、GB-13）：正在看的那一檔重新接上之後自己補齊，
// 和來源的歷史 1 分 K 一根一根比。模擬行情、手動時鐘、暫存資料夾。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Bar, SourceStatus, Trade } from '@istock/sdk';
import { createBarSynthesizer } from '../src/core/bars.ts';
import { at, DAY, ohlcv, startHarness, tempDir } from './harness.ts';
import type { Harness, HarnessOptions } from './harness.ts';
import type { Logger } from '../src/core/log.ts';

const MINUTE = 60_000_000;

/** 同時收著、沒在看的（像自選股）：重新接上之後很快就有資料，不用等正在看的那一檔自己成交。 */
const watched = (h: Harness) => h.sim.market.instruments.slice(20, 30).map((i) => i.id);

/** 起一個核心，正在看一檔（start 那一刻打開），另外收著十檔。 */
async function viewing(t: { after(fn: () => Promise<void>): void }, start: string, options: Partial<HarnessOptions> = {}) {
  const h = await startHarness({ dir: tempDir(t), start: at(start), ...options });
  const id = h.sim.market.instruments[2]!.id;
  h.core.setDemand('d1', 'viewing', [id]);
  h.core.setDemand('d1', 'recent', watched(h));
  await h.settle();
  return { h, id };
}

const openGapsOf = async (h: Harness, id: string) => (await h.storage.openGaps()).filter((g) => g.instrument === id);
const historyCalls = (h: Harness) => h.adapterCalls.filter((c) => c.kind === 'history').length;

/** 等送出去的查詢都做完（盤中）：查詢送出之前要先把帳寫進資料庫，花的是真的時間，手動時鐘走得比它快。 */
async function answered(h: Harness, calls = () => historyCalls(h)): Promise<void> {
  await h.settle();
  const end = Date.now() + 10_000;
  while (calls() < h.core.scheduler.status().historyToday) {
    assert.ok(Date.now() < end, '查詢 10 秒內沒有送到來源');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  await h.settle();
}

/** 走到那一刻，每 10 秒等一次送出去的查詢：機器忙的時候一次查詢花的真實時間可能比走完幾分鐘還久，後面該送的就來不及送。 */
async function walk(h: Harness, until: number, calls?: () => number): Promise<void> {
  while (h.clock.now() < until) {
    await h.advance(Math.min(until, h.clock.now() + MINUTE / 6), 1_000_000);
    await answered(h, calls);
  }
}

/** 來源的歷史 1 分 K 裡，start 在 until 以前（不含）的。 */
async function truth(h: Harness, id: string, until: number): Promise<Bar[]> {
  const result = await h.sim.historyBars({ instrument: id, interval: '1m', start: DAY, end: DAY });
  assert.ok(result.ok);
  return result.value.filter((b) => b.start < until);
}
/** until 以前還缺的（或不完整的）那幾分鐘。 */
async function missing(h: Harness, id: string, until: number): Promise<string[]> {
  const have = new Map(h.core.bars.bars(id).filter((b) => !b.incomplete).map((b) => [b.start, b]));
  return (await truth(h, id, until)).filter((b) => !have.has(b.start)).map((b) => new Date(b.start / 1000 + 8 * 3600_000).toISOString().slice(11, 16));
}
async function assertFilled(h: Harness, id: string, until: number, what: string) {
  assert.deepEqual(await missing(h, id, until), [], what);
  assert.deepEqual(ohlcv(h.core.bars.bars(id).filter((b) => b.start < until)), ohlcv(await truth(h, id, until)), `${what}：每一根和來源一樣`);
}

/** 來源的狀態變了（像轉接器送來的）；「連不上」時模擬行情照推的成交不會進 K 棒。 */
const source = (h: Harness, state: SourceStatus['state']) => h.inject({ type: 'sourceStatus', v: 0, source: 'sim', ts: h.clock.now(), venue: 'SIM', state });

test('GB-1 盤中才打開的一檔（前面補過一次），之後斷線 20 分鐘：連回來兩分鐘內自己補齊，不等收盤', async (t) => {
  const { h, id } = await viewing(t, '09:30:10', { sim: { disconnect: { at: '10:00:30', seconds: 1200 } } });
  await walk(h, at('10:00:00'));
  await assertFilled(h, id, at('09:59:00'), '斷線之前');
  await walk(h, at('10:22:30'));
  await assertFilled(h, id, at('10:22:00'), '斷線 20 分鐘那段');
  assert.deepEqual(await openGapsOf(h, id), [], '缺口都記成補好');
  // 存進資料庫的（網頁重新拿的那一份）也一樣
  const stored = await h.storage.readBars({ instrument: id, interval: '1m', from: at('09:00:00'), to: at('10:22:00') });
  assert.deepEqual(ohlcv(stored.bars), ohlcv(await truth(h, id, at('10:22:00'))));
  assert.ok(stored.bars.every((b) => !b.incomplete));
  await h.stop();
});

test('GB-2 同一天斷三次（各 5 分鐘）：每一次都補齊', async (t) => {
  const { h, id } = await viewing(t, '08:30:00');
  for (const [down, up, check] of [['09:20:20', '09:25:40', '09:28:00'], ['10:10:20', '10:15:40', '10:18:00'], ['11:00:20', '11:05:40', '11:08:00']] as const) {
    await h.advance(at(down), 2_000_000);
    source(h, 'reconnecting');
    await h.advance(at(up), 2_000_000);
    source(h, 'connected');
    await walk(h, at(check));
    await assertFilled(h, id, at(check) - MINUTE, `${down} 斷的那一次`);
  }
  await h.stop();
});

for (const order of ['醒來先檢查、再收到', '先收到、再檢查'] as const) {
  test(`GB-3 電腦睡 20 分鐘，睡著前最後一筆成交醒來才送到（${order}）：不當成已經接上，照樣補齊`, async (t) => {
    const { h, id } = await viewing(t, '08:30:00', { sim: { stall: { at: '10:00:30' } }, core: { sleepGapMicros: MINUTE } });
    await walk(h, at('10:00:30'));
    const last = h.core.bars.bars(id).at(-1)!;
    assert.equal(last.start, at('10:00:00'));
    h.clock.set(at('10:20:20'));
    const late: Trade = { type: 'trade', v: 0, instrument: id, source: 'sim', ts: at('10:00:29'), price: last.close, size: 0, side: 'unknown' };
    if (order === '先收到、再檢查') h.inject(late);
    await h.core.tick();
    if (order === '醒來先檢查、再收到') h.inject(late);
    // 睡著那段的成交真的來源不會補送：從醒來那一刻才開始推。
    h.sim.recover({ attempt: 1, evidence: 'missed' });
    await walk(h, at('10:22:30'));
    await assertFilled(h, id, at('10:22:00'), '睡著那段');
    assert.deepEqual(await openGapsOf(h, id), []);
    await h.stop();
  });
}

test('GB-4 連回來的第一次查詢失敗（網路剛恢復）：隔一分鐘再查，照樣補齊', async (t) => {
  const { h, id } = await viewing(t, '08:30:00', { sim: { disconnect: { at: '10:00:30', seconds: 1200 } } });
  const adapter = h.core.adapter;
  const real = adapter.historyBars.bind(adapter);
  let calls = 0;
  adapter.historyBars = async (request) => (++calls <= 2 ? { ok: false, error: { code: 'disconnected', message: 'test' } } : real(request));
  await walk(h, at('10:25:00'), () => calls);
  assert.ok(calls >= 3, `查了 ${calls} 次`);
  adapter.historyBars = real;
  await assertFilled(h, id, at('10:24:00'), '前兩次失敗');
  await h.stop();
});

test('GB-5 連回來、收到新的資料就先補一次，不等那一分鐘結束；那一分鐘結束後再補完', async (t) => {
  const { h, id } = await viewing(t, '08:30:00', { sim: { disconnect: { at: '10:00:30', seconds: 1200 } } });
  await walk(h, at('10:20:29'));
  assert.equal(historyCalls(h), 0, '還沒連回來不查');
  assert.equal((await missing(h, id, at('10:20:00'))).length, 20);
  await h.advance(at('10:20:30'), 1_000_000);
  // 正在看的那一檔馬上有成交：缺口已經記下來，先補的那一次補不到接上的那一分鐘，也不能因此晚一點才補完
  const last = h.core.bars.bars(id).at(-1)!;
  h.inject({ type: 'trade', v: 0, instrument: id, source: 'sim', ts: at('10:20:30'), price: last.close, size: 1000, side: 'unknown' });
  await walk(h, at('10:20:40'));
  assert.equal(historyCalls(h), 1, '先補一次');
  assert.deepEqual(await missing(h, id, at('10:20:00')), [], '斷線那 20 分鐘先補上了');
  assert.equal(h.core.bars.bars(id).find((b) => b.start === at('10:20:00'))?.incomplete, true, '接上的那一分鐘只有後半段');
  await walk(h, at('10:21:10'));
  assert.equal(historyCalls(h), 2, '那一分鐘結束後再補一次，之後就不查了');
  await assertFilled(h, id, at('10:21:00'), '補完');
  await h.advance(at('10:40:00'), 2_000_000);
  assert.equal(historyCalls(h), 2);
  await h.stop();
});

test('GB-6 醒來了但還沒有新的資料（網路還沒通）：先不查，資料來了才查', async (t) => {
  const { h, id } = await viewing(t, '08:30:00', { sim: { stall: { at: '10:00:30' } }, core: { sleepGapMicros: MINUTE } });
  await walk(h, at('10:00:30'));
  h.clock.set(at('10:20:20'));
  await h.core.tick();
  // 睡著前送到一半的五檔不算新的資料
  h.inject({ type: 'book', v: 0, instrument: id, source: 'sim', ts: at('10:00:29'), bids: [], asks: [] });
  await walk(h, at('10:20:50'));
  assert.equal(historyCalls(h), 0);
  h.sim.recover({ attempt: 1, evidence: 'missed' });
  await walk(h, at('10:20:58'));
  assert.equal(historyCalls(h), 1);
  assert.deepEqual(await missing(h, id, at('10:20:00')), []);
  await h.stop();
});

test('GB-6 斷線的時候換到另一檔（以前收過、退訂了的）：連回來之前不查', async (t) => {
  const { h, id } = await viewing(t, '08:30:00', { sim: { disconnect: { at: '10:00:30', seconds: 1200 } }, core: { retentionMicros: 1_000_000 } });
  const other = h.sim.market.instruments[5]!.id;
  h.core.setDemand('d1', 'viewing', [other]);
  await h.settle();
  await h.advance(at('09:50:00'), 2_000_000);
  h.core.setDemand('d1', 'viewing', [id]);
  await h.settle();
  await h.advance(at('10:10:00'), 2_000_000);
  await answered(h);
  const before = historyCalls(h);
  h.core.setDemand('d1', 'viewing', [other]);
  await h.settle();
  await walk(h, at('10:20:29'));
  assert.equal(historyCalls(h), before);
  await walk(h, at('10:20:40'));
  assert.equal(historyCalls(h), before + 1);
  assert.deepEqual(await missing(h, other, at('10:20:00')), []);
  await h.stop();
});

test('GB-6 斷線之前就有還沒補的缺口（盤中才打開、馬上斷線）：斷著的時候不查，不浪費次數', async (t) => {
  const { h, id } = await viewing(t, '09:30:10', { sim: { disconnect: { at: '09:30:50', seconds: 1200 } } });
  const last = h.core.bars.bars(id).at(-1)?.close ?? 10_000;
  h.inject({ type: 'trade', v: 0, instrument: id, source: 'sim', ts: at('09:30:20'), price: last, size: 1000, side: 'unknown' });
  assert.ok(h.core.bars.pending(id), '缺口在斷線之前就記下來了');
  await walk(h, at('09:50:40'));
  assert.equal(historyCalls(h), 0, '還沒連回來不查');
  await walk(h, at('09:52:30'));
  await assertFilled(h, id, at('09:52:00'), '連回來之後');
  await h.stop();
});

test('GB-6 醒來了、網路還沒通（來源還說連著）：之前就有的缺口也不查', async (t) => {
  const { h, id } = await viewing(t, '09:30:10', { sim: { stall: { at: '09:30:50' } }, core: { sleepGapMicros: MINUTE } });
  h.inject({ type: 'trade', v: 0, instrument: id, source: 'sim', ts: at('09:30:20'), price: 10_000, size: 1000, side: 'unknown' });
  await h.advance(at('09:30:50'), 1_000_000);
  h.clock.set(at('09:50:20'));
  await walk(h, at('09:50:45'));
  assert.equal(historyCalls(h), 0);
  h.sim.recover({ attempt: 1, evidence: 'missed' });
  await walk(h, at('09:53:30'));
  assert.deepEqual(await missing(h, id, at('09:30:00')), [], '資料來了就補');
  await h.stop();
});

test('GB-6 判定行情停了之後只來一筆新的成交、之後又安靜：那一筆就算接上了，照樣先補、補完', async (t) => {
  const { h, id } = await viewing(t, '08:30:00', { sim: { stall: { at: '10:00:30', recoverAfter: 99 } } });
  await walk(h, at('10:05:10'));
  assert.equal(h.core.status().source, 'reconnecting', '看出行情停了');
  const before = historyCalls(h);
  // 成交的時間比現在早一點點（傳過來要時間）。
  h.inject({ type: 'trade', v: 0, instrument: id, source: 'sim', ts: h.clock.now() - 50_000, price: h.core.bars.bars(id).at(-1)!.close, size: 0, side: 'unknown' });
  assert.equal(h.core.status().source, 'connected');
  await walk(h, at('10:05:40'));
  assert.equal(historyCalls(h), before + 1, '先補一次');
  assert.deepEqual(await missing(h, id, at('10:05:00')), []);
  await walk(h, at('10:06:10'));
  assert.equal(historyCalls(h), before + 2, '那一分鐘結束再補完');
  assert.deepEqual(await openGapsOf(h, id), []);
  await h.stop();
});

test('GB-5 只收著大盤指數：指數有新的資料就算接上了，照樣先補', async (t) => {
  const h = await startHarness({ dir: tempDir(t), start: at('08:30:00'), sim: { disconnect: { at: '10:00:30', seconds: 1200 } } });
  const id = 'SIM:IX0001';
  h.core.setDemand('d1', 'viewing', [id]);
  await h.settle();
  await walk(h, at('10:20:29'));
  assert.equal(historyCalls(h), 0);
  await walk(h, at('10:20:50'));
  assert.equal(historyCalls(h), 1, '不等那一分鐘結束');
  assert.deepEqual(await missing(h, id, at('10:20:00')), []);
  await h.stop();
});

test('GB-7 先補的那一次回空、或來源還沒更新到：不停掉當天的查詢、不當成補好，那一分鐘結束後照樣補齊', async (t) => {
  for (const first of ['empty', 'behind'] as const) {
    const { h, id } = await viewing(t, '08:30:00', { sim: { disconnect: { at: '10:00:30', seconds: 1200 } } });
    const adapter = h.core.adapter;
    const real = adapter.historyBars.bind(adapter);
    let calls = 0;
    adapter.historyBars = async (request) => {
      const result = await real(request);
      if (++calls > 1 || !result.ok) return result;
      return { ok: true, value: first === 'empty' ? [] : result.value.filter((b) => b.start < at('10:10:00')) };
    };
    await walk(h, at('10:20:50'));
    assert.equal(calls, 1, first);
    assert.equal(h.core.scheduler.halted, false, `${first}：查詢沒有停掉`);
    assert.equal((await missing(h, id, at('10:20:00'))).length, first === 'empty' ? 20 : 10);
    await walk(h, at('10:22:30'));
    await assertFilled(h, id, at('10:22:00'), first);
    await h.stop();
  }
});

test('GB-7 補完的那一次來源也還沒更新到：隔一分鐘再查，不是一直查', async (t) => {
  const { h, id } = await viewing(t, '08:30:00', { sim: { disconnect: { at: '10:00:30', seconds: 1200 } } });
  const adapter = h.core.adapter;
  const real = adapter.historyBars.bind(adapter);
  let calls = 0;
  adapter.historyBars = async (request) => {
    const result = await real(request);
    return ++calls > 2 || !result.ok ? result : { ok: true, value: result.value.filter((b) => b.start < at('10:20:00')) };
  };
  await walk(h, at('10:20:50'), () => calls);
  await walk(h, at('10:21:30'), () => calls);
  assert.equal(calls, 2, '先補一次、補完一次（還差接上的那一分鐘）');
  assert.ok(h.core.bars.pending(id));
  await walk(h, at('10:23:00'), () => calls);
  assert.equal(calls, 3);
  await assertFilled(h, id, at('10:21:00'), '再查一次就補齊');
  await h.stop();
});

test('GB-8 沒在看的那一檔盤中不查；切過去看就馬上補', async (t) => {
  const { h, id } = await viewing(t, '08:30:00', { sim: { disconnect: { at: '10:00:30', seconds: 1200 } } });
  const other = h.sim.market.instruments[5]!.id;
  h.core.setDemand('d1', 'recent', [other, ...watched(h)]);
  await answered(h);
  await h.advance(at('10:30:00'), 2_000_000);
  await answered(h);
  assert.ok(h.adapterCalls.every((c) => c.kind !== 'history' || c.instrument === id));
  assert.ok((await missing(h, other, at('10:29:00'))).length > 0);
  h.core.setDemand('d1', 'viewing', [other]);
  const before = historyCalls(h);
  await walk(h, at('10:30:05'));
  await assertFilled(h, other, at('10:29:00'), '切過去看');
  assert.equal(historyCalls(h) - before, 1, '交接分鐘早就結束了：一次補完，不另外先補');
  await h.stop();
});

test('GB-9 一直斷斷續續：同一檔盤中最多查 10 次，之後等收盤；收盤後照樣補齊', async (t) => {
  const skipped: unknown[] = [];
  const log: Logger = {
    info() {}, error() {}, async flush() {}, async close() {},
    warn(event, fields) { if (event === 'core.backfill-skipped') skipped.push(fields); },
  };
  const { h, id } = await viewing(t, '08:30:00', { core: { log } });
  let when = at('09:30:20');
  for (let i = 0; i < 9; i++) {
    await h.advance(when, 2_000_000);
    source(h, 'reconnecting');
    await h.advance(when + 3 * MINUTE, 2_000_000);
    source(h, 'connected');
    await walk(h, when + 5 * MINUTE);
    when += 10 * MINUTE;
  }
  assert.equal(historyCalls(h), 10);
  assert.deepEqual(skipped, [{ instrument: id, reason: 'backfillUsed', intraday: true }], '用完了只記一行，不是每個 tick 都再試');
  assert.ok((await openGapsOf(h, id)).length > 0);
  await h.advance(at('14:05:00'), 2_000_000);
  assert.ok(await h.waitFor(async () => !h.core.bars.pending(id) && (await h.storage.openGaps()).length === 0));
  await assertFilled(h, id, at('13:30:00'), '收盤後');
  await h.stop();
});

test('GB-9 斷了到收盤都沒接上（判定行情停了的，收盤後不會再有資料讓它恢復）：收盤後照樣補齊', async (t) => {
  const { h, id } = await viewing(t, '08:30:00', { sim: { disconnect: { at: '13:00:20', seconds: 2 * 3600 } } });
  await h.advance(at('13:59:50'), 5_000_000);
  await answered(h);
  assert.equal(historyCalls(h), 0);
  await h.advance(at('14:05:00'), 2_000_000);
  assert.ok(await h.waitFor(async () => (await h.storage.openGaps()).length === 0));
  await assertFilled(h, id, at('13:30:00'), '收盤後');
  await h.stop();
});

test('GB-12 一直查不到：隔 1、2、4、8、16 分鐘再查，最多隔 16 分鐘；重新接上就馬上再查', async (t) => {
  const { h, id } = await viewing(t, '08:30:00', { sim: { disconnect: { at: '09:10:30', seconds: 600 } } });
  const adapter = h.core.adapter;
  const real = adapter.historyBars.bind(adapter);
  const start = at('09:20:30');
  const calls: number[] = [];
  let failing = true;
  adapter.historyBars = async (request) => {
    calls.push(Math.round((h.clock.now() - start) / MINUTE));
    return failing ? { ok: false, error: { code: 'disconnected', message: 'test' } } : real(request);
  };
  const run = (hms: string) => walk(h, at(hms), () => calls.length);
  await run('10:10:00');
  assert.deepEqual(calls, [0, 1, 3, 7, 15, 31, 47]);
  // 重新接上：不用等到下一次（16 分鐘後）
  source(h, 'reconnecting');
  await run('10:11:30');
  failing = false;
  source(h, 'connected');
  await run('10:14:00');
  assert.deepEqual([...new Set(calls.slice(7))], [51, 52], '一接上就查，那一分鐘結束後補完');
  await assertFilled(h, id, at('10:13:00'), '補齊了');
  await h.stop();
});

test('GB-12 查了好幾次才補齊的那一檔，之後又缺了（切走再切回來）又查不到：從隔一分鐘重新算', async (t) => {
  const { h, id } = await viewing(t, '08:30:00', { core: { retentionMicros: 0 }, sim: { disconnect: { at: '09:10:30', seconds: 600 } } });
  const adapter = h.core.adapter;
  const real = adapter.historyBars.bind(adapter);
  const start = at('09:20:30');
  const calls: number[] = [];
  const failing = new Set([0, 1, 2, 4]);
  adapter.historyBars = async (request) => {
    calls.push(Math.round((h.clock.now() - start) / MINUTE));
    return failing.has(calls.length - 1) ? { ok: false, error: { code: 'disconnected', message: 'test' } } : real(request);
  };
  const run = (hms: string) => walk(h, at(hms), () => calls.length);
  await run('09:30:10');
  assert.deepEqual(calls, [0, 1, 3, 7]);
  await assertFilled(h, id, at('09:30:00'), '第四次才補齊');
  h.core.setDemand('d1', 'viewing', []);
  await run('09:35:10');
  h.core.setDemand('d1', 'viewing', [id]);
  await run('09:40:10');
  assert.equal(calls.length, 6);
  assert.equal(calls[5]! - calls[4]!, 1, '隔一分鐘就再查，不是接著隔 8 分鐘');
  await assertFilled(h, id, at('09:40:00'), '切回來也補齊');
  await h.stop();
});

test('GB-12 查不到、還在等下一次的時候電腦睡著：醒來有新的資料就馬上查，不等完', async (t) => {
  const { h, id } = await viewing(t, '08:30:00', { sim: { disconnect: { at: '09:10:30', seconds: 600 } }, core: { sleepGapMicros: MINUTE } });
  const adapter = h.core.adapter;
  const real = adapter.historyBars.bind(adapter);
  let calls = 0;
  let failing = true;
  adapter.historyBars = async (request) => { calls++; return failing ? { ok: false, error: { code: 'disconnected', message: 'test' } } : real(request); };
  await walk(h, at('09:36:00'), () => calls);
  // 09:35:30 那一次之後要等 16 分鐘；睡 4 分鐘醒來
  assert.equal(calls, 5);
  failing = false;
  h.clock.set(at('09:40:20'));
  await walk(h, at('09:42:10'), () => calls);
  await assertFilled(h, id, at('09:41:00'), '醒來兩分鐘內');
  await h.stop();
});

test('GB-13 一天的次數用掉一半之後不先補，留給要補完的', async (t) => {
  const { h, id } = await viewing(t, '09:30:10', { core: { schedulerLimits: { historyPerDay: 4 } } });
  const outage = async (down: string, up: string, check: string) => {
    await h.advance(at(down), 2_000_000);
    source(h, 'reconnecting');
    await h.advance(at(up), 2_000_000);
    source(h, 'connected');
    await walk(h, at(check));
    await assertFilled(h, id, at(check) - MINUTE, down);
  };
  await outage('09:50:20', '10:00:20', '10:02:10');
  assert.equal(historyCalls(h), 3, '打開時 1 次、斷線 2 次');
  await outage('10:10:20', '10:20:20', '10:22:10');
  assert.equal(historyCalls(h), 4, '已經用掉 3 次：只補完，不先補');
  await h.stop();
});

test('GB-13 兩檔同時接上、次數只差一次就用掉一半：只有一檔先補', async (t) => {
  const { h, id } = await viewing(t, '08:30:00', { sim: { disconnect: { at: '10:00:30', seconds: 1200 } }, core: { schedulerLimits: { historyPerDay: 2 } } });
  const other = h.sim.market.instruments[5]!.id;
  h.core.setDemand('d1', 'viewing', [id, other]);
  await h.settle();
  await walk(h, at('10:20:45'));
  assert.equal(historyCalls(h), 1);
  await h.stop();
});

test('GB-13 這一檔今天只剩最後一次：不先補，留給補完', async (t) => {
  const { h, id } = await viewing(t, '09:30:10', { core: { schedulerLimits: { intradayBackfillPerInstrument: 2 } } });
  await h.advance(at('09:50:20'), 2_000_000);
  source(h, 'reconnecting');
  await h.advance(at('10:00:20'), 2_000_000);
  source(h, 'connected');
  await walk(h, at('10:02:10'));
  assert.equal(historyCalls(h), 2, '打開時 1 次、補完 1 次');
  await assertFilled(h, id, at('10:01:00'), '連接上的那一分鐘也補齊');
  await h.stop();
});

test('GB-14 次數不多、接上之後又一直沒有成交（冷門股）：兩分鐘後先補，不等到有成交', async (t) => {
  // 來源停住：正在看的那一檔接上之後沒有成交，只有別檔的五檔
  const { h, id } = await viewing(t, '09:30:10', { sim: { stall: { at: '10:00:30' } }, core: { schedulerLimits: { historyPerDay: 3 } } });
  await h.advance(at('10:00:30'), 2_000_000);
  source(h, 'reconnecting');
  await h.advance(at('10:20:30'), 2_000_000);
  await answered(h);
  assert.equal(historyCalls(h), 1, '打開時的那一次');
  // 今天的次數用掉一半以上
  await h.core.scheduler.request({ kind: 'history.bar', key: 'test', estimateBytes: 1, expectData: false, isEmpty: () => false, run: async () => ({ ok: true, value: [] }) });
  source(h, 'connected');
  const books = async (until: string) => {
    while (h.clock.now() < at(until)) {
      await h.advance(h.clock.now() + 1_000_000);
      h.inject({ type: 'book', v: 0, instrument: watched(h)[0]!, source: 'sim', ts: h.clock.now(), bids: [], asks: [] });
      await h.settle();
    }
    await h.settle();
    for (let i = 0; i < 200 && historyCalls(h) + 1 < h.core.scheduler.status().historyToday; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    await h.settle();
  };
  await books('10:21:55');
  assert.equal(historyCalls(h), 1, '還沒到兩分鐘');
  await books('10:22:05');
  assert.equal(historyCalls(h), 2);
  assert.deepEqual(await missing(h, id, at('10:20:00')), []);
  await books('10:30:00');
  assert.equal(historyCalls(h), 2, '只先補一次，之後等有成交');
  await h.stop();
});

for (const plenty of [true, false]) test(`GB-14 接上之後一直沒有成交的冷門股，先補的那一次查詢失敗（${plenty ? '次數還多，接上就先補' : '次數用掉一半，兩分鐘後才先補'}）：隔一分鐘再查，不等到有成交；補到了就不再查`, async (t) => {
  const { h, id } = await viewing(t, '08:30:00', { sim: { stall: { at: '10:00:30' } }, core: { schedulerLimits: { historyPerDay: 10 } } });
  await walk(h, at('10:00:30'));
  source(h, 'reconnecting');
  await h.advance(at('10:20:30'), 2_000_000);
  const adapter = h.core.adapter;
  const real = adapter.historyBars.bind(adapter);
  const calls: number[] = [];
  adapter.historyBars = async (request) => {
    calls.push(h.clock.now());
    return calls.length <= 2 ? { ok: false, error: { code: 'disconnected', message: 'test' } } : real(request);
  };
  // 今天的次數用掉一半
  if (!plenty) for (let i = 0; i < 5; i++) await h.core.scheduler.request({ kind: 'history.bar', key: `test${i}`, estimateBytes: 1, expectData: false, isEmpty: () => false, run: async () => ({ ok: true, value: [] }) });
  const before = h.core.scheduler.status().historyToday;
  source(h, 'connected');
  while (h.clock.now() < at('10:35:00')) {
    await h.advance(h.clock.now() + 1_000_000);
    h.inject({ type: 'book', v: 0, instrument: watched(h)[0]!, source: 'sim', ts: h.clock.now(), bids: [], asks: [] });
    await answered(h, () => before + calls.length);
  }
  assert.ok(Math.abs(calls[0]! - at(plenty ? '10:20:31' : '10:22:00')) <= 2_000_000);
  assert.deepEqual(calls.map((ts) => Math.round((ts - calls[0]!) / MINUTE)), [0, 1, 3], '隔 1、2 分鐘再查，補到了就停');
  assert.deepEqual(await missing(h, id, at('10:20:00')), []);
  await h.stop();
});

test('GB-15 先補回來的中間還缺一根、還沒有新成交時伺服器重開：重開之後照樣補齊', async (t) => {
  const dir = tempDir(t);
  const { h, id } = await viewing(t, '08:30:00', { dir, sim: { disconnect: { at: '10:00:30', seconds: 1200 } } });
  const adapter = h.core.adapter;
  const real = adapter.historyBars.bind(adapter);
  adapter.historyBars = async (request) => {
    const result = await real(request);
    const hole = result.ok ? result.value.find((b) => b.start > at('10:02:00'))?.start : undefined;
    return result.ok ? { ok: true, value: result.value.filter((b) => b.start !== hole) } : result;
  };
  await h.advance(at('10:20:29'), 1_000_000);
  while (historyCalls(h) === 0) {
    await h.advance(h.clock.now() + 500_000);
    await answered(h);
    assert.ok(h.clock.now() < at('10:20:59'));
  }
  assert.equal(h.core.bars.pending(id), undefined, '正在看的那一檔還沒有新的成交');
  assert.equal((await missing(h, id, at('10:20:00'))).length, 1);
  await h.stop();
  const again = await viewing(t, '10:21:10', { dir });
  // 帳跟著資料庫留著：重開前查過的那一次也算在裡面
  await walk(again.h, at('10:23:30'), () => historyCalls(again.h) + 1);
  const stored = await again.h.storage.readBars({ instrument: id, interval: '1m', from: at('09:00:00'), to: at('10:23:00') });
  assert.deepEqual(ohlcv(stored.bars), ohlcv(await truth(again.h, id, at('10:23:00'))));
  assert.deepEqual(await openGapsOf(again.h, id), []);
  await again.h.stop();
});

test('GB-12 查到一半斷線又接上，斷線之前送的那一次才回失敗：不用再等一分鐘', async (t) => {
  const { h, id } = await viewing(t, '09:30:10');
  const adapter = h.core.adapter;
  const real = adapter.historyBars.bind(adapter);
  let fail: (() => void) | undefined;
  let calls = 0;
  adapter.historyBars = (request) => (++calls > 1 ? real(request)
    : new Promise((resolve) => { fail = () => resolve({ ok: false, error: { code: 'disconnected', message: 'test' } }); }));
  await h.advance(at('09:31:10'), 1_000_000);
  while (!fail) await new Promise((resolve) => setTimeout(resolve, 2));
  source(h, 'reconnecting');
  await h.advance(at('09:31:30'), 1_000_000);
  source(h, 'connected');
  await h.advance(at('09:31:35'), 1_000_000);
  assert.equal(calls, 1);
  fail();
  await walk(h, at('09:31:40'), () => calls);
  assert.equal(calls, 2, '馬上再查');
  assert.deepEqual(await missing(h, id, at('09:31:00')), []);
  await h.stop();
});

test('先補的範圍（takeEarly）：斷掉之後重新開始才有、只給一次；第一次打開的不給；斷不到一分鐘的不給', () => {
  const ID = 'SIM:T1';
  const trade = (hms: string): Trade => ({ type: 'trade', v: 0, instrument: ID, source: 'test', ts: at(hms), price: 10000, size: 1000, side: 'unknown' });
  const make = () => {
    const s = createBarSynthesizer({ priceDecimals: () => 2, graceMicros: 2_000_000, events: { onBar() {}, onLiveBar() {}, onGap() {}, onGapResolved() {} } });
    s.reset(DAY);
    return s;
  };
  const range = (s: ReturnType<typeof make>) => { const r = s.takeEarly(ID); return r && [r.from, r.to]; };
  const a = make();
  assert.equal(range(a), undefined, '沒收過的');
  a.liveStarted(ID, at('09:30:10'));
  assert.equal(range(a), undefined, '第一次打開的等交接分鐘結束（一天的次數留給斷線）');
  a.trade(trade('09:30:20'));
  a.liveStopped(ID, at('10:00:30'));
  assert.equal(range(a), undefined, '還斷著');
  a.liveStarted(ID, at('10:20:30'));
  assert.deepEqual(range(a), [at('09:00:00'), at('10:19:00')], '連同前面還沒補的');
  assert.equal(range(a), undefined, '只給一次');
  // 第一筆成交已經到了（交接分鐘還沒結束）也一樣
  a.liveStopped(ID, at('10:40:30'));
  a.liveStarted(ID, at('10:45:30'));
  a.trade(trade('10:45:40'));
  assert.deepEqual(range(a), [at('09:00:00'), at('10:44:00')]);
  // 接上之後又斷了：不給；斷線的時候訂到的（還沒接上就開始收），接上時還在
  a.liveStopped(ID, at('10:50:30'));
  a.liveStarted(ID, at('10:52:30'));
  a.liveStopped(ID, at('10:53:30'));
  assert.equal(range(a), undefined, '又斷了');
  a.liveStarted(ID, at('10:55:30'));
  a.liveStarted(ID, at('10:58:30'));
  assert.deepEqual(range(a), [at('09:00:00'), at('10:57:00')]);
  // 同一分鐘裡斷了又接上：沒有整分鐘可以先補
  const b = make();
  b.liveStarted(ID, at('08:50:00'));
  b.trade(trade('09:00:10'));
  b.liveStopped(ID, at('09:00:20'));
  b.liveStarted(ID, at('09:00:40'));
  assert.equal(range(b), undefined);
  // 次數不多時：等夠久、還沒有新成交的才給
  const quiet = make();
  quiet.liveStarted(ID, at('08:50:00'));
  quiet.trade(trade('09:00:10'));
  quiet.liveStopped(ID, at('10:00:30'));
  quiet.liveStarted(ID, at('10:20:30'));
  assert.equal(quiet.takeEarly(ID, at('10:19:59')), undefined);
  assert.deepEqual(quiet.takeEarly(ID, at('10:20:00'))?.to, at('10:19:00'));
  quiet.liveStopped(ID, at('10:40:30'));
  quiet.liveStarted(ID, at('10:45:30'));
  quiet.trade(trade('10:46:50'));
  assert.equal(quiet.takeEarly(ID, at('10:46:00')), undefined, '已經有新成交：那一分鐘結束就會補完');
  // 伺服器重開：從資料庫的水位算
  const c = make();
  c.resumeAfter(ID, at('10:00:00'));
  c.liveStarted(ID, at('10:20:30'));
  assert.deepEqual(range(c), [at('10:01:00'), at('10:19:00')]);
});

test('先補回來的不管是空的、還是整段都有，都不把之前還沒補好的缺口當成補好（伺服器重開帶回來的）', () => {
  const ID = 'SIM:T1';
  const resolved: [number, number][] = [];
  const s = createBarSynthesizer({ priceDecimals: () => 2, graceMicros: 2_000_000, events: { onBar() {}, onLiveBar() {}, onGap() {}, onGapResolved(gap) { resolved.push([gap.from, gap.to]); } } });
  const bar = (start: number): Bar => ({ type: 'bar', v: 0, instrument: ID, source: 'test', ts: start, interval: '1m', start, tradingDay: DAY, open: 10000, high: 10000, low: 10000, close: 10000, volume: 1000, final: true });
  const minutes = (from: string, to: string) => Array.from({ length: (at(to) - at(from)) / MINUTE + 1 }, (_, i) => bar(at(from) + i * MINUTE));
  const old = { instrument: ID, tradingDay: DAY, from: at('09:10:00'), to: at('09:20:00') };
  s.reset(DAY);
  s.resumeAfter(ID, at('10:00:00'));
  s.addPending(old);
  s.liveStarted(ID, at('10:20:30'));
  const early = s.takeEarly(ID)!;
  assert.deepEqual([early.from, early.to], [at('09:10:00'), at('10:19:00')]);
  assert.equal(s.applyHistory(early, []), 0);
  assert.equal(s.applyHistory(early, minutes('09:10:00', '10:19:00')), 70);
  assert.deepEqual([resolved, s.pending(ID)], [[], old]);
  // 補完的那一次才算
  const [ready] = s.readyBackfills(at('10:20:40'));
  assert.equal(s.applyHistory(ready!, minutes('09:10:00', '09:20:00')), 11);
  assert.deepEqual([resolved, s.pending(ID)], [[[old.from, old.to]], undefined]);
});

test('先補的那一次沒查成（earlyFailed）：還可以再拿一次；已經又停了、或已經補完的就沒有', () => {
  const ID = 'SIM:T1';
  const s = createBarSynthesizer({ priceDecimals: () => 2, graceMicros: 2_000_000, events: { onBar() {}, onLiveBar() {}, onGap() {}, onGapResolved() {} } });
  const range = () => { const r = s.takeEarly(ID); return r && [r.from, r.to]; };
  s.reset(DAY);
  s.earlyFailed(ID);
  assert.equal(range(), undefined, '沒收過的');
  s.liveStarted(ID, at('08:50:00'));
  s.trade({ type: 'trade', v: 0, instrument: ID, source: 'test', ts: at('09:00:10'), price: 10000, size: 1000, side: 'unknown' });
  s.liveStopped(ID, at('10:00:30'));
  s.liveStarted(ID, at('10:20:30'));
  assert.deepEqual(range(), [at('09:00:00'), at('10:19:00')]);
  s.earlyFailed(ID);
  assert.deepEqual(range(), [at('09:00:00'), at('10:19:00')]);
  // 查到一半這一檔又停了：等重新開始收再說
  s.addPending({ instrument: ID, tradingDay: DAY, from: at('09:10:00'), to: at('09:12:00') });
  s.liveStopped(ID, at('10:21:30'));
  s.earlyFailed(ID);
  assert.equal(range(), undefined);
  // 沒查成之後等到了新的成交、補完了：不用再先補
  s.liveStarted(ID, at('10:30:30'));
  assert.deepEqual(range(), [at('09:00:00'), at('10:29:00')]);
  s.earlyFailed(ID);
  s.trade({ type: 'trade', v: 0, instrument: ID, source: 'test', ts: at('10:30:40'), price: 10000, size: 1000, side: 'unknown' });
  const [ready] = s.readyBackfills(at('10:31:05'));
  s.applyHistory(ready!, [at('09:00:00'), at('10:30:00')].map((start): Bar => ({ type: 'bar', v: 0, instrument: ID, source: 'test', ts: start, interval: '1m', start, tradingDay: DAY, open: 10000, high: 10000, low: 10000, close: 10000, volume: 1000, final: true })));
  assert.equal(s.pending(ID), undefined);
  assert.equal(range(), undefined);
});

test('先補時記的缺口只有還沒記過的那一段：舊缺口與接上後的那一段分開補完，資料庫裡都標成補好', () => {
  const ID = 'SIM:T1';
  /** 資料庫裡還沒補好的（補好的範圍整段蓋到才算，和 market-db.ts 的 resolveGaps 一樣）。 */
  let open: [number, number][] = [];
  const s = createBarSynthesizer({ priceDecimals: () => 2, graceMicros: 2_000_000, events: {
    onBar() {}, onLiveBar() {}, onGap(gap) { open.push([gap.from, gap.to]); }, onGapResolved(gap) { open = open.filter(([from, to]) => from < gap.from || to > gap.to); },
  } });
  const minutes = (from: number, to: number) => Array.from({ length: (to - from) / MINUTE + 1 }, (_, i): Bar => ({ type: 'bar', v: 0, instrument: ID, source: 'test', ts: from, interval: '1m', start: from + i * MINUTE, tradingDay: DAY, open: 10000, high: 10000, low: 10000, close: 10000, volume: 1000, final: true }));
  const fill = (now: string) => { for (const range of s.readyBackfills(at(now))) s.applyHistory(range, minutes(range.from, range.to)); };
  s.reset(DAY);
  s.resumeAfter(ID, at('10:00:00'));
  open.push([at('09:10:00'), at('09:20:00')]);
  s.addPending({ instrument: ID, tradingDay: DAY, from: at('09:10:00'), to: at('09:20:00') });
  s.liveStarted(ID, at('10:20:30'));
  const early = s.takeEarly(ID)!;
  assert.deepEqual(open, [[at('09:10:00'), at('09:20:00')], [at('10:01:00'), at('10:19:00')]]);
  s.applyHistory(early, minutes(early.from, early.to));
  fill('10:20:40');
  assert.deepEqual(open, [[at('10:01:00'), at('10:19:00')]], '還沒接上：重開還會再補');
  s.trade({ type: 'trade', v: 0, instrument: ID, source: 'test', ts: at('10:25:10'), price: 10000, size: 1000, side: 'unknown' });
  fill('10:26:05');
  assert.deepEqual(open, []);
  // 斷不到一分鐘：沒有新的整分鐘要記，只先補舊缺口
  s.reset(DAY);
  s.resumeAfter(ID, at('10:19:00'));
  s.addPending({ instrument: ID, tradingDay: DAY, from: at('09:10:00'), to: at('09:20:00') });
  s.liveStarted(ID, at('10:20:30'));
  assert.equal(s.takeEarly(ID)?.from, at('09:10:00'));
  assert.deepEqual(open, []);
});
