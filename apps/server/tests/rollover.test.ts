// 3-12 換日與交易日（docs/tasks/skeleton.md 3a 第 8 點）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCalendar, holidayTables } from '../src/core/calendar.ts';
import type { Logger } from '../src/core/log.ts';
import type { SnapshotStore } from '../src/core/snapshots.ts';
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
  const store = h.core.snapshots as SnapshotStore;
  const reset = store.reset.bind(store);
  store.reset = () => { store.reset = reset; throw new Error('test'); };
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

test('3-12 換日後來源的參考價一直沒換：前 6 次每 10 分鐘、之後每 30 分鐘再查，排到收盤以後就不再查；盤中才拿到時，已經收到的成交與量不清掉', async (t) => {
  const h = await startHarness({ dir: tempDir(t), start: at('13:40:00') });
  await h.settle();
  const real = h.sim.instruments.bind(h.sim);
  let calls = 0;
  h.sim.instruments = async () => { calls++; const r = await real(); return r.ok ? { ok: true, value: { ...r.value, days: [] } } : r; };
  await h.advance(at('08:00:01', '2026-12-02'), 60_000_000);
  await h.settle();
  assert.equal(calls, 1);
  // 每一次都等它查完再往下走（重查在背景做真的讀寫，機器忙時會晚一點回來）。
  for (const [until, expected] of [['08:10:30', 2], ['08:20:30', 3], ['08:30:30', 4], ['08:40:30', 5], ['08:50:30', 6], ['09:00:30', 7]] as const) {
    await h.advance(at(until, '2026-12-02'), 10_000_000);
    assert.ok(await h.waitFor(() => calls === expected && h.core.status().referencesMissing?.tries === expected - 1), `${until} 第 ${expected - 1} 次`);
  }
  await h.advance(at('09:29:00', '2026-12-02'), 10_000_000);
  assert.equal(calls, 7, '前 6 次之後隔 30 分鐘');
  // 09:30、10:00 … 13:00 八次；13:30 已經收盤，不排。
  for (let i = 0; i < 8; i++) {
    const minute = 9 * 60 + 30 + i * 30;
    await h.advance(at(`${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}:30`, '2026-12-02'), 10_000_000);
    assert.ok(await h.waitFor(() => calls === 8 + i), `第 ${7 + i} 次`);
  }
  await h.advance(at('14:00:00', '2026-12-02'), 10_000_000);
  assert.ok(await h.waitFor(() => h.core.status().referencesMissing?.gaveUp === true));
  assert.deepEqual(h.core.status().referencesMissing, { tries: 14, gaveUp: true });
  await h.advance(at('15:00:00', '2026-12-02'), 60_000_000);
  assert.equal(calls, 15, '不再查');
  await h.stop();

  // 盤中才拿到：看著的那一檔手上的成交、量照舊，參考價補上。
  const m = await startHarness({ dir: tempDir(t), start: at('13:40:00') });
  const inst = m.sim.market.instruments[8]!;
  await m.settle();
  const realM = m.sim.instruments.bind(m.sim);
  let stale = true;
  m.sim.instruments = async () => { const r = await realM(); return r.ok && stale ? { ok: true, value: { ...r.value, days: [] } } : r; };
  await m.advance(at('08:00:01', '2026-12-02'), 60_000_000);
  m.core.setDemand('d1', 'viewing', [inst.id]);
  await m.advance(at('09:59:00', '2026-12-02'), 10_000_000);
  await m.settle();
  const before = m.core.snapshots.get(inst.id)!;
  assert.ok(before.volume > 0 && before.last !== undefined);
  stale = false;
  await m.advance(at('10:01:00', '2026-12-02'), 10_000_000);
  assert.ok(await m.waitFor(() => m.core.status().referencesMissing === undefined));
  const after = m.core.snapshots.get(inst.id)!;
  assert.equal(after.referencePrice, m.sim.market.plan(inst, '2026-12-02').referencePrice);
  assert.ok(after.volume >= before.volume, '量不清掉');
  assert.ok(after.ts >= before.ts);
  assert.equal(after.open, before.open, '開盤價不變');
  assert.ok(after.high! >= before.high! && after.low! <= before.low!, '高低不變窄');
  await m.stop();
});

