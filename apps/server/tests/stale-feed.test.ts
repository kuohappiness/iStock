// 行情停了卻沒斷線（docs/tasks/stale-feed.md 第 4 節 SF-1～SF-7）：模擬行情的「停住」情境（成交與五檔都不推、狀態照樣連著、
// 快照照常），核心用兩次快照的成交量看出來，標成重連中、請轉接器重連，真的收到資料才算恢復。手動時鐘、暫存資料夾。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Logger } from '../src/core/log.ts';
import { at, DAY, ohlcv, startHarness, tempDir } from './harness.ts';
import type { Harness, HarnessOptions } from './harness.ts';

interface Line { event: string; fields: Record<string, unknown> | undefined; ts: number }

function memoryLog(now: () => number): Logger & { lines: Line[]; of(event: string): Line[] } {
  const lines: Line[] = [];
  const push = (event: string, fields?: Record<string, unknown>) => { lines.push({ event, fields, ts: now() }); };
  return {
    lines,
    of: (event) => lines.filter((l) => l.event === event),
    info: push, warn: push, error: (event) => push(event),
    flush: async () => {}, close: async () => {},
  };
}

/** 起一個核心，正在看前幾檔（成交與五檔都訂），走到 09:30。 */
async function start(t: { after(fn: () => Promise<void>): void }, options: Partial<HarnessOptions> = {}, count = 6) {
  let clockNow = () => 0;
  const log = memoryLog(() => clockNow());
  const h: Harness = await startHarness({ dir: tempDir(t), start: at('08:30:00'), ...options, core: { log, ...options.core } });
  clockNow = () => h.clock.now();
  const ids = h.sim.market.instruments.slice(0, count).map((i) => i.id);
  h.core.setDemand('d1', 'viewing', ids);
  await h.settle();
  await h.advance(at('09:30:00'), 2_000_000);
  await h.settle();
  return { h, log, ids };
}

const sourceOf = (h: Harness) => h.core.status().source;

test('SF-1 停住（狀態照樣連著、快照照常）：約 1 分半內標成重連中、請轉接器重連；恢復後第一筆資料進來才回到連著；停住那段收盤後補好', async (t) => {
  const reference = await start(t);
  await reference.h.advance(at('14:05:00'), 2_000_000);
  await reference.h.waitFor(async () => reference.ids.every((id) => !reference.h.core.bars.pending(id)) && (await reference.h.storage.openGaps()).length === 0);
  const expected = reference.ids.map((id) => ohlcv(reference.h.core.bars.bars(id)));
  await reference.h.stop();

  const { h, log, ids } = await start(t, { sim: { stall: { at: '10:00:00' } } });
  await h.advance(at('10:00:00'), 1_000_000);
  assert.equal(sourceOf(h), 'connected');
  assert.equal(log.of('core.source-stale').length, 0, '停住之前沒有判定');
  // 60 秒沉默 + 30 秒 + 3 秒寬限：約 10:01:33；最後一筆資料可能在 10:00 之前幾秒。
  let flagged: number | undefined;
  while (h.clock.now() < at('10:03:00')) {
    await h.advance(h.clock.now() + 1_000_000, 1_000_000);
    await h.settle();
    if (flagged === undefined && h.sim.recoveries.length) flagged = h.clock.now();
  }
  assert.ok(flagged !== undefined, '請轉接器重連了');
  assert.ok(flagged <= at('10:01:40'), `約 1 分半內看出來（${(flagged - at('10:00:00')) / 1e6} 秒）`);
  const staleLines = log.of('core.source-stale');
  assert.equal(staleLines.length, 1);
  assert.equal(staleLines[0]!.fields?.evidence, 'missed');
  assert.equal(staleLines[0]!.fields?.attempt, 1);
  assert.deepEqual(h.sim.recoveries.map((r) => [r.attempt, r.evidence]), [[1, 'missed']]);
  assert.ok(log.of('core.source-down').length === 1, '照斷線處理（K 棒停收）');
  assert.equal(log.of('core.source-stale-end')[0]?.fields?.reason, 'data', '收到資料才算恢復');
  assert.equal(sourceOf(h), 'connected');
  assert.equal(h.core.stale.stale, false);

  await h.advance(at('14:05:00'), 2_000_000);
  await h.waitFor(async () => ids.every((id) => !h.core.bars.pending(id)) && (await h.storage.openGaps()).length === 0);
  for (const [i, id] of ids.entries()) assert.deepEqual(ohlcv(h.core.bars.bars(id)), expected[i], `${id} 停住那段收盤後補好`);
  assert.equal(log.of('core.source-stale').length, 1, '之後沒有再判定');
  await h.stop();
});

