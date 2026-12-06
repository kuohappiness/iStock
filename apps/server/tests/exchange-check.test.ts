// E-7（伺服器那一端）：exchange-check 要先有 FinLab 的核對結果；抓官方的事件（假的網站）和存的事件比；不加 detail 時回的東西裡沒有代號；
// 同一天第二次用存下來的，不再送請求。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CorporateAction, Instrument } from '@istock/sdk';
import { localToMicros } from '@istock/sdk';
import { exchangeCommands } from '../src/sources/exchange.ts';
import type { CommandHost } from '../src/server.ts';
import { openTestStorage, tempDir } from './harness.ts';

const ID = 'TWSE:000044';
const inst = { type: 'instrument', v: 0, ts: 0, instrument: ID, symbol: '000044', venue: 'TWSE', name: '000044', kind: 'stock', currency: 'TWD', priceDecimals: 2, lotSize: 1000, tickRule: 'TW' } as Instrument;
const ours: CorporateAction = { type: 'corporateAction', v: 0, instrument: ID, source: 'finlab', ts: 1, tradingDay: '2020-07-01', prevClose: 10_000, referencePrice: 9_000, kind: 'dividend' };

test('exchange-check：沒有 FinLab 的核對結果時拒絕；有的話回各類的檔數，detail 才有代號；同一天第二次不再抓', async (t) => {
  const dir = tempDir(t);
  const storage = await openTestStorage({ dir });
  await storage.importCorporateActions([ours]);
  const host = { dataDir: dir, storage, core: { instrumentList: () => [inst] }, log: { info() {}, warn() {} }, onStop() {} } as unknown as CommandHost;
  let requests = 0;
  const client = {
    now: () => 0,
    sleep: async () => {},
    fetch: async (url: string) => {
      requests++;
      const data = url.includes('TWT49U') ? [['109/07/01', '000044', '甲', '100.00', '90.00'], ['112/03/01', '000044', '甲', '50.00', '25.00']] : [];
      return { status: 200, text: async () => JSON.stringify(url.includes('twse') ? { stat: 'OK', data } : { tables: [{ data: [] }] }) };
    },
  };
  const systemNow = () => localToMicros('TWSE', '2026-12-05', 20, 0);
  await assert.rejects(async () => exchangeCommands(host, undefined, { client, systemNow, autoStart: false })['exchange-check']!({}), /finlab-sync full/);
  const finlab = { checkRatios: () => new Map([[ID, { day: '2019-01-02', ratio: 0.45 }]]) };
  const cmd = exchangeCommands(host, finlab, { client, systemNow, autoStart: false })['exchange-check']!;
  const result = await cmd({}) as { summary: Record<string, number>; cached: boolean };
  assert.equal(result.cached, false);
  assert.deepEqual([result.summary.failingBefore, result.summary.failingAfter, result.summary.fixed, result.summary.officialOnly], [1, 0, 1, 1]);
  assert.doesNotMatch(JSON.stringify(result), /000044/, '不加 detail 不回代號');
  const sent = requests;
  const detail = await cmd({ detail: true }) as { cached: boolean; verdicts: { instrument: string }[] };
  assert.equal(detail.cached, true);
  assert.equal(requests, sent, '同一天用存下來的');
  assert.deepEqual(detail.verdicts.map((v) => v.instrument), [ID]);
});