test('3-12 換日那一次查清單失敗：前一天的參考價不留著當成今天的，10 分鐘後照樣再查', async (t) => {
  const h = await startHarness({ dir: tempDir(t), start: at('13:40:00') });
  await h.settle();
  const real = h.sim.instruments.bind(h.sim);
  let calls = 0;
  let fail = true;
  h.sim.instruments = async () => { calls++; return fail ? { ok: false, error: { code: 'disconnected', message: 'test' } } : real(); };
  await h.advance(at('08:00:01', '2026-12-02'), 60_000_000);
  await h.settle();
  assert.equal(calls, 1);
  assert.deepEqual(h.core.status().referencesMissing, { tries: 0, gaveUp: false }, '清單還在、今天的參考價沒有');
  fail = false;
  await h.advance(at('08:11:00', '2026-12-02'), 60_000_000);
  assert.ok(await h.waitFor(() => h.core.status().referencesMissing === undefined));
  assert.equal(calls, 2);
  assert.equal(h.core.snapshots.get(h.sim.market.instruments[0]!.id)?.tradingDay, '2026-12-02');
  await h.stop();
});

test('3-12 換日那一刻來源回報的流量還是前一天的（收盤後補資料用掉一大半）：清單被流量擋下，之後的重查重讀流量就查得到，不用重開', async (t) => {
  const h = await startHarness({ dir: tempDir(t), start: at('13:40:00') });
  await h.settle();
  const realUsage = h.sim.usage.bind(h.sim);
  let stale = false;
  h.sim.usage = async () => {
    const r = await realUsage();
    return r.ok && stale ? { ok: true, value: { ...r.value, bytes: r.value.limitBytes - 1, remainingBytes: 1 } } : r;
  };
  let relogins = 0;
  h.sim.relogin = () => { relogins++; return true; };
  stale = true;
  await h.advance(at('08:00:01', '2026-12-02'), 60_000_000);
  await h.settle();
  assert.equal(h.core.tradingDay, '2026-12-02');
  assert.deepEqual(h.core.status().referencesMissing, { tries: 0, gaveUp: false });
  assert.equal(h.core.status().instrumentsFailure?.code, 'dailyBytes', '清單被流量擋下（換日剛讀過用量，08:00 這一次不會再讀）');
  stale = false;
  await h.advance(at('08:10:30', '2026-12-02'), 10_000_000);
  assert.ok(await h.waitFor(() => h.core.status().referencesMissing === undefined), '重查時重讀流量、拿到今天的參考價');
  assert.equal(h.core.snapshots.get(h.sim.market.instruments[0]!.id)?.referencePrice, h.sim.market.plan(h.sim.market.instruments[0]!, '2026-12-02').referencePrice);
  assert.equal(relogins, 0, '被流量擋下不是來源的資料舊，不重新登入');
  await h.stop();
});