test('SF-1d 股票停住、指數照推（永豐的指數走另一條推播）：照樣看得出來；指數不算恢復、不當查快照的那幾檔', async (t) => {
  let clockNow = () => 0;
  const log = memoryLog(() => clockNow());
  const h: Harness = await startHarness({ dir: tempDir(t), start: at('08:30:00'), sim: { stall: { at: '10:00:00', indexesFlow: true, recoverAfter: 2 } }, core: { log } });
  clockNow = () => h.clock.now();
  const index = h.sim.market.instruments.find((i) => i.kind === 'index')!.id;
  const ids = h.sim.market.instruments.filter((i) => i.kind !== 'index').slice(0, 6).map((i) => i.id);
  h.core.setDemand('d1', 'viewing', [index, ...ids]);
  await h.settle();
  await h.advance(at('10:00:00'), 1_000_000);
  await h.settle();
  let flagged: number | undefined;
  let heldWhileIndexFlows = false;
  while (h.clock.now() < at('10:06:00')) {
    await h.advance(h.clock.now() + 1_000_000, 1_000_000);
    await h.settle();
    if (flagged === undefined && h.sim.recoveries.length) flagged = h.clock.now();
    if (h.sim.recoveries.length === 1 && h.core.stale.stale && sourceOf(h) === 'reconnecting') heldWhileIndexFlows = true;
  }
  assert.ok((h.core.snapshots.get(index)?.ts ?? 0) >= at('10:02:00'), '停住那段指數照推');
  assert.ok(heldWhileIndexFlows, '第一次重連沒用的那段，指數照推也維持重連中');
  assert.deepEqual(h.sim.recoveries.map((r) => r.attempt), [1, 2], '指數不算恢復：股票還停著就再判定一次');
  assert.ok(flagged !== undefined, '請轉接器重連了');
  assert.ok(flagged <= at('10:01:40'), `約 1 分半內看出來（${(flagged - at('10:00:00')) / 1e6} 秒）`);
  assert.equal(log.of('core.source-stale')[0]?.fields?.evidence, 'missed');
  for (const line of log.of('core.stale-probe')) assert.ok(Number(line.fields?.instruments ?? 0) <= ids.length, '查快照不含指數');
  assert.equal(log.of('core.source-stale-end')[0]?.fields?.reason, 'data', '股票的資料回來才算恢復');
  await h.stop();
});

test('SF-1e 只訂著指數：不查快照、不判定（沉默偵測只看股票）', async (t) => {
  let clockNow = () => 0;
  const log = memoryLog(() => clockNow());
  const h: Harness = await startHarness({ dir: tempDir(t), start: at('08:30:00'), sim: { stall: { at: '10:00:00' } }, core: { log } });
  clockNow = () => h.clock.now();
  const index = h.sim.market.instruments.find((i) => i.kind === 'index')!.id;
  h.core.setDemand('d1', 'viewing', [index]);
  await h.settle();
  await h.advance(at('10:05:00'), 1_000_000);
  await h.settle();
  assert.equal(log.of('core.stale-probe').length, 0);
  assert.equal(log.of('core.source-stale').length, 0);
  assert.equal(h.sim.recoveries.length, 0);
  await h.stop();
});

