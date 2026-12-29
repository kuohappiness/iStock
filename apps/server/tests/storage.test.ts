// 3-9 儲存（docs/tasks/skeleton.md 3a 第 6 點；D-005）。每個測試用自己的暫存資料夾。
// 兩個測試用的關卡（protocol.ts）：寫入的關卡停住寫入的背景執行緒（缺口還沒記進資料庫），讀取的關卡讓讀取停在一段讀到一半。
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { localToMicros } from '@istock/model';
import type { Bar } from '@istock/model';
import { currentPlatform } from '../src/platform/index.ts';
import type { BarRow } from '../src/storage/market-db.ts';
import { createBus } from '../src/core/bus.ts';
import { at, DAY, ohlcv, openTestStorage, startHarness, tempDir } from './harness.ts';

const ID = 'SIM:A001';
const minuteBar = (i: number, extra: Partial<Bar> = {}): Bar => ({
  type: 'bar', v: 0, instrument: ID, source: 'core', ts: at('09:00:00') + i * 60_000_000 + 59_000_000, interval: '1m',
  start: at('09:00:00') + i * 60_000_000, tradingDay: DAY, open: 100 + i, high: 110 + i, low: 90 + i, close: 105 + i, volume: 1000 + i, turnover: 100_000 + i, final: true, ...extra,
});
const rows = (from: number, to: number): BarRow[] => Array.from({ length: to - from }, (_, k) => ({ table: 'bar', bar: minuteBar(from + k) }));
const query = { instrument: ID, interval: '1m' as const, from: 0, to: Number.MAX_SAFE_INTEGER };
/** 讀出來的和寫進去的比：只看資料，不看收到的時間與流水號。 */
const plain = (bars: readonly Bar[]) => bars.map(({ recvTs: _r, seq: _s, ...rest }) => rest);
const gate = () => {
  const buffer = new SharedArrayBuffer(8);
  const view = new Int32Array(buffer);
  return {
    buffer, view,
    open() { Atomics.store(view, 0, 1); Atomics.notify(view, 0); },
    close() { Atomics.store(view, 0, 0); },
    /** 再放 n 個訊息過去就關上（只有寫入的背景執行緒認得）。 */
    pass(n: number) { Atomics.store(view, 0, -n); Atomics.notify(view, 0); },
    /** 背景執行緒停在關卡前面。 */
    waiting: () => Atomics.load(view, 1) === 1,
  };
};
const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error('等太久'); await new Promise((r) => setTimeout(r, 2)); }
};

test('水位帶「那一根只收到一部分」：只看同一個週期的那一根（夜盤 00:00 的 1 分 K 和日 K 的開始時間一樣）', async (t) => {
  const storage = await openTestStorage({ dir: tempDir(t), flushEveryMs: 5 });
  t.after(() => storage.close());
  const midnight = minuteBar(0, { start: localToMicros('SIM', DAY), incomplete: true });
  storage.enqueueBars([{ table: 'bar', bar: midnight }, { table: 'bar', bar: { ...midnight, interval: '1d', incomplete: undefined } as never }]);
  await storage.flush();
  const marks = (await storage.watermarks()).filter((w) => w.instrument === ID).map((w) => [w.interval, w.incomplete ?? false]).sort();
  assert.deepEqual(marks, [['1d', false], ['1m', true]]);
});

test('3-9 寫進去的收完的 K 棒，重開後讀出來一樣；兩個檔都是 WAL；收到結束的訊號時佇列裡的都寫完', async (t) => {
  const dir = tempDir(t);
  let storage = await openTestStorage({ dir, flushEveryMs: 3_600_000 });
  assert.equal(await storage.journalMode('market'), 'wal');
  assert.equal(await storage.journalMode('userdata'), 'wal');
  storage.enqueueBars(rows(0, 270));
  storage.enqueueBars([{ table: 'bar', bar: minuteBar(300, { final: false }) }]);
  assert.equal(storage.stats().queued, 271, '還沒寫（每批的間隔設很長）');
  await storage.close();
  storage = await openTestStorage({ dir });
  const read = await storage.readBars(query);
  assert.deepEqual(plain(read.bars), plain(rows(0, 270).map((r) => r.bar)), '形成中的那一根不寫');
  assert.deepEqual(await storage.watermarks(), [{ instrument: ID, interval: '1m', lastStart: minuteBar(269).start }]);
  await storage.close();
});