test('3-12 換日後參考價還是前一天的：換日時請來源重新登入一次（一天成功一次、開機那一天不叫），10 分鐘後再查拿到；參考價正常的換日不叫', async (t) => {
  const warns: { event: string; fields?: Record<string, unknown> | undefined }[] = [];
  const log: Logger = { info() {}, warn(event, fields) { warns.push({ event, fields }); }, error() {}, flush: async () => {}, close: async () => {} };
  const h = await startHarness({ dir: tempDir(t), start: at('13:40:00'), core: { log } });
  await h.settle();
  const real = h.sim.instruments.bind(h.sim);
  let stale = true;
  let relogins = 0;
  h.sim.instruments = async () => { const r = await real(); return r.ok && stale ? { ok: true, value: { ...r.value, days: [] } } : r; };
  h.sim.relogin = () => { relogins++; stale = false; return true; };
  await h.advance(at('08:00:01', '2026-12-02'), 60_000_000);
  await h.settle();
  assert.equal(relogins, 1, '換日時叫一次');
  assert.deepEqual(h.core.status().referencesMissing, { tries: 0, gaveUp: false }, '重新登入要時間，不馬上再查');
  assert.deepEqual(warns.filter((w) => w.event === 'core.references-relogin').map((w) => w.fields), [{ tradingDay: '2026-12-02', requested: true }]);
  await h.advance(at('08:10:30', '2026-12-02'), 10_000_000);
  assert.ok(await h.waitFor(() => h.core.status().referencesMissing === undefined), '10 分鐘後那一次拿到');
  assert.equal(h.core.snapshots.get(h.sim.market.instruments[0]!.id)?.referencePrice, h.sim.market.plan(h.sim.market.instruments[0]!, '2026-12-02').referencePrice);
  // 隔天換日時參考價已經是新的：不叫（不會每天都重新登入）。
  await h.advance(at('08:00:01', '2026-12-03'), 60_000_000);
  await h.settle();
  assert.equal(h.core.tradingDay, '2026-12-03');
  assert.equal(h.core.status().referencesMissing, undefined);
  assert.equal(relogins, 1, '參考價正常的換日不叫');
  await h.stop();

  // 叫了沒做成（回 false、丟錯）：之後的重查再叫；做成了同一天不再叫，隔天換日再叫。
  // 等的是「這一次查完了」（核心記下 core.references-missing），不是 tries 或問到來源：重新登入排在查詢回來、存帳之後。
  const missedM: number[] = [];
  const logM: Logger = { info() {}, error() {}, warn(event, fields) { if (event === 'core.references-missing') missedM.push(Number(fields?.tries)); }, flush: async () => {}, close: async () => {} };
  const m = await startHarness({ dir: tempDir(t), start: at('13:40:00'), core: { log: logM } });
  await m.settle();
  const realM = m.sim.instruments.bind(m.sim);
  let calls = 0;
  let reloginsM = 0;
  m.sim.instruments = async () => { calls++; const r = await realM(); return r.ok ? { ok: true, value: { ...r.value, days: [] } } : r; };
  m.sim.relogin = () => { reloginsM++; if (reloginsM <= 2) throw new Error('boom'); return true; };
  await m.advance(at('08:00:01', '2026-12-02'), 60_000_000);
  await m.settle();
  assert.equal(reloginsM, 1);
  for (const [until, tries, asked] of [['08:10:30', 1, 2], ['08:20:30', 2, 3], ['08:30:30', 3, 3]] as const) {
    await m.advance(at(until, '2026-12-02'), 10_000_000);
    assert.ok(await m.waitFor(() => missedM.includes(tries) && reloginsM === asked), `${until} 查完、叫了 ${asked} 次`);
  }
  assert.equal(calls, 4);
  await m.advance(at('08:00:01', '2026-12-03'), 60_000_000);
  await m.settle();
  assert.equal(reloginsM, 4, '隔天換日再叫一次');
  await m.stop();

  // 開機那一天參考價就沒有（來源剛登入）：換日、重查都不叫。
  let reloginsS = 0;
  const missedS: number[] = [];
  const logS: Logger = { info() {}, error() {}, warn(event, fields) { if (event === 'core.references-missing') missedS.push(Number(fields?.tries)); }, flush: async () => {}, close: async () => {} };
  const s = await startHarness({ dir: tempDir(t), start: at('08:05:00', '2026-12-02'), core: { log: logS }, onAdapter: (sim) => {
    const realS = sim.instruments.bind(sim);
    sim.instruments = async () => { const r = await realS(); return r.ok ? { ok: true, value: { ...r.value, days: [] } } : r; };
    sim.relogin = () => { reloginsS++; return true; };
  } });
  await s.settle();
  assert.deepEqual(s.core.status().referencesMissing, { tries: 0, gaveUp: false });
  await s.advance(at('08:15:30', '2026-12-02'), 10_000_000);
  assert.ok(await s.waitFor(() => missedS.includes(1)), '重查查完了');
  await s.settle();
  assert.equal(reloginsS, 0, '開機那一天不叫');
  await s.stop();
});

