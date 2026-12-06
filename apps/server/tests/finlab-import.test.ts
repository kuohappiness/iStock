// FinLab 的日 K 與事件寫進資料庫（docs/tasks/finlab-adapter.md 3.5、F-3、F-4）：
// - 日 K 蓋掉伺服器自己從快照存的那一根；內容不一樣的才算 replaced；同一批再寫一次結果不變（冪等）。
// - FinLab 的事件蓋掉伺服器從參考價看出來的（core），參考價不一樣的算 mismatched；反過來 core 不蓋掉 FinLab 的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localToMicros } from '@istock/sdk';
import type { Bar, CorporateAction } from '@istock/sdk';
import { openTestStorage, tempDir } from './harness.ts';

const ID = 'TWSE:000033';
const day = (tradingDay: string, close: number, source: string, extra: Partial<Bar> = {}): Bar => ({
  type: 'bar', v: 0, instrument: ID, source, interval: '1d', ts: localToMicros('TWSE', tradingDay, 13, 30), start: localToMicros('TWSE', tradingDay),
  tradingDay, open: close, high: close + 100, low: close - 100, close, volume: 1000, final: true, ...extra,
});
const action = (tradingDay: string, prevClose: number, referencePrice: number, source: string): CorporateAction => ({
  type: 'corporateAction', v: 0, instrument: ID, source, ts: 1, tradingDay, prevClose, referencePrice, kind: 'dividend',
});
const read = async (storage: Awaited<ReturnType<typeof openTestStorage>>) =>
  (await storage.readBars({ instrument: ID, interval: '1d', from: 0, to: Number.MAX_SAFE_INTEGER })).bars.map((b) => [b.tradingDay, b.close, b.source]);

test('FinLab 的日 K 蓋掉伺服器自己存的那一根；內容一樣的不算 replaced，同一批再寫一次結果不變', async (t) => {
  const storage = await openTestStorage({ dir: tempDir(t) });
  storage.enqueueBars([{ table: 'bar', bar: day('2026-11-02', 100_000, 'core') }, { table: 'bar', bar: day('2026-11-03', 101_000, 'core') }]);
  await storage.flush();
  const batch = [day('2026-11-02', 100_000, 'finlab'), day('2026-11-03', 101_500, 'finlab'), day('2026-11-04', 102_000, 'finlab')];
  assert.deepEqual(await storage.importDailyBars(batch), { written: 3, replaced: 1, kept: 0 });
  const after = await read(storage);
  assert.deepEqual(after, [['2026-11-02', 100_000, 'finlab'], ['2026-11-03', 101_500, 'finlab'], ['2026-11-04', 102_000, 'finlab']]);
  // 同一批再寫一次：都是 FinLab 自己的，不算 replaced，內容不變。
  assert.deepEqual(await storage.importDailyBars(batch), { written: 3, replaced: 0, kept: 0 });
  assert.deepEqual(await read(storage), after);
  // 不是日 K、還沒收完的不寫。
  assert.deepEqual(await storage.importDailyBars([day('2026-11-05', 1, 'finlab', { final: false }), day('2026-11-05', 1, 'finlab', { interval: '1m' })]), { written: 0, replaced: 0, kept: 0 });
});

test('FinLab 的事件蓋掉伺服器看出來的（參考價不一樣的算 mismatched）；之後伺服器看出來的不蓋掉 FinLab 的', async (t) => {
  const storage = await openTestStorage({ dir: tempDir(t) });
  await storage.saveCorporateActions([action('2026-09-17', 100_000, 96_000, 'core'), action('2026-10-15', 100_000, 97_000, 'core')]);
  const got = await storage.importCorporateActions([action('2026-09-17', 100_000, 96_000, 'finlab'), action('2026-10-15', 100_000, 96_500, 'finlab'), action('2026-11-20', 100_000, 98_000, 'finlab')]);
  assert.deepEqual(got, { saved: 3, mismatched: 1 });
  await storage.saveCorporateActions([action('2026-10-15', 100_000, 90_000, 'core')]);
  const stored = await storage.loadCorporateActions(ID);
  assert.deepEqual(stored.map((a) => [a.tradingDay, a.referencePrice, a.source]), [['2026-09-17', 96_000, 'finlab'], ['2026-10-15', 96_500, 'finlab'], ['2026-11-20', 98_000, 'finlab']]);
  // 歷史資料的來源那邊送 core 的不收（只有伺服器自己能寫 core）。
  assert.deepEqual(await storage.importCorporateActions([action('2026-12-01', 1, 1, 'core')]), { saved: 0, mismatched: 0 });
  assert.equal((await storage.loadCorporateActions(ID)).length, 3);
});