test('3-9 一邊寫一邊備份：備份檔讀得到備份前已經寫進去的那幾根', async (t) => {
  const dir = tempDir(t);
  const storage = await openTestStorage({ dir, flushEveryMs: 3_600_000 });
  storage.enqueueBars(rows(0, 200));
  await storage.flush();
  const dest = join(dir, 'backup.sqlite');
  const backup = storage.backup('market', dest);
  storage.enqueueBars(rows(200, 270));
  const writing = storage.flush();
  await Promise.all([backup, writing]);
  await storage.close();
  const db = new DatabaseSync(dest, { readOnly: true });
  const count = Number((db.prepare('SELECT count(*) AS n FROM bar WHERE start <= ?').get(minuteBar(199).start) as { n: number }).n);
  db.close();
  assert.equal(count, 200);
});

test('3-9 讀取停在一段讀到一半時，主執行緒照樣送出下一筆報價；取消之後交易結束、連線放掉', async (t) => {
  const dir = tempDir(t);
  const reader = gate();
  const storage = await openTestStorage({ dir, flushEveryMs: 3_600_000, readChunkRows: 50, readerGate: reader.buffer });
  storage.enqueueBars(rows(0, 270));
  await storage.flush();
  const controller = new AbortController();
  const reading = storage.readBars(query, { signal: controller.signal });
  await until(() => Atomics.load(reader.view, 1) === 1);
  // 讀取停住（交易開著）：再寫一批，WAL 回收不了。
  storage.enqueueBars(rows(270, 280));
  await storage.flush();
  assert.equal((await storage.checkpoint('market', 'TRUNCATE')).busy, 1, '讀取的交易還開著');
  // 主執行緒照樣送報價。
  const bus = createBus();
  const device = bus.attach();
  device.subscribe(`trade|${ID}|regular`);
  const delay = monitorEventLoopDelay({ resolution: 1 });
  delay.enable();
  const sent = performance.now();
  bus.publish({ type: 'trade', v: 0, instrument: ID, source: 'sim', ts: 1, price: 100, size: 1, side: 'unknown' });
  await new Promise((r) => setTimeout(r, 20));
  delay.disable();
  assert.equal(device.take().length, 1);
  assert.ok(performance.now() - sent < 1000);
  assert.ok(delay.max / 1e6 < 200, `事件迴圈延遲 ${delay.max / 1e6} 毫秒`);
  // 取消：下一段之前停下。
  controller.abort();
  reader.open();
  const result = await reading;
  assert.equal(result.cancelled, true);
  // 結果在連線放掉之後才回：不用等。
  assert.equal(storage.readerConnections, 0);
  assert.equal((await storage.checkpoint('market', 'TRUNCATE')).busy, 0, '交易結束、連線放掉之後 WAL 回收得了');
  await storage.close();
});

test('3-9 一次排很多列（200,000）：不會因為列太多出錯，照樣寫完', async (t) => {
  const dir = tempDir(t);
  const storage = await openTestStorage({ dir, flushEveryMs: 3_600_000, maxQueue: 300_000 });
  const many: BarRow[] = Array.from({ length: 200_000 }, (_, i) => ({ table: 'bar', bar: minuteBar(i) }));
  storage.enqueueBars(many);
  await storage.flush();
  assert.equal(storage.stats().written, 200_000);
  await storage.close();
});

test('3-9 一次最多讀 50,000 列（這裡設小）', async (t) => {
  const dir = tempDir(t);
  const storage = await openTestStorage({ dir, readMaxRows: 100 });
  storage.enqueueBars(rows(0, 270));
  await storage.flush();
  const read = await storage.readBars(query);
  assert.equal(read.bars.length, 100);
  assert.equal(read.truncated, true);
  await storage.close();
});