test('3-12 換日時查不到清單、今天的參考價換到一半、或來源沒連著：不重新登入（登入失敗會白白用掉重啟次數），等之後的重查確定是前一天的才叫；開盤之後不叫', async (t) => {
  const missed: number[] = [];
  const log: Logger = { info() {}, error() {}, warn(event, fields) { if (event === 'core.references-missing') missed.push(Number(fields?.tries)); }, flush: async () => {}, close: async () => {} };
  const h = await startHarness({ dir: tempDir(t), start: at('13:40:00'), core: { log } });
  await h.settle();
  const real = h.sim.instruments.bind(h.sim);
  let mode: 'fail' | 'half' | 'stale' = 'fail';
  let calls = 0;
  let relogins = 0;
  h.sim.instruments = async () => {
    calls++;
    if (mode === 'fail') return { ok: false, error: { code: 'disconnected', message: 'test' } };
    const r = await real();
    if (!r.ok) return r;
    return { ok: true, value: { ...r.value, days: mode === 'half' ? r.value.days.map((d, i) => (i % 2 ? { ...d, tradingDay: '2026-12-01' } : d)) : [] } };
  };
  h.sim.relogin = () => { relogins++; return true; };
  await h.advance(at('08:00:01', '2026-12-02'), 60_000_000);
  await h.settle();
  assert.deepEqual(h.core.status().referencesMissing, { tries: 0, gaveUp: false });
  assert.equal(relogins, 0, '查不到不叫');
  mode = 'half';
  await h.advance(at('08:10:30', '2026-12-02'), 10_000_000);
  assert.ok(await h.waitFor(() => missed.includes(1)));
  await h.settle();
  assert.equal(relogins, 0, '換到一半不叫');
  mode = 'stale';
  const status = (state: string) => h.inject({ type: 'sourceStatus', v: 0, source: 'sim', ts: h.clock.now(), venue: 'SIM', state } as never);
  status('reconnecting');
  await h.advance(at('08:20:30', '2026-12-02'), 10_000_000);
  assert.ok(await h.waitFor(() => missed.includes(2)));
  await h.settle();
  assert.equal(relogins, 0, '來源沒連著不叫');
  status('connected');
  await h.advance(at('08:30:30', '2026-12-02'), 10_000_000);
  assert.ok(await h.waitFor(() => calls === 4 && relogins === 1), '確定是前一天的、來源連著才叫');
  await h.stop();

  // 換日起一直查不到、開盤之後才查到整份前一天的：不叫（盤中重新登入會斷行情）。
  const missedL: number[] = [];
  const logL: Logger = { info() {}, error() {}, warn(event, fields) { if (event === 'core.references-missing') missedL.push(Number(fields?.tries)); }, flush: async () => {}, close: async () => {} };
  const l = await startHarness({ dir: tempDir(t), start: at('13:40:00'), core: { log: logL } });
  await l.settle();
  const realL = l.sim.instruments.bind(l.sim);
  let failL = true;
  let reloginsL = 0;
  l.sim.instruments = async () => {
    if (failL) return { ok: false, error: { code: 'disconnected', message: 'test' } };
    const r = await realL();
    return r.ok ? { ok: true, value: { ...r.value, days: [] } } : r;
  };
  l.sim.relogin = () => { reloginsL++; return true; };
  await l.advance(at('08:00:01', '2026-12-02'), 60_000_000);
  // 一次重查等一次查完（機器慢時才不會一路順延）。
  for (const k of [1, 2, 3, 4, 5]) {
    await l.advance(at(`08:${k}0:30`, '2026-12-02'), 10_000_000);
    assert.ok(await l.waitFor(() => missedL.includes(k)), `第 ${k} 次`);
  }
  failL = false;
  await l.advance(at('09:00:30', '2026-12-02'), 10_000_000);
  assert.ok(await l.waitFor(() => missedL.includes(6)));
  await l.settle();
  assert.equal(reloginsL, 0, '開盤之後不叫');
  await l.stop();
});