test('從頭補齊前刪掉 FinLab 反推的事件（沒寫 kind 的）：事件表的與伺服器自己看出來的都不動', async (t) => {
  const storage = await openTestStorage({ dir: tempDir(t) });
  const noKind = (a: CorporateAction): CorporateAction => { const { kind: _drop, ...rest } = a; return rest; };
  const derived = noKind(action('2026-09-01', 100_000, 50_000, 'finlab'));
  await storage.saveCorporateActions([action('2026-08-01', 100_000, 96_000, 'core'), noKind(action('2026-08-15', 100_000, 90_000, 'core'))]);
  await storage.importCorporateActions([derived, action('2026-10-01', 100_000, 97_000, 'finlab')]);
  assert.equal(await storage.clearDerivedCorporateActions('finlab'), 1);
  assert.deepEqual((await storage.loadCorporateActions(ID)).map((a) => [a.tradingDay, a.source]), [['2026-08-01', 'core'], ['2026-08-15', 'core'], ['2026-10-01', 'finlab']]);
  assert.equal(await storage.clearDerivedCorporateActions('core'), 0);
});

// E-6（docs/tasks/twse-tpex-adapter.md 3.3，使用者 2026-12-06 選交易所為準）：交易所 ＞ FinLab 的表 ＞ FinLab 反推的 ＞ 伺服器自己的。
test('交易所的日 K 蓋掉 FinLab 的，之後 FinLab 的不蓋回來（內容不一樣的記 kept）', async (t) => {
  const storage = await openTestStorage({ dir: tempDir(t) });
  await storage.importDailyBars([day('2026-11-02', 100_000, 'finlab'), day('2026-11-03', 101_000, 'finlab')]);
  assert.deepEqual(await storage.importDailyBars([day('2026-11-02', 100_500, 'exchange')]), { written: 1, replaced: 1, kept: 0 });
  assert.deepEqual(await storage.importDailyBars([day('2026-11-02', 100_000, 'finlab'), day('2026-11-03', 101_000, 'finlab')]), { written: 1, replaced: 0, kept: 1 });
  assert.deepEqual(await read(storage), [['2026-11-02', 100_500, 'exchange'], ['2026-11-03', 101_000, 'finlab']]);
});

test('同一天的事件：交易所的蓋掉 FinLab 的表與反推的；之後 FinLab 的蓋不回來；FinLab 的表蓋掉它自己反推的', async (t) => {
  const storage = await openTestStorage({ dir: tempDir(t) });
  const noKind = (a: CorporateAction): CorporateAction => { const { kind: _drop, ...rest } = a; return rest; };
  await storage.importCorporateActions([action('2026-09-17', 100_000, 96_000, 'finlab'), noKind(action('2026-10-15', 100_000, 50_000, 'finlab'))]);
  await storage.importCorporateActions([action('2026-09-17', 100_000, 95_000, 'exchange'), noKind(action('2026-10-15', 100_000, 25_000, 'exchange'))]);
  await storage.importCorporateActions([action('2026-09-17', 100_000, 96_000, 'finlab'), action('2026-10-15', 100_000, 50_000, 'finlab')]);
  await storage.importCorporateActions([noKind(action('2026-11-20', 100_000, 70_000, 'finlab'))]);
  await storage.importCorporateActions([action('2026-11-20', 100_000, 80_000, 'finlab')]);
  assert.deepEqual((await storage.loadCorporateActions(ID)).map((a) => [a.tradingDay, a.referencePrice, a.source]),
    [['2026-09-17', 95_000, 'exchange'], ['2026-10-15', 25_000, 'exchange'], ['2026-11-20', 80_000, 'finlab']]);
});