test('3-9 佇列超過上限：缺口先記進資料庫，之後從來源補回', async (t) => {
  const dir = tempDir(t);
  const writer = gate();
  writer.open();
  const h = await startHarness({ dir, start: at('08:30:00'), storage: { maxQueue: 200, writerGate: writer.buffer } });
  const id = h.sim.market.instruments[6]!.id;
  const reference = ohlcv(h.sim.market.minuteBars(h.sim.market.find(id)!, DAY));
  h.core.setDemand('d1', 'recent', [id]);
  await h.settle();
  await h.advance(at('10:00:00'), 5_000_000);
  await h.settle();
  assert.equal(h.storage.stats().dropped, 0);
  writer.close();
  // 停住寫入兩個小時：每分鐘兩列（正式的與即時合成的），超過 200 列。
  await h.advance(at('12:00:00'), 5_000_000);
  assert.ok(h.storage.stats().dropped > 0, '丟掉了一段');
  writer.open();
  await h.settle();
  const gaps = await h.storage.openGaps();
  assert.ok(gaps.some((g) => g.reason === 'queue' && g.instrument === id), '缺口記進資料庫');
  await h.advance(at('14:05:00'), 10_000_000);
  await h.waitFor(async () => (await h.storage.openGaps()).length === 0);
  const stored = await h.storage.readBars({ instrument: id, interval: '1m', from: at('09:00:00'), to: at('14:00:00') });
  assert.deepEqual(ohlcv(stored.bars), reference, '盤後從來源補回');
  assert.deepEqual(await h.storage.openGaps(), []);
  await h.stop();
});

test('3-9 「缺口補好了」和補上的 K 棒在同一個交易寫：K 棒還沒寫就被強制結束，缺口還開著，重開後照樣補', async (t) => {
  const dir = tempDir(t);
  const storage = await openTestStorage({ dir, flushEveryMs: 3_600_000 });
  const gap = { instrument: ID, interval: '1m', tradingDay: DAY, from: minuteBar(0).start, to: minuteBar(3).start, reason: 'handoff' as const };
  storage.recordGaps([gap]);
  await storage.flush();
  // 補上的 K 棒排著（每批的間隔設很長，還沒送去寫），接著記補好。
  storage.enqueueBars(rows(0, 4));
  storage.resolveGaps([gap]);
  // 給背景執行緒時間：補好的紀錄要是先送去了，這段時間裡就會寫進去。
  await new Promise((resolve) => setTimeout(resolve, 200));
  await storage.kill();

  const again = await openTestStorage({ dir });
  assert.deepEqual(
    { open: (await again.openGaps()).map((g) => [g.from, g.to]), bars: (await again.readBars(query)).bars.length },
    { open: [[gap.from, gap.to]], bars: 0 },
    '兩個都沒寫：缺口還開著',
  );
  again.enqueueBars(rows(0, 4));
  again.resolveGaps([gap]);
  await again.flush();
  assert.deepEqual(await again.openGaps(), []);
  assert.equal((await again.readBars(query)).bars.length, 4);
});

test('3-9 佇列滿了丟掉一段：那一段的缺口比之後的 K 棒先寫（K 棒寫進去、缺口還沒記的時候當掉，那一段就沒人知道要補）', async (t) => {
  const dir = tempDir(t);
  const writer = gate();
  writer.open();
  const storage = await openTestStorage({ dir, flushEveryMs: 3_600_000, maxQueue: 4, writerGate: writer.buffer });
  storage.enqueueBars(rows(0, 4));
  await storage.flush();
  writer.close();
  // 佇列只放得下 4 列：4～7 排著，8～11 丟掉。
  storage.enqueueBars(rows(4, 12));
  assert.equal(storage.stats().dropped, 4);
  // 只放一個訊息過去：該先寫的是缺口。
  writer.pass(1);
  void storage.flush().catch(() => {});
  await until(() => writer.waiting());
  await storage.kill();

  const again = await openTestStorage({ dir });
  assert.deepEqual((await again.openGaps()).map((g) => [g.from, g.to, g.reason]), [[minuteBar(8).start, minuteBar(11).start, 'queue']]);
  assert.equal((await again.readBars(query)).bars.length, 4, '之後的那一批還沒寫');
});

test('3-9 market.sqlite 的格式版本比程式新：拒絕啟動，檔的雜湊沒變', async (t) => {
  const dir = tempDir(t);
  const path = join(dir, 'market.sqlite');
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES ('format', '99');");
  db.close();
  const hash = createHash('sha256').update(readFileSync(path)).digest('hex');
  await assert.rejects(openTestStorage({ dir }), (error: Error & { code?: string }) => error.code === 'FORMAT_TOO_NEW');
  assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'), hash);
  // 拒絕之後鎖放掉了：換成新的檔可以開。
  rmSync(path);
  const storage = await openTestStorage({ dir });
  await storage.close();
});