test('3-12 重查剛好碰到來源換到一半（今天的參考價不到九成）：不用、不存，下一次再查；查的時候丟錯也不會每個 tick 都再查', async (t) => {
  // 等的是「這一次查完了」（核心記下 core.references-missing），不是 tries：tries 在開始查時就加 1，查詢還排在存帳（真的寫檔）後面。
  // 只等 tries 的話，Windows 寫檔慢時第二次還沒問到來源，測試就換成 broken，那一次丟錯、下一次排到 30 分鐘後，
  // 後面的 waitFor 一秒一秒走趕不到（CI 在 Windows 上逾時的原因）。模式也照問的那一刻算。
  const missing: number[] = [];
  const log: Logger = {
    info() {}, error() {},
    warn(event, fields) { if (event === 'core.references-missing') missing.push(Number(fields?.tries)); },
    flush: async () => {}, close: async () => {},
  };
  const h = await startHarness({ dir: tempDir(t), start: at('13:40:00'), core: { log } });
  await h.settle();
  const real = h.sim.instruments.bind(h.sim);
  let calls = 0;
  let mode: 'stale' | 'half' | 'broken' | 'ok' = 'stale';
  const asked: string[] = [];
  h.sim.instruments = async () => {
    calls++;
    const now = mode;
    asked.push(now);
    const r = await real();
    if (!r.ok || now === 'ok') return r;
    if (now === 'broken') return { ok: true, value: { instruments: r.value.instruments, days: undefined as never } };
    // 一半是今天的、一半還是前一天的。
    return { ok: true, value: { ...r.value, days: now === 'stale' ? [] : r.value.days.map((d, i) => (i % 2 ? { ...d, tradingDay: '2026-12-01' } : d)) } };
  };
  await h.advance(at('08:00:01', '2026-12-02'), 60_000_000);
  assert.ok(await h.waitFor(() => missing.includes(0)), '換日時沒拿到參考價，排了再查');
  mode = 'half';
  await h.advance(at('08:10:30', '2026-12-02'), 10_000_000);
  assert.ok(await h.waitFor(() => missing.includes(1)), '第二次查完了');
  assert.deepEqual(asked, ['stale', 'half'], '第二次問到的是換到一半的那一份');
  assert.equal(h.core.status().referencesMissing?.tries, 1);
  assert.equal(h.core.status().referencesMissing?.gaveUp, false, '換到一半不算拿到');
  assert.equal(await h.storage.loadInstruments('2026-12-02'), undefined, '不存');
  assert.equal(h.core.snapshots.all().length, 0);
  mode = 'broken';
  await h.advance(at('08:20:30', '2026-12-02'), 10_000_000);
  assert.ok(await h.waitFor(() => calls === 3));
  await h.advance(at('08:25:00', '2026-12-02'), 10_000_000);
  await h.settle();
  assert.equal(calls, 3, '丟錯之後不連著查');
  assert.deepEqual(asked, ['stale', 'half', 'broken']);
  mode = 'ok';
  await h.advance(at('08:51:00', '2026-12-02'), 60_000_000);
  assert.ok(await h.waitFor(() => h.core.status().referencesMissing === undefined), '之後照樣再查到');
  assert.ok(await h.storage.loadInstruments('2026-12-02'));
  await h.stop();
});
