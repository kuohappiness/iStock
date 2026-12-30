// 除權息（docs/tasks/skeleton.md 5b、5-22 的伺服器那一半；草案 2.10）：換日時參考價和前一個交易日的收盤價不一樣就記一個事件；前一天沒成交的不記（結果檔第 21 項）。
// 模擬行情打開 corporateActions：SIM:A001 在 2026-08-27（星期四）除息，前一天收盤 528.00、參考價 508.00（模擬行情的測試寫死的）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localToMicros } from '@istock/sdk';
import type { Bar } from '@istock/sdk';
import { changeLevel, tickRule } from '@istock/model';
import type { AlertCommand } from '@istock/model';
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

test('前一天整天沒成交（冷門股）：參考價和更早的收盤不一樣也不記（交易所用最後揭示的買賣價調整參考價）；前一天有成交的照記', async (t) => {
  // A002 前一天整天沒成交：記憶體裡前一天的快照量是 0；資料庫最後一根有成交的日 K 是 08-20，收盤 1.00。
  // 今天的參考價換成和 1.00 不一樣的數（等於交易所照前一天收盤時的最高買進價調整）。拿 08-20 的收盤比，就會記成假的除權息。
  // A003 前一天有成交，但記憶體裡也只有量是 0 的快照（整天沒刷新到）；資料庫有前一天有成交的日 K（收盤 1.00）→ 照日 K 記。
  const quiet = 'SIM:A002';
  const missed = 'SIM:A003';
  let adjusted = 0;
  let missedRef = 0;
  const h = await startHarness({
    dir: tempDir(t), start: at('13:40:00', PREV_DAY), sim: SIM,
    async beforeStart(storage) {
      storage.enqueueBars([{ table: 'bar', bar: dailyBar(quiet, '2026-08-20', 100) }, { table: 'bar', bar: dailyBar(missed, PREV_DAY, 100) }]);
      await storage.flush();
    },
    onAdapter(sim) {
      const snapshots = sim.snapshots.bind(sim);
      sim.snapshots = async (ids) => {
        const r = await snapshots(ids);
        if (!r.ok) return r;
        return { ok: true, value: r.value.map((s) => {
          // 量是 0；成交價留著（有的來源沒成交時也給一個價格，例如前一天的收盤），只看量。
          return s.instrument === quiet || s.instrument === missed ? { ...s, volume: 0 } : s;
        }) };
      };
      const instruments = sim.instruments.bind(sim);
      sim.instruments = async () => {
        const r = await instruments();
        if (!r.ok) return r;
        return { ok: true, value: { ...r.value, days: r.value.days.map((d) => {
          if (d.tradingDay !== EVENT_DAY) return d;
          if (d.instrument === quiet) return { ...d, referencePrice: (adjusted = d.referencePrice + 100) };
          if (d.instrument === missed) return { ...d, referencePrice: (missedRef = d.referencePrice + 100) };
          return d;
        }) } };
      };
    },
  });
  await h.advance(at('13:46:00', PREV_DAY), 5_000_000);
  await h.waitFor(() => h.core.snapshots.get('SIM:A001')?.last === 52800);
  const before = h.core.snapshots.get(quiet);
  assert.equal(before?.tradingDay, PREV_DAY);
  assert.equal(before?.volume, 0, '前一天沒成交');
  assert.equal(h.core.snapshots.get(missed)?.volume, 0, '整天沒刷新到');
  await h.advance(at('08:01:00', EVENT_DAY), 60_000_000);
  await h.waitFor(async () => (await h.storage.loadCorporateActions('SIM:A001')).length > 0);
  await h.settle();
  assert.ok(adjusted > 0 && adjusted !== 100, '今天的參考價和更早的收盤不一樣');
  assert.equal(h.core.snapshots.get(quiet)?.referencePrice, adjusted);
  assert.deepEqual(await h.storage.loadCorporateActions(quiet), [], '前一天沒成交的不記');
  // 庫存的損益要知道哪幾檔比過了、哪幾檔沒辦法比；沒看過的那一天是 undefined
  assert.deepEqual([h.core.actionCheck('SIM:A001', EVENT_DAY), h.core.actionCheck(missed, EVENT_DAY), h.core.actionCheck(quiet, EVENT_DAY), h.core.actionCheck('SIM:A001', '2026-08-28')], ['compared', 'compared', 'unsure', undefined]);
  assert.deepEqual((await h.storage.loadCorporateActions('SIM:A001')).map((a) => [a.tradingDay, a.prevClose, a.referencePrice]), [[EVENT_DAY, 52800, 50800]], '前一天有成交的照記');
  assert.deepEqual((await h.storage.loadCorporateActions(missed)).map((a) => [a.tradingDay, a.prevClose, a.referencePrice]), [[EVENT_DAY, 100, missedRef]], '記憶體只有量是 0 的快照時看資料庫前一天的日 K');
  await h.stop();
});