/** 另一條連線鎖住 market.sqlite（像別的程式鎖著檔）：寫入的背景執行緒等不到鎖就失敗。 */
function lockMarket(dir: string) {
  const db = new DatabaseSync(join(dir, 'market.sqlite'));
  db.exec('BEGIN EXCLUSIVE');
  let held = true;
  return { release() { if (held) { held = false; db.exec('COMMIT'); db.close(); } } };
}

const quietLog = () => {
  const events: string[] = [];
  const log = { info() {}, warn: (event: string) => { events.push(event); }, error: (event: string) => { events.push(event); }, close: async () => {} };
  return { log: log as never, events };
};

test('3-9 一批寫入失敗（檔被鎖住）：照順序再送同一批，鎖放掉之後都寫進去，沒有缺口', async (t) => {
  const dir = tempDir(t);
  const { log, events } = quietLog();
  const storage = await openTestStorage({ dir, flushEveryMs: 20, busyTimeoutMs: 30, writeTries: 50, log });
  const lock = lockMarket(dir);
  t.after(() => lock.release());
  storage.enqueueBars(rows(0, 8));
  await until(() => events.filter((e) => e === 'storage.write-retry').length >= 2);
  lock.release();
  await storage.flush();
  assert.equal((await storage.readBars(query)).bars.length, 8);
  assert.deepEqual(await storage.openGaps(), []);
  assert.equal(storage.stats().dropped, 0);
});

test('3-9 一批寫入失敗：重送的那一批排在送出去之後才排進來的前面（同一根 K 棒，後來的版本不會被舊的蓋掉）', async (t) => {
  const dir = tempDir(t);
  const { log, events } = quietLog();
  const writer = gate();
  writer.open();
  const storage = await openTestStorage({ dir, flushEveryMs: 3_600_000, busyTimeoutMs: 30, writeTries: 50, log, writerGate: writer.buffer });
  const lock = lockMarket(dir);
  t.after(() => lock.release());
  // 舊的版本送出去（背景執行緒停在關卡前、還沒寫），這時新的版本排進來；放行之後舊的那一批寫失敗、放回佇列。
  writer.close();
  storage.enqueueBars([{ table: 'bar', bar: minuteBar(0, { volume: 1 }) }]);
  const first = storage.flush();
  await until(writer.waiting);
  storage.enqueueBars([{ table: 'bar', bar: minuteBar(0, { volume: 2 }) }]);
  writer.open();
  await until(() => events.includes('storage.write-retry'));
  lock.release();
  await first;
  await storage.flush();
  const read = await storage.readBars(query);
  assert.deepEqual(read.bars.map((b) => b.volume), [2], '舊的那一批先寫、新的後寫');
});

test('3-9 寫入有設 busy_timeout：檔被別的連線短暫鎖住（比等待的上限短）時，等一下就寫進去，不算失敗', async (t) => {
  const dir = tempDir(t);
  const { log, events } = quietLog();
  const storage = await openTestStorage({ dir, flushEveryMs: 3_600_000, busyTimeoutMs: 5_000, log });
  const lock = lockMarket(dir);
  t.after(() => lock.release());
  storage.enqueueBars(rows(0, 4));
  const flushing = storage.flush();
  await new Promise((r) => setTimeout(r, 150));
  lock.release();
  await flushing;
  assert.deepEqual(events.filter((e) => e.startsWith('storage.write')), [], '沒有重試、沒有失敗');
  assert.equal((await storage.readBars(query)).bars.length, 4);
});

test('3-9 一批寫入一直失敗：試到上限就照「丟掉」那條路，缺口記進資料庫、告訴核心去補', async (t) => {
  const dir = tempDir(t);
  const { log, events } = quietLog();
  const storage = await openTestStorage({ dir, flushEveryMs: 20, busyTimeoutMs: 30, writeTries: 2, log });
  const told: unknown[] = [];
  storage.onDropped((gaps) => told.push(...gaps.map((g) => [g.from, g.to])));
  const lock = lockMarket(dir);
  t.after(() => lock.release());
  storage.enqueueBars(rows(0, 8));
  await until(() => storage.stats().dropped === 8);
  assert.ok(events.includes('storage.write-failed'));
  assert.deepEqual(told, [[minuteBar(0).start, minuteBar(7).start]]);
  lock.release();
  // 缺口記不進去（還鎖著）的那幾次留著，鎖放掉之後記進去。
  let gaps = await storage.openGaps();
  for (const end = Date.now() + 5_000; !gaps.length && Date.now() < end; gaps = await storage.openGaps()) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(gaps.map((g) => [g.from, g.to, g.reason]), [[minuteBar(0).start, minuteBar(7).start, 'queue']]);
  assert.equal((await storage.readBars(query)).bars.length, 0);
});