test('SF-2 安靜的市場（訂的股票在那段時間本來就沒成交）：不判定，查詢的間隔照 30、60、120…最多 300 秒拉長', async (t) => {
  // 只訂一檔、10:00 起停住（沒有資料），查這一檔的快照固定回 09:30 的成交量：等於那段時間本來就沒成交。
  const { h, log } = await start(t, { sim: { stall: { at: '10:00:00' } } }, 1);
  // 快照固定回停住那一刻的成交量：等於市場安靜。
  const frozen = await h.sim.snapshots(h.sim.market.instruments.slice(0, 1).map((i) => i.id));
  assert.ok(frozen.ok);
  const realSnapshots = h.sim.snapshots.bind(h.sim);
  let probes: number[] = [];
  (h.core.adapter as { snapshots: typeof realSnapshots }).snapshots = async (ids) => {
    if (!ids || ids.length > 1) return realSnapshots(ids);
    probes.push(h.clock.now());
    return frozen;
  };
  await h.advance(at('10:00:00'), 1_000_000);
  probes = [];
  await h.advance(at('10:20:00'), 1_000_000);
  await h.settle();
  assert.equal(log.of('core.source-stale').length, 0, '沒有判定停了');
  assert.equal(h.sim.recoveries.length, 0);
  assert.equal(sourceOf(h), 'connected');
  // 第一次（基準）之後：30、60、120、240、300、300 秒（查詢回來才走下一步，時間是準的；一步 1 秒，容許 1 秒）。
  const gaps = probes.slice(1).map((p, i) => Math.round((p - probes[i]!) / 1e6));
  const expected = [30, 60, 120, 240, 300, 300];
  assert.equal(gaps.length, expected.length, `間隔 ${gaps.join('、')} 秒`);
  for (const [i, want] of expected.entries()) assert.ok(Math.abs(gaps[i]! - want) <= 1, `間隔 ${gaps.join('、')} 秒`);
  await h.stop();
});

test('SF-3 查快照連續失敗：判定停了、證據 unreachable；之後再查不到不再請轉接器重連', async (t) => {
  const { h, log } = await start(t, { sim: { stall: { at: '10:00:00', recoverAfter: 99 } } });
  await h.advance(at('10:00:00'), 1_000_000);
  h.sim.setSnapshotResult('disconnected');
  await h.advance(at('10:05:00'), 1_000_000);
  await h.settle();
  const lines = log.of('core.source-stale');
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.fields?.evidence, 'unreachable');
  assert.deepEqual(h.sim.recoveries.map((r) => [r.attempt, r.evidence]), [[1, 'unreachable']]);
  assert.equal(sourceOf(h), 'reconnecting');
  // 查得到了：快照證明漏了（停住還沒恢復）→ 再請一次，attempt 2。
  h.sim.setSnapshotResult('ok');
  await h.advance(at('10:08:00'), 1_000_000);
  await h.settle();
  assert.deepEqual(h.sim.recoveries.map((r) => [r.attempt, r.evidence]).slice(0, 2), [[1, 'unreachable'], [2, 'missed']]);
  assert.equal(sourceOf(h), 'reconnecting', '還沒收到資料，維持重連中');
  await h.stop();
});

test('SF-4 查詢中、等那 3 秒時收到資料：不判定', async (t) => {
  const { h, log, ids } = await start(t, { sim: { stall: { at: '10:00:00', recoverAfter: 99 } } });
  await h.advance(at('10:00:00'), 1_000_000);
  // 每次快照查詢回來之後馬上送一筆五檔進來（像晚到的資料）：沒有一次的結果能用。
  const realSnapshots = h.sim.snapshots.bind(h.sim);
  (h.core.adapter as { snapshots: typeof realSnapshots }).snapshots = async (list) => {
    const result = await realSnapshots(list);
    h.inject({ type: 'book', v: 0, instrument: ids[0]!, source: 'sim', ts: h.clock.now(), bids: [], asks: [] } as never);
    return result;
  };
  await h.advance(at('10:10:00'), 1_000_000);
  await h.settle();
  assert.equal(log.of('core.source-stale').length, 0);
  assert.equal(h.sim.recoveries.length, 0);
  await h.stop();
});