test('庫存要看的「看過公司行動沒」：存好了才算；存不進去的那天不算看過；之後幾天還查得到', async (t) => {
  let fail = true;
  const h = await startHarness({
    dir: tempDir(t), start: at('13:40:00', PREV_DAY), sim: SIM,
    async beforeStart(storage) {
      const save = storage.saveCorporateActions.bind(storage);
      storage.saveCorporateActions = async (list) => { if (fail && list.length) throw new Error('disk'); return save(list); };
    },
  });
  await h.advance(at('13:46:00', PREV_DAY), 5_000_000);
  await h.waitFor(() => h.core.snapshots.get('SIM:A001')?.last === 52800);
  const before = h.core.actionChecksRevision;
  await h.advance(at('08:01:00', EVENT_DAY), 60_000_000);
  await h.settle();
  assert.equal(h.core.actionCheck('SIM:A001', EVENT_DAY), undefined);
  assert.equal(h.core.actionChecksRevision, before);
  fail = false;
  await h.stop();

  const good = await startHarness({ dir: tempDir(t), start: at('13:40:00', PREV_DAY), sim: SIM });
  await good.advance(at('13:46:00', PREV_DAY), 5_000_000);
  await good.waitFor(() => good.core.snapshots.get('SIM:A001')?.last === 52800);
  const first = good.core.actionChecksRevision;
  await good.advance(at('08:01:00', EVENT_DAY), 60_000_000);
  await good.waitFor(() => good.core.actionCheck('SIM:A001', EVENT_DAY) === 'compared');
  assert.ok(good.core.actionChecksRevision > first, '看過了要讓庫存重算');
  await good.advance(at('08:01:00', '2026-09-01'), 300_000_000);
  await good.waitFor(() => good.core.actionCheck('SIM:A001', '2026-09-01') !== undefined);
  assert.equal(good.core.actionCheck('SIM:A001', EVENT_DAY), 'compared', '前一天的還留著');
  await good.stop();
});

test('大盤指數第 1 段審查第 1 輪：指數不推除權息（參考價和前一天收盤對不上也不記，例如前一天最後一份快照沒刷新到）', async (t) => {
  const index = 'SIM:IX0001';
  let shifted = 0;
  const h = await startHarness({
    dir: tempDir(t), start: at('13:40:00', PREV_DAY), sim: SIM,
    onAdapter(sim) {
      const instruments = sim.instruments.bind(sim);
      sim.instruments = async () => {
        const r = await instruments();
        if (!r.ok) return r;
        return { ok: true, value: { ...r.value, days: r.value.days.map((d) => (d.tradingDay === EVENT_DAY && d.instrument === index ? { ...d, referencePrice: (shifted = d.referencePrice + 100) } : d)) } };
      };
    },
  });
  await h.advance(at('13:46:00', PREV_DAY), 5_000_000);
  await h.waitFor(() => h.core.snapshots.get('SIM:A001')?.last === 52800);
  const before = h.core.snapshots.get(index);
  assert.ok(before && before.volume > 0 && before.last !== undefined, '前一天指數有成交');
  await h.advance(at('08:01:00', EVENT_DAY), 60_000_000);
  await h.waitFor(async () => (await h.storage.loadCorporateActions('SIM:A001')).length > 0);
  await h.settle();
  assert.ok(shifted > 0 && shifted !== before.last, '今天的參考價和前一天收盤不一樣');
  assert.deepEqual(await h.storage.loadCorporateActions(index), []);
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
      // A004：前一天有一根量是 0 的日 K（例如匯入的資料包）→ 前一天沒成交，不記。
      storage.enqueueBars([
        { table: 'bar', bar: dailyBar('SIM:A001', PREV_DAY, 52800) },
        { table: 'bar', bar: dailyBar('SIM:A002', '2026-08-25', 1) },
        { table: 'bar', bar: dailyBar('SIM:A003', PREV_DAY, ref3) },
        { table: 'bar', bar: { ...dailyBar('SIM:A004', PREV_DAY, 1), volume: 0 } },
      ]);
      await storage.flush();
    },
  });
  await h.settle();
  assert.deepEqual((await h.storage.loadCorporateActions('SIM:A001')).map((a) => [a.tradingDay, a.prevClose, a.referencePrice]), [[EVENT_DAY, 52800, 50800]]);
  assert.deepEqual(await h.storage.loadCorporateActions('SIM:A002'), []);
  assert.deepEqual(await h.storage.loadCorporateActions('SIM:A003'), []);
  assert.deepEqual(await h.storage.loadCorporateActions('SIM:A004'), [], '前一天的日 K 量是 0');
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
  assert.equal(h.core.snapshots.all().length, 13, '12 檔股票加模擬指數');
  await h.stop();
});