/** 等 p 最多 ms 毫秒：結束了回 'done'／'rejected'，還沒結束回 'stuck'。 */
const within = <T>(p: Promise<T>, ms: number) => {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p.then(() => 'done' as const, () => 'rejected' as const),
    new Promise<'stuck'>((r) => { timer = setTimeout(() => r('stuck'), ms); }),
  ]).finally(() => clearTimeout(timer));
};
const handoffGap = { instrument: ID, interval: '1m' as const, tradingDay: DAY, from: minuteBar(0).start, to: minuteBar(3).start, reason: 'handoff' as const };

test('3-9 帶著「補好了」的那一批一直寫不進去：試到上限就連「補好了」一起放掉，flush() 與 close() 會結束，缺口在資料庫裡還開著', async (t) => {
  const dir = tempDir(t);
  const { log, events } = quietLog();
  const storage = await openTestStorage({ dir, flushEveryMs: 3_600_000, busyTimeoutMs: 30, writeTries: 2, log });
  storage.recordGaps([handoffGap]);
  assert.equal((await storage.openGaps()).length, 1);
  const lock = lockMarket(dir);
  t.after(() => lock.release());
  storage.resolveGaps([handoffGap]);
  assert.equal(await within(storage.flush(), 5_000), 'done');
  assert.equal(events.filter((e) => e === 'storage.write-retry').length, 1, '試到上限（2 次）就停');
  lock.release();
  assert.deepEqual((await storage.openGaps()).map((g) => [g.from, g.to]), [[handoffGap.from, handoffGap.to]], '缺口還開著，下次啟動再補');
  assert.equal(await within(storage.close(), 5_000), 'done');
});

test('3-9 交接時記的缺口記不進去（檔被鎖住）：留著，下一批之前再記一次', async (t) => {
  const dir = tempDir(t);
  const { log, events } = quietLog();
  const storage = await openTestStorage({ dir, flushEveryMs: 20, busyTimeoutMs: 30, log });
  const lock = lockMarket(dir);
  t.after(() => lock.release());
  storage.recordGaps([handoffGap]);
  await until(() => events.includes('storage.gap-failed'));
  lock.release();
  let gaps = await storage.openGaps();
  for (const end = Date.now() + 5_000; !gaps.length && Date.now() < end; gaps = await storage.openGaps()) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(gaps.map((g) => [g.from, g.to]), [[handoffGap.from, handoffGap.to]]);
});

test('3-9 寫入的背景執行緒當掉：通知一次；排著的 K 棒與「補好了」放掉，close() 會結束', async (t) => {
  const dir = tempDir(t);
  // log 超過 200 行就丟錯：關機那條路要是一直在同一圈裡轉（計時器沒機會跑），測試照樣會結束、會失敗，不會卡住。
  const events: string[] = [];
  const note = (event: string) => { events.push(event); if (events.length > 200) throw new Error('log 暴衝'); };
  const log = { info() {}, warn: note, error: note, close: async () => {} } as never;
  // 測試用的關卡給一個太短的緩衝區（只有 4 個位元組）：背景執行緒處理第一個訊息時存取超出範圍、整個當掉（走 worker 的 error 事件）。
  const storage = await openTestStorage({ dir, flushEveryMs: 3_600_000, writerGate: new SharedArrayBuffer(4), log });
  let crashes = 0;
  storage.onCrash(() => { crashes++; });
  // 「補好了」的那一段和排著的 K 棒不重疊（另一檔）：K 棒放掉時它不會跟著被濾掉。
  storage.enqueueBars(rows(0, 4));
  storage.resolveGaps([{ ...handoffGap, instrument: 'SIM:A002' }]);
  await assert.rejects(storage.watermarks());
  assert.equal(crashes, 1);
  storage.enqueueBars(rows(4, 8));
  storage.resolveGaps([{ ...handoffGap, instrument: 'SIM:A003' }]);
  assert.equal(await within(storage.flush(), 5_000), 'done');
  const linesBefore = events.length;
  assert.notEqual(await within(storage.close(), 5_000), 'stuck');
  assert.ok(events.length - linesBefore < 10, `關機時 log 了 ${events.length - linesBefore} 行`);
});

