// 除權息（docs/tasks/skeleton.md 5b、5-22 的伺服器那一半；草案 2.10）：換日時參考價和前一個有成交的交易日的收盤價不一樣就記一個事件。
// 模擬行情打開 corporateActions：SIM:A001 在 2026-08-27（星期四）除息，前一天收盤 528.00、參考價 508.00（模擬行情的測試寫死的）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localToMicros } from '@istock/sdk';
import type { Bar } from '@istock/sdk';
import { createMarket } from '@istock/adapter-sim';
import { at, DEFAULT_CONFIG, startHarness, tempDir } from './harness.ts';

const EVENT_DAY = '2026-08-27';
const PREV_DAY = '2026-08-26';
const SIM = { corporateActions: true, instruments: 12 };

const dailyBar = (instrument: string, tradingDay: string, close: number): Bar => ({
  type: 'bar', v: 0, instrument, source: 'core', interval: '1d', ts: localToMicros('SIM', tradingDay, 13, 45), start: localToMicros('SIM', tradingDay),
  tradingDay, open: close, high: close, low: close, close, volume: 1000, final: true,
});

test('換日時從記憶體裡前一天收盤後的快照看出除權息：存進資料庫、推給裝置；沒有事件的那幾檔不記', async (t) => {
  const h = await startHarness({ dir: tempDir(t), start: at('13:40:00', PREV_DAY), sim: SIM });
  const device = h.core.bus.attach();
  await h.advance(at('13:46:00', PREV_DAY), 5_000_000);
  await h.waitFor(() => h.core.snapshots.get('SIM:A001')?.last === 52800);
  await h.advance(at('08:01:00', EVENT_DAY), 60_000_000);
  await h.waitFor(async () => (await h.storage.loadCorporateActions('SIM:A001')).length > 0);
  const stored = await h.storage.loadCorporateActions('SIM:A001');
  assert.deepEqual(stored.map((a) => [a.tradingDay, a.prevClose, a.referencePrice, a.kind]), [[EVENT_DAY, 52800, 50800, undefined]]);
  // 這一天其他檔都沒有事件（模擬行情：12 檔裡只有 A001 在這天除息）。
  const expected = h.sim.market.instruments.filter((inst) => h.sim.market.corporateActions(inst, EVENT_DAY, EVENT_DAY).length > 0).map((i) => i.id);
  assert.deepEqual(expected, ['SIM:A001']);
  for (const inst of h.sim.market.instruments.slice(1)) assert.deepEqual(await h.storage.loadCorporateActions(inst.id), [], inst.id);
  const pushed = device.take().flatMap((item) => (item.type === 'control' && item.key.startsWith('corporateAction|') ? [item.message] : []));
  assert.equal(pushed.length, 1);
  assert.deepEqual((pushed[0] as { action: { instrument: string; tradingDay: string } }).action.tradingDay, EVENT_DAY);
  await h.stop();
});

test('伺服器剛啟動：看資料庫最後一根日 K，要正好是前一個交易日的才比；更早的不記（不知道中間漏了什麼）', async (t) => {
  const dir = tempDir(t);
  const market = createMarket({ ...DEFAULT_CONFIG, ...SIM });
  const ref3 = market.plan(market.instruments[2]!, EVENT_DAY).referencePrice;
  const h = await startHarness({
    dir, start: at('08:30:00', EVENT_DAY), sim: SIM,
    async beforeStart(storage) {
      // A001：前一天（08-26）的日 K 在，收盤 528.00 → 參考價 508.00 是事件。
      // A002：最後一根是 08-25（前一天的沒有）→ 不記。
      // A003：前一天的日 K 收盤和參考價一樣 → 不記。
      storage.enqueueBars([
        { table: 'bar', bar: dailyBar('SIM:A001', PREV_DAY, 52800) },
        { table: 'bar', bar: dailyBar('SIM:A002', '2026-08-25', 1) },
        { table: 'bar', bar: dailyBar('SIM:A003', PREV_DAY, ref3) },
      ]);
      await storage.flush();
    },
  });
  await h.settle();
  assert.deepEqual((await h.storage.loadCorporateActions('SIM:A001')).map((a) => [a.tradingDay, a.prevClose, a.referencePrice]), [[EVENT_DAY, 52800, 50800]]);
  assert.deepEqual(await h.storage.loadCorporateActions('SIM:A002'), []);
  assert.deepEqual(await h.storage.loadCorporateActions('SIM:A003'), []);
  await h.stop();
});

test('換日之後、第一個時段（08:45）之前：每一檔有一份只有參考價的快照（量是 0、沒有成交價）', async (t) => {
  const h = await startHarness({ dir: tempDir(t), start: at('13:40:00', PREV_DAY), sim: SIM });
  await h.advance(at('08:10:00', EVENT_DAY), 60_000_000);
  await h.settle();
  const s = h.core.snapshots.get('SIM:A001');
  assert.equal(s?.tradingDay, EVENT_DAY);
  assert.equal(s?.referencePrice, 50800);
  assert.equal(s?.volume, 0);
  assert.equal(s?.last, undefined);
  assert.equal(h.core.snapshots.all().length, 12);
  await h.stop();
});

test('market.sqlite 從格式 1 升到 2：原本的 K 棒不動，多一張除權息的表；同一檔同一天只留一筆', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const { join } = await import('node:path');
  const { initMarket, MARKET_FORMAT } = await import('../src/storage/market-db.ts');
  const { openTestStorage } = await import('./harness.ts');
  const dir = tempDir(t);
  // 先做一個格式 2 的檔，拿掉除權息的表、改回格式 1（等於第 4 段的檔）。
  const db = new DatabaseSync(join(dir, 'market.sqlite'));
  initMarket(db);
  db.exec("DROP TABLE corporate_action; UPDATE meta SET value = '1' WHERE key = 'format'");
  db.close();
  const storage = await openTestStorage({ dir });
  storage.enqueueBars([{ table: 'bar', bar: dailyBar('SIM:A001', PREV_DAY, 52800) }]);
  await storage.flush();
  assert.equal(MARKET_FORMAT, 2);
  const action = { type: 'corporateAction' as const, v: 0 as const, instrument: 'SIM:A001', source: 'core', ts: 1, tradingDay: EVENT_DAY, prevClose: 52800, referencePrice: 50800 };
  await storage.saveCorporateActions([action]);
  await storage.saveCorporateActions([{ ...action, source: 'finlab', referencePrice: 50700, kind: 'dividend' }]);
  assert.deepEqual((await storage.loadCorporateActions('SIM:A001')).map((a) => [a.tradingDay, a.referencePrice, a.source, a.kind]), [[EVENT_DAY, 50700, 'finlab', 'dividend']]);
  assert.deepEqual((await storage.lastDailyCloses(EVENT_DAY)).map((c) => [c.instrument, c.tradingDay, c.close]), [['SIM:A001', PREV_DAY, 52800]]);
  await storage.close();
  const check = new DatabaseSync(join(dir, 'market.sqlite'));
  assert.equal((check.prepare("SELECT value FROM meta WHERE key = 'format'").get() as { value: string }).value, '2');
  check.close();
});