test('換日時來源的參考價還是前一天的（換日那一刻的 shioaji 是這樣）：10 分鐘後再查，查到了補上參考價、記除權息、告訴裝置、存起來', async (t) => {
  const h = await startHarness({ dir: tempDir(t), start: at('13:40:00', PREV_DAY), sim: SIM });
  await h.advance(at('13:46:00', PREV_DAY), 5_000_000);
  await h.waitFor(() => h.core.snapshots.get('SIM:A001')?.last === 52800);
  const real = h.sim.instruments.bind(h.sim);
  let calls = 0;
  let stale = true;
  // 來源手上的商品資料還是前一天的：清單照給，今天的參考價一筆都沒有（核心只留這一天的）。
  h.sim.instruments = async () => { calls++; const r = await real(); return r.ok && stale ? { ok: true, value: { ...r.value, days: [] } } : r; };
  // 資料庫裡前一天的日 K 換成別的收盤（528.10）：看出除權息要用記憶體裡換日前的快照（528.00），不是資料庫的。
  h.storage.enqueueBars([{ table: 'bar', bar: dailyBar('SIM:A001', PREV_DAY, 52810) }]);
  await h.storage.flush();
  // 每天重新啟用的漲跌幅提醒：換日時沒有參考價，等拿到才換算。
  const apply = (opId: string, command: AlertCommand) => h.core.alerts.apply({ opId, deviceId: 'dev1', command });
  assert.ok((await apply('o1', { op: 'create', alertId: 'c', instrument: 'SIM:A001', condition: 'change.gte', value: 900, daily: true })).ok);
  await h.advance(at('08:00:01', EVENT_DAY), 60_000_000);
  await h.settle();
  assert.equal(h.core.tradingDay, EVENT_DAY);
  assert.equal(calls, 1, '換日查一次');
  assert.equal(h.core.snapshots.get('SIM:A001'), undefined, '沒有今天的參考價');
  assert.deepEqual(h.core.status().referencesMissing, { tries: 0, gaveUp: false });
  assert.equal(h.core.alerts.list().find((a) => a.id === 'c')?.level, undefined, '沒有參考價時沒有價位');
  await h.advance(at('08:09:00', EVENT_DAY), 60_000_000);
  assert.equal(calls, 1, '10 分鐘內不再查');
  stale = false;
  const device = h.core.bus.attach();
  await h.advance(at('08:11:00', EVENT_DAY), 60_000_000);
  assert.ok(await h.waitFor(() => h.core.status().referencesMissing === undefined), '08:10 再查拿到了');
  assert.equal(calls, 2, '08:10 再查一次');
  assert.equal(h.core.snapshots.get('SIM:A001')?.referencePrice, 50800);
  assert.equal(h.core.snapshots.all().length, 13, '每一檔（12 檔股票加模擬指數）都有只有參考價的快照');
  assert.equal(h.core.status().referencesMissing, undefined);
  assert.ok(await h.storage.loadInstruments(EVENT_DAY), '查到了存起來');
  await h.waitFor(async () => (await h.storage.loadCorporateActions('SIM:A001')).length > 0);
  assert.deepEqual((await h.storage.loadCorporateActions('SIM:A001')).map((a) => [a.tradingDay, a.prevClose, a.referencePrice]), [[EVENT_DAY, 52800, 50800]], '前一天的收盤照樣用記憶體裡的');
  const controls = device.take().flatMap((item) => (item.type === 'control' ? [item.key] : []));
  assert.ok(controls.includes('tradingDay'), '告訴裝置重拿清單與快照');
  assert.ok(controls.includes('corporateAction|SIM:A001'));
  const c = h.core.alerts.list().find((a) => a.id === 'c')!;
  assert.deepEqual({ level: c.level, levelDay: c.levelDay, side: c.side }, { level: changeLevel(tickRule(h.core.instrument('SIM:A001')!.tickRule), 50800, 900, true), levelDay: EVENT_DAY, side: 'pending' }, '漲跌幅提醒照今天的參考價換算');
  await h.advance(at('09:30:00', EVENT_DAY), 60_000_000);
  assert.equal(calls, 2, '拿到了就不再查');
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
  assert.deepEqual((await storage.dailyClosesOn(PREV_DAY, localToMicros('SIM', PREV_DAY))).map((c) => [c.instrument, c.tradingDay, c.close]), [['SIM:A001', PREV_DAY, 52800]]);
  await storage.close();
  const check = new DatabaseSync(join(dir, 'market.sqlite'));
  assert.equal((check.prepare("SELECT value FROM meta WHERE key = 'format'").get() as { value: string }).value, '2');
  check.close();
});