test('3-9 同一個資料夾已經有伺服器在用：第二個拒絕啟動；正常關掉、或被強制結束之後可以再開', async (t) => {
  const dir = tempDir(t);
  const first = await openTestStorage({ dir });
  await assert.rejects(openTestStorage({ dir }), (error: { code?: string }) => error.code === 'LOCKED');
  await Promise.all([first.close(), first.close()]);
  const second = await openTestStorage({ dir });
  await second.kill();
  // 被強制結束（鎖檔留著，拿鎖的已經不在了）：接手。
  const third = await openTestStorage({ dir });
  await third.close();
});

test('3-9 關掉之後的請求直接失敗；關的時候還沒讀完的讀取也失敗，不會一直等', async (t) => {
  const dir = tempDir(t);
  const readerGate = gate();
  const storage = await openTestStorage({ dir, flushEveryMs: 3_600_000, readChunkRows: 2, readerGate: readerGate.buffer });
  storage.enqueueBars(rows(0, 6));
  await storage.flush();
  // 讀取停在關卡前面（交易開著），這時候關機。
  const reading = storage.readBars(query);
  await until(readerGate.waiting);
  await storage.close();
  assert.equal(await within(reading, 5_000), 'rejected');
  // 各自限時：改壞成「不失敗」時是一直等，測試要寫出是哪一個卡住。
  const code = (p: Promise<unknown>) => Promise.race([
    p.then(() => 'resolved', (error: { code?: string }) => error.code),
    new Promise<string>((resolve) => { const timer = setTimeout(() => resolve('stuck'), 5_000); timer.unref(); }),
  ]);
  assert.equal(await code(storage.watermarks()), 'CLOSED', '關掉之後的請求');
  assert.equal(await code(storage.readBars(query)), 'CLOSED', '關掉之後的讀取');
});

test('3-9 鎖檔裡是另一個還在跑的程序：拒絕啟動，訊息寫出怎麼辦；那個程序結束之後接手', async (t) => {
  const dir = tempDir(t);
  // 另一個程序（像另一個伺服器）：一直跑到被結束。
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => { other.kill(); });
  await once(other, 'spawn');
  writeFileSync(join(dir, 'server.lock'), String(other.pid));
  await assert.rejects(openTestStorage({ dir }), (error: Error & { code?: string }) => error.code === 'LOCKED' && error.message.includes('server.lock'));
  other.kill();
  await once(other, 'exit');
  const storage = await openTestStorage({ dir });
  await storage.close();
});

test('3-9 鎖檔的編號被作業系統給了別的程序（Linux 看得出開始的時間不一樣）：接手，不用使用者刪檔', { skip: process.platform === 'linux' ? false : '只在 Linux 跑' }, async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'server.lock');
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => { other.kill(); });
  await once(other, 'spawn');
  const own = await openTestStorage({ dir });
  const [pid, started] = readFileSync(file, 'utf8').split(' ');
  assert.deepEqual([pid, started], [String(process.pid), currentPlatform().processStart(process.pid)]);
  await own.close();
  const real = currentPlatform().processStart(other.pid!);
  assert.match(real ?? '', /^[0-9a-f-]{36}\/\d+$/);
  assert.notEqual(real, started);
  // 同一個程序還在跑：拒絕。
  writeFileSync(file, `${other.pid} ${real}`);
  await assert.rejects(openTestStorage({ dir }), { code: 'LOCKED' });
  // 編號一樣、不是同一個：接手。
  for (const stale of [started, real!.replace(/^[^/]+/, 'f'.repeat(36))]) {
    writeFileSync(file, `${other.pid} ${stale}`);
    await (await openTestStorage({ dir })).close();
  }
  // 名稱裡有空白、括號的程序也讀得對。
  const odd = join(dir, 'a) b (c');
  copyFileSync('/bin/sleep', odd);
  chmodSync(odd, 0o755);
  const named = spawn(odd, ['60'], { stdio: 'ignore' });
  t.after(() => { named.kill(); });
  await once(named, 'spawn');
  assert.ok(Number(currentPlatform().processStart(named.pid!)!.split('/')[1]) >= Number(real!.split('/')[1]));
  assert.equal(currentPlatform().processStart(2 ** 22 + 1), undefined);
});