test('SF-5 轉接器重連後說連上了、資料還沒來：維持重連中；13:30 之後還沒恢復就放掉', async (t) => {
  const { h, log } = await start(t, { sim: { stall: { at: '13:00:00', recoverAfter: 99 } } });
  await h.advance(at('13:03:00'), 1_000_000);
  await h.settle();
  assert.equal(sourceOf(h), 'reconnecting');
  // 轉接器說連上了（重連之後）：先不算。
  h.inject({ type: 'sourceStatus', v: 0, source: 'sim', ts: h.clock.now(), venue: 'SIM', state: 'connected' } as never);
  assert.equal(sourceOf(h), 'reconnecting');
  assert.equal(log.of('core.source-stale-held').length, 1);
  await h.advance(at('13:29:00'), 2_000_000);
  assert.equal(sourceOf(h), 'reconnecting', '收盤前試撮還在等');
  await h.advance(at('13:31:00'), 2_000_000);
  assert.equal(sourceOf(h), 'connected', '收盤後放掉');
  assert.equal(log.of('core.source-stale-end').at(-1)?.fields?.reason, 'closed');
  assert.equal(h.core.stale.stale, false);
  await h.stop();
});

test('SF-1b 判定之後收到時間不晚於停收的資料（例如重訂時重播最後一筆五檔）：不算恢復；停住那段照樣記成缺口', async (t) => {
  const { h, ids } = await start(t, { sim: { stall: { at: '10:00:00', recoverAfter: 2 } } });
  await h.advance(at('10:02:00'), 1_000_000);
  assert.equal(h.core.stale.stale, true);
  assert.equal(h.sim.recoveries.length, 1);
  h.inject({ type: 'book', v: 0, instrument: ids[0]!, source: 'sim', ts: at('09:59:30'), bids: [], asks: [] } as never);
  assert.equal(sourceOf(h), 'reconnecting', '舊的資料不算恢復');
  assert.equal(h.core.stale.stale, true);
  // 新的資料進來才恢復（模擬行情收到第 2 次 recover 才恢復推送：這裡直接叫）。
  h.sim.recover({ attempt: 2, evidence: 'missed' });
  await h.advance(at('10:02:10'), 1_000_000);
  await h.settle();
  assert.equal(sourceOf(h), 'connected', '新的資料進來就恢復');
  await h.advance(at('10:05:00'), 1_000_000);
  await h.settle();
  // 停住那幾分鐘記成缺口、盤中回補（正在看的每檔一次）：和來源的歷史 1 分 K 一樣，沒有不見或半根的。
  const minutes = [at('10:00:00'), at('10:01:00'), at('10:02:00')];
  for (const id of ids) {
    const history = await h.sim.historyBars({ instrument: id, interval: '1m', start: DAY, end: DAY });
    assert.ok(history.ok);
    const want = ohlcv(history.value.filter((b) => minutes.includes(b.start)));
    const got = () => ohlcv(h.core.bars.bars(id).filter((b) => minutes.includes(b.start)));
    assert.ok(await h.waitFor(() => JSON.stringify(got()) === JSON.stringify(want)), `${id}：${JSON.stringify(got())} 應該是 ${JSON.stringify(want)}`);
  }
  await h.stop();
});

test('SF-1c 判定前收過一筆時間在未來的資料（壞時間）：新的資料照樣能恢復', async (t) => {
  const { h, ids } = await start(t, { sim: { stall: { at: '10:00:00', recoverAfter: 2 } } });
  await h.advance(at('09:59:00'), 1_000_000);
  h.inject({ type: 'book', v: 0, instrument: ids[0]!, source: 'sim', ts: at('11:00:00'), bids: [], asks: [] } as never);
  await h.advance(at('10:02:00'), 1_000_000);
  assert.equal(h.core.stale.stale, true);
  h.sim.recover({ attempt: 2, evidence: 'missed' });
  await h.advance(at('10:02:10'), 1_000_000);
  await h.settle();
  assert.equal(sourceOf(h), 'connected', '停收時間封頂在判定那一刻，之後的資料算新的');
  await h.stop();
});