test('3-9 缺口還沒記進資料庫之前強制結束：重開後從水位補回來', async (t) => {
  const dir = tempDir(t);
  const writer = gate();
  writer.open();
  const h = await startHarness({ dir, start: at('08:30:00'), storage: { maxQueue: 200, writerGate: writer.buffer } });
  const id = h.sim.market.instruments[8]!.id;
  const reference = ohlcv(h.sim.market.minuteBars(h.sim.market.find(id)!, DAY));
  h.core.setDemand('d1', 'viewing', [id]);
  await h.settle();
  await h.advance(at('10:00:00'), 5_000_000);
  await h.settle();
  const mark = (await h.storage.watermarks()).find((w) => w.instrument === id && w.interval === '1m')!;
  assert.equal(h.storage.stats().dropped, 0);
  writer.close();
  await h.advance(at('12:00:00'), 5_000_000);
  assert.ok(h.storage.stats().dropped > 0);
  await h.storage.kill();
  await h.core.stop();

  const again = await startHarness({ dir, start: at('12:00:30') });
  assert.deepEqual(await again.storage.openGaps(), [], '缺口沒有記進去');
  assert.deepEqual((await again.storage.watermarks()).find((w) => w.instrument === id), mark, '水位停在強制結束前寫好的那一根');
  again.core.setDemand('d1', 'viewing', [id]);
  await again.settle();
  await again.advance(at('14:05:00'), 10_000_000);
  const read = async () => ohlcv((await again.storage.readBars({ instrument: id, interval: '1m', from: at('09:00:00'), to: at('14:00:00') })).bars);
  await again.waitFor(async () => JSON.stringify(await read()) === JSON.stringify(reference));
  assert.deepEqual(await read(), reference);
  await again.stop();
});

test('3-9 伺服器停著時刪掉 market.sqlite 再開：自選股、配對過的裝置與停掉查詢的狀態都還在，K 棒從模擬行情重抓回來', async (t) => {
  const dir = tempDir(t);
  const h = await startHarness({ dir, start: at('08:30:00') });
  const id = h.sim.market.instruments[3]!.id;
  const reference = ohlcv(h.sim.market.minuteBars(h.sim.market.find(id)!, DAY));
  await h.core.watchlist.apply({ opId: 'op-1', deviceId: 'dev-1', command: { op: 'createGroup', groupId: 'g1', name: '我的自選' } });
  await h.core.watchlist.apply({ opId: 'op-2', deviceId: 'dev-1', command: { op: 'add', groupId: 'g1', instrument: id } });
  await h.storage.addDevice({ id: 'dev-1', label: '裝置 1', keyHash: new Uint8Array(32).fill(7), createdAt: 1 });
  await h.storage.saveHalt({ source: 'other', tradingDay: DAY, reason: 'empty', haltedAt: 2 });
  h.core.setDemand('d1', 'viewing', [id]);
  await h.settle();
  await h.advance(at('14:05:00'), 10_000_000);
  await h.settle();
  const watchlist = await h.core.watchlist.get();
  await h.stop();

  rmSync(join(dir, 'market.sqlite'));
  rmSync(join(dir, 'market.sqlite-wal'), { force: true });
  rmSync(join(dir, 'market.sqlite-shm'), { force: true });
  const again = await startHarness({ dir, start: at('14:10:00') });
  assert.deepEqual(await again.core.watchlist.get(), watchlist);
  assert.deepEqual((await again.storage.listDevices()).map((d) => [d.id, d.label, [...d.keyHash].every((b) => b === 7)]), [['dev-1', '裝置 1', true]]);
  assert.deepEqual(await again.storage.loadHalt('other'), { source: 'other', tradingDay: DAY, reason: 'empty', haltedAt: 2 });
  assert.deepEqual((await again.storage.readBars({ instrument: id, interval: '1m', from: 0, to: Number.MAX_SAFE_INTEGER })).bars, []);
  // 自選股的那一檔照樣訂；收盤後才開始的，整天等歷史 K。
  await again.settle();
  await again.advance(at('14:12:00'), 5_000_000);
  const read = async () => ohlcv((await again.storage.readBars({ instrument: id, interval: '1m', from: at('09:00:00'), to: at('14:00:00') })).bars);
  await again.waitFor(async () => (await read()).length === reference.length);
  assert.deepEqual(await read(), reference);
  await again.stop();
});