test('SF-6 第一次 recover 沒用、第二次又看到漏了：attempt 是 2；第二次之後恢復', async (t) => {
  const { h, log } = await start(t, { sim: { stall: { at: '10:00:00', recoverAfter: 2 } } });
  await h.advance(at('10:06:00'), 1_000_000);
  await h.settle();
  assert.deepEqual(h.sim.recoveries.map((r) => [r.attempt, r.evidence]), [[1, 'missed'], [2, 'missed']]);
  // 判定後 30 秒重新取基準、再 60 秒比、3 秒寬限：約 93 秒（核心標重連中時沒有把排好的下一次作廢）。
  const between = (h.sim.recoveries[1]!.at - h.sim.recoveries[0]!.at) / 1e6;
  assert.ok(between >= 90 && between <= 96, `第二次判定隔了 ${between} 秒`);
  assert.equal(log.of('core.source-stale-end').at(-1)?.fields?.reason, 'data');
  assert.equal(sourceOf(h), 'connected');
  await h.stop();
});

test('SF-6b 判定之後轉接器說在重連：不查；說連上了（資料還沒來）：從那時沉默 60 秒才查', async (t) => {
  const { h, log } = await start(t, { sim: { stall: { at: '10:00:00', recoverAfter: 99 } } });
  await h.advance(at('10:01:40'), 1_000_000);
  await h.settle();
  assert.equal(h.core.stale.stale, true);
  const status = (state: string) => h.inject({ type: 'sourceStatus', v: 0, source: 'sim', ts: h.clock.now(), venue: 'SIM', state } as never);
  status('reconnecting');
  const before = log.of('core.stale-probe').length;
  await h.advance(at('10:06:00'), 1_000_000);
  await h.settle();
  assert.equal(log.of('core.stale-probe').length, before, '轉接器還在重連：不查');
  status('connected');
  assert.equal(sourceOf(h), 'reconnecting', '資料還沒來，維持重連中');
  const connectedAt = h.clock.now();
  await h.advance(at('10:08:00'), 1_000_000);
  await h.settle();
  const probes = log.of('core.stale-probe').slice(before);
  assert.ok(probes.length >= 1, '連上之後會再查');
  const wait = (probes[0]!.ts - connectedAt) / 1e6;
  assert.ok(wait >= 59 && wait <= 63, `連上後第一次查隔了 ${wait} 秒`);
  await h.stop();
});

test('SF-7 收盤前試撮、休市日、沒有訂到成交時不查', async (t) => {
  const probes = (log: { of(event: string): Line[] }) => log.of('core.stale-probe').length;
  // 收盤前試撮（13:25 起）才停住：不查。
  const late = await start(t, { sim: { stall: { at: '13:25:00' } } });
  await late.h.advance(at('13:25:00'), 1_000_000);
  await late.h.settle();
  const before = probes(late.log);
  await late.h.advance(at('13:29:59'), 1_000_000);
  await late.h.settle();
  assert.equal(late.log.of('core.source-stale').length, 0);
  assert.equal(probes(late.log), before, '收盤前試撮不查');
  await late.h.stop();

  // 沒有訂到成交（沒有裝置在看）：不查。
  let clockNow = () => 0;
  const log = memoryLog(() => clockNow());
  const h = await startHarness({ dir: tempDir(t), start: at('08:30:00'), sim: { stall: { at: '09:00:00' } }, core: { log } });
  clockNow = () => h.clock.now();
  await h.advance(at('09:20:00'), 2_000_000);
  await h.settle();
  assert.equal(probes(log), 0);
  assert.equal(log.of('core.source-stale').length, 0);
  await h.stop();

  // 休市日：不查。
  let holidayNow = () => 0;
  const holidayLog = memoryLog(() => holidayNow());
  const holiday = await startHarness({ dir: tempDir(t), start: at('08:30:00'), holidays: ['2026-12-01'], sim: { holidays: ['2026-12-01'] }, core: { log: holidayLog } });
  holidayNow = () => holiday.clock.now();
  holiday.core.setDemand('d1', 'viewing', holiday.sim.market.instruments.slice(0, 3).map((i) => i.id));
  await holiday.settle();
  await holiday.advance(at('10:00:00'), 2_000_000);
  await holiday.settle();
  assert.equal(probes(holidayLog), 0, '休市日不查');
  await holiday.stop();
});
